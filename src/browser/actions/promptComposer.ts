import { withoutBrowserCancellation } from "../cancellation.js";
import type { ChromeClient, BrowserLogger } from "../types.js";
import { randomUUID } from "node:crypto";
import {
  INPUT_SELECTORS,
  PROMPT_PRIMARY_SELECTOR,
  PROMPT_FALLBACK_SELECTOR,
  SEND_BUTTON_SELECTORS,
  STOP_BUTTON_SELECTOR,
  ASSISTANT_ROLE_SELECTOR,
} from "../constants.js";
import {
  buildConversationTurnCountExpression,
  buildConversationTurnListExpression,
} from "../conversationTurns.js";
import { delay } from "../utils.js";
import { logDomFailure } from "../domDebug.js";
import {
  assertComposerNavigationSnapshot,
  assertComposerPlusStayedInPlace,
  buildAttachmentNamePattern,
  composerNavigationIdentityFromUrl,
} from "./attachments.js";
import { buildComposerNavigationValidationExpression } from "./attachmentContext.js";
import { buildClickDispatcher } from "./domEvents.js";
import { stageAttachmentPrompt } from "./attachmentPrompt.js";
import { BrowserAutomationError } from "../../oracle/errors.js";
import { buildAttachmentEvidenceExpression } from "./attachmentEvidence.js";
import { buildAttachmentProgressExpression } from "./attachmentProgress.js";
import { buildActiveComposerRootExpression } from "./composerRoot.js";
import { buildInstallCompletionAnnouncementExpression } from "./completionAnnouncement.js";
import { activateWebSearch } from "./webSearch.js";

const ENTER_KEY_EVENT = {
  key: "Enter",
  code: "Enter",
  windowsVirtualKeyCode: 13,
  nativeVirtualKeyCode: 13,
} as const;
const ENTER_KEY_TEXT = "\r";
const ESCAPE_KEY_EVENT = {
  key: "Escape",
  code: "Escape",
  windowsVirtualKeyCode: 27,
  nativeVirtualKeyCode: 27,
} as const;

// Reads what the composer will actually submit: the framework's own editor state,
// never the rendered DOM text, which Markdown input rules and restored drafts can
// both make disagree with it. Shared by every submission path.
const READ_SUBMISSION_STATE_SOURCE = `const readSubmissionState = (node) => {
    if (!node) return { known: false, value: '' };
    if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) {
      return { known: true, value: node.value ?? '' };
    }
    // Measured against ChatGPT on Chrome 151: the composer div carries exactly one own
    // key, pmViewDesc, and pmViewDesc.view is absent. The authoritative handle is
    // pmViewDesc.node, a real ProseMirror doc node. React keys live on the PARENT and
    // carry no text, so a reactProps read here can never succeed; it stays only as a
    // fallback for other builds. Separator is '\\n': an empty block already emits its
    // own separator, so '\\n' round-trips byte-exact while '\\n\\n' doubles blank lines.
    const pmDoc = node.pmViewDesc?.node ?? node.pmViewDesc?.view?.state?.doc;
    const pmValue =
      typeof pmDoc?.textBetween === 'function'
        ? pmDoc.textBetween(0, pmDoc.content.size, '\\n')
        : pmDoc?.textContent;
    if (typeof pmValue === 'string') return { known: true, value: pmValue };
    const reactPropsKey = Object.keys(node).find((key) => key.startsWith('__reactProps$'));
    const reactValue = reactPropsKey ? node[reactPropsKey]?.value : undefined;
    if (typeof reactValue === 'string') return { known: true, value: reactValue };
    return { known: false, value: '' };
  };`;

async function readComposerSubmissionState(
  runtime: ChromeClient["Runtime"],
): Promise<{ known: boolean; value: string }> {
  const { result } = await runtime.evaluate({
    expression: `(() => {
      ${READ_SUBMISSION_STATE_SOURCE}
      const isVisible = (node) => {
        if (!node || typeof node.getBoundingClientRect !== 'function') return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const candidates = ${JSON.stringify(INPUT_SELECTORS)}
        .map((selector) => document.querySelector(selector))
        .filter((node) => Boolean(node));
      const active = candidates.find((node) => isVisible(node)) || candidates[0] || null;
      return readSubmissionState(active);
    })()`,
    returnByValue: true,
  });
  const value = result?.value as { known?: unknown; value?: unknown } | undefined;
  return {
    known: value?.known === true,
    value: typeof value?.value === "string" ? value.value : "",
  };
}

const PROMPT_DOM_INSERT_THRESHOLD = 64 * 1024;
const DEFAULT_PROMPT_INSERT_TIMEOUT_MS = 30_000;

const PROMPT_INSERTION_FENCE_KEY = "__oraclePromptInsertionFence";
type PromptInsertionResult =
  | { ok: true; length: number; stale?: false }
  | { ok: false; stale: true; length: 0 }
  | { ok: false; stale?: false; length?: number };

