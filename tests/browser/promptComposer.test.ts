import { describe, expect, test, vi } from "vitest";
import {
  __test__ as promptComposer,
  clearPromptComposer,
  submitPrompt,
} from "../../src/browser/actions/promptComposer.js";
import { BrowserAutomationError } from "../../src/oracle/errors.js";
import { classifyGleanFailure } from "../../src/glean/result.js";
import {
  CONVERSATION_TURN_CONTAINER_SELECTOR,
  CONVERSATION_TURN_SELECTOR,
} from "../../src/browser/constants.js";
function delayedInsertionRuntime(options: {
  completionDelayMs: number;
  beforeCompletion?: () => void;
}) {
  let elapsed = 0;
  class FakeTextArea {
    value = "";
    ownerDocument: unknown;
    getBoundingClientRect() {
      return { width: 100, height: 20 };
    }
    focus() {}
  }
  const editor = new FakeTextArea();
  const replacement = new FakeTextArea();
  let activeEditor = editor;
  const document = {
    querySelector: () => activeEditor,
    createRange: () => ({ selectNodeContents() {}, collapse() {} }),
    getSelection: () => ({ removeAllRanges() {}, addRange() {} }),
    execCommand: () => false,
  };
  editor.ownerDocument = document;
  replacement.ownerDocument = document;
  const window: Record<string, unknown> = {};
  const location = { href: "https://chatgpt.com/c/oracle" };
  const performance = { now: () => elapsed };
  const delayedSetTimeout = (callback: () => void, delay: number) =>
    setTimeout(() => {
      elapsed += delay;
      callback();
    }, delay);
  const run = (expression: string) =>
    Function(
      "document",
      "window",
      "location",
      "performance",
      "setTimeout",
      "HTMLTextAreaElement",
      "HTMLInputElement",
      `return ${expression};`,
    )(document, window, location, performance, delayedSetTimeout, FakeTextArea, FakeTextArea);
  let callCount = 0;
  const runtime = {
    evaluate: vi.fn(({ expression }: { expression: string }) => {
      callCount += 1;
      if (callCount === 2) {
        return new Promise<{ result: { value: unknown } }>((resolve) => {
          delayedSetTimeout(() => {
            options.beforeCompletion?.();
            resolve({ result: { value: run(expression) } });
          }, options.completionDelayMs);
        });
      }
      return Promise.resolve({ result: { value: run(expression) } });
    }),
  };
  return {
    runtime,
    editor,
    replacement,
    location,
    replaceComposer: () => {
      activeEditor = replacement;
    },
  };
}
function submissionStateExpression(node: object) {
  class FakeTextArea {}
  class FakeInput {}
  let currentNode = node;
  const document = {
    querySelector: () => currentNode,
  };
  const setNode = (nextNode: object) => {
    currentNode = nextNode;
  };
  const evaluate = (expression: string) =>
    Function(
      "document",
      "HTMLTextAreaElement",
      "HTMLInputElement",
      `return ${expression};`,
    )(document, FakeTextArea, FakeInput) as {
      submissionValue?: string;
      submissionStateKnown?: boolean;
    };
  return { evaluate, FakeTextArea, FakeInput, setNode };
}

function submissionRuntime(node: object, probe = submissionStateExpression(node)) {
  const evaluate = vi.fn(async ({ expression }: { expression: string }) => {
    if (expression.includes("document.readyState")) {
      return { result: { value: { ready: true, composer: true, fileInput: false } } };
    }
    if (expression.includes("focused: true")) {
      return { result: { value: { focused: true } } };
    }
    if (expression.includes("editorText")) {
      return { result: { value: probe.evaluate(expression) } };
    }
    if (expression.includes("button.scrollIntoView")) {
      return { result: { value: { status: "dom-click" } } };
    }
    if (expression.includes("normalizedPrompt")) {
      return {
        result: {
          value: {
            baseline: 0,
            turnsCount: 1,
            userMatched: true,
            prefixMatched: false,
            lastMatched: true,
            hasNewTurn: true,
            stopVisible: true,
            assistantVisible: false,
            composerCleared: true,
            inConversation: true,
          },
        },
      };
    }
    return { result: { value: {} } };
  });
  return { runtime: { evaluate }, probe };
}

