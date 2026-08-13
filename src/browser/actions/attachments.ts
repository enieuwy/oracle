import path from "node:path";

import type { ChromeClient, BrowserAttachment, BrowserLogger } from "../types.js";
import { INPUT_SELECTORS, SEND_BUTTON_SELECTORS, UPLOAD_STATUS_SELECTORS } from "../constants.js";
import { buildConversationTurnListExpression } from "../conversationTurns.js";
import { delay } from "../utils.js";
import { logDomFailure } from "../domDebug.js";
import { transferAttachmentViaDataTransfer } from "./attachmentDataTransfer.js";
import { BrowserAutomationError } from "../../oracle/errors.js";

export async function uploadAttachmentFile(
  deps: {
    runtime: ChromeClient["Runtime"];
    dom?: ChromeClient["DOM"];
    input?: ChromeClient["Input"];
  },
  attachment: BrowserAttachment,
  logger: BrowserLogger,
  options?: {
    expectedCount?: number;
    attachmentIndex?: number;
    totalCount?: number;
    totalBytes?: number;
  },
): Promise<boolean> {
  const { runtime, dom, input } = deps;
  if (!dom) {
    throw new Error("DOM domain unavailable while uploading attachments.");
  }
  const expectedCount =
    typeof options?.expectedCount === "number" && Number.isFinite(options.expectedCount)
      ? Math.max(0, Math.floor(options.expectedCount))
      : 0;
  const attachmentIndex =
    typeof options?.attachmentIndex === "number" && Number.isFinite(options.attachmentIndex)
      ? Math.max(1, Math.floor(options.attachmentIndex))
      : Math.max(1, expectedCount || 1);
  const attachmentTotal =
    typeof options?.totalCount === "number" && Number.isFinite(options.totalCount)
      ? Math.max(attachmentIndex, Math.floor(options.totalCount))
      : Math.max(attachmentIndex, expectedCount || 1);
  // Sizes are reported only when the caller already knows them. Calling stat()
  // here would put real filesystem I/O in front of every upload purely to
  // decorate a log line, and it stalled callers that drive this on fake timers.
  const attachmentBytes =
    typeof attachment.sizeBytes === "number" && Number.isFinite(attachment.sizeBytes)
      ? Math.max(0, Math.floor(attachment.sizeBytes))
      : null;
  const totalBytes =
    typeof options?.totalBytes === "number" && Number.isFinite(options.totalBytes)
      ? Math.max(0, Math.floor(options.totalBytes))
      : attachmentBytes;
  if (attachmentIndex === 1) {
    const totalSuffix = totalBytes === null ? "" : `, ${totalBytes} B total`;
    logger(
      `[browser] Attachment upload started: ${attachmentTotal} file${attachmentTotal === 1 ? "" : "s"}${totalSuffix}`,
    );
  }
  let injectionLogged = false;
  const logInjection = () => {
    if (injectionLogged) return;
    injectionLogged = true;
    const sizeSuffix = attachmentBytes === null ? "" : ` (${attachmentBytes} B)`;
    logger(
      `[browser] Attaching ${attachmentIndex}/${attachmentTotal}: ${path.basename(attachment.path)}${sizeSuffix}`,
    );
  };
  let injectionFinishedLogged = false;
  const logInjectionFinished = () => {
    if (injectionFinishedLogged) return;
    injectionFinishedLogged = true;
    logger("[browser] Attachment injection finished; waiting for readiness");
  };

  const readAttachmentSignals = async (name: string) => {
    const check = await runtime.evaluate({
      expression: `(() => {
        const expected = ${JSON.stringify(name)};
        const normalizedExpected = String(expected || '').toLowerCase().replace(/\\s+/g, ' ').trim();
        const expectedNoExt = normalizedExpected.replace(/\\.[a-z0-9]{1,10}$/i, '');
        const normalize = (value) => String(value || '').toLowerCase().replace(/\\s+/g, ' ').trim();
        const matchesExpected = (value) => {
          const text = normalize(value);
          if (!text) return false;
          if (text.includes(normalizedExpected)) return true;
          if (expectedNoExt.length >= 6 && text.includes(expectedNoExt)) return true;
          if (text.includes('…') || text.includes('...')) {
            const marker = text.includes('…') ? '…' : '...';
            const [prefixRaw, suffixRaw] = text.split(marker);
            const prefix = normalize(prefixRaw);
            const suffix = normalize(suffixRaw);
            const target = expectedNoExt.length >= 6 ? expectedNoExt : normalizedExpected;
            const matchesPrefix = !prefix || target.includes(prefix);
            const matchesSuffix = !suffix || target.includes(suffix);
            return matchesPrefix && matchesSuffix;
          }
          return false;
        };

        const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
        const findPromptNode = () => {
          for (const selector of promptSelectors) {
            const nodes = Array.from(document.querySelectorAll(selector));
            for (const node of nodes) {
              if (!(node instanceof HTMLElement)) continue;
              const rect = node.getBoundingClientRect();
              if (rect.width > 0 && rect.height > 0) return node;
            }
          }
          for (const selector of promptSelectors) {
            const node = document.querySelector(selector);
            if (node) return node;
          }
          return null;
        };
        const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
        const attachmentSelectors = [
          'input[type="file"]',
          '[data-testid*="attachment"]',
          '[data-testid*="upload"]',
          '[aria-label*="Remove"]',
          '[aria-label*="remove"]',
        ];
        const locateComposerRoot = () => {
          const promptNode = findPromptNode();
          if (promptNode) {
            const initial =
              promptNode.closest('[data-testid*="composer"]') ??
              promptNode.closest('form') ??
              promptNode.parentElement ??
              document.body;
            let current = initial;
            let fallback = initial;
            while (current && current !== document.body) {
              const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
              if (hasSend) {
                fallback = current;
                const hasAttachment = attachmentSelectors.some((selector) => current.querySelector(selector));
                if (hasAttachment) {
                  return current;
                }
              }
              current = current.parentElement;
            }
            return fallback ?? initial;
          }
          return document.querySelector('form') ?? document.body;
        };
        const root = locateComposerRoot();
        const scope = (() => {
          if (!root) return document.body;
          const parent = root.parentElement;
          const parentHasSend = parent && sendSelectors.some((selector) => parent.querySelector(selector));
          return parentHasSend ? parent : root;
        })();
        const chipSelector = [
          '[data-testid*="attachment"]',
          '[data-testid*="chip"]',
          '[data-testid*="upload"]',
          '[data-testid*="file"]',
          '[aria-label*="Remove"]',
          'button[aria-label*="Remove"]',
          '[aria-label*="remove"]',
        ].join(',');
        const localCandidates = scope ? Array.from(scope.querySelectorAll(chipSelector)) : [];
        const globalCandidates = Array.from(document.querySelectorAll(chipSelector));
        const matchCandidates = localCandidates.length > 0 ? localCandidates : globalCandidates;
        const serializeChip = (node) => {
          const text = node?.textContent ?? '';
          const aria = node?.getAttribute?.('aria-label') ?? '';
          const title = node?.getAttribute?.('title') ?? '';
          const testid = node?.getAttribute?.('data-testid') ?? '';
          return [text, aria, title, testid].map(normalize).join('|');
        };
        const chipSignature = localCandidates.map(serializeChip).join('||');
        let uiMatch = false;
        for (const node of matchCandidates) {
          if (node?.tagName === 'INPUT' && node?.type === 'file') continue;
          const text = node?.textContent ?? '';
          const aria = node?.getAttribute?.('aria-label') ?? '';
          const title = node?.getAttribute?.('title') ?? '';
          if ([text, aria, title].some(matchesExpected)) {
            uiMatch = true;
            break;
          }
        }

        if (!uiMatch) {
          const removeScope = root ?? document;
          const cardTexts = Array.from(removeScope.querySelectorAll('[aria-label*="Remove"],[aria-label*="remove"]')).map(
            (btn) => btn?.parentElement?.parentElement?.innerText ?? '',
          );
          if (cardTexts.some(matchesExpected)) {
            uiMatch = true;
          }
        }

        const inputScope = scope ? Array.from(scope.querySelectorAll('input[type="file"]')) : [];
        const inputs = [];
        const inputSeen = new Set();
        for (const el of [...inputScope, ...Array.from(document.querySelectorAll('input[type="file"]'))]) {
          if (!inputSeen.has(el)) {
            inputSeen.add(el);
            inputs.push(el);
          }
        }
        const inputNames = [];
        let inputCount = 0;
        for (const el of inputs) {
          if (!(el instanceof HTMLInputElement)) continue;
          const files = Array.from(el.files || []);
          if (files.length > 0) {
            inputCount += files.length;
            for (const file of files) {
              if (file?.name) inputNames.push(file.name);
            }
          }
        }
        const inputMatch = inputNames.some((file) => matchesExpected(file));
        const uploadingSelectors = ${JSON.stringify(UPLOAD_STATUS_SELECTORS)};
        const uploading = uploadingSelectors.some((selector) => {
          return Array.from(document.querySelectorAll(selector)).some((node) => {
            const ariaBusy = node.getAttribute?.('aria-busy');
            const dataState = node.getAttribute?.('data-state');
            if (ariaBusy === 'true' || dataState === 'loading' || dataState === 'uploading' || dataState === 'pending') {
              return true;
            }
            const text = node.textContent?.toLowerCase?.() ?? '';
            return /\\buploading\\b/.test(text) || /\\bprocessing\\b/.test(text);
          });
        });

        const countRegex = /(?:^|\\b)(\\d+)\\s+(?:files?|attachments?)\\b/;
        const collectFileCount = (candidates) => {
          let count = 0;
          for (const node of candidates) {
            if (!(node instanceof HTMLElement)) continue;
            if (node.matches('textarea,input,[contenteditable="true"]')) continue;
            const dataTestId = node.getAttribute?.('data-testid') ?? '';
            const aria = node.getAttribute?.('aria-label') ?? '';
            const title = node.getAttribute?.('title') ?? '';
            const tooltip =
              node.getAttribute?.('data-tooltip') ?? node.getAttribute?.('data-tooltip-content') ?? '';
            const text = node.textContent ?? '';
            const parent = node.parentElement;
            const parentText = parent?.textContent ?? '';
            const parentAria = parent?.getAttribute?.('aria-label') ?? '';
            const parentTitle = parent?.getAttribute?.('title') ?? '';
            const parentTooltip =
              parent?.getAttribute?.('data-tooltip') ?? parent?.getAttribute?.('data-tooltip-content') ?? '';
            const parentTestId = parent?.getAttribute?.('data-testid') ?? '';
            const values = [
              text,
              aria,
              title,
              tooltip,
              dataTestId,
              parentText,
              parentAria,
              parentTitle,
              parentTooltip,
              parentTestId,
            ];
            let hasFileHint = false;
            for (const raw of values) {
              if (!raw) continue;
              const normalized = normalize(raw);
              if (normalized.includes('file') || normalized.includes('attachment')) {
                hasFileHint = true;
                break;
              }
            }
            if (!hasFileHint) continue;
            for (const raw of values) {
              if (!raw) continue;
              const match = normalize(raw).match(countRegex);
              if (match) {
                const parsed = Number(match[1]);
                if (Number.isFinite(parsed)) {
                  count = Math.max(count, parsed);
                }
              }
            }
          }
          return count;
        };
        const fileCountSelectors = [
          'button',
          '[role="button"]',
          '[data-testid*="file"]',
          '[data-testid*="upload"]',
          '[data-testid*="attachment"]',
          '[data-testid*="chip"]',
          '[aria-label*="file"]',
          '[title*="file"]',
          '[aria-label*="attachment"]',
          '[title*="attachment"]',
        ].join(',');
        const fileCountScope = scope ?? root ?? document.body;
        const localFileNodes = fileCountScope
          ? Array.from(fileCountScope.querySelectorAll(fileCountSelectors))
          : [];
        const globalFileNodes = Array.from(document.querySelectorAll(fileCountSelectors));
        let fileCount = collectFileCount(localFileNodes);
        if (!fileCount && globalFileNodes.length > 0) {
          fileCount = collectFileCount(globalFileNodes);
        }

        return {
          ui: uiMatch,
          input: inputMatch,
          inputCount,
          chipCount: localCandidates.length,
          chipSignature,
          uploading,
          fileCount,
        };
      })()`,
      returnByValue: true,
    });
    const value = check?.result?.value as
      | {
          ui?: boolean;
          input?: boolean;
          inputCount?: number;
          chipCount?: number;
          chipSignature?: string;
          uploading?: boolean;
          fileCount?: number;
        }
      | undefined;
    return {
      ui: Boolean(value?.ui),
      input: Boolean(value?.input),
      inputCount: typeof value?.inputCount === "number" ? value?.inputCount : 0,
      chipCount: typeof value?.chipCount === "number" ? value?.chipCount : 0,
      chipSignature: typeof value?.chipSignature === "string" ? value?.chipSignature : "",
      uploading: Boolean(value?.uploading),
      fileCount: typeof value?.fileCount === "number" ? value?.fileCount : 0,
    };
  };

  // New ChatGPT UI hides the real file input behind a composer "+" menu; click it pre-emptively.
  // Learned: synthetic `.click()` is sometimes ignored (isTrusted checks). Prefer a CDP mouse click when possible.
  const clickPlusTrusted = async (): Promise<boolean> => {
    if (!input || typeof input.dispatchMouseEvent !== "function") return false;
    const locate = await runtime
      .evaluate({
        expression: `(() => {
          const selectors = [
            '#composer-plus-btn',
            'button[data-testid="composer-plus-btn"]',
            '[data-testid*="plus"]',
            'button[aria-label*="add"]',
            'button[aria-label*="attachment"]',
            'button[aria-label*="file"]',
          ];
          for (const selector of selectors) {
            const el = document.querySelector(selector);
            if (!(el instanceof HTMLElement)) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            el.scrollIntoView({ block: 'center', inline: 'center' });
            const nextRect = el.getBoundingClientRect();
            return { ok: true, x: nextRect.left + nextRect.width / 2, y: nextRect.top + nextRect.height / 2 };
          }
          return { ok: false };
        })()`,
        returnByValue: true,
      })
      .then((res) => res?.result?.value as { ok?: boolean; x?: number; y?: number } | undefined)
      .catch(() => undefined);
    if (!locate?.ok || typeof locate.x !== "number" || typeof locate.y !== "number") return false;
    const x = locate.x;
    const y = locate.y;
    await input.dispatchMouseEvent({ type: "mouseMoved", x, y });
    await input.dispatchMouseEvent({ type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await input.dispatchMouseEvent({ type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    return true;
  };

  const clickedTrusted = await clickPlusTrusted().catch(() => false);
  if (!clickedTrusted) {
    await Promise.resolve(
      runtime.evaluate({
        expression: `(() => {
          const selectors = [
            '#composer-plus-btn',
            'button[data-testid="composer-plus-btn"]',
            '[data-testid*="plus"]',
            'button[aria-label*="add"]',
            'button[aria-label*="attachment"]',
            'button[aria-label*="file"]',
          ];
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
      }),
    ).catch(() => undefined);
  }

  await delay(350);

  const clickFileMenuItemTrusted = async (): Promise<boolean> => {
    if (!input || typeof input.dispatchMouseEvent !== "function") return false;
    const locate = await runtime
      .evaluate({
        expression: `(() => {
          const normalize = (value) => String(value || '').toLowerCase().replace(/\\s+/g, ' ').trim();
          const candidates = Array.from(
            document.querySelectorAll('[role="menuitem"], [role="button"], button'),
          );
          let best = null;
          for (const el of candidates) {
            if (!(el instanceof HTMLElement)) continue;
            const rect = el.getBoundingClientRect();
            if (rect.width <= 0 || rect.height <= 0) continue;
            if (
              el.hasAttribute('disabled') ||
              el.getAttribute('aria-disabled') === 'true' ||
              el.id === 'composer-plus-btn' ||
              (el.getAttribute('data-testid') || '').includes('composer-plus')
            ) {
              continue;
            }
            const label = normalize([
              el.textContent,
              el.getAttribute('aria-label'),
              el.getAttribute('title'),
              el.getAttribute('data-testid'),
            ].filter(Boolean).join(' '));
            if (!label || label.includes('log in to use')) continue;
            let score = 0;
            if (/add photos? (?:&|and) files?/.test(label)) score = 100;
            else if (/upload (?:from )?(?:computer|device)/.test(label)) score = 95;
            else if (/\\badd files?\\b/.test(label)) score = 90;
            else if (/\\b(?:upload|attach)\\b.*\\bfiles?\\b/.test(label)) score = 80;
            if (score === 0 || (best && best.score >= score)) continue;
            best = {
              score,
              x: rect.left + rect.width / 2,
              y: rect.top + rect.height / 2,
            };
          }
          return best ? { ok: true, x: best.x, y: best.y } : { ok: false };
        })()`,
        returnByValue: true,
      })
      .then((res) => res?.result?.value as { ok?: boolean; x?: number; y?: number } | undefined)
      .catch(() => undefined);
    if (!locate?.ok || typeof locate.x !== "number" || typeof locate.y !== "number") return false;
    const x = locate.x;
    const y = locate.y;
    await input.dispatchMouseEvent({ type: "mouseMoved", x, y });
    await input.dispatchMouseEvent({ type: "mousePressed", x, y, button: "left", clickCount: 1 });
    await input.dispatchMouseEvent({ type: "mouseReleased", x, y, button: "left", clickCount: 1 });
    return true;
  };

  // The current ChatGPT composer exposes only image inputs until its "+" menu's
  // "Add photos & files" action is selected. Populating those image-only inputs
  // with a document updates input.files but never starts an upload.
  if (await clickFileMenuItemTrusted().catch(() => false)) {
    logger("[browser] Opened ChatGPT file upload action");
    await delay(350);
  }

  const normalizeForMatch = (value: string): string =>
    String(value || "")
      .toLowerCase()
      .replace(/\s+/g, " ")
      .trim();
  const expectedName = path.basename(attachment.path);
  const expectedNameLower = normalizeForMatch(expectedName);
  const expectedNameNoExt = expectedNameLower.replace(/\.[a-z0-9]{1,10}$/i, "");
  const matchesExpectedName = (value: string): boolean => {
    const normalized = normalizeForMatch(value);
    if (!normalized) return false;
    if (normalized.includes(expectedNameLower)) return true;
    if (expectedNameNoExt.length >= 6 && normalized.includes(expectedNameNoExt)) return true;
    return false;
  };
  const isImageAttachment = /\.(png|jpe?g|gif|webp|bmp|svg|heic|heif)$/i.test(expectedName);
  const attachmentUiTimeoutMs = 25_000;
  const attachmentUiSignalWaitMs = 5_000;

  const isExpectedSatisfied = (signals: { chipCount?: number; ui?: boolean }): boolean => {
    if (expectedCount <= 0) return false;
    const chipCount = typeof signals.chipCount === "number" ? signals.chipCount : 0;
    return Boolean(signals.ui && chipCount >= expectedCount);
  };

  const documentNode = await dom.getDocument();
  const candidateSetup = await runtime.evaluate({
    expression: `(() => {
      const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
      const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
      const findPromptNode = () => {
        for (const selector of promptSelectors) {
          const nodes = Array.from(document.querySelectorAll(selector));
          for (const node of nodes) {
            if (!(node instanceof HTMLElement)) continue;
            const rect = node.getBoundingClientRect();
            if (rect.width > 0 && rect.height > 0) return node;
          }
        }
        for (const selector of promptSelectors) {
          const node = document.querySelector(selector);
          if (node) return node;
        }
        return null;
      };
      const attachmentSelectors = [
        'input[type="file"]',
        '[data-testid*="attachment"]',
        '[data-testid*="upload"]',
        '[aria-label*="Remove"]',
        '[aria-label*="remove"]',
      ];
      const locateComposerRoot = () => {
        const promptNode = findPromptNode();
        if (promptNode) {
          const initial =
            promptNode.closest('[data-testid*="composer"]') ??
            promptNode.closest('form') ??
            promptNode.parentElement ??
            document.body;
          let current = initial;
          let fallback = initial;
          while (current && current !== document.body) {
            const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
            if (hasSend) {
              fallback = current;
              const hasAttachment = attachmentSelectors.some((selector) => current.querySelector(selector));
              if (hasAttachment) {
                return current;
              }
            }
            current = current.parentElement;
          }
          return fallback ?? initial;
        }
        return document.querySelector('form') ?? document.body;
      };
      const root = locateComposerRoot();
      const scope = (() => {
        if (!root) return document.body;
        const parent = root.parentElement;
        const parentHasSend = parent && sendSelectors.some((selector) => parent.querySelector(selector));
        return parentHasSend ? parent : root;
      })();
      const localInputs = scope ? Array.from(scope.querySelectorAll('input[type="file"]')) : [];
      const globalInputs = Array.from(document.querySelectorAll('input[type="file"]'));
      const inputs = [];
      const inputSeen = new Set();
      for (const el of [...localInputs, ...globalInputs]) {
        if (!inputSeen.has(el)) {
          inputSeen.add(el);
          inputs.push(el);
        }
      }
      const baselineInputCount = inputs.reduce((total, el) => {
        if (!(el instanceof HTMLInputElement)) return total;
        const count = Array.from(el.files || []).length;
        return total + count;
      }, 0);
      const isImageAttachment = ${JSON.stringify(isImageAttachment)};
      const acceptIsImageOnly = (accept) => {
        if (!accept) return false;
        const parts = String(accept)
          .split(',')
          .map((p) => p.trim().toLowerCase())
          .filter(Boolean);
        return parts.length > 0 && parts.every((p) => p.startsWith('image/'));
      };
      const chipContainer = scope ?? document;
        const chipSelector = '[data-testid*="attachment"],[data-testid*="chip"],[data-testid*="upload"],[data-testid*="file"],[aria-label*="Remove"],[aria-label*="remove"]';
      const baselineChipCount = chipContainer.querySelectorAll(chipSelector).length;
      const baselineChips = Array.from(chipContainer.querySelectorAll(chipSelector))
        .slice(0, 20)
        .map((node) => ({
          text: (node.textContent || '').trim(),
          aria: node.getAttribute?.('aria-label') ?? '',
          title: node.getAttribute?.('title') ?? '',
          testid: node.getAttribute?.('data-testid') ?? '',
        }));
      const uploadingSelectors = ${JSON.stringify(UPLOAD_STATUS_SELECTORS)};
      const baselineUploading = uploadingSelectors.some((selector) => {
        return Array.from(document.querySelectorAll(selector)).some((node) => {
          const ariaBusy = node.getAttribute?.('aria-busy');
          const dataState = node.getAttribute?.('data-state');
          if (ariaBusy === 'true' || dataState === 'loading' || dataState === 'uploading' || dataState === 'pending') {
            return true;
          }
          const text = node.textContent?.toLowerCase?.() ?? '';
          return /\\buploading\\b/.test(text) || /\\bprocessing\\b/.test(text);
        });
      });
      const countRegex = /(?:^|\\b)(\\d+)\\s+(?:files?|attachments?)\\b/;
      const collectFileCount = (candidates) => {
        let count = 0;
        for (const node of candidates) {
          if (!(node instanceof HTMLElement)) continue;
          if (node.matches('textarea,input,[contenteditable="true"]')) continue;
          const dataTestId = node.getAttribute?.('data-testid') ?? '';
          const aria = node.getAttribute?.('aria-label') ?? '';
          const title = node.getAttribute?.('title') ?? '';
          const tooltip =
            node.getAttribute?.('data-tooltip') ?? node.getAttribute?.('data-tooltip-content') ?? '';
          const text = node.textContent ?? '';
          const parent = node.parentElement;
          const parentText = parent?.textContent ?? '';
          const parentAria = parent?.getAttribute?.('aria-label') ?? '';
          const parentTitle = parent?.getAttribute?.('title') ?? '';
          const parentTooltip =
            parent?.getAttribute?.('data-tooltip') ?? parent?.getAttribute?.('data-tooltip-content') ?? '';
          const parentTestId = parent?.getAttribute?.('data-testid') ?? '';
          const values = [
            text,
            aria,
            title,
            tooltip,
            dataTestId,
            parentText,
            parentAria,
            parentTitle,
            parentTooltip,
            parentTestId,
          ];
          let hasFileHint = false;
          for (const raw of values) {
            if (!raw) continue;
            const lowered = String(raw).toLowerCase();
            if (lowered.includes('file') || lowered.includes('attachment')) {
              hasFileHint = true;
              break;
            }
          }
          if (!hasFileHint) continue;
          for (const raw of values) {
            if (!raw) continue;
            const match = String(raw).toLowerCase().match(countRegex);
            if (match) {
              const parsed = Number(match[1]);
              if (Number.isFinite(parsed)) {
                count = Math.max(count, parsed);
              }
            }
          }
        }
        return count;
      };
      const fileCountSelectors = [
        'button',
        '[role="button"]',
        '[data-testid*="file"]',
        '[data-testid*="upload"]',
        '[data-testid*="attachment"]',
        '[data-testid*="chip"]',
        '[aria-label*="file"]',
        '[title*="file"]',
        '[aria-label*="attachment"]',
        '[title*="attachment"]',
      ].join(',');
      const fileCountScope = scope ?? root ?? document.body;
      const localFileNodes = fileCountScope
        ? Array.from(fileCountScope.querySelectorAll(fileCountSelectors))
        : [];
      const globalFileNodes = Array.from(document.querySelectorAll(fileCountSelectors));
      let baselineFileCount = collectFileCount(localFileNodes);
      if (!baselineFileCount && globalFileNodes.length > 0) {
        baselineFileCount = collectFileCount(globalFileNodes);
      }

      // Mark candidates with stable indices so we can select them via DOM.querySelector.
      // Learned: ChatGPT sometimes renders a zero-sized file input that does *not* trigger uploads;
      // keep it as a fallback, but strongly prefer visible (even sr-only 1x1) inputs.
      const localSet = new Set(localInputs);
      let idx = 0;
      let candidates = inputs.map((el) => {
        const accept = el.getAttribute('accept') || '';
        const imageOnly = acceptIsImageOnly(accept);
        const rect = el instanceof HTMLElement ? el.getBoundingClientRect() : { width: 0, height: 0 };
        const visible = rect.width > 0 && rect.height > 0;
        const local = localSet.has(el);
        const score =
          (el.hasAttribute('multiple') ? 100 : 0) +
          (local ? 40 : 0) +
          (visible ? 30 : -200) +
          (!imageOnly ? 30 : isImageAttachment ? 20 : 5);
        el.setAttribute('data-oracle-upload-candidate', 'true');
        el.setAttribute('data-oracle-upload-idx', String(idx));
        return { idx: idx++, score, imageOnly };
      });

      // When the attachment isn't an image, avoid inputs that only accept images.
      // Some ChatGPT surfaces expose multiple file inputs (e.g. image-only vs generic upload).
      if (!isImageAttachment) {
        const nonImage = candidates.filter((candidate) => !candidate.imageOnly);
        if (nonImage.length > 0) {
          candidates = nonImage;
        }
      }

      // Prefer higher scores first.
      candidates.sort((a, b) => b.score - a.score);
      return {
        ok: candidates.length > 0,
        baselineChipCount,
        baselineChips,
        baselineUploading,
        baselineFileCount,
        baselineInputCount,
        order: candidates.map((c) => c.idx),
      };
    })()`,
    returnByValue: true,
  });
  const candidateValue = candidateSetup?.result?.value as
    | {
        ok?: boolean;
        baselineChipCount?: number;
        baselineChips?: Array<Record<string, string>>;
        baselineUploading?: boolean;
        baselineFileCount?: number;
        baselineInputCount?: number;
        order?: number[];
      }
    | undefined;
  const candidateOrder = Array.isArray(candidateValue?.order) ? candidateValue.order : [];
  const baselineChipCount =
    typeof candidateValue?.baselineChipCount === "number" ? candidateValue.baselineChipCount : 0;
  const baselineChips = Array.isArray(candidateValue?.baselineChips)
    ? candidateValue.baselineChips
    : [];
  const baselineUploading = Boolean(candidateValue?.baselineUploading);
  const baselineFileCount =
    typeof candidateValue?.baselineFileCount === "number" ? candidateValue.baselineFileCount : 0;
  const baselineInputCount =
    typeof candidateValue?.baselineInputCount === "number" ? candidateValue.baselineInputCount : 0;
  const serializeChips = (chips: Array<Record<string, string>>): string =>
    chips
      .map((chip) =>
        [chip.text, chip.aria, chip.title, chip.testid]
          .map((value) =>
            String(value || "")
              .toLowerCase()
              .replace(/\s+/g, " ")
              .trim(),
          )
          .join("|"),
      )
      .join("||");
  const baselineChipSignature = serializeChips(baselineChips);
  if (!candidateValue?.ok || candidateOrder.length === 0) {
    await logDomFailure(runtime, logger, "file-input-missing");
    throw new Error("Unable to locate ChatGPT file attachment input.");
  }

  const hasChipDelta = (signals: { chipCount?: number; chipSignature?: string }): boolean => {
    const chipCount = typeof signals.chipCount === "number" ? signals.chipCount : 0;
    const chipSignature = typeof signals.chipSignature === "string" ? signals.chipSignature : "";
    if (chipCount > baselineChipCount) return true;
    if (baselineChipSignature && chipSignature && chipSignature !== baselineChipSignature)
      return true;
    return false;
  };
  const hasInputDelta = (signals: { inputCount?: number }): boolean =>
    (typeof signals.inputCount === "number" ? signals.inputCount : 0) > baselineInputCount;
  const hasUploadDelta = (signals: { uploading?: boolean }): boolean =>
    Boolean(signals.uploading && !baselineUploading);
  const hasFileCountDelta = (signals: { fileCount?: number }): boolean =>
    (typeof signals.fileCount === "number" ? signals.fileCount : 0) > baselineFileCount;
  const waitForAttachmentUiSignal = async (timeoutMs: number) => {
    const deadline = Date.now() + timeoutMs;
    let sawInputSignal = false;
    let latest: {
      signals: {
        ui: boolean;
        input: boolean;
        inputCount: number;
        chipCount: number;
        chipSignature: string;
        uploading: boolean;
        fileCount: number;
      };
      chipDelta: boolean;
      inputDelta: boolean;
      uploadDelta: boolean;
      fileCountDelta: boolean;
      expectedSatisfied: boolean;
    } | null = null;
    while (Date.now() < deadline) {
      const signals = await readAttachmentSignals(expectedName);
      const chipDelta = hasChipDelta(signals);
      const inputDelta = hasInputDelta(signals) || signals.input;
      const uploadDelta = hasUploadDelta(signals);
      const fileCountDelta = hasFileCountDelta(signals);
      const expectedSatisfied = isExpectedSatisfied(signals);
      if (inputDelta) {
        sawInputSignal = true;
      }
      latest = {
        signals,
        chipDelta,
        inputDelta: sawInputSignal,
        uploadDelta,
        fileCountDelta,
        expectedSatisfied,
      };
      if (expectedSatisfied) {
        return latest;
      }
      await delay(250);
    }
    return latest;
  };

  const inputSnapshotFor = (idx: number) => `(() => {
    const input = document.querySelector('input[type="file"][data-oracle-upload-idx="${idx}"]');
    if (!(input instanceof HTMLInputElement)) {
      return { names: [], value: '', count: 0 };
    }
    return {
      names: Array.from(input.files || []).map((file) => file?.name ?? '').filter(Boolean),
      value: input.value || '',
      count: Array.from(input.files || []).length,
    };
  })()`;

  const parseInputSnapshot = (value: unknown) => {
    const snapshot = value as { names?: string[]; value?: string; count?: number } | undefined;
    const names = Array.isArray(snapshot?.names) ? (snapshot?.names ?? []) : [];
    const valueText = typeof snapshot?.value === "string" ? snapshot.value : "";
    const count = typeof snapshot?.count === "number" ? snapshot.count : names.length;
    return {
      names,
      value: valueText,
      count: Number.isFinite(count) ? count : names.length,
    };
  };

  const readInputSnapshot = async (idx: number) => {
    const snapshot = await runtime
      .evaluate({ expression: inputSnapshotFor(idx), returnByValue: true })
      .then((res) => parseInputSnapshot(res?.result?.value))
      .catch(() => parseInputSnapshot(undefined));
    return snapshot;
  };

  const snapshotMatchesExpected = (snapshot: { names: string[]; value: string }): boolean => {
    const nameMatch = snapshot.names.some((name) => matchesExpectedName(name));
    return nameMatch || Boolean(snapshot.value && matchesExpectedName(snapshot.value));
  };

  const inputSignalsFor = (
    baseline: { names: string[]; value: string; count: number },
    current: { names: string[]; value: string; count: number },
  ) => {
    const baselineCount = baseline.count ?? baseline.names.length;
    const currentCount = current.count ?? current.names.length;
    const countDelta = currentCount > baselineCount;
    const valueDelta = Boolean(current.value) && current.value !== baseline.value;
    const baselineEmpty = baselineCount === 0 && !baseline.value;
    const nameMatch =
      current.names.some((name) => matchesExpectedName(name)) ||
      (current.value && matchesExpectedName(current.value));
    const touched = nameMatch || countDelta || (baselineEmpty && valueDelta);
    return {
      touched,
      nameMatch,
      countDelta,
      valueDelta,
    };
  };

  const composerSnapshotFor = (idx: number) => `(() => {
    const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
    const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const findPromptNode = () => {
      for (const selector of promptSelectors) {
        const nodes = Array.from(document.querySelectorAll(selector));
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) return node;
        }
      }
      for (const selector of promptSelectors) {
        const node = document.querySelector(selector);
        if (node) return node;
      }
      return null;
    };
    const composerAttachmentSelectors = [
      'input[type="file"]',
      '[data-testid*="attachment"]',
      '[data-testid*="upload"]',
      '[aria-label*="Remove"]',
      '[aria-label*="remove"]',
    ];
    const locateComposerRoot = () => {
      const promptNode = findPromptNode();
      if (promptNode) {
        const initial =
          promptNode.closest('[data-testid*="composer"]') ??
          promptNode.closest('form') ??
          promptNode.parentElement ??
          document.body;
        let current = initial;
        let fallback = initial;
        while (current && current !== document.body) {
          const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
          if (hasSend) {
            fallback = current;
            const hasAttachment = composerAttachmentSelectors.some((selector) => current.querySelector(selector));
            if (hasAttachment) {
              return current;
            }
          }
          current = current.parentElement;
        }
        return fallback ?? initial;
      }
      return document.querySelector('form') ?? document.body;
    };
    const root = locateComposerRoot();
    const scope = (() => {
      if (!root) return document.body;
      const parent = root.parentElement;
      const parentHasSend = parent && sendSelectors.some((selector) => parent.querySelector(selector));
      return parentHasSend ? parent : root;
    })();
    const chipContainer = scope ?? document;
    const chipSelector = '[data-testid*="attachment"],[data-testid*="chip"],[data-testid*="upload"],[aria-label*="Remove"],[aria-label*="remove"]';
    const chips = Array.from(chipContainer.querySelectorAll(chipSelector))
      .slice(0, 20)
      .map((node) => ({
        text: (node.textContent || '').trim(),
        aria: node.getAttribute?.('aria-label') ?? '',
        title: node.getAttribute?.('title') ?? '',
        testid: node.getAttribute?.('data-testid') ?? '',
      }));
    const uploadingSelectors = ${JSON.stringify(UPLOAD_STATUS_SELECTORS)};
    const uploading = uploadingSelectors.some((selector) => {
      return Array.from(document.querySelectorAll(selector)).some((node) => {
        const ariaBusy = node.getAttribute?.('aria-busy');
        const dataState = node.getAttribute?.('data-state');
        if (ariaBusy === 'true' || dataState === 'loading' || dataState === 'uploading' || dataState === 'pending') {
          return true;
        }
        const text = node.textContent?.toLowerCase?.() ?? '';
        return /\\buploading\\b/.test(text) || /\\bprocessing\\b/.test(text);
      });
    });
    const input = document.querySelector('input[type="file"][data-oracle-upload-idx="${idx}"]');
    const inputNames =
      input instanceof HTMLInputElement
        ? Array.from(input.files || []).map((f) => f?.name ?? '').filter(Boolean)
        : [];
    const composerText = (chipContainer.innerText || '').toLowerCase();
    return {
      chipCount: chipContainer.querySelectorAll(chipSelector).length,
      chips,
      inputNames,
      composerText,
      uploading,
    };
  })()`;

  let confirmedAttachment = false;
  let lastInputNames: string[] = [];
  let lastInputValue = "";
  let finalSnapshot: {
    chipCount: number;
    chips: Array<Record<string, string>>;
    inputNames: string[];
    composerText: string;
    uploading: boolean;
  } | null = null;
  const resolveInputNameCandidates = () => {
    const snapshot = finalSnapshot as { inputNames?: string[] } | null;
    const snapshotNames = snapshot?.inputNames;
    if (Array.isArray(snapshotNames) && snapshotNames.length > 0) {
      return snapshotNames;
    }
    return lastInputNames;
  };
  for (let orderIndex = 0; orderIndex < candidateOrder.length; orderIndex += 1) {
    const idx = candidateOrder[orderIndex];
    const queuedSignals = await readAttachmentSignals(expectedName);
    if (isExpectedSatisfied(queuedSignals)) {
      confirmedAttachment = true;
      break;
    }
    const resultNode = await dom.querySelector({
      nodeId: documentNode.root.nodeId,
      selector: `input[type="file"][data-oracle-upload-idx="${idx}"]`,
    });
    if (!resultNode?.nodeId) {
      continue;
    }
    const baselineInputSnapshot = await readInputSnapshot(idx);

    const gatherSignals = async (waitMs = attachmentUiSignalWaitMs) => {
      const signalResult = await waitForAttachmentUiSignal(waitMs);
      const postInputSnapshot = await readInputSnapshot(idx);
      const postInputSignals = inputSignalsFor(baselineInputSnapshot, postInputSnapshot);
      const snapshot = await runtime
        .evaluate({ expression: composerSnapshotFor(idx), returnByValue: true })
        .then(
          (res) =>
            res?.result?.value as {
              chipCount?: number;
              chips?: Array<Record<string, string>>;
              inputNames?: string[];
              composerText?: string;
              uploading?: boolean;
            },
        )
        .catch(() => undefined);
      if (snapshot) {
        finalSnapshot = {
          chipCount: Number(snapshot.chipCount ?? 0),
          chips: Array.isArray(snapshot.chips) ? snapshot.chips : [],
          inputNames: Array.isArray(snapshot.inputNames) ? snapshot.inputNames : [],
          composerText: typeof snapshot.composerText === "string" ? snapshot.composerText : "",
          uploading: Boolean(snapshot.uploading),
        };
      }
      lastInputNames = postInputSnapshot.names;
      lastInputValue = postInputSnapshot.value;
      return { signalResult, postInputSignals };
    };

    const evaluateSignals = async (
      signalResult: Awaited<ReturnType<typeof waitForAttachmentUiSignal>>,
      postInputSignals: ReturnType<typeof inputSignalsFor>,
      immediateInputMatch: boolean,
    ) => {
      const expectedSatisfied =
        Boolean(signalResult?.expectedSatisfied) ||
        (signalResult?.signals ? isExpectedSatisfied(signalResult.signals) : false);
      const inputNameCandidates = resolveInputNameCandidates();
      const inputHasFile =
        inputNameCandidates.some((name) => matchesExpectedName(name)) ||
        (lastInputValue && matchesExpectedName(lastInputValue));
      const uiDirect = expectedSatisfied;
      if (uiDirect) {
        return { status: "ui" as const };
      }
      const postSignals = await readAttachmentSignals(expectedName);
      if (isExpectedSatisfied(postSignals)) {
        return { status: "ui" as const };
      }
      const inputSignal =
        immediateInputMatch ||
        postInputSignals.touched ||
        Boolean(signalResult?.signals?.input) ||
        Boolean(signalResult?.inputDelta) ||
        inputHasFile ||
        postSignals.input ||
        hasInputDelta(postSignals);
      if (inputSignal) {
        return { status: "input" as const };
      }
      return { status: "none" as const };
    };

    const runInputAttempt = async (mode: "set" | "transfer") => {
      let immediateInputSnapshot = await readInputSnapshot(idx);
      let hasExpectedFile = snapshotMatchesExpected(immediateInputSnapshot);
      if (!hasExpectedFile) {
        if (mode === "set") {
          logInjection();
          await dom.setFileInputFiles({ nodeId: resultNode.nodeId, files: [attachment.path] });
        } else {
          const selector = `input[type="file"][data-oracle-upload-idx="${idx}"]`;
          try {
            await transferAttachmentViaDataTransfer(
              runtime,
              attachment,
              selector,
              injectionLogged
                ? undefined
                : {
                    logger,
                    attachmentIndex,
                    totalCount: attachmentTotal,
                  },
            );
            injectionLogged = true;
          } catch (error) {
            logger(
              `Attachment data transfer failed: ${(error as Error)?.message ?? String(error)}`,
            );
          }
        }
        immediateInputSnapshot = await readInputSnapshot(idx);
        hasExpectedFile = snapshotMatchesExpected(immediateInputSnapshot);
      }
      const immediateSignals = inputSignalsFor(baselineInputSnapshot, immediateInputSnapshot);
      lastInputNames = immediateInputSnapshot.names;
      lastInputValue = immediateInputSnapshot.value;
      const immediateInputMatch = immediateSignals.touched || hasExpectedFile;

      const signalState = await gatherSignals();
      const evaluation = await evaluateSignals(
        signalState.signalResult,
        signalState.postInputSignals,
        immediateInputMatch,
      );
      return { evaluation, signalState, immediateInputMatch };
    };

    const dispatchInputEvents = async () => {
      await runtime
        .evaluate({
          expression: `(() => {
              const input = document.querySelector('input[type="file"][data-oracle-upload-idx="${idx}"]');
              if (!(input instanceof HTMLInputElement)) return false;
              try {
                input.dispatchEvent(new Event('input', { bubbles: true }));
                input.dispatchEvent(new Event('change', { bubbles: true }));
                return true;
              } catch {
                return false;
              }
            })()`,
          returnByValue: true,
        })
        .catch(() => undefined);
    };

    let result = await runInputAttempt("set");
    if (result.evaluation.status === "ui") {
      confirmedAttachment = true;
      break;
    }
    if (result.evaluation.status === "input") {
      await dispatchInputEvents();
      await delay(150);
      const forcedState = await gatherSignals(1_500);
      const forcedEvaluation = await evaluateSignals(
        forcedState.signalResult,
        forcedState.postInputSignals,
        result.immediateInputMatch,
      );
      if (forcedEvaluation.status === "ui") {
        confirmedAttachment = true;
        break;
      }
      logger("Attachment input set; retrying with data transfer to trigger ChatGPT upload.");
      await dom.setFileInputFiles({ nodeId: resultNode.nodeId, files: [] }).catch(() => undefined);
      await delay(150);
      result = await runInputAttempt("transfer");
      if (result.evaluation.status === "ui") {
        confirmedAttachment = true;
        break;
      }
    }

    const lateSignals = await readAttachmentSignals(expectedName);
    if (isExpectedSatisfied(lateSignals)) {
      confirmedAttachment = true;
      break;
    }

    logger("Attachment not acknowledged after file input set; retrying with data transfer.");
    result = await runInputAttempt("transfer");
    if (result.evaluation.status === "ui") {
      confirmedAttachment = true;
      break;
    }
    if (orderIndex < candidateOrder.length - 1) {
      await dom.setFileInputFiles({ nodeId: resultNode.nodeId, files: [] }).catch(() => undefined);
      await delay(150);
    }
  }
  if (confirmedAttachment) {
    const inputNameCandidates = resolveInputNameCandidates();
    const inputHasFile =
      inputNameCandidates.some((name) => matchesExpectedName(name)) ||
      (lastInputValue && matchesExpectedName(lastInputValue));
    logInjectionFinished();
    await waitForAttachmentVisible(runtime, expectedName, attachmentUiTimeoutMs, logger);
    logger(
      inputHasFile
        ? "Attachment queued (UI anchored, file input confirmed)"
        : "Attachment queued (UI anchored)",
    );
    return true;
  }

  const inputNameCandidates = resolveInputNameCandidates();
  const inputHasFile =
    inputNameCandidates.some((name) => matchesExpectedName(name)) ||
    (lastInputValue && matchesExpectedName(lastInputValue));
  if (await waitForAttachmentAnchored(runtime, expectedName, attachmentUiTimeoutMs)) {
    logInjectionFinished();
    await waitForAttachmentVisible(runtime, expectedName, attachmentUiTimeoutMs, logger);
    logger(
      inputHasFile
        ? "Attachment queued (UI anchored, file input confirmed)"
        : "Attachment queued (UI anchored)",
    );
    return true;
  }

  if (inputHasFile) {
    // CDP can populate input.files even when ChatGPT's React handler rejects
    // the change or the upload fails. Sending on that evidence turns a bounded
    // context review into a successful-looking answer over an unknown subset of
    // its files, so this is a safe pre-submission refusal, never a soft success.
    throw new BrowserAutomationError(
      "Attachment input accepted the file but ChatGPT did not acknowledge the upload.",
      { stage: "upload-attachment", code: "attachment-unconfirmed", expectedName },
    );
  }

  await logDomFailure(runtime, logger, "file-upload-missing");
  throw new Error("Attachment did not register with the ChatGPT composer in time.");
}

export async function clearComposerAttachments(
  Runtime: ChromeClient["Runtime"],
  timeoutMs: number,
  logger?: BrowserLogger,
): Promise<void> {
  const deadline = Date.now() + Math.max(0, timeoutMs);
  const expression = `(() => {
    const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
    const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const findPromptNode = () => {
      for (const selector of promptSelectors) {
        const nodes = Array.from(document.querySelectorAll(selector));
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) return node;
        }
      }
      for (const selector of promptSelectors) {
        const node = document.querySelector(selector);
        if (node) return node;
      }
      return null;
    };
    const attachmentSelectors = [
      'input[type="file"]',
      '[data-testid*="attachment"]',
      '[data-testid*="upload"]',
      '[aria-label*="Remove"]',
      '[aria-label*="remove"]',
    ];
    const locateComposerRoot = () => {
      const promptNode = findPromptNode();
      if (promptNode) {
        const initial =
          promptNode.closest('[data-testid*="composer"]') ??
          promptNode.closest('form') ??
          promptNode.parentElement ??
          document.body;
        let current = initial;
        let fallback = initial;
        while (current && current !== document.body) {
          const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
          if (hasSend) {
            fallback = current;
            const hasAttachment = attachmentSelectors.some((selector) => current.querySelector(selector));
            if (hasAttachment) {
              return current;
            }
          }
          current = current.parentElement;
        }
        return fallback ?? initial;
      }
      return document.querySelector('form') ?? document.body;
    };
    const root = locateComposerRoot();
    const scope = (() => {
      if (!root) return document.body;
      const parent = root.parentElement;
      const parentHasSend = parent && sendSelectors.some((selector) => parent.querySelector(selector));
      return parentHasSend ? parent : root;
    })();
    const removeSelectors = [
      '[aria-label="Remove file"]',
      'button[aria-label="Remove file"]',
      '[aria-label*="Remove file"]',
      '[aria-label*="remove file"]',
      '[data-testid*="remove-attachment"]',
      '[data-testid*="attachment-remove"]',
    ];
    const visible = (el) => {
      if (!(el instanceof HTMLElement)) return false;
      const rect = el.getBoundingClientRect();
      return rect.width > 0 && rect.height > 0;
    };
    const removeButtons = scope
      ? Array.from(scope.querySelectorAll(removeSelectors.join(','))).filter(visible)
      : [];
    for (const button of removeButtons.slice(0, 20)) {
      try {
        if (button instanceof HTMLButtonElement) {
          // Ensure remove buttons never submit the composer form.
          button.type = 'button';
        }
        button.click();
      } catch {}
    }
    const chipCount = removeButtons.length;
    const inputs = scope ? Array.from(scope.querySelectorAll('input[type="file"]')) : [];
    let inputCount = 0;
    for (const input of inputs) {
      if (!(input instanceof HTMLInputElement)) continue;
      inputCount += Array.from(input.files || []).length;
      try { input.value = ''; } catch {}
    }
    const hadAttachments = chipCount > 0 || inputCount > 0 || removeButtons.length > 0;
    return { removeClicks: removeButtons.length, chipCount, inputCount, hadAttachments };
  })()`;

  let sawAttachments = false;
  let lastState: { chipCount?: number; inputCount?: number } | null = null;
  while (Date.now() < deadline) {
    const response = await Runtime.evaluate({ expression, returnByValue: true });
    const value = response.result?.value as
      | { removeClicks?: number; chipCount?: number; inputCount?: number; hadAttachments?: boolean }
      | undefined;
    if (value?.hadAttachments) {
      sawAttachments = true;
    }
    const chipCount = typeof value?.chipCount === "number" ? value.chipCount : 0;
    const inputCount = typeof value?.inputCount === "number" ? value.inputCount : 0;
    lastState = { chipCount, inputCount };
    if (chipCount === 0 && inputCount === 0) {
      return;
    }
    await delay(250);
  }
  if (sawAttachments) {
    logger?.(
      `Attachment cleanup timed out; still saw ${lastState?.chipCount ?? 0} chips and ${lastState?.inputCount ?? 0} inputs.`,
    );
    throw new Error(
      "Existing attachments still present in composer; aborting to avoid duplicate uploads.",
    );
  }
}

export async function waitForAttachmentCompletion(
  Runtime: ChromeClient["Runtime"],
  timeoutMs: number,
  expectedNames: string[] = [],
  logger?: BrowserLogger,
): Promise<void> {
  const startedAt = Date.now();
  const deadline = startedAt + Math.max(0, timeoutMs);
  const expectedNormalized = expectedNames.map((name) => name.toLowerCase());
  let attachmentMatchSince: number | null = null;
  let lastHeartbeatAt = startedAt;
  logger?.(
    `[browser] Waiting for attachment readiness: expected=${expectedNormalized.length} file${expectedNormalized.length === 1 ? "" : "s"}`,
  );
  const expression = `(() => {
    const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
    const findPromptNode = () => {
      for (const selector of promptSelectors) {
        const nodes = Array.from(document.querySelectorAll(selector));
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) return node;
        }
      }
      for (const selector of promptSelectors) {
        const node = document.querySelector(selector);
        if (node) return node;
      }
      return null;
    };
    const attachmentSelectors = [
      'input[type="file"]',
      '[data-testid*="attachment"]',
      '[data-testid*="upload"]',
      '[aria-label*="Remove"]',
      '[aria-label*="remove"]',
    ];
    const locateComposerRoot = () => {
      const promptNode = findPromptNode();
      if (promptNode) {
        const initial =
          promptNode.closest('[data-testid*="composer"]') ??
          promptNode.closest('form') ??
          promptNode.parentElement ??
          document.body;
        let current = initial;
        let fallback = initial;
        while (current && current !== document.body) {
          const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
          if (hasSend) {
            fallback = current;
            const hasAttachment = attachmentSelectors.some((selector) => current.querySelector(selector));
            if (hasAttachment) {
              return current;
            }
          }
          current = current.parentElement;
        }
        return fallback ?? initial;
      }
      return document.querySelector('form') ?? document.body;
    };
    const composerRoot = locateComposerRoot();
    const composerScope = (() => {
      if (!composerRoot) return document;
      const parent = composerRoot.parentElement;
      const parentHasSend = parent && sendSelectors.some((selector) => parent.querySelector(selector));
      return parentHasSend ? parent : composerRoot;
    })();
    let button = null;
    for (const selector of sendSelectors) {
      button = document.querySelector(selector);
      if (button) break;
    }
    const disabled = button
      ? button.hasAttribute('disabled') ||
        button.getAttribute('aria-disabled') === 'true' ||
        button.getAttribute('data-disabled') === 'true' ||
        window.getComputedStyle(button).pointerEvents === 'none'
      : null;
    const uploadingSelectors = ${JSON.stringify(UPLOAD_STATUS_SELECTORS)};
    const uploading = uploadingSelectors.some((selector) => {
      return Array.from(document.querySelectorAll(selector)).some((node) => {
        const ariaBusy = node.getAttribute?.('aria-busy');
        const dataState = node.getAttribute?.('data-state');
        if (ariaBusy === 'true' || dataState === 'loading' || dataState === 'uploading' || dataState === 'pending') {
          return true;
        }
        // Avoid false positives from user prompts ("upload:") or generic UI copy; only treat explicit progress strings as uploading.
        const text = node.textContent?.toLowerCase?.() ?? '';
        return /\buploading\b/.test(text) || /\bprocessing\b/.test(text);
      });
    });
    const attachmentChipSelectors = [
      '[data-testid*="chip"]',
      '[data-testid*="attachment"]',
      '[data-testid*="upload"]',
      '[data-testid*="file"]',
      '[aria-label*="Remove"]',
      'button[aria-label*="Remove"]',
    ];
    const attachedNames = [];
    const attachedNodes = new Set();
    for (const selector of attachmentChipSelectors) {
      for (const node of Array.from(composerScope.querySelectorAll(selector))) {
        if (!node) continue;
        const canonical =
          node.closest?.('[data-testid*="chip"],[data-testid*="attachment"],[data-testid*="upload"],[data-testid*="file"],[aria-label*="Remove"]') ??
          node;
        if (attachedNodes.has(canonical)) continue;
        attachedNodes.add(canonical);
        const text = canonical.textContent ?? '';
        const aria = canonical.getAttribute?.('aria-label') ?? '';
        const title = canonical.getAttribute?.('title') ?? '';
        const parentText = canonical.parentElement?.innerText ?? '';
        const ancestorText = canonical.parentElement?.parentElement?.innerText ?? '';
        const labels = [text, aria, title, parentText, ancestorText]
          .map((value) => value?.toLowerCase?.() ?? '')
          .filter(Boolean);
        attachedNames.push(...labels);
      }
    }

    const inputNames = [];
    const inputScope = composerScope ? Array.from(composerScope.querySelectorAll('input[type="file"]')) : [];
    const inputNodes = [];
    const inputSeen = new Set();
    for (const el of [...inputScope, ...Array.from(document.querySelectorAll('input[type="file"]'))]) {
      if (!inputSeen.has(el)) {
        inputSeen.add(el);
        inputNodes.push(el);
      }
    }
    for (const input of inputNodes) {
      if (!(input instanceof HTMLInputElement) || !input.files?.length) continue;
      for (const file of Array.from(input.files)) {
        if (file?.name) inputNames.push(file.name.toLowerCase());
      }
    }
    const countRegex = /(?:^|\\b)(\\d+)\\s+(?:files?|attachments?)\\b/;
    const fileCountSelectors = [
      'button',
      '[role="button"]',
      '[data-testid*="file"]',
      '[data-testid*="upload"]',
      '[data-testid*="attachment"]',
      '[data-testid*="chip"]',
      '[aria-label*="file"]',
      '[title*="file"]',
      '[aria-label*="attachment"]',
      '[title*="attachment"]',
    ].join(',');
    const collectFileCount = (nodes) => {
      let count = 0;
      for (const node of nodes) {
        if (!(node instanceof HTMLElement)) continue;
        if (node.matches('textarea,input,[contenteditable="true"]')) continue;
        const dataTestId = node.getAttribute?.('data-testid') ?? '';
        const aria = node.getAttribute?.('aria-label') ?? '';
        const title = node.getAttribute?.('title') ?? '';
        const tooltip =
          node.getAttribute?.('data-tooltip') ?? node.getAttribute?.('data-tooltip-content') ?? '';
        const text = node.textContent ?? '';
        const parent = node.parentElement;
        const parentText = parent?.textContent ?? '';
        const parentAria = parent?.getAttribute?.('aria-label') ?? '';
        const parentTitle = parent?.getAttribute?.('title') ?? '';
        const parentTooltip =
          parent?.getAttribute?.('data-tooltip') ?? parent?.getAttribute?.('data-tooltip-content') ?? '';
        const parentTestId = parent?.getAttribute?.('data-testid') ?? '';
        const candidates = [
          text,
          aria,
          title,
          tooltip,
          dataTestId,
          parentText,
          parentAria,
          parentTitle,
          parentTooltip,
          parentTestId,
        ];
        let hasFileHint = false;
        for (const raw of candidates) {
          if (!raw) continue;
          const lowered = String(raw).toLowerCase();
          if (lowered.includes('file') || lowered.includes('attachment')) {
            hasFileHint = true;
            break;
          }
        }
        if (!hasFileHint) continue;
        for (const raw of candidates) {
          if (!raw) continue;
          const match = String(raw).toLowerCase().match(countRegex);
          if (match) {
            const parsed = Number(match[1]);
            if (Number.isFinite(parsed)) {
              count = Math.max(count, parsed);
            }
          }
        }
      }
      return count;
    };
    const localFileCountNodes = composerScope
      ? Array.from(composerScope.querySelectorAll(fileCountSelectors))
      : [];
    let fileCount = collectFileCount(localFileCountNodes);
    if (!fileCount) {
      fileCount = collectFileCount(Array.from(document.querySelectorAll(fileCountSelectors)));
    }
    const filesAttached = attachedNames.length > 0 || fileCount > 0;
    return {
      state: button ? (disabled ? 'disabled' : 'ready') : 'missing',
      uploading,
      filesAttached,
      attachedNames,
      inputNames,
      fileCount,
    };
  })()`;
  while (Date.now() < deadline) {
    const response = await Runtime.evaluate({ expression, returnByValue: true });
    const { result } = response;
    const value = result?.value as
      | {
          state?: string;
          uploading?: boolean;
          filesAttached?: boolean;
          attachedNames?: string[];
          inputNames?: string[];
          fileCount?: number;
        }
      | undefined;
    const now = Date.now();
    if (now - lastHeartbeatAt >= 15_000) {
      const attachedCount = value
        ? Math.max(
            typeof value.fileCount === "number" ? value.fileCount : 0,
            Array.isArray(value.attachedNames) ? new Set(value.attachedNames).size : 0,
            Array.isArray(value.inputNames) ? value.inputNames.length : 0,
          )
        : 0;
      logger?.(
        `[browser] Waiting for attachment readiness - ${Math.floor((now - startedAt) / 1000)}s elapsed; attached=${attachedCount}; expected=${expectedNormalized.length}`,
      );
      lastHeartbeatAt = now;
    }
    if (value) {
      const attachedNames = (value.attachedNames ?? [])
        .map((name) => name.toLowerCase().replace(/\s+/g, " ").trim())
        .filter(Boolean);
      const matchesExpected = (expected: string, used: Set<number>): boolean => {
        const baseName = expected.split("/").pop()?.split("\\").pop() ?? expected;
        const normalizedExpected = baseName.toLowerCase().replace(/\s+/g, " ").trim();
        const expectedNoExt = normalizedExpected.replace(/\.[a-z0-9]{1,10}$/i, "");
        const index = attachedNames.findIndex((raw, candidateIndex) => {
          if (used.has(candidateIndex)) return false;
          if (raw.includes(normalizedExpected)) return true;
          return expectedNoExt.length >= 6 && raw.includes(expectedNoExt);
        });
        if (index < 0) return false;
        used.add(index);
        return true;
      };
      const used = new Set<number>();
      const missing = expectedNormalized.filter((expected) => !matchesExpected(expected, used));
      if (missing.length === 0) {
        const stableThresholdMs = value.uploading ? 3000 : 1500;
        if (attachmentMatchSince === null) {
          attachmentMatchSince = Date.now();
        }
        const stable = Date.now() - attachmentMatchSince > stableThresholdMs;
        if (stable && value.state === "ready") {
          return;
        }
      } else {
        attachmentMatchSince = null;
      }
    }
    await delay(250);
  }
  logger?.("[browser] Attachment readiness timed out before the composer became ready.");
  await logDomFailure(Runtime, logger ?? (() => {}), "file-upload-timeout");
  throw new Error("Attachments did not finish uploading before timeout.");
}

function attachmentLabelMatchesExpected(expectedName: string, label: string): boolean {
  const expectedPath = String(expectedName || "").replace(/\\/g, "/");
  const expectedBase = path
    .basename(expectedPath)
    .toLowerCase()
    .replace(/…/g, "...")
    .replace(/\s+/g, "")
    .trim();
  const normalizedLabel = String(label || "")
    .toLowerCase()
    .replace(/…/g, "...")
    .replace(/\s+/g, "")
    .trim();
  if (!expectedBase || !normalizedLabel) return false;
  if (normalizedLabel.includes(expectedBase)) return true;

  const extension = path.extname(expectedBase);
  const stem = extension ? expectedBase.slice(0, -extension.length) : expectedBase;
  if (!stem) return false;

  // ChatGPT can add a content hash to the flattened filename. Match the
  // expected stem and extension as a filename, without relying on its path.
  if (extension) {
    const hashedFilename = new RegExp(
      `${stem.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}(?:[-_]{1,2}[a-z0-9]{6,64})?${extension.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")}`,
    );
    if (hashedFilename.test(normalizedLabel)) return true;
  }

  // A long stem is distinctive evidence even when the chip has an adjacent
  // "File"/"Document" affordance or the path has been flattened.
  if (stem.length >= 6 && normalizedLabel.includes(stem)) return true;

  // If the UI elides part of a filename, require visible filename material
  // around the ellipsis rather than accepting an arbitrary short substring.
  if (!normalizedLabel.includes("...")) return false;
  const prefixLength = Math.max(3, Math.min(8, Math.ceil(stem.length / 2)));
  const suffixLength = Math.max(3, Math.min(8, Math.floor(stem.length / 2)));
  const prefix = stem.slice(0, prefixLength);
  const suffix = stem.slice(-suffixLength);
  const prefixIndex = normalizedLabel.indexOf(prefix);
  const suffixIndex = normalizedLabel.lastIndexOf(suffix);
  if (
    stem.length >= 6 &&
    prefixIndex >= 0 &&
    suffixIndex > prefixIndex + prefix.length &&
    normalizedLabel.slice(prefixIndex + prefix.length, suffixIndex).includes("...")
  ) {
    return true;
  }
  if (normalizedLabel.includes(`${stem}...`) || normalizedLabel.includes(`${prefix}...`)) {
    return true;
  }
  return false;
}

export async function waitForUserTurnAttachments(
  Runtime: ChromeClient["Runtime"],
  expectedNames: string[],
  timeoutMs: number,
  logger?: BrowserLogger,
  options?: {
    minTurnIndex?: number;
    expectedPrompt?: string;
    expectedConversationId?: string;
  },
): Promise<boolean> {
  if (!expectedNames || expectedNames.length === 0) {
    return true;
  }

  const expectedNormalized = expectedNames.map((name) => String(name || ""));
  const minTurnIndex =
    typeof options?.minTurnIndex === "number" && Number.isFinite(options.minTurnIndex)
      ? Math.max(0, Math.floor(options.minTurnIndex))
      : null;
  const expectedPromptPrefix = options?.expectedPrompt
    ? options.expectedPrompt.toLowerCase().replace(/\s+/g, " ").trim().slice(0, 80)
    : "";
  const expectedConversationId =
    typeof options?.expectedConversationId === "string" &&
    options.expectedConversationId.trim().length > 0
      ? options.expectedConversationId.trim()
      : null;
  const expression = buildUserTurnAttachmentExpression({
    minTurnIndex,
    expectedPromptPrefix,
    expectedConversationId,
  });

  const deadline = Date.now() + timeoutMs;
  let sawAttachmentUi = false;
  while (Date.now() < deadline) {
    const { result } = await Runtime.evaluate({ expression, returnByValue: true });
    const value = result?.value as
      | {
          ok?: boolean;
          attachmentLabels?: string[];
          hasAttachmentUi?: boolean;
          promptMatches?: boolean;
          turnIndex?: number;
          conversationMismatch?: boolean;
        }
      | undefined;
    if (!value?.ok) {
      if (value?.conversationMismatch && logger?.verbose) {
        logger("User-turn attachment verification ignored mismatched conversation.");
      }
      await delay(200);
      continue;
    }
    if (value.hasAttachmentUi) {
      sawAttachmentUi = true;
    }
    const attachmentLabels = Array.isArray(value.attachmentLabels)
      ? value.attachmentLabels.filter((label) => typeof label === "string")
      : [];
    const promptMatches = expectedPromptPrefix ? value.promptMatches !== false : true;
    const used = new Set<number>();
    const missing = expectedNormalized.filter((expected) => {
      const index = attachmentLabels.findIndex((label, candidateIndex) => {
        if (used.has(candidateIndex)) return false;
        return attachmentLabelMatchesExpected(expected, label);
      });
      if (index < 0) return true;
      used.add(index);
      return false;
    });
    if (promptMatches && missing.length === 0) {
      return true;
    }
    await delay(250);
  }

  if (!sawAttachmentUi) {
    logger?.("Sent user message did not expose attachment UI; skipping attachment verification.");
    return false;
  }

  logger?.("Sent user message did not show expected attachment names in time.");
  await logDomFailure(Runtime, logger ?? (() => {}), "attachment-missing-user-turn");
  throw new Error("Attachment was not present on the sent user message.");
}

function buildUserTurnAttachmentExpression(options: {
  minTurnIndex: number | null;
  expectedPromptPrefix: string;
  expectedConversationId: string | null;
}): string {
  const minTurnLiteral = options.minTurnIndex === null ? "null" : String(options.minTurnIndex);
  const expectedPromptLiteral = JSON.stringify(options.expectedPromptPrefix);
  const expectedConversationLiteral = options.expectedConversationId
    ? JSON.stringify(options.expectedConversationId)
    : "null";
  return `(() => {
    const MIN_TURN_INDEX = ${minTurnLiteral};
    const EXPECTED_PROMPT_PREFIX = ${expectedPromptLiteral};
    const EXPECTED_CONVERSATION_ID = ${expectedConversationLiteral};
    const currentHref = typeof location === 'object' && location.href ? location.href : '';
    const currentConversationId = currentHref.match(/\\/c\\/([a-zA-Z0-9-]+)/)?.[1] ?? null;
    if (
      EXPECTED_CONVERSATION_ID &&
      currentConversationId &&
      currentConversationId !== EXPECTED_CONVERSATION_ID
    ) {
      return { ok: false, conversationMismatch: true };
    }
    const turns = ${buildConversationTurnListExpression()};
    const userTurns = turns.map((node, index) => ({ node, index })).filter(({ node }) => {
      const attr = (node.getAttribute('data-message-author-role') || node.getAttribute('data-turn') || node.dataset?.turn || '').toLowerCase();
      if (attr === 'user') return true;
      return Boolean(node.querySelector('[data-message-author-role="user"]'));
    });
    const eligibleTurns =
      MIN_TURN_INDEX === null ? userTurns : userTurns.filter(({ index }) => index >= MIN_TURN_INDEX);
    const lastUser = eligibleTurns[eligibleTurns.length - 1];
    if (!lastUser) return { ok: false };
    const text = (lastUser.node.innerText || '').toLowerCase().replace(/\\s+/g, ' ').trim();
    const textPrefix = text.slice(0, Math.min(text.length, EXPECTED_PROMPT_PREFIX.length));
    const promptMatches =
      !EXPECTED_PROMPT_PREFIX ||
      (text.length > 0 &&
        (text.includes(EXPECTED_PROMPT_PREFIX) ||
          (textPrefix.length > 0 && EXPECTED_PROMPT_PREFIX.includes(textPrefix))));
    const attrs = Array.from(lastUser.node.querySelectorAll('[aria-label],[title]')).map((el) => {
      const aria = el.getAttribute('aria-label') || '';
      const title = el.getAttribute('title') || '';
      return (aria + ' ' + title).trim().toLowerCase();
    }).filter(Boolean);
    const attachmentSelectors = [
      '[data-testid*="attachment"]',
      '[data-testid*="upload"]',
      '[data-testid*="chip"]',
      '[aria-label*="file"]',
      '[aria-label*="attachment"]',
      '[title*="file"]',
      '[title*="attachment"]',
      '[class*="file-tile"][aria-label]',
    ];
    const attachmentNodes = Array.from(
      new Set(
        Array.from(lastUser.node.querySelectorAll(attachmentSelectors.join(','))).map(
          (node) =>
            node.closest?.(
              '[data-testid*="attachment"],[data-testid*="upload"],[data-testid*="chip"],[data-testid*="file"],[class*="file-tile"][aria-label]',
            ) ?? node,
      ),
      ),
    );
    const attachmentLabels = attachmentNodes.flatMap((node) => {
      const containingNodes = [node.parentElement, node.parentElement?.parentElement].filter(Boolean);
      const candidates = [
        node.textContent,
        node.getAttribute?.('aria-label'),
        node.getAttribute?.('title'),
        ...containingNodes.flatMap((containing) => [
          containing?.textContent,
          containing?.getAttribute?.('aria-label'),
          containing?.getAttribute?.('title'),
        ]),
      ];
      return candidates
        .filter((label) => typeof label === 'string' && label.trim().length > 0)
        .map((label) => label.toLowerCase().replace(/\\s+/g, ' ').trim());
    });
    const attachmentUiCount = attachmentNodes.length;
    const hasAttachmentUi =
      attachmentUiCount > 0 || attrs.some((attr) => attr.includes('file') || attr.includes('attachment'));
    const fileCountNodes = Array.from(lastUser.node.querySelectorAll('button,span,div,[aria-label],[title]'));
    const countRegex = /(?:^|\\b)(\\d+)\\s+(?:files?|attachments?)\\b/;
    let fileCount = 0;
    for (const node of fileCountNodes) {
      if (!(node instanceof HTMLElement)) continue;
      if (node.matches('textarea,input,[contenteditable="true"]')) continue;
      const dataTestId = node.getAttribute?.('data-testid') ?? '';
      const aria = node.getAttribute?.('aria-label') ?? '';
      const title = node.getAttribute?.('title') ?? '';
      const tooltip =
        node.getAttribute?.('data-tooltip') ?? node.getAttribute?.('data-tooltip-content') ?? '';
      const nodeText = node.textContent ?? '';
      const candidates = [nodeText, aria, title, tooltip, dataTestId];
      let hasFileHint = false;
      for (const raw of candidates) {
        if (!raw) continue;
        const lowered = String(raw).toLowerCase();
        if (lowered.includes('file') || lowered.includes('attachment')) {
          hasFileHint = true;
          break;
        }
      }
      if (!hasFileHint) continue;
      for (const raw of candidates) {
        if (!raw) continue;
        const match = String(raw).toLowerCase().match(countRegex);
        if (match) {
          const count = Number(match[1]);
          if (Number.isFinite(count)) {
            fileCount = Math.max(fileCount, count);
          }
        }
      }
    }
    return {
      ok: true,
      text,
      attrs,
      attachmentLabels,
      fileCount,
      hasAttachmentUi,
      attachmentUiCount,
      promptMatches,
      turnIndex: lastUser.index,
    };
  })()`;
}

export function buildUserTurnAttachmentExpressionForTest(options?: {
  minTurnIndex?: number | null;
  expectedPromptPrefix?: string;
  expectedConversationId?: string | null;
}): string {
  return buildUserTurnAttachmentExpression({
    minTurnIndex:
      typeof options?.minTurnIndex === "number" && Number.isFinite(options.minTurnIndex)
        ? Math.max(0, Math.floor(options.minTurnIndex))
        : null,
    expectedPromptPrefix: options?.expectedPromptPrefix ?? "",
    expectedConversationId:
      typeof options?.expectedConversationId === "string" &&
      options.expectedConversationId.trim().length > 0
        ? options.expectedConversationId.trim()
        : null,
  });
}

function buildAttachmentVisibleExpression(expectedName: string): string {
  return `(() => {
    const expected = ${JSON.stringify(expectedName)};
    const normalized = expected.toLowerCase();
    const normalizedNoExt = normalized.replace(/\\.[a-z0-9]{1,10}$/i, '');
    const matchNode = (node) => {
      if (!(node instanceof HTMLElement)) return false;
      if (node.tagName === 'INPUT' && node.type === 'file') return false;
      const text = node.textContent || '';
      const aria = node.getAttribute?.('aria-label') || '';
      const title = node.getAttribute?.('title') || '';
      return [text, aria, title].some((value) => {
        const lower = (value || '').toLowerCase();
        if (!lower) return false;
        if (lower.includes(normalized)) return true;
        if (normalizedNoExt.length >= 6 && lower.includes(normalizedNoExt)) return true;
        return false;
      });
    };

    const promptSelectors = ${JSON.stringify(INPUT_SELECTORS)};
    const sendSelectors = ${JSON.stringify(SEND_BUTTON_SELECTORS)};
    const findPromptNode = () => {
      for (const selector of promptSelectors) {
        const nodes = Array.from(document.querySelectorAll(selector));
        for (const node of nodes) {
          if (!(node instanceof HTMLElement)) continue;
          const rect = node.getBoundingClientRect();
          if (rect.width > 0 && rect.height > 0) return node;
        }
      }
      for (const selector of promptSelectors) {
        const node = document.querySelector(selector);
        if (node) return node;
      }
      return null;
    };
    const attachmentSelectors = [
      'input[type="file"]',
      '[data-testid*="attachment"]',
      '[data-testid*="chip"]',
      '[data-testid*="upload"]',
      '[data-testid*="file"]',
      '[aria-label*="Remove"]',
      '[aria-label*="remove"]',
    ];
    const locateComposerRoot = () => {
      const promptNode = findPromptNode();
      if (promptNode) {
        const initial =
          promptNode.closest('[data-testid*="composer"]') ??
          promptNode.closest('form') ??
          promptNode.parentElement ??
          document.body;
        let current = initial;
        let fallback = initial;
        while (current && current !== document.body) {
          const hasSend = sendSelectors.some((selector) => current.querySelector(selector));
          if (hasSend) {
            fallback = current;
            const hasAttachment = attachmentSelectors.some((selector) => current.querySelector(selector));
            if (hasAttachment) return current;
          }
          current = current.parentElement;
        }
        return fallback ?? initial;
      }
      return document.querySelector('form') ?? document.body;
    };
    const composerRoot = locateComposerRoot() ?? document.body;

    const attachmentMatch = ['[data-testid*="attachment"]','[data-testid*="chip"]','[data-testid*="upload"]','[data-testid*="file"]'].some((selector) =>
      Array.from(composerRoot.querySelectorAll(selector)).some(matchNode),
    );
    if (attachmentMatch) {
      return { found: true, source: 'attachments' };
    }

    const removeControls = Array.from(
      composerRoot.querySelectorAll('[aria-label*="Remove"],[aria-label*="remove"]'),
    );
    if (removeControls.some(matchNode)) {
      return { found: true, source: 'attachment-cards' };
    }

    return { found: false };
  })()`;
}

export function buildAttachmentVisibleExpressionForTest(expectedName: string): string {
  return buildAttachmentVisibleExpression(expectedName);
}

export async function waitForAttachmentVisible(
  Runtime: ChromeClient["Runtime"],
  expectedName: string,
  timeoutMs: number,
  logger?: BrowserLogger,
): Promise<void> {
  // Attachments can take a few seconds to render in the composer (headless/remote Chrome is slower),
  // so respect the caller-provided timeout instead of capping at 2s.
  const deadline = Date.now() + timeoutMs;
  const expression = buildAttachmentVisibleExpression(expectedName);
  while (Date.now() < deadline) {
    const { result } = await Runtime.evaluate({ expression, returnByValue: true });
    const value = result?.value as { found?: boolean } | undefined;
    if (value?.found) {
      return;
    }
    await delay(200);
  }
  logger?.("Attachment not visible in composer; giving up.");
  await logDomFailure(Runtime, logger ?? (() => {}), "attachment-visible");
  throw new Error("Attachment did not appear in ChatGPT composer.");
}

async function waitForAttachmentAnchored(
  Runtime: ChromeClient["Runtime"],
  expectedName: string,
  timeoutMs: number,
): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  const expression = `(() => {
    const normalized = ${JSON.stringify(expectedName.toLowerCase())};
    const normalizedNoExt = normalized.replace(/\\.[a-z0-9]{1,10}$/i, '');
    const matchesExpected = (value) => {
      const text = (value ?? '').toLowerCase();
      if (!text) return false;
      if (text.includes(normalized)) return true;
      if (normalizedNoExt.length >= 6 && text.includes(normalizedNoExt)) return true;
      if (text.includes('…') || text.includes('...')) {
        const marker = text.includes('…') ? '…' : '...';
        const [prefixRaw, suffixRaw] = text.split(marker);
        const prefix = (prefixRaw ?? '').toLowerCase();
        const suffix = (suffixRaw ?? '').toLowerCase();
        const target = normalizedNoExt.length >= 6 ? normalizedNoExt : normalized;
        const matchesPrefix = !prefix || target.includes(prefix);
        const matchesSuffix = !suffix || target.includes(suffix);
        return matchesPrefix && matchesSuffix;
      }
      return false;
    };


    const selectors = [
      '[data-testid*="attachment"]',
      '[data-testid*="chip"]',
      '[data-testid*="upload"]',
      '[aria-label*="Remove"]',
      'button[aria-label*="Remove"]',
      '[aria-label*="remove"]',
      'button[aria-label*="remove"]',
    ];
    for (const selector of selectors) {
      for (const node of Array.from(document.querySelectorAll(selector))) {
        if (node?.tagName === 'INPUT' && node?.type === 'file') continue;
        const text = node?.textContent || '';
        const aria = node?.getAttribute?.('aria-label') || '';
        const title = node?.getAttribute?.('title') || '';
        if ([text, aria, title].some(matchesExpected)) {
          return { found: true, text: (text || aria || title).toLowerCase() };
        }
      }
    }
    const cards = Array.from(document.querySelectorAll('[aria-label*="Remove"]')).map((btn) =>
      btn?.parentElement?.parentElement?.innerText?.toLowerCase?.() ?? '',
    );
    if (cards.some(matchesExpected)) {
      return { found: true, text: cards.find(matchesExpected) };
    }
    return { found: false };
  })()`;

  while (Date.now() < deadline) {
    const { result } = await Runtime.evaluate({ expression, returnByValue: true });
    if (result?.value?.found) {
      return true;
    }
    await delay(200);
  }
  return false;
}