async function insertPromptText(
  runtime: ChromeClient["Runtime"],
  input: ChromeClient["Input"],
  prompt: string,
  timeoutMs = DEFAULT_PROMPT_INSERT_TIMEOUT_MS,
): Promise<void> {
  if (prompt.length < PROMPT_DOM_INSERT_THRESHOLD) {
    await input.insertText({ text: prompt });
    return;
  }

  // A single Input.insertText call becomes unreliable around CDP's 64 KiB
  // boundary, while repeated calls make ProseMirror reparse the entire growing
  // document after every chunk. Insert once through the focused editor's DOM
  // command so ProseMirror receives one input.
  const deadlineMs =
    Number.isFinite(timeoutMs) && timeoutMs > 0 ? timeoutMs : DEFAULT_PROMPT_INSERT_TIMEOUT_MS;
  const insertionToken = `${Date.now().toString(36)}-${Math.random().toString(36).slice(2)}`;
  const keyLiteral = JSON.stringify(PROMPT_INSERTION_FENCE_KEY);
  const tokenLiteral = JSON.stringify(insertionToken);
  const selectorsLiteral = JSON.stringify(INPUT_SELECTORS);

  // The marker is installed before dispatching the potentially long-running
  // expression. The marker's deadline is checked in the renderer immediately
  // before every write, and a renderer-side timer invalidates it even if a
  // second CDP call cannot run while the original evaluation is stalled.
  let fenceSetup: { result?: { value?: { ok?: boolean } } };
  try {
    fenceSetup = (await withTimeout(
      runtime.evaluate({
        expression: `(() => {
          const selectors = ${selectorsLiteral};
          const isVisible = (node) => {
            if (!node || typeof node.getBoundingClientRect !== 'function') return false;
            const rect = node.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };
          const candidates = selectors
            .map((selector) => document.querySelector(selector))
            .filter((node) => Boolean(node));
          const editor = candidates.find((node) => isVisible(node)) || candidates[0] || null;
          if (!editor) return { ok: false };
          const marker = {
            token: ${tokenLiteral},
            editor,
            ownerDocument: editor.ownerDocument || document,
            href: typeof location === 'object' && location.href ? location.href : '',
            expiresAt: performance.now() + ${deadlineMs},
            invalidated: false,
          };
          marker.timer = setTimeout(() => {
            if (window[${keyLiteral}] === marker) {
              marker.invalidated = true;
              delete window[${keyLiteral}];
            }
          }, ${deadlineMs});
          window[${keyLiteral}] = marker;
          return { ok: true };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      }),
      deadlineMs,
      "large prompt insertion",
    )) as typeof fenceSetup;
  } catch (error) {
    if (
      error instanceof Error &&
      error.message === `large prompt insertion exceeded its ${deadlineMs}ms deadline.`
    ) {
      throw new BrowserAutomationError(
        "Large inline prompt did not finish inserting before the prompt-editor deadline. " +
          "Use --browser-attachments auto or always for file-heavy context.",
        {
          stage: "submit-prompt",
          code: "prompt-too-large",
          promptLength: prompt.length,
          timeoutMs: deadlineMs,
        },
        error,
      );
    }
    throw error;
  }
  if (!fenceSetup.result?.value?.ok) {
    throw new Error("Failed to prepare large prompt insertion");
  }

  const invalidateFence = () => {
    void runtime
      .evaluate({
        expression: `(() => {
          const marker = window[${keyLiteral}];
          if (marker?.token === ${tokenLiteral}) {
            marker.invalidated = true;
            if (marker.timer) clearTimeout(marker.timer);
            delete window[${keyLiteral}];
          }
          return true;
        })()`,
        returnByValue: true,
      })
      .catch(() => undefined);
  };
  try {
    const evaluation = await withTimeout(
      runtime.evaluate({
        expression: `(() => {
          const prompt = ${JSON.stringify(prompt)};
          const selectors = ${selectorsLiteral};
          const marker = window[${keyLiteral}];
          const fenceIsValid = () =>
            Boolean(
              marker &&
                window[${keyLiteral}] === marker &&
                marker.token === ${tokenLiteral} &&
                !marker.invalidated &&
                performance.now() < marker.expiresAt &&
                marker.ownerDocument === document &&
                marker.href === (typeof location === 'object' && location.href ? location.href : ''),
            );
          const isVisible = (node) => {
            if (!node || typeof node.getBoundingClientRect !== 'function') return false;
            const rect = node.getBoundingClientRect();
            return rect.width > 0 && rect.height > 0;
          };
          const candidates = selectors
            .map((selector) => document.querySelector(selector))
            .filter((node) => Boolean(node));
          const editor = candidates.find((node) => isVisible(node)) || candidates[0] || null;
          if (
            !editor ||
            !fenceIsValid() ||
            marker.editor !== editor ||
            marker.ownerDocument !== (editor.ownerDocument || document)
          ) {
            return { ok: false, stale: true, length: 0 };
          }
          editor.focus?.();
          const doc = editor.ownerDocument || document;
          const selection = doc.getSelection?.();
          if (selection) {
            const range = doc.createRange();
            range.selectNodeContents(editor);
            range.collapse(false);
            selection.removeAllRanges();
            selection.addRange(range);
          }
          let inserted = false;
          try {
            inserted = doc.execCommand?.('insertText', false, prompt) === true;
          } catch {}
          if (!fenceIsValid() || marker.editor !== editor) {
            return { ok: false, stale: true, length: 0 };
          }
          if (!inserted) {
            if (editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement) {
              editor.value = prompt;
            } else {
              editor.textContent = prompt;
            }
            try {
              editor.dispatchEvent(new InputEvent('input', {
                bubbles: true,
                data: prompt,
                inputType: 'insertFromPaste',
              }));
            } catch {
              editor.dispatchEvent(new Event('input', { bubbles: true }));
            }
            editor.dispatchEvent(new Event('change', { bubbles: true }));
          }
          if (!fenceIsValid() || marker.editor !== editor) {
            return { ok: false, stale: true, length: 0 };
          }
          const value =
            editor instanceof HTMLTextAreaElement || editor instanceof HTMLInputElement
              ? editor.value
              : (editor.innerText ?? editor.textContent ?? '');
          return { ok: true, length: value.length };
        })()`,
        returnByValue: true,
        awaitPromise: true,
      }),
      deadlineMs,
      "large prompt insertion",
    );
    const value = evaluation.result?.value as PromptInsertionResult | undefined;
    if (value?.stale === true) {
      throw new Error("Large prompt insertion became stale before it committed");
    }
    if (value?.ok !== true || !Number.isFinite(value.length) || value.length === 0) {
      throw new Error("Failed to insert large prompt into the prompt editor");
    }
  } catch (error) {
    invalidateFence();
    if (
      error instanceof Error &&
      error.message === `large prompt insertion exceeded its ${deadlineMs}ms deadline.`
    ) {
      throw new BrowserAutomationError(
        "Large inline prompt did not finish inserting before the prompt-editor deadline. " +
          "Use --browser-attachments auto or always for file-heavy context.",
        {
          stage: "submit-prompt",
          code: "prompt-too-large",
          promptLength: prompt.length,
          timeoutMs: deadlineMs,
        },
        error,
      );
    }
    throw error;
  } finally {
    // Do not clear a newer attempt's marker if callers overlap.
    void runtime
      .evaluate({
        expression: `(() => {
          const marker = window[${keyLiteral}];
          if (marker?.token === ${tokenLiteral}) {
            if (marker.timer) clearTimeout(marker.timer);
            delete window[${keyLiteral}];
          }
          return true;
        })()`,
        returnByValue: true,
      })
      .catch(() => undefined);
  }
}

export interface AttachmentReadyExpectation {
  name: string;
  generatedBundle?: boolean;
}

type AttachmentReadyInput = string | AttachmentReadyExpectation;

export async function submitPrompt(
  deps: {
    runtime: ChromeClient["Runtime"];
    input: ChromeClient["Input"];
    page?: ChromeClient["Page"];
    /**
     * Bring the target to the front before trusted clicks (default). `false` skips this
     * explicit activation and relies on the caller having enabled focus emulation.
     */
    activateBeforeTrustedInput?: boolean;
    attachmentNames?: AttachmentReadyInput[];
    attachmentNavigationUrl?: string;
    baselineTurns?: number | null;
    inputTimeoutMs?: number | null;
    attachmentTimeoutMs?: number | null;
    onPromptSubmitted?: () => Promise<void> | void;
    webSearch?: boolean;
    onSubmissionAttempted?: () => Promise<void> | void;
  },
  prompt: string,
  logger: BrowserLogger,
): Promise<number | null> {
  const { runtime, input } = deps;
  const hasAttachments = Array.isArray(deps.attachmentNames) && deps.attachmentNames.length > 0;
  if (hasAttachments && !deps.attachmentNavigationUrl) {
    throw new BrowserAutomationError(
      "Oracle cannot safely submit attachments without the pre-upload ChatGPT page identity.",
      {
        stage: "submit-prompt",
        code: "attachment-navigation-identity-unavailable",
      },
    );
  }
  if (hasAttachments) {
    await assertComposerPlusStayedInPlace(runtime, deps.attachmentNavigationUrl!);
  }

  logger(`[browser] Filling prompt composer (${prompt.length.toLocaleString()} chars)`);
  await waitForDomReady(runtime, logger, deps.inputTimeoutMs ?? undefined);
  let observedLength: number;
  let observedSubmission: string | undefined;
  let submissionStateKnown = false;
  if (hasAttachments) {
    observedLength = await stageAttachmentPrompt(runtime, prompt, deps.attachmentNavigationUrl!);
    const staged = await readComposerSubmissionState(runtime);
    observedSubmission = staged.value;
    submissionStateKnown = staged.known;
  } else {
    const encodedPrompt = JSON.stringify(prompt);
    const focusResult = await runtime.evaluate({
      expression: `(() => {
      ${buildClickDispatcher()}
      const SELECTORS = ${JSON.stringify(INPUT_SELECTORS)};
      const isVisible = (node) => {
        if (!node || typeof node.getBoundingClientRect !== 'function') {
          return false;
        }
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const focusNode = (node) => {
        if (!node) {
          return false;
        }
        // Learned: React/ProseMirror require a real click + focus + selection for inserts to stick.
        dispatchClickSequence(node);
        if (typeof node.focus === 'function') {
          node.focus();
        }
        const doc = node.ownerDocument;
        const selection = doc?.getSelection?.();
        if (selection) {
          const range = doc.createRange();
          range.selectNodeContents(node);
          range.collapse(false);
          selection.removeAllRanges();
          selection.addRange(range);
        }
        return true;
      };

      const candidates = [];
      for (const selector of SELECTORS) {
        const node = document.querySelector(selector);
        if (node) {
          candidates.push(node);
        }
      }
      const preferred = candidates.find((node) => isVisible(node)) || candidates[0];
      if (preferred && focusNode(preferred)) {
        return { focused: true };
      }
      return { focused: false };
    })()`,
      returnByValue: true,
      awaitPromise: true,
    });
    if (!focusResult.result?.value?.focused) {
      await logDomFailure(runtime, logger, "focus-textarea");
      throw new Error("Failed to focus prompt textarea");
    }

    // ProseMirror can treat typed newlines as submission; paste without pressing Enter.
    let pastedMultiline = false;
    if (prompt.includes("\n")) {
      const pasteResult = await runtime.evaluate({
        expression: `(() => {
        const selectors = ${JSON.stringify(INPUT_SELECTORS)};
        const visible = (node) => { const r = node?.getBoundingClientRect?.(); return Boolean(r && r.width > 0 && r.height > 0); };
        const editor = selectors.map((s) => document.querySelector(s)).find((n) => n && visible(n));
        if (editor instanceof HTMLTextAreaElement) return { used: false };
        if (!editor?.isContentEditable) return { used: true, complete: false };
        const text = ${encodedPrompt};
        // ChatGPT converts a single large paste (seen above ~10k chars) into a "Pasted text"
        // file chip and leaves the editor empty, so paste in chunks well under that size.
        const CHUNK = 4000;
        const chips = () => document.querySelectorAll('form button[aria-label^="Remove Pasted text"]').length;
        const chipsBefore = chips();
        editor.focus();
        for (let i = 0; i < text.length;) {
          let end = Math.min(i + CHUNK, text.length);
          if (end < text.length && /[\\uD800-\\uDBFF]/.test(text[end - 1])) end--;
          if (text[end - 1] === '\\r' && text[end] === '\\n') end--;
          const data = new DataTransfer();
          const chunk = text.slice(i, end).replace(/\\r\\n?/g, '\\n');
          data.setData('text/plain', chunk);
          // Explicit hard breaks preserve blank lines that a plain-text paragraph parser can collapse.
          const paragraph = document.createElement('p');
          paragraph.style.whiteSpace = 'pre-wrap';
          paragraph.textContent = chunk;
          data.setData('text/html', paragraph.outerHTML.replace(/\\n/g, '<br>'));
          editor.dispatchEvent(new ClipboardEvent('paste', { clipboardData: data, bubbles: true, cancelable: true }));
          i = end;
        }
        // innerText adds layout spacing between paragraphs. Read actual hard breaks and block
        // boundaries instead, ignoring only ProseMirror's decorative trailing break.
        const readText = node => {
          if (node.nodeType === 3) return node.nodeValue || '';
          if (node.nodeName === 'BR') return node.classList.contains('ProseMirror-trailingBreak') ? '' : '\\n';
          const children = Array.from(node.childNodes || []);
          return children.map((child, index) => {
            const previous = children[index - 1];
            const block = value => /^(P|DIV|PRE|LI)$/.test(value?.nodeName || '');
            return (index > 0 && (block(child) || block(previous)) ? '\\n' : '') + readText(child);
          }).join('');
        };
        const normalize = value => value.replace(/\\r\\n?/g, '\\n');
        const landed = normalize(readText(editor));
        const expected = normalize(text);
        const convertedToFile = chips() > chipsBefore;
        return { used: true, length: landed.length, expected: expected.length, complete: landed === expected, convertedToFile };
      })()`,
        returnByValue: true,
      });
      const pasted = pasteResult.result?.value as
        | {
            used?: boolean;
            length?: number;
            expected?: number;
            complete?: boolean;
            convertedToFile?: boolean;
          }
        | undefined;
      if (pasted?.used !== false) {
        const complete = pasted?.complete === true && !pasted.convertedToFile;
        if (!complete) {
          // Never fall back to typing here: a typed newline submits the first line only.
          throw new BrowserAutomationError(
            `ChatGPT did not accept the pasted prompt intact (${pasted?.length ?? 0}/${pasted?.expected ?? 0} chars${pasted?.convertedToFile ? ", converted to a file" : ""}); nothing was sent.`,
            { stage: "submit-prompt", code: "prompt-paste-incomplete" },
          );
        }
      }
      pastedMultiline = Boolean(pasted?.used && (pasted.length ?? 0) > 0);
      logger(
        `Prompt delivery: ${pastedMultiline ? "paste (multi-line, contenteditable)" : "typed"}`,
      );
    }
    if (!pastedMultiline) {
      await insertPromptText(runtime, input, prompt, deps.inputTimeoutMs ?? undefined);
    }

    // Some pages (notably ChatGPT when subscriptions/widgets load) need a brief settle
    // before the send button becomes enabled; give it a short breather to avoid races.
    await delay(500);

    const primarySelectorLiteral = JSON.stringify(PROMPT_PRIMARY_SELECTOR);
    const fallbackSelectorLiteral = JSON.stringify(PROMPT_FALLBACK_SELECTOR);
    const verification = await runtime.evaluate({
      expression: `(() => {
      const editor = document.querySelector(${primarySelectorLiteral});
      const fallback = document.querySelector(${fallbackSelectorLiteral});
      const inputSelectors = ${JSON.stringify(INPUT_SELECTORS)};
      const readValue = (node) => {
        if (!node) return '';
        if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) {
          return node.value ?? '';
        }
        return node.innerText ?? node.textContent ?? '';
      };
      ${READ_SUBMISSION_STATE_SOURCE}
      const isVisible = (node) => {
        if (!node || typeof node.getBoundingClientRect !== 'function') return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const candidates = inputSelectors
        .map((selector) => document.querySelector(selector))
        .filter((node) => Boolean(node));
      const active = candidates.find((node) => isVisible(node)) || candidates[0] || null;
      const submission = readSubmissionState(active);
      return {
        editorText: editor?.innerText ?? '',
        fallbackValue: fallback?.value ?? '',
        activeValue: active ? readValue(active) : '',
        submissionValue: submission.value,
        submissionStateKnown: submission.known,
      };
    })()`,
      returnByValue: true,
    });

    const editorTextRaw = verification.result?.value?.editorText ?? "";
    const fallbackValueRaw = verification.result?.value?.fallbackValue ?? "";
    const activeValueRaw = verification.result?.value?.activeValue ?? "";
    const editorTextTrimmed = editorTextRaw?.trim?.() ?? "";
    const fallbackValueTrimmed = fallbackValueRaw?.trim?.() ?? "";
    const activeValueTrimmed = activeValueRaw?.trim?.() ?? "";
    if (!editorTextTrimmed && !fallbackValueTrimmed && !activeValueTrimmed) {
      // A direct DOM write is only a recovery attempt. Framework-controlled
      // editors must still prove their own state below before we submit.
      await runtime.evaluate({
        expression: `(() => {
        const fallback = document.querySelector(${fallbackSelectorLiteral});
        if (fallback) {
          fallback.value = ${encodedPrompt};
          fallback.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${encodedPrompt}, inputType: 'insertFromPaste' }));
          fallback.dispatchEvent(new Event('change', { bubbles: true }));
        }
        const editor = document.querySelector(${primarySelectorLiteral});
        if (editor) {
          editor.textContent = ${encodedPrompt};
          editor.dispatchEvent(new InputEvent('input', { bubbles: true, data: ${encodedPrompt}, inputType: 'insertFromPaste' }));
        }
      })()`,
      });
    }

    const postVerification = await runtime.evaluate({
      expression: `(() => {
      const editor = document.querySelector(${primarySelectorLiteral});
      const fallback = document.querySelector(${fallbackSelectorLiteral});
      const inputSelectors = ${JSON.stringify(INPUT_SELECTORS)};
      const readValue = (node) => {
        if (!node) return '';
        if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) {
          return node.value ?? '';
        }
        return node.innerText ?? node.textContent ?? '';
      };
      ${READ_SUBMISSION_STATE_SOURCE}
      const isVisible = (node) => {
        if (!node || typeof node.getBoundingClientRect !== 'function') return false;
        const rect = node.getBoundingClientRect();
        return rect.width > 0 && rect.height > 0;
      };
      const candidates = inputSelectors
        .map((selector) => document.querySelector(selector))
        .filter((node) => Boolean(node));
      const active = candidates.find((node) => isVisible(node)) || candidates[0] || null;
      const submission = readSubmissionState(active);
      return {
        editorText: editor?.innerText ?? '',
        fallbackValue: fallback?.value ?? '',
        activeValue: active ? readValue(active) : '',
        submissionValue: submission.value,
        submissionStateKnown: submission.known,
      };
    })()`,
      returnByValue: true,
    });
    const observedEditor = postVerification.result?.value?.editorText ?? "";
    const observedFallback = postVerification.result?.value?.fallbackValue ?? "";
    const observedActive = postVerification.result?.value?.activeValue ?? "";
    observedSubmission = postVerification.result?.value?.submissionValue;
    submissionStateKnown = postVerification.result?.value?.submissionStateKnown === true;
    observedLength = Math.max(
      observedEditor.length,
      observedFallback.length,
      observedActive.length,
      typeof observedSubmission === "string" ? observedSubmission.length : 0,
    );
  }
  const promptLength = prompt.length;
  // Learned the hard way, measured live rather than assumed: the composer applies Markdown
  // input rules, so syntax is consumed into node types and marks and can never appear in a
  // plain-text readback. '## H' arrives as 'H' in a heading block, '- x' as 'x' in a list,
  // '**b**' as 'b' carrying a strong mark, backticks as a code mark. Pasting does not dodge
  // it: a real text/plain ClipboardEvent is parsed the same way. Literal equality is
  // therefore unachievable by construction for any Markdown-bearing prompt.
  //
  // So compare a projection that survives those rules. Block markers are consumed by a small
  // enumerable set of rules and must be stripped from the expected side; everything else is
  // reduced to letters and digits, which is immune to whichever inline rule ChatGPT adds
  // next. That still catches truncation, duplication, reordering, and a wrong prompt, which
  // is the whole purpose of this gate. Semantics still reach the model — only syntax is lost.
  const projectForComparison = (value: string): string =>
    value
      .replace(/\r\n/g, "\n")
      .split("\n")
      .map((line) =>
        line
          .replace(/^\s*```.*$/, "")
          .replace(/^\s*#{1,6}\s+/, "")
          .replace(/^\s*>\s?/, "")
          .replace(/^\s*(?:[-*+]|\d+[.)])\s+/, "")
          .replace(/^\s*(?:[-*_]\s*){3,}$/, ""),
      )
      .join("\n")
      .replace(/[^\p{L}\p{N}]+/gu, "")
      .toLowerCase();
  if (!submissionStateKnown) {
    await logDomFailure(runtime, logger, "prompt-state-unknown");
    throw new BrowserAutomationError(
      "Prompt editor exposes no framework state to prove what will be submitted.",
      {
        stage: "submit-prompt",
        code: "prompt-state-unknown",
        promptLength,
        observedLength,
        submissionStateKnown,
      },
    );
  }
  const expectedProjection = projectForComparison(prompt);
  const observedProjection = projectForComparison(observedSubmission ?? "");
  if (expectedProjection !== observedProjection) {
    await logDomFailure(runtime, logger, "prompt-state-mismatch");
    // Emit a bounded window around the first divergence. Without it every mismatch costs a
    // live round trip to find out what actually differed.
    let divergenceIndex = 0;
    while (
      divergenceIndex < expectedProjection.length &&
      divergenceIndex < observedProjection.length &&
      expectedProjection[divergenceIndex] === observedProjection[divergenceIndex]
    ) {
      divergenceIndex += 1;
    }
    const windowStart = Math.max(0, divergenceIndex - 60);
    throw new BrowserAutomationError(
      "Prompt editor holds different text than the prompt we inserted.",
      {
        stage: "submit-prompt",
        code: "prompt-state-mismatch",
        promptLength,
        observedLength,
        submissionStateKnown,
        divergenceIndex,
        expectedProjectionLength: expectedProjection.length,
        observedProjectionLength: observedProjection.length,
        expectedExcerpt: expectedProjection.slice(windowStart, divergenceIndex + 60),
        observedExcerpt: observedProjection.slice(windowStart, divergenceIndex + 60),
      },
    );
  }
  if (promptLength >= 50_000 && observedLength > 0 && observedLength < promptLength - 2_000) {
    // Learned: very large prompts can truncate silently; fail fast so we can fall back to file uploads.
    await logDomFailure(runtime, logger, "prompt-too-large");
    throw new BrowserAutomationError(
      "Prompt appears truncated in the composer (likely too large).",
      {
        stage: "submit-prompt",
        code: "prompt-too-large",
        promptLength,
        observedLength,
      },
    );
  }

  if (deps.webSearch) await activateWebSearch(runtime, input, prompt, logger);
  await warnIfChatListRateLimited(runtime, logger);

  // Install before the click: a short answer can complete while commit verification runs.
  await runtime
    .evaluate({
      expression: buildInstallCompletionAnnouncementExpression(deps.baselineTurns),
      returnByValue: true,
    })
    .catch(() => undefined);

  const markSubmissionAttempt = async () => {
    try {
      await Promise.resolve(deps.onSubmissionAttempted?.());
    } catch (error) {
      throw new BrowserAutomationError("Submission attempt state could not be persisted.", {
        stage: "submit-prompt",
        code: "delivery-uncertain",
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  };
  const clicked = await attemptSendButton(
    runtime,
    input,
    logger,
    deps?.attachmentNames,
    deps?.attachmentTimeoutMs,
    deps?.activateBeforeTrustedInput === false ? undefined : deps?.page,
    deps?.attachmentNavigationUrl,
    markSubmissionAttempt,
  );
  if (!clicked) {
    logger("[browser] Dispatching prompt submit via Enter key");
    try {
      await markSubmissionAttempt();
      await dispatchEnterKey(input);
    } catch (error) {
      if (error instanceof BrowserAutomationError && error.details?.code === "delivery-uncertain") {
        throw error;
      }
      throw new BrowserAutomationError("Prompt submission delivery is uncertain.", {
        stage: "submit-prompt",
        code: "delivery-uncertain",
        cause: error instanceof Error ? error.message : String(error),
      });
    }
    logger("Submitted prompt via Enter key");
  } else {
    logger("Activated send button");
  }
  await deps.onPromptSubmitted?.();

  const commitTimeoutMs = Math.max(60_000, deps.inputTimeoutMs ?? 0);
  // Learned: the send button can succeed but the turn doesn't appear immediately; verify commit via turns/stop button.
  return await verifyPromptCommitted(
    runtime,
    prompt,
    commitTimeoutMs,
    logger,
    deps.baselineTurns ?? undefined,
  );
}

async function dispatchEnterKey(Input: ChromeClient["Input"]): Promise<void> {
  await Input.dispatchKeyEvent({
    type: "keyDown",
    ...ENTER_KEY_EVENT,
    text: ENTER_KEY_TEXT,
    unmodifiedText: ENTER_KEY_TEXT,
  });
  await Input.dispatchKeyEvent({
    type: "keyUp",
    ...ENTER_KEY_EVENT,
  });
}

export async function clearPromptComposer(Runtime: ChromeClient["Runtime"], logger: BrowserLogger) {
  const primarySelectorLiteral = JSON.stringify(PROMPT_PRIMARY_SELECTOR);
  const fallbackSelectorLiteral = JSON.stringify(PROMPT_FALLBACK_SELECTOR);
  const inputSelectorsLiteral = JSON.stringify(INPUT_SELECTORS);
  const result = await Runtime.evaluate({
    expression: `(() => {
      const SELECTORS = ${inputSelectorsLiteral};
      const fallback = document.querySelector(${fallbackSelectorLiteral});
      const editor = document.querySelector(${primarySelectorLiteral});
      const readValue = (node) => {
        if (!node) return '';
        if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) return node.value ?? '';
        return node.innerText ?? node.textContent ?? '';
      };
      const dispatchClearEvents = (node) => {
        try {
          node.dispatchEvent(new InputEvent('beforeinput', { bubbles: true, cancelable: true, data: null, inputType: 'deleteContentBackward' }));
        } catch {}
        try {
          node.dispatchEvent(new InputEvent('input', { bubbles: true, data: '', inputType: 'deleteByCut' }));
        } catch {
          node.dispatchEvent(new Event('input', { bubbles: true }));
        }
        node.dispatchEvent(new Event('change', { bubbles: true }));
      };
      const clearEditable = (node) => {
        if (!node) return false;
        try {
          node.focus?.();
        } catch {}
        if (node instanceof HTMLTextAreaElement || node instanceof HTMLInputElement) {
          node.value = '';
          dispatchClearEvents(node);
          return true;
        }
        if (node.isContentEditable || node.getAttribute('contenteditable') === 'true') {
          try {
            const selection = node.ownerDocument?.getSelection?.();
            const range = node.ownerDocument?.createRange?.();
            if (selection && range) {
              range.selectNodeContents(node);
              selection.removeAllRanges();
              selection.addRange(range);
              node.ownerDocument?.execCommand?.('delete', false);
            }
          } catch {}
          node.textContent = '';
          dispatchClearEvents(node);
          return true;
        }
        return false;
      };
      let cleared = false;
      const nodes = SELECTORS
        .map((selector) => document.querySelector(selector))
        .filter((node) => Boolean(node));
      for (const node of Array.from(new Set([fallback, editor, ...nodes])).filter(Boolean)) {
        cleared = clearEditable(node) || cleared;
      }
      const remaining = Array.from(new Set([fallback, editor, ...nodes]))
        .filter(Boolean)
        .map((node) => readValue(node).trim())
        .filter(Boolean);
      return { cleared, remaining };
    })()`,
    returnByValue: true,
  });
  const value = result.result?.value as { cleared?: boolean; remaining?: string[] } | undefined;
  if (!value?.cleared || (value.remaining?.length ?? 0) > 0) {
    await logDomFailure(Runtime, logger, "clear-composer");
    throw new Error("Failed to clear prompt composer");
  }
  await delay(250);
}

async function waitForDomReady(
  Runtime: ChromeClient["Runtime"],
  logger?: BrowserLogger,
  timeoutMs = 10_000,
) {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  while (Date.now() < deadline) {
    const { result } = await Runtime.evaluate({
      expression: `(() => {
        const ready = document.readyState === 'complete';
        const composer = document.querySelector('[data-testid*="composer"]') || document.querySelector('form');
        const fileInput = document.querySelector('input[type="file"]');
        return { ready, composer: Boolean(composer), fileInput: Boolean(fileInput) };
      })()`,
      returnByValue: true,
    });
    const value = result?.value as
      | { ready?: boolean; composer?: boolean; fileInput?: boolean }
      | undefined;
    if (value?.ready && value.composer) {
      return;
    }
    await delay(150);
  }
  logger?.(`[browser] Composer readiness timed out after ${timeoutMs}ms; continuing cautiously.`);
}

export function buildChatListRateLimitExpressionForTest(): string {
  return `(() => {
    // A resumed conversation may still be usable while the unrelated sidebar list is limited.
    if (/\\/c\\/[^/]+/.test(location.pathname || '')) return false;
    const chatListUnavailable = Array.from(document.querySelectorAll('[role="status"]')).some((node) =>
      /loading chats|unable to load history|チャット.*読み込|履歴.*読み込/i.test((node.textContent || '').trim())
    );
    if (!chatListUnavailable) return false;
    if (typeof performance === 'undefined' || typeof performance.getEntriesByType !== 'function') return false;
    return performance.getEntriesByType('resource')
      .filter((entry) => {
        try { return new URL(entry.name, location.href).pathname === '/backend-api/conversations'; }
        catch { return false; }
      })
      .slice(-5)
      .some((entry) => entry.responseStatus === 429);
  })()`;
}

export async function warnIfChatListRateLimited(
  Runtime: ChromeClient["Runtime"],
  logger: BrowserLogger,
): Promise<void> {
  const response = await Runtime.evaluate({
    expression: buildChatListRateLimitExpressionForTest(),
    returnByValue: true,
  }).catch(() => null);
  if (response?.result?.value === true) {
    logger(
      "[browser] ChatGPT is rate-limiting its conversation list (HTTP 429); attempting the composer send anyway.",
    );
  }
}

function buildAttachmentReadyExpression(
  attachmentNames: AttachmentReadyInput[],
  detail = false,
): string {
  const attachmentExpectations = attachmentNames.map((attachment) => {
    const name = typeof attachment === "string" ? attachment : attachment.name;
    const normalized = name.toLowerCase().replace(/\s+/g, " ").trim();
    const generatedBundle = typeof attachment === "object" && attachment.generatedBundle === true;
    return {
      name: normalized,
      stem: normalized.replace(/\.[a-z0-9]{1,10}$/i, ""),
      namePattern: buildAttachmentNamePattern(normalized, generatedBundle)?.source ?? "",
      generatedBundle,
    };
  });
  const namesLiteral = JSON.stringify(attachmentExpectations);
  return `(() => {
    const expected = ${namesLiteral};
    const normalize = (value) => String(value || '').toLowerCase().replace(/\\s+/g, ' ').trim();

    const matchesExpected = (value, item) => {
      const text = normalize(value);
      if (!text) return false;
      const namePattern = item.namePattern ? new RegExp(item.namePattern, 'iu') : null;
      if (
        namePattern &&
        String(value || '').split('\\n').some((candidate) => namePattern.test(normalize(candidate)))
      ) {
        return true;
      }
      if (text.includes('…') || text.includes('...')) {
        const marker = text.includes('…') ? '…' : '...';
        const [prefixRaw, suffixRaw] = text.split(marker);
        const prefix = normalize(prefixRaw);
        const suffix = normalize(suffixRaw);
        const prefixParts = prefix.split(' ').filter(Boolean);
        const suffixParts = suffix.split(' ').filter(Boolean);
        const prefixCandidates = prefixParts.map((_, index) => prefixParts.slice(index).join(' '));
        const suffixCandidates = suffixParts.map((_, index) =>
          suffixParts.slice(0, suffixParts.length - index).join(' '),
        );
        if (prefixCandidates.length === 0 || suffixCandidates.length === 0) return false;
        const targets = [item.name, item.stem && item.stem.length >= 4 ? item.stem : ''].filter(Boolean);
        return targets.some((target) => {
          return prefixCandidates.some((prefixPart) =>
            suffixCandidates.some((suffixPart) => {
              const strongEnough =
                suffixPart.length >= 2 &&
                (prefixPart.length >= 3 || (prefixPart.length >= 2 && suffixPart.length >= 4));
              return strongEnough && target.startsWith(prefixPart) && target.endsWith(suffixPart);
            }),
          );
        });
      }
      return false;
    };
    // Restrict to attachment affordances; never scan generic div/span nodes (prompt text can contain the file name).
    const chipContainerSelectors = [
      // Current ChatGPT file tiles expose the filename through a role-group aria label.
      '[role="group"][aria-label]',
      '[data-testid*="chip"]',
      '[data-testid*="attachment"]',
      '[data-testid*="upload"]',
      '[data-testid*="file"]',
    ];
    const chipMarkerSelectors = [
      '[aria-label*="Remove file"]',
      'button[aria-label*="Remove file"]',
      '[aria-label*="remove file"]',
      'button[aria-label*="remove file"]',
      '[aria-label*="Remove attachment"]',
      'button[aria-label*="Remove attachment"]',
      '[aria-label*="remove attachment"]',
      'button[aria-label*="remove attachment"]',
      // ChatGPT also renders uploaded tiles as a bare "Remove <filename>" button.
      'button[aria-label^="Remove "]',
    ];
    // Collect markers as well as containers, then collapse nested markers onto their tile.
    const attachmentSelectors = [...chipContainerSelectors, ...chipMarkerSelectors];
    const composer = ${buildActiveComposerRootExpression()};
    if (!composer) return false;
    // Walk node + ancestors (up to grandparent) + descendants to gather every textual hint.
    // ChatGPT's current chip DOM nests the filename inside truncated child spans, so checking
    // only the node's own textContent/aria/title misses the match.
    const collectOwnLabelHaystack = (node) => {
      if (!node) return '';
      const pieces = [];
      const pushAttrs = (el) => {
        if (!el || typeof el.getAttribute !== 'function') return;
        for (const attr of ['aria-label', 'title', 'data-testid', 'data-tooltip', 'data-tooltip-content']) {
          const v = el.getAttribute(attr);
          if (v) pieces.push(v);
        }
      };
      const pushText = (el) => {
        if (!el) return;
        const text = (el.innerText ?? el.textContent ?? '').trim();
        if (text) pieces.push(text);
      };
      pushAttrs(node);
      pushText(node);
      return pieces.join('\\n').toLowerCase();
    };
    const collectLabelHaystack = (node) => {
      if (!node) return '';
      const pieces = [collectOwnLabelHaystack(node)];
      const push = (el) => {
        if (!el || el === composer || el.querySelector?.('textarea,[contenteditable="true"]')) return;
        const text = collectOwnLabelHaystack(el);
        if (text) pieces.push(text);
      };
      const parent = node.parentElement;
      push(parent);
      const grandparent = parent?.parentElement;
      push(grandparent);
      return pieces.join('\\n').toLowerCase();
    };
    const attachmentRoots = Array.from(new Set([composer])).filter(Boolean);
    const collectChipNodes = () => {
      const seen = new Set();
      const collected = [];
      const chipContainerSelectorList = chipContainerSelectors.join(',');
      for (const root of attachmentRoots) {
        for (const node of Array.from(root.querySelectorAll(attachmentSelectors.join(',')))) {
          if (!(node instanceof HTMLElement)) continue;
          // Skip elements clearly inside the editable input (composer textarea may contain
          // filename text in the user's prompt — avoid mistaking that for a chip).
          if (node.closest('textarea,[contenteditable="true"]')) continue;
          // Canonicalize to the enclosing tile container only — marker-only selectors (e.g. a
          // bare Remove button) never self-match here, so a marker nested in a tile always
          // collapses onto that one tile instead of adding a second, phantom candidate for it.
          const canonical = node.closest(chipContainerSelectorList) ?? node;
          if (seen.has(canonical)) continue;
          seen.add(canonical);
          collected.push(canonical);
        }
      }
      return collected;
    };
    const chipNodes = collectChipNodes();
    const chipLabels = chipNodes.map((node) => {
      // Bare filename labels stand alone; generic controls need the adjacent chip's text.
      const removeLabel = node.tagName?.toLowerCase() === 'button'
        ? node.getAttribute('aria-label') || ''
        : '';
      return /^remove /i.test(removeLabel) && !/^remove (?:attachment|file|image|photo)$/i.test(removeLabel)
        ? removeLabel.toLowerCase()
        : collectLabelHaystack(node);
    });
    const uploadEvidence = ${buildAttachmentEvidenceExpression(attachmentExpectations.map((item) => item.name))};
    const chipsReady = (() => {
      const used = new Set();
      return expected.every((item, expectedIndex) => {
        if (uploadEvidence[expectedIndex]) return true;
        const index = chipLabels.findIndex((label, candidateIndex) =>
          !used.has(candidateIndex) && matchesExpected(label, item),
        );
        if (index === -1) return false;
        used.add(index);
        return true;
      });
    })();
    // File inputs are diagnostic only. They are not upload acknowledgement: the
    // File objects there are the ones this process injected, so reading them back
    // proves nothing about what ChatGPT accepted. Chip labels and the per-file
    // upload receipts in uploadEvidence are the only acknowledgement, and counts
    // or a generic Remove control never identify one distinct composer artifact
    // per expected attachment.
    const inputsReady = false;
    // Diagnostics only, and only when asked: the hot path polls this expression
    // every 150ms, so it must not pay for evidence nobody reads.
    const inputNames = ${detail}
      ? attachmentRoots.flatMap((root) =>
          Array.from(root.querySelectorAll('input[type="file"]')).flatMap((el) =>
            Array.from((el instanceof HTMLInputElement ? el.files : []) || []).map((f) => f?.name),
          ),
        )
      : [];
    const ready = chipsReady && !${buildAttachmentProgressExpression("composer")};
    return ${detail}
      ? { ready, chipsReady, inputsReady, expected, chipLabels, inputNames }
      : ready;

  })()`;
}

export function buildAttachmentReadyExpressionForTest(attachmentNames: AttachmentReadyInput[]) {
  return buildAttachmentReadyExpression(attachmentNames);
}

async function attemptSendButton(
  Runtime: ChromeClient["Runtime"],
  Input: ChromeClient["Input"],
  logger?: BrowserLogger,
  attachmentNames?: AttachmentReadyInput[],
  attachmentTimeoutMs?: number | null,
  Page?: ChromeClient["Page"],
  attachmentNavigationUrl?: string,
  onSubmissionAttempted?: () => Promise<void>,
): Promise<boolean> {
  const needAttachment = Array.isArray(attachmentNames) && attachmentNames.length > 0;
  if (needAttachment && !attachmentNavigationUrl) {
    throw new BrowserAutomationError(
      "Oracle cannot safely submit attachments without the pre-upload ChatGPT page identity.",
      {
        stage: "submit-prompt",
        code: "attachment-navigation-identity-unavailable",
      },
    );
  }
  const startedAt = Date.now();
  let lastHeartbeatAt = startedAt;
  logger?.("[browser] Waiting to dispatch prompt submit");
  const script = `(() => {
    ${buildClickDispatcher()}
    const selectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const isVisible = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      const rect = node.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return false;
      const style = window.getComputedStyle(node);
      return style.display !== 'none' && style.visibility !== 'hidden';
    };
    const isEnabled = (node) => {
      const ariaDisabled = node.getAttribute('aria-disabled');
      const dataDisabled = node.getAttribute('data-disabled');
      const style = window.getComputedStyle(node);
      return !(
        node.hasAttribute('disabled') ||
        ariaDisabled === 'true' ||
        dataDisabled === 'true' ||
        style.pointerEvents === 'none' ||
        style.display === 'none'
      );
    };
    const candidates = [];
    for (const selector of selectors) {
      candidates.push(...Array.from(document.querySelectorAll(selector)));
    }
    const button = candidates.find((node) => isVisible(node) && isEnabled(node)) || null;
    if (!button) return { status: 'missing' };
    const rect = button.getBoundingClientRect();
    if (rect.width > 0 && rect.height > 0) {
      const x = rect.left + rect.width / 2;
      const y = rect.top + rect.height / 2;
      // Scrolling an already-visible composer can trigger ChatGPT's layout snap.
      // If scrolling is necessary, discard these coordinates and measure later.
      if (x < 0 || y < 0 || x >= window.innerWidth || y >= window.innerHeight) {
        button.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
        return { status: 'settling' };
      }
      const hit = document.elementFromPoint(x, y);
      if (!hit || !button.contains(hit)) return { status: 'settling' };
      return { status: 'point', x, y };
    }
    // Last-resort fallback for unusual DOMs where the button is visible but has no
    // useful rect. This probe NEVER clicks: the submission-attempt latch must be
    // persisted before any click, so the click is issued from the caller instead.
    return { status: 'dom-click' };
  })()`;

  // Give attachment-bearing submissions more headroom. ChatGPT's chip render can
  // settle slowly for multi-file uploads, but plain text sends should keep the
  // shorter historical deadline.
  const timeoutMs = sendButtonTimeoutMs(attachmentNames, attachmentTimeoutMs);
  const deadline = Date.now() + timeoutMs;
  let previousPoint: { x: number; y: number } | undefined;
  let activated = false;
  let foundButton = false;
  let attachmentMenuChecked = !needAttachment;
  while (Date.now() < deadline) {
    const now = Date.now();
    if (now - lastHeartbeatAt >= 15_000) {
      logger?.(
        `[browser] Waiting to dispatch prompt submit - ${Math.floor((now - startedAt) / 1000)}s elapsed; attachments=${needAttachment ? (attachmentNames?.length ?? 0) : 0}`,
      );
      lastHeartbeatAt = now;
    }
    if (needAttachment) {
      const ready = await Runtime.evaluate({
        expression: buildAttachmentReadyExpression(attachmentNames),
        returnByValue: true,
      });
      if (!ready?.result?.value) {
        await delay(150);
        continue;
      }
    }
    if (!attachmentMenuChecked) {
      await activatePageForTrustedInput(Page, logger);
      activated = true;
      await dismissOpenComposerPlusMenu(Runtime, Input, logger);
      attachmentMenuChecked = true;
      previousPoint = undefined;
      await delay(150);
      continue;
    }
    if (needAttachment) {
      if (
        await activateExactAttachmentSendButton(
          Runtime,
          Input,
          logger,
          attachmentNavigationUrl,
          attachmentNames,
          onSubmissionAttempted,
        )
      ) {
        return true;
      }
      previousPoint = undefined;
      await delay(100);
      continue;
    }
    // Activating the target can trigger a final compositor/layout pass. Do it before
    // measuring the button so the trusted click never uses stale coordinates.
    if (!activated) {
      await activatePageForTrustedInput(Page, logger);
      activated = true;
    }
    const { result } = await Runtime.evaluate({ expression: script, returnByValue: true });
    const value = result.value as
      | {
          status?: "dom-click" | "missing" | "point" | "settling";
          x?: number;
          y?: number;
        }
      | string
      | undefined;
    const status = typeof value === "string" ? value : value?.status;
    if (status === "point" || status === "settling") foundButton = true;
    if (
      status === "point" &&
      typeof value === "object" &&
      typeof value.x === "number" &&
      typeof value.y === "number"
    ) {
      // A measured point is only trusted once it repeats within a pixel. Attachment
      // previews and a large staged prompt both resize the composer, and a trusted
      // click at stale coordinates misses the button while leaving the prompt in
      // place - a send that silently never happens.
      if (
        !previousPoint ||
        Math.abs(previousPoint.x - value.x) > 1 ||
        Math.abs(previousPoint.y - value.y) > 1
      ) {
        previousPoint = { x: value.x, y: value.y };
        await delay(150);
        continue;
      }
      logger?.("[browser] Dispatching prompt submit via send button");
      try {
        await onSubmissionAttempted?.();
        await clickTrustedPoint(Runtime, Input, value.x, value.y);
      } catch (error) {
        throw new BrowserAutomationError("Prompt submission delivery is uncertain.", {
          stage: "submit-prompt",
          code: "delivery-uncertain",
          cause: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    }
    if (status === "dom-click") {
      logger?.("[browser] Dispatching prompt submit via send button");
      try {
        await onSubmissionAttempted?.();
        await Runtime.evaluate({
          expression: `(() => {
            const selectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
            for (const selector of selectors) {
              const el = document.querySelector(selector);
              if (el instanceof HTMLElement) {
                el.click();
                return true;
              }
            }
            return false;
          })()`,
          returnByValue: true,
        });
      } catch (error) {
        throw new BrowserAutomationError("Prompt submission delivery is uncertain.", {
          stage: "submit-prompt",
          code: "delivery-uncertain",
          cause: error instanceof Error ? error.message : String(error),
        });
      }
      return true;
    }
    if (status === "missing") {
      break;
    }
    previousPoint = undefined;
    await delay(100);
  }
  if (Array.isArray(attachmentNames) && attachmentNames.length > 0) {
    let readyDetail: unknown = null;
    try {
      const probe = await Runtime.evaluate({
        expression: buildAttachmentReadyExpression(attachmentNames, true),
        returnByValue: true,
      });
      readyDetail = probe?.result?.value ?? null;
    } catch {
      // Diagnostics must never mask the failure they describe.
    }
    throw new BrowserAutomationError(
      `Attachments never reached the exact ready send button after ${Math.ceil(
        timeoutMs / 1000,
      )}s; tune --browser-attachment-timeout. State at give-up: attachment-ready=${JSON.stringify(
        readyDetail,
      )}`,
      {
        stage: "submit-prompt",
        code: "attachment-send-not-ready",
        attachmentNames,
        timeoutMs,
      },
    );
  }
  if (foundButton) {
    throw new BrowserAutomationError("Send button did not settle before input timeout.", {
      stage: "submit-prompt",
      code: "send-button-unstable",
    });
  }
  return false;
}

async function activateExactAttachmentSendButton(
  Runtime: ChromeClient["Runtime"],
  Input: ChromeClient["Input"],
  logger?: BrowserLogger,
  attachmentNavigationUrl?: string,
  attachmentNames: AttachmentReadyInput[] = [],
  onSubmissionAttempted?: () => Promise<void>,
): Promise<boolean> {
  const exactSendSelectors = [
    'button[data-testid="send-button"]',
    'form button[type="submit"][aria-label="Send"]',
    'form button[type="submit"][aria-label="送信"]',
  ];
  const findButton = `() => {
    const root = ${buildActiveComposerRootExpression()};
    return root ? ${JSON.stringify(exactSendSelectors)}.map(selector => root.querySelector(selector)).find(Boolean) : null;
  }`;
  const probe = await Runtime.evaluate({
    expression: `(() => {
      const findButton = ${findButton};
      const button = findButton();
      if (!(button instanceof HTMLElement)) return { status: 'absent' };
      const rect = button.getBoundingClientRect();
      const style = window.getComputedStyle(button);
      const enabled = !button.hasAttribute('disabled') &&
        button.getAttribute('aria-disabled') !== 'true' &&
        button.getAttribute('data-disabled') !== 'true' &&
        style.pointerEvents !== 'none' &&
        style.display !== 'none' &&
        style.visibility !== 'hidden';
      if (rect.width <= 0 || rect.height <= 0 || !enabled) return { status: 'unavailable' };
      button.focus({ preventScroll: true });
      return { status: document.activeElement === button ? 'focused' : 'unavailable' };
    })()`,
    returnByValue: true,
  });
  const status = (probe?.result?.value as { status?: string } | undefined)?.status;
  if (status !== "focused") {
    return false;
  }
  if (!Input || typeof Input.dispatchKeyEvent !== "function") {
    throw new BrowserAutomationError(
      "ChatGPT's attachment send button is ready but Oracle cannot activate it safely.",
      {
        stage: "submit-prompt",
        code: "attachment-send-keyboard-unavailable",
      },
    );
  }
  const expectedIdentity = composerNavigationIdentityFromUrl(attachmentNavigationUrl ?? "");
  if (!expectedIdentity || !attachmentNavigationUrl) {
    throw new BrowserAutomationError("Attachment page identity is unavailable before dispatch.", {
      stage: "submit-prompt",
      code: "attachment-navigation-identity-unavailable",
    });
  }
  const guardId = randomUUID();
  // Recheck at event delivery too: a SPA can navigate after the CDP probe returns.
  let delivery: { sawKeyDown?: boolean; blocked?: unknown } | undefined;
  try {
    const boundary = await Runtime.evaluate({
      expression: `(() => {
        const selectors = ${JSON.stringify(exactSendSelectors)};
        const findButton = ${findButton};
        const button = findButton();
        const check = () => {
          const navigation = ${buildComposerNavigationValidationExpression(attachmentNavigationUrl)};
          const rect = button?.getBoundingClientRect();
          const style = button ? window.getComputedStyle(button) : null;
          return {
            ...navigation,
            focused: button instanceof HTMLElement && document.activeElement === button &&
              findButton() === button &&
              !button.hasAttribute('disabled') && button.getAttribute('aria-disabled') !== 'true' &&
              button.getAttribute('data-disabled') !== 'true' && rect.width > 0 && rect.height > 0 &&
              style.display !== 'none' && style.visibility !== 'hidden' && style.pointerEvents !== 'none',
            attachmentsReady: ${buildAttachmentReadyExpression(attachmentNames)},
          };
        };
        const safeCheck = () => {
          try { return check(); } catch { return { currentUrl: location.href, contextMatches: false, focused: false, attachmentsReady: false }; }
        };
        const snapshot = safeCheck();
        if (!snapshot.contextMatches || !snapshot.focused || !snapshot.attachmentsReady) return snapshot;
        const existing = window.__oracleAttachmentDispatchGuard;
        if (existing && !existing.finished) return { ...snapshot, focused: false };
        existing?.cleanup?.();
        const guard = { id: ${JSON.stringify(guardId)}, sawKeyDown: false, blocked: null, finished: false };
        const detach = () => {
          window.removeEventListener('keydown', onKeyDown, true);
          window.removeEventListener('keyup', onKeyUp, true);
          window.removeEventListener('click', onClick, true);
          guard.finished = true;
        };
        const cancel = (event, state) => {
          event.preventDefault(); event.stopImmediatePropagation(); guard.blocked = state;
        };
        const onKeyDown = event => {
          if (event.key !== 'Enter' || !event.isTrusted) return;
          guard.sawKeyDown = true;
          const state = safeCheck();
          if (!state.contextMatches || !state.focused || !state.attachmentsReady) cancel(event, state);
        };
        const onKeyUp = event => {
          if (event.key === 'Enter' && event.isTrusted && guard.blocked) { cancel(event, guard.blocked); detach(); }
        };
        const onClick = event => {
          if (!guard.sawKeyDown || !(event.target instanceof Node) ||
              !(button.contains(event.target) || event.target instanceof Element &&
                selectors.some((selector) => event.target.closest(selector) === button))) return;
          const state = safeCheck();
          if (guard.blocked || !state.contextMatches || !state.focused || !state.attachmentsReady) cancel(event, guard.blocked ?? state);
          detach();
        };
        guard.cleanup = () => { detach(); if (window.__oracleAttachmentDispatchGuard === guard) delete window.__oracleAttachmentDispatchGuard; };
        window.__oracleAttachmentDispatchGuard = guard;
        window.addEventListener('keydown', onKeyDown, true);
        window.addEventListener('keyup', onKeyUp, true);
        window.addEventListener('click', onClick, true);
        return snapshot;
      })()`,
      returnByValue: true,
    });
    const snapshot = boundary?.result?.value as
      | { focused?: boolean; attachmentsReady?: boolean }
      | undefined;
    assertComposerNavigationSnapshot(attachmentNavigationUrl, snapshot);
    if (snapshot?.focused !== true || snapshot.attachmentsReady !== true) return false;
    // The submission latch is persisted before the first key reaches the page,
    // exactly as on every other dispatch path, and it is never cleared.
    await onSubmissionAttempted?.();
    logger?.("[browser] Dispatching prompt submit via attachment send button");
    try {
      await Input.dispatchKeyEvent({
        type: "keyDown",
        ...ENTER_KEY_EVENT,
        text: ENTER_KEY_TEXT,
        unmodifiedText: ENTER_KEY_TEXT,
      });
      await Input.dispatchKeyEvent({ type: "keyUp", ...ENTER_KEY_EVENT });
    } catch (error) {
      throw new BrowserAutomationError("Prompt submission delivery is uncertain.", {
        stage: "submit-prompt",
        code: "delivery-uncertain",
        cause: error instanceof Error ? error.message : String(error),
      });
    }
  } finally {
    const result = await withoutBrowserCancellation(() =>
      Runtime.evaluate({
        expression: `(() => {
        const guard = window.__oracleAttachmentDispatchGuard;
        if (guard?.id !== ${JSON.stringify(guardId)}) return null;
        const summary = { sawKeyDown: guard.sawKeyDown, blocked: guard.blocked };
        guard.cleanup(); return summary;
      })()`,
        returnByValue: true,
      }).catch(() => undefined),
    );
    delivery = result?.result?.value as typeof delivery;
  }
  if (delivery?.blocked) {
    assertComposerNavigationSnapshot(attachmentNavigationUrl, delivery.blocked);
    throw new BrowserAutomationError(
      "Attachment focus or upload readiness changed at dispatch; the send was stopped.",
      {
        stage: "submit-prompt",
        code: "attachment-send-not-ready",
      },
    );
  }
  if (delivery?.sawKeyDown !== true) {
    throw new BrowserAutomationError(
      "Attachment input delivery could not be verified; do not retry automatically.",
      {
        stage: "submit-prompt",
        code: "attachment-send-ambiguous",
      },
    );
  }
  logger?.("Activated exact attachment send button via keyboard");
  return true;
}

async function dismissOpenComposerPlusMenu(
  Runtime: ChromeClient["Runtime"],
  Input: ChromeClient["Input"],
  logger?: BrowserLogger,
): Promise<boolean> {
  const probe = await Runtime.evaluate({
    expression: `(() => {
      const selectors = ['#composer-plus-btn', 'button[data-testid="composer-plus-btn"]'];
      const button = selectors
        .map(selector => document.querySelector(selector))
        .find(node => node instanceof HTMLElement && node.getBoundingClientRect().width > 0 && node.getBoundingClientRect().height > 0);
      if (!(button instanceof HTMLElement)) return { status: 'absent' };
      if (button.getAttribute('aria-expanded') !== 'true') return { status: 'closed' };
      button.focus({ preventScroll: true });
      return { status: 'open', focused: document.activeElement === button };
    })()`,
    returnByValue: true,
  });
  const status = (probe?.result?.value as { status?: string } | undefined)?.status;
  if (status !== "open") {
    return false;
  }
  if (!Input || typeof Input.dispatchKeyEvent !== "function") {
    throw new BrowserAutomationError(
      "ChatGPT's attachment menu is still open and Oracle cannot dismiss it safely before sending.",
      {
        stage: "submit-prompt",
        code: "attachment-menu-dismiss-unavailable",
      },
    );
  }
  await Input.dispatchKeyEvent({ type: "keyDown", ...ESCAPE_KEY_EVENT });
  await Input.dispatchKeyEvent({ type: "keyUp", ...ESCAPE_KEY_EVENT });

  const deadline = Date.now() + 2_000;
  while (Date.now() < deadline) {
    const state = await Runtime.evaluate({
      expression: `(() => {
        const selectors = ['#composer-plus-btn', 'button[data-testid="composer-plus-btn"]'];
        return !selectors.some(selector =>
          document.querySelector(selector)?.getAttribute?.('aria-expanded') === 'true'
        );
      })()`,
      returnByValue: true,
    });
    if (state?.result?.value === true) {
      logger?.("Closed attachment menu before send");
      return true;
    }
    await delay(50);
  }
  throw new BrowserAutomationError(
    "ChatGPT's attachment menu did not close before send; prompt was left staged.",
    {
      stage: "submit-prompt",
      code: "attachment-menu-stuck-open",
    },
  );
}

async function activatePageForTrustedInput(
  Page: ChromeClient["Page"] | undefined,
  logger?: BrowserLogger,
): Promise<void> {
  if (!Page || typeof Page.bringToFront !== "function") {
    return;
  }
  await Page.bringToFront().catch((error: unknown) => {
    const message = error instanceof Error ? error.message : String(error);
    logger?.(`[browser] Could not bring ChatGPT target to front before trusted click: ${message}`);
  });
  await delay(150);
}

async function clickTrustedPoint(
  Runtime: ChromeClient["Runtime"],
  Input: ChromeClient["Input"],
  x: number,
  y: number,
): Promise<void> {
  if (Input && typeof Input.dispatchMouseEvent === "function") {
    await Input.dispatchMouseEvent({ type: "mouseMoved", x, y });
    await Input.dispatchMouseEvent({ type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await Input.dispatchMouseEvent({ type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    return;
  }
  await Runtime.evaluate({
    expression: `(() => {
      const el = document.elementFromPoint(${JSON.stringify(x)}, ${JSON.stringify(y)});
      if (!(el instanceof HTMLElement)) return false;
      el.click();
      return true;
    })()`,
    returnByValue: true,
  });
}

function sendButtonTimeoutMs(
  attachmentNames?: AttachmentReadyInput[],
  attachmentTimeoutMs?: number | null,
): number {
  if (!Array.isArray(attachmentNames) || attachmentNames.length === 0) {
    return 20_000;
  }
  return typeof attachmentTimeoutMs === "number" && Number.isFinite(attachmentTimeoutMs)
    ? Math.max(1_000, attachmentTimeoutMs)
    : 45_000;
}

async function verifyPromptCommitted(
  Runtime: ChromeClient["Runtime"],
  prompt: string,
  timeoutMs: number,
  logger?: BrowserLogger,
  baselineTurns?: number,
): Promise<number | null> {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, timeoutMs);
  let lastHeartbeatAt = startedAt;
  logger?.("[browser] Waiting for prompt commit");
  const encodedPrompt = JSON.stringify(prompt.trim());
  const primarySelectorLiteral = JSON.stringify(PROMPT_PRIMARY_SELECTOR);
  const fallbackSelectorLiteral = JSON.stringify(PROMPT_FALLBACK_SELECTOR);
  const inputSelectorsLiteral = JSON.stringify(INPUT_SELECTORS);
  const stopSelectorLiteral = JSON.stringify(STOP_BUTTON_SELECTOR);
  const assistantSelectorLiteral = JSON.stringify(ASSISTANT_ROLE_SELECTOR);
  let baseline: number | null =
    typeof baselineTurns === "number" && Number.isFinite(baselineTurns) && baselineTurns >= 0
      ? Math.floor(baselineTurns)
      : null;
  if (baseline === null) {
    try {
      const { result } = await Runtime.evaluate({
        expression: buildConversationTurnCountExpression(),
        returnByValue: true,
      });
      const raw = typeof result?.value === "number" ? result.value : Number(result?.value);
      if (Number.isFinite(raw)) {
        baseline = Math.max(0, Math.floor(raw));
      }
    } catch {
      // ignore; baseline stays unknown
    }
  }
  const baselineLiteral = baseline ?? -1;
  // Learned: ChatGPT can echo/format text; normalize markdown and use prefix matches to detect the sent prompt.
  const script = `(() => {
		    const editor = document.querySelector(${primarySelectorLiteral});
		    const fallback = document.querySelector(${fallbackSelectorLiteral});
		    const inputSelectors = ${inputSelectorsLiteral};
	    const normalize = (value) => {
	      let text = value?.toLowerCase?.() ?? '';
	      // Strip markdown *markers* but keep content (ChatGPT renders fence markers differently).
	      text = text.replace(/\`\`\`[^\\n]*\\n([\\s\\S]*?)\`\`\`/g, ' $1 ');
	      text = text.replace(/\`\`\`/g, ' ');
	      text = text.replace(/\`([^\`]*)\`/g, '$1');
	      return text.replace(/\\s+/g, ' ').trim();
	    };
	    const normalizedPrompt = normalize(${encodedPrompt});
	    const normalizedPromptPrefix = normalizedPrompt.slice(0, 120);
	    const articles = ${buildConversationTurnListExpression()};
	    const normalizedTurns = articles.map((node) => normalize(node?.innerText));
	    const readValue = (node) => {
	      if (!node) return '';
	      if (node instanceof HTMLTextAreaElement) return node.value ?? '';
	      return node.innerText ?? '';
	    };
	    const isVisible = (node) => {
	      if (!node || typeof node.getBoundingClientRect !== 'function') return false;
	      const rect = node.getBoundingClientRect();
	      return rect.width > 0 && rect.height > 0;
	    };
	    const inputs = inputSelectors
	      .map((selector) => document.querySelector(selector))
	      .filter((node) => Boolean(node));
	    const visibleInputs = inputs.filter((node) => isVisible(node));
	    const activeInputs = visibleInputs.length > 0 ? visibleInputs : inputs;
	    const userMatched =
	      normalizedPrompt.length > 0 && normalizedTurns.some((text) => text.includes(normalizedPrompt));
	    const prefixMatched =
	      normalizedPromptPrefix.length > 30 &&
	      normalizedTurns.some((text) => text.includes(normalizedPromptPrefix));
		    const lastTurn = normalizedTurns[normalizedTurns.length - 1] ?? '';
		    const lastMatched =
		      normalizedPrompt.length > 0 &&
		      (lastTurn.includes(normalizedPrompt) ||
		        (normalizedPromptPrefix.length > 30 && lastTurn.includes(normalizedPromptPrefix)));
		    const baseline = ${baselineLiteral};
		    const hasNewTurn = baseline < 0 ? false : normalizedTurns.length > baseline;
		    const stopVisible = Boolean(document.querySelector(${stopSelectorLiteral}));
		    const assistantVisible = Boolean(
		      document.querySelector(${assistantSelectorLiteral}) ||
		      document.querySelector('[data-testid*="assistant"]'),
		    );
	    // Learned: composer clearing + stop button or assistant presence is a reliable fallback signal.
      const editorValue = editor?.innerText ?? '';
      const fallbackValue = fallback?.value ?? '';
      const activeEmpty =
        activeInputs.length === 0 ? null : activeInputs.every((node) => !String(readValue(node)).trim());
      const composerCleared = activeEmpty ?? !(String(editorValue).trim() || String(fallbackValue).trim());
      const href = typeof location === 'object' && location.href ? location.href : '';
      const inConversation = /\\/c\\//.test(href);
		    return {
        baseline,
	      userMatched,
	      prefixMatched,
	      lastMatched,
	      hasNewTurn,
	      stopVisible,
      assistantVisible,
      composerCleared,
      inConversation,
      href,
      fallbackValue,
    };
  })()`;

  let lastProbe: CommitProbeState | undefined;
  while (Date.now() < deadline) {
    const now = Date.now();
    if (now - lastHeartbeatAt >= 15_000) {
      logger?.(
        `[browser] Waiting for prompt commit - ${Math.floor((now - startedAt) / 1000)}s elapsed`,
      );
      lastHeartbeatAt = now;
    }
    const { result } = await Runtime.evaluate({ expression: script, returnByValue: true });
    const info = result.value as CommitProbeState | undefined;
    if (info && typeof info === "object") {
      lastProbe = info;
    }
    const turnsCount = (result.value as { turnsCount?: number } | undefined)?.turnsCount;
    const matchesPrompt = Boolean(info?.lastMatched || info?.userMatched || info?.prefixMatched);
    const baselineUnknown =
      typeof info?.baseline === "number" ? info.baseline < 0 : baselineLiteral < 0;
    if (matchesPrompt && (baselineUnknown || info?.hasNewTurn)) {
      return typeof turnsCount === "number" && Number.isFinite(turnsCount) ? turnsCount : null;
    }
    const fallbackCommit =
      info?.composerCleared &&
      Boolean(info?.hasNewTurn) &&
      ((info?.stopVisible ?? false) || info?.assistantVisible || info?.inConversation);
    if (fallbackCommit) {
      return typeof turnsCount === "number" && Number.isFinite(turnsCount) ? turnsCount : null;
    }
    await delay(100);
  }
  const finalProbe = await Runtime.evaluate({ expression: script, returnByValue: true })
    .then((res) => res?.result?.value as CommitProbeState | undefined)
    .catch(() => undefined);
  // freshProbe is the post-deadline read and nothing else. The merged `probe`
  // below may fall back to the last successful poll for DIAGNOSTICS, but the
  // reported observation must not: a probe taken earlier in the loop cannot
  // speak about what happened after it was taken, and a failed final read is
  // itself suspicious, because the read throws when the execution context goes
  // away and creating a turn is one of the things that does that.
  const freshProbe = finalProbe && typeof finalProbe === "object" ? finalProbe : undefined;
  const probe = freshProbe ?? lastProbe;
  if (logger) {
    logger(
      `Prompt commit check failed; latest state: ${probe ? JSON.stringify(summarizeCommitProbe(probe)) : "unavailable"}`,
    );
    await logDomFailure(Runtime, logger, "prompt-commit");
  }
  // An operator resolving the resulting fence needs to know WHICH failure this
  // was, and the envelope's `detail` is built from this message. Naming the
  // observation here is the difference between "send may have failed" - which
  // says nothing - and a line that tells them no turn was ever created.
  //
  // It is an observation and NOT a submission verdict. See
  // commitProbeShowsNoCommit for why this cannot decide whether the allowance
  // was spent.
  const noCommitObserved = commitProbeShowsNoCommit(freshProbe);
  const observation = noCommitObserved
    ? " No turn was created and the composer still held the prompt when checked, so it may never have been sent - recover the session before assuming the request was spent."
    : "";
  // Input was already dispatched. Even a large staged prompt may commit late;
  // classifying this as truncation would let the runner submit an upload fallback.
  throw new BrowserAutomationError(
    `Prompt did not appear in conversation before timeout (send may have failed).${observation}`,
    {
      stage: "submit-prompt",
      code: "prompt-commit-timeout",
      promptLength: prompt.trim().length,
      timeoutMs,
      commitProbe: probe ? summarizeCommitProbe(probe) : undefined,
      noCommitObserved,
    },
  );
}

async function withTimeout<T>(promise: Promise<T>, timeoutMs: number, phase: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([
      promise,
      new Promise<T>((_, reject) => {
        timer = setTimeout(
          () => reject(new Error(`${phase} exceeded its ${timeoutMs}ms deadline.`)),
          timeoutMs,
        );
      }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

interface CommitProbeState {
  baseline?: number;
  userMatched?: boolean;
  prefixMatched?: boolean;
  lastMatched?: boolean;
  hasNewTurn?: boolean;
  stopVisible?: boolean;
  assistantVisible?: boolean;
  composerCleared?: boolean;
  inConversation?: boolean;
  turnsCount?: number;
  href?: string;
  editorValue?: string;
  fallbackValue?: string;
  lastTurn?: string;
}

// Keep booleans/counts but replace free text with lengths so session metadata stays lean.
function summarizeCommitProbe(probe: CommitProbeState): Record<string, unknown> {
  return {
    baseline: probe.baseline,
    turnsCount: probe.turnsCount,
    userMatched: probe.userMatched,
    prefixMatched: probe.prefixMatched,
    lastMatched: probe.lastMatched,
    hasNewTurn: probe.hasNewTurn,
    stopVisible: probe.stopVisible,
    assistantVisible: probe.assistantVisible,
    composerCleared: probe.composerCleared,
    inConversation: probe.inConversation,
    editorLength: typeof probe.editorValue === "string" ? probe.editorValue.length : undefined,
    lastTurnLength: typeof probe.lastTurn === "string" ? probe.lastTurn.length : undefined,
  };
}

// commitProbeShowsNoCommit reports that the post-deadline read saw NO sign of a
// commit. It is an OBSERVATION, and it deliberately does not decide whether the
// allowance was spent.
//
// It cannot. Three limits were established by review, and each one is enough on
// its own:
//
//   - composerCleared reads the CURRENT text of whichever inputs match. It
//     cannot distinguish "the client never dispatched" from "the client
//     dispatched and is awaiting a response", and a remounted composer, a
//     restored draft, or a hidden stale textarea can all read false AFTER the
//     backend accepted the message.
//   - baseline is captured before dispatch and compared blind, with no document
//     or URL identity check, so a navigated page with fewer turns reports
//     hasNewTurn=false.
//   - Any single read is an instant, not an interval. A request still in flight
//     can be accepted, and charged, immediately after we look - and the backend
//     can accept after teardown whatever the DOM said.
//
// So this NEVER clears the submission latch. The latch fires from the submit
// attempt and stays: the consumer's own rule (rumen ADR-0041) is that absence
// of evidence is unchanged ambiguity, never proof of non-submission, and only a
// proven pre-submission failure may be reported as never attempted. A prompt
// commit timeout cannot be proven pre-submission from the DOM, so it fences and
// a human resolves it.
//
// What this DOES buy is the operator's time. Every condition below false is the
// shape of the 2026-08-23 failure, whose fence stayed open six days - not
// because the decision was hard, but because nothing in the failure said what
// had been seen. Naming it in the message puts it in the envelope's `detail`
// and from there into the fence reason, so recovery starts from evidence.
//
// Every condition must be EXPLICITLY false. An absent field is unknown, and an
// unknown must not strengthen the report.
function commitProbeShowsNoCommit(probe: CommitProbeState | undefined): boolean {
  if (!probe) return false;
  if (
    typeof probe.baseline !== "number" ||
    !Number.isFinite(probe.baseline) ||
    probe.baseline < 0
  ) {
    return false;
  }
  return (
    probe.composerCleared === false &&
    probe.hasNewTurn === false &&
    probe.userMatched === false &&
    probe.prefixMatched === false &&
    probe.lastMatched === false &&
    probe.assistantVisible === false &&
    probe.stopVisible === false &&
    probe.inConversation === false
  );
}

export const __test__ = {
  activateExactAttachmentSendButton,
  attemptSendButton,
  dismissOpenComposerPlusMenu,
  commitProbeShowsNoCommit,
  insertPromptText,
  sendButtonTimeoutMs,
  verifyPromptCommitted,
  withTimeout,
};