describe("promptComposer", () => {
  test("uses one trusted insert for ordinary prompts", async () => {
    const evaluate = vi.fn();
    const insertText = vi.fn().mockResolvedValue(undefined);

    await promptComposer.insertPromptText(
      { evaluate } as never,
      { insertText } as never,
      "ordinary prompt",
    );

    expect(insertText).toHaveBeenCalledOnce();
    expect(insertText).toHaveBeenCalledWith({ text: "ordinary prompt" });
    expect(evaluate).not.toHaveBeenCalled();
  });

  test("fences a late-resolving insertion so it cannot mutate after its deadline", async () => {
    vi.useFakeTimers();
    try {
      const prompt = "a".repeat(69_829);
      const { runtime, editor } = delayedInsertionRuntime({
        completionDelayMs: 500,
      });
      const promise = promptComposer.insertPromptText(
        runtime as never,
        { insertText: vi.fn() } as never,
        prompt,
        250,
      );
      const assertion = expect(promise).rejects.toMatchObject({
        name: "BrowserAutomationError",
        details: { code: "prompt-too-large", timeoutMs: 250 },
      });
      await vi.advanceTimersByTimeAsync(250);
      await assertion;
      await vi.advanceTimersByTimeAsync(500);
      expect(editor.value).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejects an insertion when the composer is replaced before completion", async () => {
    vi.useFakeTimers();
    try {
      const prompt = "a".repeat(69_829);
      const delayed = delayedInsertionRuntime({
        completionDelayMs: 100,
      });
      const promise = promptComposer.insertPromptText(
        delayed.runtime as never,
        { insertText: vi.fn() } as never,
        prompt,
        250,
      );
      const assertion = expect(promise).rejects.toThrow(/stale/i);
      delayed.replaceComposer();
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      expect(delayed.editor.value).toBe("");
      expect(delayed.replacement.value).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
  test("rejects an insertion when the page navigates before completion", async () => {
    vi.useFakeTimers();
    try {
      const prompt = "a".repeat(69_829);
      const delayed = delayedInsertionRuntime({ completionDelayMs: 100 });
      const promise = promptComposer.insertPromptText(
        delayed.runtime as never,
        { insertText: vi.fn() } as never,
        prompt,
        250,
      );
      delayed.location.href = "https://chatgpt.com/c/new";
      const assertion = expect(promise).rejects.toThrow(/stale/i);
      await vi.advanceTimersByTimeAsync(100);
      await assertion;
      expect(delayed.editor.value).toBe("");
    } finally {
      vi.useRealTimers();
    }
  });
  test("uses one DOM insertion above the CDP 64 KiB boundary", async () => {
    const prompt = `prompt-start\n${"a".repeat(69_805)}\nprompt-end`;
    const evaluate = vi.fn().mockResolvedValue({
      result: { value: { ok: true, length: prompt.length } },
    });
    const insertText = vi.fn();

    await promptComposer.insertPromptText({ evaluate } as never, { insertText } as never, prompt);

    expect(evaluate.mock.calls.length).toBeGreaterThanOrEqual(2);
    const request = evaluate.mock.calls.find(
      (call) =>
        typeof call?.[0]?.expression === "string" && call[0].expression.includes("prompt-start"),
    )?.[0];
    expect(request?.expression).toContain("prompt-start");
    expect(request?.expression).toContain("prompt-end");
  });

  test("fails when a large DOM insertion leaves the editor empty", async () => {
    const prompt = "a".repeat(69_829);
    const evaluate = vi.fn().mockResolvedValue({
      result: { value: { ok: true, length: 0 } },
    });

    await expect(
      promptComposer.insertPromptText(
        { evaluate } as never,
        { insertText: vi.fn() } as never,
        prompt,
      ),
    ).rejects.toThrow(/Failed to insert large prompt/);
  });

  test("bounds a stalled large DOM insertion before submission", async () => {
    vi.useFakeTimers();
    try {
      const stalledEvaluation = new ReadableStream<never>().getReader().read();
      const prompt = "a".repeat(69_829);
      const promise = promptComposer.insertPromptText(
        { evaluate: vi.fn(() => stalledEvaluation) } as never,
        { insertText: vi.fn() } as never,
        prompt,
        250,
      );
      const assertion = expect(promise).rejects.toMatchObject({
        name: "BrowserAutomationError",
        details: {
          stage: "submit-prompt",
          code: "prompt-too-large",
          promptLength: prompt.length,
          timeoutMs: 250,
        },
      });

      await vi.advanceTimersByTimeAsync(250);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("bounds the prompt submission callback wait", async () => {
    vi.useFakeTimers();
    try {
      const promise = promptComposer.withTimeout(
        new Promise<void>(() => {}),
        250,
        "prompt submission callback",
      );
      const assertion = expect(promise).rejects.toThrow(
        /prompt submission callback exceeded its 250ms deadline/i,
      );
      await vi.advanceTimersByTimeAsync(250);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });
  test("fails composer clearing when stale text remains", async () => {
    const runtime = {
      evaluate: vi.fn().mockResolvedValue({
        result: { value: { cleared: true, remaining: ["old draft"] } },
      }),
    } as unknown as {
      evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
    };
    const logger = Object.assign(vi.fn(), { verbose: false });

    await expect(clearPromptComposer(runtime as never, logger as never)).rejects.toThrow(
      /Failed to clear prompt composer/,
    );
  });

  test("does not treat historical assistant content as committed without a new turn", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi
          .fn()
          // Baseline read (turn count)
          .mockResolvedValueOnce({ result: { value: 10 } })
          // Polls (repeat)
          .mockResolvedValue({
            result: {
              value: {
                baseline: 10,
                turnsCount: 10,
                userMatched: false,
                prefixMatched: false,
                lastMatched: false,
                hasNewTurn: false,
                stopVisible: true,
                assistantVisible: true,
                composerCleared: true,
                inConversation: false,
              },
            },
          }),
      } as unknown as {
        evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
      };

      const promise = promptComposer.verifyPromptCommitted(runtime as never, "hello", 150);
      // Attach the rejection handler before timers advance to avoid unhandled-rejection warnings.
      const assertion = expect(promise).rejects.toThrow(/prompt did not appear/i);
      await vi.advanceTimersByTimeAsync(250);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("does not count nested broad-selector matches as new turns in a reused conversation", async () => {
    vi.useFakeTimers();
    try {
      const topLevelTurns = [{ innerText: "old user" }, { innerText: "old assistant" }];
      const nestedMatches = [
        topLevelTurns[0],
        { innerText: "old user" },
        topLevelTurns[1],
        { innerText: "old assistant" },
      ];
      const document = {
        querySelector: () => null,
        querySelectorAll: (selector: string) => {
          if (selector === CONVERSATION_TURN_CONTAINER_SELECTOR) return topLevelTurns;
          if (selector === CONVERSATION_TURN_SELECTOR) return nestedMatches;
          return [];
        },
      };
      class FakeTextArea {}
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => ({
          result: {
            value: Function(
              "document",
              "HTMLTextAreaElement",
              "location",
              `return ${expression};`,
            )(document, FakeTextArea, { href: "https://chatgpt.com/c/reused" }),
          },
        })),
      } as unknown as {
        evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
      };

      const promise = promptComposer.verifyPromptCommitted(
        runtime as never,
        "new prompt",
        150,
        undefined,
        2,
      );
      const assertion = expect(promise).rejects.toThrow(/prompt did not appear/i);
      await vi.advanceTimersByTimeAsync(250);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("commit timeout throws a structured error with probe diagnostics", async () => {
    vi.useFakeTimers();
    try {
      const probe = {
        baseline: 10,
        turnsCount: 10,
        userMatched: false,
        prefixMatched: false,
        lastMatched: false,
        hasNewTurn: false,
        stopVisible: false,
        assistantVisible: false,
        composerCleared: true,
        inConversation: false,
        editorValue: "",
        lastTurn: "previous turn text",
      };
      const runtime = {
        evaluate: vi
          .fn()
          // Baseline read (turn count)
          .mockResolvedValueOnce({ result: { value: 10 } })
          // Polls + final diagnostic probe
          .mockResolvedValue({ result: { value: probe } }),
      } as unknown as {
        evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
      };

      const promise = promptComposer.verifyPromptCommitted(runtime as never, "hello", 150);
      const assertion = promise.then(
        () => {
          throw new Error("expected verifyPromptCommitted to reject");
        },
        (error: unknown) => error,
      );
      await vi.advanceTimersByTimeAsync(250);
      const error = (await assertion) as {
        name?: string;
        details?: Record<string, unknown>;
        message?: string;
      };
      expect(error.message).toMatch(/prompt did not appear/i);
      expect(error.name).toBe("BrowserAutomationError");
      expect(error.details).toMatchObject({
        stage: "submit-prompt",
        code: "prompt-commit-timeout",
        commitProbe: expect.objectContaining({
          hasNewTurn: false,
          composerCleared: true,
          turnsCount: 10,
          lastTurnLength: "previous turn text".length,
        }),
      });
      // Free text must not leak into the structured details.
      const commitProbe = error.details?.commitProbe as Record<string, unknown>;
      expect(commitProbe).not.toHaveProperty("lastTurn");
      expect(commitProbe).not.toHaveProperty("editorValue");
    } finally {
      vi.useRealTimers();
    }
  });

  test("allows prompt match even if baseline turn count cannot be read", async () => {
    const runtime = {
      evaluate: vi
        .fn()
        // Baseline read fails
        .mockRejectedValueOnce(new Error("turn read failed"))
        // First poll shows prompt match (baseline unknown)
        .mockResolvedValueOnce({
          result: {
            value: {
              baseline: -1,
              turnsCount: 1,
              userMatched: true,
              prefixMatched: false,
              lastMatched: true,
              hasNewTurn: false,
              stopVisible: false,
              assistantVisible: false,
              composerCleared: false,
              inConversation: true,
            },
          },
        }),
    } as unknown as {
      evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
    };

    await expect(
      promptComposer.verifyPromptCommitted(runtime as never, "hello", 150),
    ).resolves.toBe(1);
  });

  test("attachment sends time out instead of allowing Enter fallback", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("dispatchClickSequence")) {
            return { result: { value: { status: "disabled" } } };
          }
          return { result: { value: true } };
        }),
      } as unknown as {
        evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
      };

      const promise = promptComposer.attemptSendButton(
        runtime as never,
        (() => undefined) as never,
        undefined,
        ["oracle-attach-verify.txt"],
      );
      const assertion = expect(promise).rejects.toThrow(/after 45s/i);
      await vi.advanceTimersByTimeAsync(46_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("keeps polling when the send button is briefly missing", async () => {
    // Regression: ChatGPT enables the send control a beat AFTER the attachment chip
    // renders, so the first poll lands on a disabled button. Aborting on that first
    // miss consumed the entire deadline in one evaluation and produced a failure no
    // --browser-attachment-timeout increase could fix.
    vi.useFakeTimers();
    try {
      let sendPolls = 0;
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("dispatchClickSequence")) {
            sendPolls += 1;
            if (sendPolls < 4) {
              return { result: { value: { status: "missing", diag: { rejected: [] } } } };
            }
            return { result: { value: { status: "point", x: 10, y: 20 } } };
          }
          return { result: { value: true } };
        }),
      } as unknown as {
        evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
      };
      const input = { dispatchMouseEvent: vi.fn(async () => undefined) };

      const promise = promptComposer.attemptSendButton(
        runtime as never,
        input as never,
        undefined,
        ["oracle-attach-verify.txt"],
      );
      await vi.advanceTimersByTimeAsync(5_000);

      await expect(promise).resolves.toBe(true);
      expect(sendPolls).toBeGreaterThanOrEqual(4);
    } finally {
      vi.useRealTimers();
    }
  });

  test("names the rejected send-button candidates when it gives up", async () => {
    // A renamed ChatGPT control is only diagnosable if the error carries the DOM it
    // actually saw; an opaque timeout sends the next operator bisecting their input.
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("dispatchClickSequence")) {
            return {
              result: {
                value: {
                  status: "missing",
                  diag: { rejected: [], nearby: [{ testid: "composer-submit-button" }] },
                },
              },
            };
          }
          return { result: { value: true } };
        }),
      } as unknown as {
        evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
      };

      const promise = promptComposer.attemptSendButton(
        runtime as never,
        (() => undefined) as never,
        undefined,
        ["oracle-attach-verify.txt"],
      );
      const assertion = expect(promise).rejects.toThrow(/composer-submit-button/);
      await vi.advanceTimersByTimeAsync(46_000);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("only attachment sends get the longer send-button deadline", () => {
    expect(promptComposer.sendButtonTimeoutMs()).toBe(20_000);
    expect(promptComposer.sendButtonTimeoutMs([])).toBe(20_000);
    expect(promptComposer.sendButtonTimeoutMs(["oracle-attach-verify.txt"])).toBe(45_000);
    expect(promptComposer.sendButtonTimeoutMs(["oracle-attach-verify.txt"], 120_000)).toBe(120_000);
  });

  test("marks prompt submitted before commit verification finishes", async () => {
    const onSubmissionAttempted = vi.fn();
    const runtime = {
      evaluate: vi.fn(async ({ expression }: { expression: string }) => {
        if (expression.includes("document.readyState")) {
          return { result: { value: { ready: true, composer: true, fileInput: false } } };
        }
        if (expression.includes("focused: true")) {
          return { result: { value: { focused: true } } };
        }
        if (expression.includes("editorText")) {
          return {
            result: {
              value: {
                editorText: "hello",
                fallbackValue: "",
                activeValue: "hello",
                submissionValue: "hello",
                submissionStateKnown: true,
              },
            },
          };
        }
        if (expression.includes("button.scrollIntoView")) {
          return { result: { value: { status: "dom-click" } } };
        }
        return {
          result: {
            value: {
              baseline: 0,
              turnsCount: 1,
              userMatched: true,
              prefixMatched: false,
              lastMatched: true,
              hasNewTurn: true,
              stopVisible: true,
              assistantVisible: false,
              composerCleared: true,
              inConversation: true,
            },
          },
        };
      }),
    };
    const input = { insertText: vi.fn(), dispatchKeyEvent: vi.fn() };
    const logger = Object.assign(vi.fn(), { verbose: false });

    await submitPrompt(
      {
        runtime: runtime as never,
        input: input as never,
        baselineTurns: 0,
        onSubmissionAttempted,
      },
      "hello",
      logger as never,
    );

    expect(onSubmissionAttempted).toHaveBeenCalledTimes(1);
  });

  test("verifies a ProseMirror-backed insertion from the EditorView document", async () => {
    vi.useFakeTimers();
    try {
      const prompt = "hello from the ProseMirror editor";
      const pmDoc = {
        content: { size: prompt.length },
        textBetween: vi.fn((_from: number, _to: number, separator: string) => {
          expect(separator).toBe("\n");
          return prompt;
        }),
      };
      const composer = {
        innerText: prompt,
        textContent: prompt,
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
        pmViewDesc: { node: pmDoc },
      };
      const { runtime } = submissionRuntime(composer);
      const promise = submitPrompt(
        { runtime: runtime as never, input: { insertText: vi.fn() } as never, baselineTurns: 0 },
        prompt,
        Object.assign(vi.fn(), { verbose: false }) as never,
      );

      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toBe(1);
      expect(pmDoc.textBetween).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("round-trips a Markdown prompt through real ProseMirror block behavior", async () => {
    vi.useFakeTimers();
    try {
      // Measured on ChatGPT, Chrome 151: a blank line becomes its own EMPTY block, so the
      // separator is emitted between every pair of blocks. With '\n' the readback is
      // byte-identical to the original; '\n\n' would double every blank line.
      const prompt = "first paragraph\n\nsecond paragraph\nthird line  ";
      const blocks = ["first paragraph", "", "second paragraph", "third line  "];
      const pmDoc = {
        content: { size: prompt.length },
        textBetween: vi.fn((_from: number, _to: number, separator: string) =>
          blocks.join(separator),
        ),
      };
      const composer = {
        innerText: prompt,
        textContent: prompt,
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
        pmViewDesc: { node: pmDoc },
      };
      const { runtime } = submissionRuntime(composer);
      const promise = submitPrompt(
        { runtime: runtime as never, input: { insertText: vi.fn() } as never, baselineTurns: 0 },
        prompt,
        Object.assign(vi.fn(), { verbose: false }) as never,
      );

      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toBe(1);
      expect(pmDoc.textBetween).toHaveBeenCalledWith(0, prompt.length, "\n");
      expect(blocks.join("\n")).toBe(prompt);
    } finally {
      vi.useRealTimers();
    }
  });

  test("reads submission state from a composer exposing only pmViewDesc.node", async () => {
    vi.useFakeTimers();
    try {
      // Regression for the live failure: the composer div's only own key is pmViewDesc,
      // pmViewDesc.view is absent, and React keys live on the parent carrying no text.
      // Reading through view or __reactProps$ therefore reported no framework state at all
      // and rejected every submission pre-submit.
      const prompt = "alpha line one.\n\nbeta line two.";
      const blocks = ["alpha line one.", "", "beta line two."];
      const pmDoc = {
        type: { name: "doc" },
        content: { size: prompt.length },
        textBetween: vi.fn((_from: number, _to: number, separator: string) =>
          blocks.join(separator),
        ),
      };
      const composer = {
        innerText: prompt,
        textContent: prompt,
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
        pmViewDesc: {
          parent: {},
          children: [],
          dom: {},
          contentDOM: {},
          dirty: 0,
          node: pmDoc,
          outerDeco: [],
          innerDeco: {},
          nodeDOM: {},
        },
      };
      const { runtime } = submissionRuntime(composer);
      const promise = submitPrompt(
        { runtime: runtime as never, input: { insertText: vi.fn() } as never, baselineTurns: 0 },
        prompt,
        Object.assign(vi.fn(), { verbose: false }) as never,
      );

      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toBe(1);
      expect(pmDoc.textBetween).toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("verifies a Markdown prompt whose syntax the composer consumes into nodes and marks", async () => {
    vi.useFakeTimers();
    try {
      // Measured live: ChatGPT applies Markdown input rules, so '## H' becomes a heading
      // block holding 'H', '- x' a list item holding 'x', '**b**' a paragraph carrying a
      // strong mark, and backticks a code mark. Pasting text/plain is parsed identically,
      // so no insertion path preserves the literal source. Only the projection can match.
      const prompt = [
        "## Heading here",
        "",
        "- bullet one",
        "1. numbered one",
        "**bold** text and code `x` here",
      ].join("\n");
      const readBack = [
        "Heading here",
        "",
        "bullet one",
        "numbered one",
        "bold text and code x here",
      ].join("\n");
      const pmDoc = {
        content: { size: readBack.length },
        textBetween: vi.fn(() => readBack),
      };
      const composer = {
        innerText: readBack,
        textContent: readBack,
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
        pmViewDesc: { node: pmDoc },
      };
      const { runtime } = submissionRuntime(composer);
      const promise = submitPrompt(
        { runtime: runtime as never, input: { insertText: vi.fn() } as never, baselineTurns: 0 },
        prompt,
        Object.assign(vi.fn(), { verbose: false }) as never,
      );

      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("reports a bounded divergence window when the composer truncates the prompt", async () => {
    vi.useFakeTimers();
    try {
      const prompt = "## Alpha section\n\n- keep this line\n- and this trailing content";
      const readBack = "Alpha section\n\nkeep this line";
      const pmDoc = {
        content: { size: readBack.length },
        textBetween: vi.fn(() => readBack),
      };
      const composer = {
        innerText: readBack,
        textContent: readBack,
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
        pmViewDesc: { node: pmDoc },
      };
      const { runtime } = submissionRuntime(composer);
      const promise = submitPrompt(
        { runtime: runtime as never, input: { insertText: vi.fn() } as never, baselineTurns: 0 },
        prompt,
        Object.assign(vi.fn(), { verbose: false }) as never,
      );
      const assertion = expect(promise).rejects.toMatchObject({
        name: "BrowserAutomationError",
        details: {
          code: "prompt-state-mismatch",
          expectedExcerpt: expect.stringContaining("andthistrailingcontent"),
          observedExcerpt: expect.any(String),
          divergenceIndex: expect.any(Number),
        },
      });
      await vi.advanceTimersByTimeAsync(500);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("accepts a native composer value as trusted submission state", async () => {
    vi.useFakeTimers();
    try {
      const prompt = "native composer prompt";
      const probe = submissionStateExpression({});
      const composer = Object.assign(new probe.FakeTextArea(), {
        value: prompt,
        innerText: "stale DOM text",
        textContent: "stale DOM text",
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
      });
      probe.setNode(composer);
      const { runtime } = submissionRuntime(composer, probe);
      const promise = submitPrompt(
        { runtime: runtime as never, input: { insertText: vi.fn() } as never, baselineTurns: 0 },
        prompt,
        Object.assign(vi.fn(), { verbose: false }) as never,
      );

      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toBe(1);
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejects a DOM-text-only composer without framework submission state", async () => {
    vi.useFakeTimers();
    try {
      const prompt = "DOM text only";
      const composer = {
        textContent: prompt,
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
      };
      const { runtime } = submissionRuntime(composer);
      const promise = submitPrompt(
        { runtime: runtime as never, input: { insertText: vi.fn() } as never, baselineTurns: 0 },
        prompt,
        Object.assign(vi.fn(), { verbose: false }) as never,
      );
      const assertion = expect(promise).rejects.toMatchObject({
        name: "BrowserAutomationError",
        details: { code: "prompt-state-unknown" },
      });

      await vi.advanceTimersByTimeAsync(500);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("verifies a multi-paragraph prompt read back with blank-line block separators", async () => {
    vi.useFakeTimers();
    try {
      // Regression: ProseMirror reports one block per line and rejoins them with the
      // separator the reader asks for, so a faithful insertion reads back with doubled
      // newlines. Strict equality rejected every multi-paragraph prompt pre-submit.
      const prompt = "First paragraph.\nSecond line.\n\nThird paragraph.";
      const readBack = "First paragraph.\n\nSecond line.\n\nThird paragraph.";
      const composer = {
        textContent: readBack,
        pmViewDesc: {
          node: {
            content: { size: readBack.length },
            textBetween: () => readBack,
          },
        },
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
      };
      const { runtime } = submissionRuntime(composer);
      const promise = submitPrompt(
        { runtime: runtime as never, input: { insertText: vi.fn() } as never, baselineTurns: 0 },
        prompt,
        Object.assign(vi.fn(), { verbose: false }) as never,
      );
      await vi.advanceTimersByTimeAsync(500);
      await expect(promise).resolves.toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });

  test("rejects a composer holding genuinely different text", async () => {
    vi.useFakeTimers();
    try {
      const readBack = "Something else entirely.";
      const composer = {
        textContent: readBack,
        pmViewDesc: {
          node: {
            content: { size: readBack.length },
            textBetween: () => readBack,
          },
        },
        getBoundingClientRect: () => ({ width: 100, height: 20 }),
      };
      const { runtime } = submissionRuntime(composer);
      const promise = submitPrompt(
        { runtime: runtime as never, input: { insertText: vi.fn() } as never, baselineTurns: 0 },
        "The prompt we actually inserted.",
        Object.assign(vi.fn(), { verbose: false }) as never,
      );
      const assertion = expect(promise).rejects.toMatchObject({
        name: "BrowserAutomationError",
        details: { code: "prompt-state-mismatch" },
      });
      await vi.advanceTimersByTimeAsync(500);
      await assertion;
    } finally {
      vi.useRealTimers();
    }
  });

  test("waits for a delayed trusted click without issuing a second send", async () => {
    vi.useFakeTimers();
    try {
      const evaluate = vi.fn().mockResolvedValue({
        result: { value: { status: "point", x: 10, y: 20 } },
      });
      const input = {
        dispatchMouseEvent: vi.fn(async ({ type }: { type: string }) => {
          if (type === "mouseReleased") {
            await new Promise((resolve) => setTimeout(resolve, 1_000));
          }
        }),
      };

      const result = promptComposer.attemptSendButton(
        { evaluate } as never,
        input as never,
        undefined,
        undefined,
      );
      // The stability gate measures twice before it trusts a point, so the click
      // starts one 150ms beat later than the release's own 1s delay.
      await vi.advanceTimersByTimeAsync(1_300);

      await expect(result).resolves.toBe(true);
      expect(evaluate).toHaveBeenCalledTimes(2);
      expect(input.dispatchMouseEvent).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  describe("irreversible-send boundary", () => {
    const readyRuntimeExpressions = (
      status: unknown,
      onClickExpression?: (expression: string) => unknown,
    ) =>
      vi.fn(async ({ expression }: { expression: string }) => {
        if (expression.includes("document.readyState")) {
          return { result: { value: { ready: true, composer: true, fileInput: false } } };
        }
        if (expression.includes("focused: true")) {
          return { result: { value: { focused: true } } };
        }
        if (expression.includes("editorText")) {
          return {
            result: {
              value: {
                editorText: "hello",
                fallbackValue: "",
                activeValue: "hello",
                submissionValue: "hello",
                submissionStateKnown: true,
              },
            },
          };
        }
        if (onClickExpression && expression.includes("el.click()")) {
          return onClickExpression(expression);
        }
        if (expression.includes("button.scrollIntoView")) {
          return { result: { value: status } };
        }
        return { result: { value: {} } };
      });
    test("does not verify a DOM-only match without framework submission state", async () => {
      vi.useFakeTimers();
      try {
        const runtime = {
          evaluate: vi.fn(async ({ expression }: { expression: string }) => {
            if (expression.includes("document.readyState")) {
              return { result: { value: { ready: true, composer: true, fileInput: false } } };
            }
            if (expression.includes("focused: true")) {
              return { result: { value: { focused: true } } };
            }
            if (expression.includes("editorText")) {
              return {
                result: {
                  value: {
                    editorText: "hello",
                    fallbackValue: "",
                    activeValue: "hello",
                    submissionValue: "",
                    submissionStateKnown: false,
                  },
                },
              };
            }
            return { result: { value: {} } };
          }),
        };
        const promise = submitPrompt(
          { runtime: runtime as never, input: { insertText: vi.fn() } as never },
          "hello",
          Object.assign(vi.fn(), { verbose: false }) as never,
        );
        const assertion = expect(promise).rejects.toMatchObject({
          name: "BrowserAutomationError",
          details: { code: "prompt-state-unknown" },
        });
        await vi.advanceTimersByTimeAsync(500);
        await assertion;
      } finally {
        vi.useRealTimers();
      }
    });

    test("persists submission state once before a trusted click; a failed click is delivery-uncertain with no retry", async () => {
      const onSubmissionAttempted = vi.fn();
      const runtime = { evaluate: readyRuntimeExpressions({ status: "point", x: 10, y: 20 }) };
      const dispatchMouseEvent = vi.fn(async ({ type }: { type: string }) => {
        if (type === "mousePressed") {
          throw new Error("connection reset");
        }
      });
      const input = { insertText: vi.fn(), dispatchKeyEvent: vi.fn(), dispatchMouseEvent };
      const logger = Object.assign(vi.fn(), { verbose: false });

      const error: unknown = await submitPrompt(
        { runtime: runtime as never, input: input as never, onSubmissionAttempted },
        "hello",
        logger as never,
      ).catch((caught) => caught);

      expect(error).toBeInstanceOf(BrowserAutomationError);
      expect((error as BrowserAutomationError).details).toMatchObject({
        stage: "submit-prompt",
        code: "delivery-uncertain",
      });
      expect(onSubmissionAttempted).toHaveBeenCalledTimes(1);
      // mouseMoved + the rejected mousePressed only: no retried click, no mouseReleased.
      expect(dispatchMouseEvent).toHaveBeenCalledTimes(2);
      expect(input.dispatchKeyEvent).not.toHaveBeenCalled();
    });

    test("persists submission state once before a DOM click; a failed click is delivery-uncertain with no retry", async () => {
      const onSubmissionAttempted = vi.fn();
      let domClickAttempts = 0;
      const runtime = {
        evaluate: readyRuntimeExpressions({ status: "dom-click" }, () => {
          domClickAttempts += 1;
          throw new Error("renderer crashed");
        }),
      };
      const input = { insertText: vi.fn(), dispatchKeyEvent: vi.fn() };
      const logger = Object.assign(vi.fn(), { verbose: false });

      const error: unknown = await submitPrompt(
        { runtime: runtime as never, input: input as never, onSubmissionAttempted },
        "hello",
        logger as never,
      ).catch((caught) => caught);

      expect(error).toBeInstanceOf(BrowserAutomationError);
      expect((error as BrowserAutomationError).details).toMatchObject({
        stage: "submit-prompt",
        code: "delivery-uncertain",
      });
      expect(onSubmissionAttempted).toHaveBeenCalledTimes(1);
      expect(domClickAttempts).toBe(1);
      expect(input.dispatchKeyEvent).not.toHaveBeenCalled();
    });

    test("persists submission state once before the Enter fallback; a failed keyDown is delivery-uncertain with no retry", async () => {
      vi.useFakeTimers();
      try {
        const onSubmissionAttempted = vi.fn();
        const runtime = {
          evaluate: readyRuntimeExpressions({ status: "missing", diag: { rejected: [] } }),
        };
        const dispatchKeyEvent = vi.fn(async ({ type }: { type: string }) => {
          if (type === "keyDown") {
            throw new Error("socket closed");
          }
        });
        const input = { insertText: vi.fn(), dispatchKeyEvent };
        const logger = Object.assign(vi.fn(), { verbose: false });

        const promise = submitPrompt(
          { runtime: runtime as never, input: input as never, onSubmissionAttempted },
          "hello",
          logger as never,
        );
        const assertion = expect(promise).rejects.toThrow(/delivery is uncertain/i);
        await vi.advanceTimersByTimeAsync(22_000);
        await assertion;

        expect(onSubmissionAttempted).toHaveBeenCalledTimes(1);
        // Only the failing keyDown: no keyUp, and no second Enter attempt.
        expect(dispatchKeyEvent).toHaveBeenCalledTimes(1);
      } finally {
        vi.useRealTimers();
      }
    });
  });

  // Upstream #434: activation happens before measurement, and a measured point
  // is only clicked once it repeats - the stale-coordinate miss that left a
  // filled composer with no turn created.

  test("does not send Enter while a trusted click commits after the old fallback deadline", async () => {
    vi.useFakeTimers();
    try {
      vi.setSystemTime(0);
      let clickedAt: number | null = null;
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("document.readyState")) {
            return { result: { value: { ready: true, composer: true, fileInput: false } } };
          }
          if (expression.includes("focused: true")) {
            return { result: { value: { focused: true } } };
          }
          if (expression.includes("editorText")) {
            return {
              result: {
                value: {
                  editorText: "hello",
                  fallbackValue: "",
                  activeValue: "hello",
                  // This fork refuses to submit without framework-backed proof of
                  // what the composer holds, so the stub must supply it.
                  submissionValue: "hello",
                  submissionStateKnown: true,
                },
              },
            };
          }
          if (expression.includes("button.scrollIntoView")) {
            return { result: { value: { status: "point", x: 10, y: 20 } } };
          }
          if (expression.includes("oracle-post-click-composer-probe")) {
            const elapsed = clickedAt === null ? 0 : Date.now() - clickedAt;
            return { result: { value: elapsed < 2_500 } };
          }
          const committed = clickedAt !== null && Date.now() - clickedAt >= 2_500;
          return {
            result: {
              value: {
                baseline: 0,
                turnsCount: committed ? 1 : 0,
                userMatched: committed,
                prefixMatched: false,
                lastMatched: committed,
                hasNewTurn: committed,
                stopVisible: committed,
                assistantVisible: false,
                composerCleared: committed,
                inConversation: true,
              },
            },
          };
        }),
      };
      const input = {
        insertText: vi.fn(),
        dispatchKeyEvent: vi.fn(),
        dispatchMouseEvent: vi.fn(async ({ type }: { type: string }) => {
          if (type === "mouseReleased") clickedAt = Date.now();
        }),
      };
      const logger = Object.assign(vi.fn(), { verbose: false });

      const result = submitPrompt(
        {
          runtime: runtime as never,
          input: input as never,
          baselineTurns: 0,
        },
        "hello",
        logger as never,
      );
      await vi.advanceTimersByTimeAsync(3_500);

      await expect(result).resolves.toBe(1);
      expect(input.dispatchKeyEvent).not.toHaveBeenCalled();
      expect(input.dispatchMouseEvent).toHaveBeenCalledTimes(3);
      expect(input.dispatchMouseEvent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ type: "mousePressed", button: "left" }),
      );
      expect(input.dispatchMouseEvent).toHaveBeenNthCalledWith(
        3,
        expect.objectContaining({ type: "mouseReleased", button: "left" }),
      );
    } finally {
      vi.useRealTimers();
    }
  });

  test("uses one Enter key sequence only when no send-button click was issued", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi.fn(async ({ expression }: { expression: string }) => {
          if (expression.includes("document.readyState")) {
            return { result: { value: { ready: true, composer: true, fileInput: false } } };
          }
          if (expression.includes("focused: true")) {
            return { result: { value: { focused: true } } };
          }
          if (expression.includes("editorText")) {
            return {
              result: {
                value: {
                  editorText: "hello",
                  fallbackValue: "",
                  activeValue: "hello",
                  submissionValue: "hello",
                  submissionStateKnown: true,
                },
              },
            };
          }
          if (expression.includes("button.scrollIntoView")) {
            return { result: { value: { status: "missing" } } };
          }
          return {
            result: {
              value: {
                baseline: 0,
                turnsCount: 1,
                userMatched: true,
                prefixMatched: false,
                lastMatched: true,
                hasNewTurn: true,
                stopVisible: true,
                assistantVisible: false,
                composerCleared: true,
                inConversation: true,
              },
            },
          };
        }),
      };
      const input = {
        insertText: vi.fn(),
        dispatchKeyEvent: vi.fn(),
        dispatchMouseEvent: vi.fn(),
      };
      const logger = Object.assign(vi.fn(), { verbose: false });

      const result = submitPrompt(
        {
          runtime: runtime as never,
          input: input as never,
          baselineTurns: 0,
        },
        "hello",
        logger as never,
      );
      // A 'missing' send button keeps polling here rather than breaking out: with
      // attachments ChatGPT enables the control a beat after the chip renders, and
      // failing on the first look turned that race into a hard failure. So the
      // Enter fallback is only reached after the 20s send-button deadline.
      await vi.advanceTimersByTimeAsync(21_000);

      await expect(result).resolves.toBe(1);
      expect(input.dispatchKeyEvent).toHaveBeenCalledTimes(2);
      expect(input.dispatchKeyEvent).toHaveBeenNthCalledWith(
        1,
        expect.objectContaining({ type: "keyDown", key: "Enter" }),
      );
      expect(input.dispatchKeyEvent).toHaveBeenNthCalledWith(
        2,
        expect.objectContaining({ type: "keyUp", key: "Enter" }),
      );
      expect(input.dispatchMouseEvent).not.toHaveBeenCalled();
    } finally {
      vi.useRealTimers();
    }
  });

  test("activates the target before measuring fresh trusted-click coordinates", async () => {
    vi.useFakeTimers();
    try {
      const events: string[] = [];
      let activated = false;
      const runtime = {
        evaluate: vi.fn(async () => {
          events.push("measurePoint");
          return {
            result: {
              value: activated
                ? { status: "point", x: 30, y: 40 }
                : { status: "point", x: 10, y: 20 },
            },
          };
        }),
      };
      const input = {
        dispatchMouseEvent: vi.fn(async ({ type }: { type: string }) => {
          events.push(type);
        }),
      };
      const page = {
        bringToFront: vi.fn(async () => {
          activated = true;
          events.push("bringToFront");
        }),
      };

      const result = promptComposer.attemptSendButton(
        runtime as never,
        input as never,
        undefined,
        undefined,
        undefined,
        page as never,
      );
      await vi.advanceTimersByTimeAsync(350);

      await expect(result).resolves.toBe(true);
      expect(events).toEqual([
        "bringToFront",
        "measurePoint",
        "measurePoint",
        "mouseMoved",
        "mousePressed",
        "mouseReleased",
      ]);
      expect(page.bringToFront).toHaveBeenCalledTimes(1);
      expect(input.dispatchMouseEvent).toHaveBeenNthCalledWith(1, {
        type: "mouseMoved",
        x: 30,
        y: 40,
      });
      expect(input.dispatchMouseEvent).toHaveBeenCalledTimes(3);
    } finally {
      vi.useRealTimers();
    }
  });

  test("waits through scrolling and a layout snap before issuing its only click", async () => {
    vi.useFakeTimers();
    try {
      const runtime = {
        evaluate: vi
          .fn()
          .mockResolvedValueOnce({ result: { value: { status: "settling" } } })
          .mockResolvedValueOnce({ result: { value: { status: "point", x: 10, y: 20 } } })
          .mockResolvedValue({ result: { value: { status: "point", x: 30, y: 40 } } }),
      };
      const input = { dispatchMouseEvent: vi.fn() };
      const result = promptComposer.attemptSendButton(runtime as never, input as never);
      await vi.advanceTimersByTimeAsync(500);
      await expect(result).resolves.toBe(true);
      expect(input.dispatchMouseEvent).toHaveBeenCalledTimes(3);
      expect(input.dispatchMouseEvent).toHaveBeenNthCalledWith(2, {
        type: "mousePressed",
        x: 30,
        y: 40,
        button: "left",
        clickCount: 1,
      });
    } finally {
      vi.useRealTimers();
    }
  });
});

// The commit probe reports an observation and MUST NOT become a submission
// verdict. These tests pin both halves: what it reports, and that reporting it
// is all it does.
describe("commitProbeShowsNoCommit", () => {
  const allNegative = {
    baseline: 0,
    userMatched: false,
    prefixMatched: false,
    lastMatched: false,
    hasNewTurn: false,
    stopVisible: false,
    assistantVisible: false,
    composerCleared: false,
    inConversation: false,
  };

  test("reports no commit when every indicator is explicitly false", () => {
    expect(promptComposer.commitProbeShowsNoCommit(allNegative)).toBe(true);
  });

  test("an absent probe reports nothing", () => {
    expect(promptComposer.commitProbeShowsNoCommit(undefined)).toBe(false);
    expect(promptComposer.commitProbeShowsNoCommit({})).toBe(false);
  });

  for (const baseline of [undefined, -1, Number.NaN]) {
    test(`an unmeasurable baseline (${String(baseline)}) reports nothing`, () => {
      expect(promptComposer.commitProbeShowsNoCommit({ ...allNegative, baseline })).toBe(false);
    });
  }

  for (const field of [
    "composerCleared",
    "hasNewTurn",
    "userMatched",
    "prefixMatched",
    "lastMatched",
    "assistantVisible",
    "stopVisible",
    "inConversation",
  ] as const) {
    test(`a single positive ${field} withdraws the report`, () => {
      expect(promptComposer.commitProbeShowsNoCommit({ ...allNegative, [field]: true })).toBe(
        false,
      );
    });
    test(`a missing ${field} withdraws the report`, () => {
      const partial = { ...allNegative };
      delete (partial as Record<string, unknown>)[field];
      expect(promptComposer.commitProbeShowsNoCommit(partial)).toBe(false);
    });
  }
});

describe("the commit timeout reports what it saw, and decides nothing", () => {
  const unanimous = {
    baseline: 0,
    turnsCount: 0,
    userMatched: false,
    prefixMatched: false,
    lastMatched: false,
    hasNewTurn: false,
    stopVisible: false,
    assistantVisible: false,
    composerCleared: false,
    inConversation: false,
  };

  async function rejectionFor(
    prompt: string,
    evaluate: () => Promise<unknown>,
  ): Promise<{ details?: Record<string, unknown>; message?: string }> {
    const runtime = { evaluate: vi.fn(evaluate) } as unknown as {
      evaluate: (args: { expression: string; returnByValue?: boolean }) => Promise<unknown>;
    };
    const promise = promptComposer.verifyPromptCommitted(runtime as never, prompt, 150);
    const assertion = promise.then(
      () => {
        throw new Error("expected verifyPromptCommitted to reject");
      },
      (error: unknown) => error,
    );
    await vi.advanceTimersByTimeAsync(400);
    return (await assertion) as { details?: Record<string, unknown>; message?: string };
  }

  function unanimousEvaluate(): () => Promise<unknown> {
    let calls = 0;
    return async () => {
      calls += 1;
      return calls === 1 ? { result: { value: 0 } } : { result: { value: unanimous } };
    };
  }

  // Both prompt sizes must carry it, and both must report the same code.
  // Upstream removed the truncation reclassification at a commit timeout: input
  // was already dispatched, so calling a large prompt "too large" let the runner
  // prepare an upload fallback and risk a second send for one allowance.
  for (const [name, prompt] of [
    ["commit timeout", "hello"],
    ["a large prompt", "x".repeat(50_000)],
  ] as const) {
    test(`${name} carries the observation`, async () => {
      vi.useFakeTimers();
      try {
        const error = await rejectionFor(prompt, unanimousEvaluate());
        expect(error.details).toMatchObject({
          code: "prompt-commit-timeout",
          noCommitObserved: true,
        });
        expect(error.message).toMatch(/no turn was created/i);
        // classifyGleanFailure derives response_timeout from the PROSE, so the
        // appended sentence must not cost the class.
        expect(classifyGleanFailure(error, false)).toBe("response_timeout");
      } finally {
        vi.useRealTimers();
      }
    });
  }

  // A stale probe cannot report on what happened after it was taken, and losing
  // the final read is not neutral: it throws when the execution context goes
  // away, which is one of the things creating a turn does.
  test("a stale probe is not reported as no-commit when the final read is lost", async () => {
    vi.useFakeTimers();
    try {
      let calls = 0;
      const error = await rejectionFor("hello", async () => {
        calls += 1;
        if (calls === 1) return { result: { value: 0 } };
        if (calls <= 3) return { result: { value: unanimous } };
        throw new Error("Execution context was destroyed.");
      });
      expect(error.details).toMatchObject({ noCommitObserved: false });
      // The diagnostic still shows the last state actually seen.
      expect(error.details?.commitProbe).toBeDefined();
    } finally {
      vi.useRealTimers();
    }
  });
});
