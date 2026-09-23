import { mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { spawn, spawnSync } from "node:child_process";
import { describe, expect, it, test, vi } from "vitest";
import {
  GleanResultWriter,
  armGleanRunDeadline,
  classifyGleanFailure,
  clearGleanRunDeadline,
  gleanExitCode,
  installGleanSignalHandlers,
  registerGleanBrowserTermination,
  removeGleanSignalHandlers,
  tierNoticeFromError,
} from "../src/glean/result.ts";
import { BrowserAutomationError } from "../src/oracle/errors.js";

const root = process.cwd();
const cliModule = path.join(root, "bin", "oracle-cli.ts");
const resultModule = path.join(root, "src/glean/result.ts");

function runSyntheticCrash(stage: "submitted" | "answer") {
  const resultPath = path.join(
    os.tmpdir(),
    `oracle-glean-crash-${process.pid}-${stage}-${Date.now()}.json`,
  );
  const script = `
    import { GleanResultWriter, recordGleanAnswer, recordGleanSubmitted, scheduleGleanCrash } from ${JSON.stringify(resultModule)};
    new GleanResultWriter(${JSON.stringify(resultPath)});
    recordGleanSubmitted();
    ${stage === "answer" ? `recordGleanAnswer({ answer: "READY", modelRequested: "gpt-5.6-sol" });` : ""}
    scheduleGleanCrash(${JSON.stringify(stage)});
  `;
  const child = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    {
      cwd: root,
      env: { ...process.env, ORACLE_GLEAN_CRASH_AFTER: stage },
      encoding: "utf8",
    },
  );
  try {
    const envelope = JSON.parse(readFileSync(resultPath, "utf8"));
    return { child, envelope };
  } finally {
    rmSync(resultPath, { force: true });
  }
}

describe("crash-durable glean result envelope", () => {
  test("keeps delivery_uncertain when a crash follows submission", () => {
    const { child, envelope } = runSyntheticCrash("submitted");
    expect(child.status).toBe(17);
    expect(envelope).toMatchObject({
      protocol: "glean.web.v1",
      status: "failed",
      failure_class: "delivery_uncertain",
      submitted: true,
    });
  });

  test("keeps a completed answer when a crash follows capture", () => {
    const { child, envelope } = runSyntheticCrash("answer");
    expect(child.status).toBe(0);
    expect(envelope).toMatchObject({
      protocol: "glean.web.v1",
      status: "completed",
      failure_class: "",
      submitted: true,
      answer: "READY",
    });
  });
});

test("an unhandled rejection is finalized as one interrupted terminal result", () => {
  const resultPath = path.join(
    os.tmpdir(),
    `oracle-glean-rejection-${process.pid}-${Date.now()}.json`,
  );
  const script = `
    import { GleanResultWriter } from ${JSON.stringify(resultModule)};
    new GleanResultWriter(${JSON.stringify(resultPath)});
    Promise.reject(new Error("synthetic unhandled rejection"));
  `;
  const child = spawnSync(
    process.execPath,
    ["--import", "tsx", "--input-type=module", "-e", script],
    { cwd: root, encoding: "utf8" },
  );
  try {
    expect(child.status).toBe(16);
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
      status: "failed",
      failure_class: "invalid_response",
      submitted: false,
    });
  } finally {
    rmSync(resultPath, { force: true });
  }
});

describe("fatal errors route through the same teardown coordinator", () => {
  test("an uncaught exception waits for the registered browser termination before exiting", () => {
    const resultPath = path.join(
      os.tmpdir(),
      `oracle-glean-fatal-${process.pid}-${Date.now()}.json`,
    );
    const markerPath = path.join(
      os.tmpdir(),
      `oracle-glean-fatal-marker-${process.pid}-${Date.now()}.txt`,
    );
    const script = `
      import { writeFileSync } from "node:fs";
      import { GleanResultWriter, installGleanSignalHandlers, registerGleanBrowserTermination } from ${JSON.stringify(resultModule)};
      new GleanResultWriter(${JSON.stringify(resultPath)});
      installGleanSignalHandlers();
      registerGleanBrowserTermination(async () => {
        writeFileSync(${JSON.stringify(markerPath)}, "terminated");
      });
      throw new Error("synthetic fatal failure");
    `;
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { cwd: root, encoding: "utf8" },
    );
    try {
      expect(readFileSync(markerPath, "utf8")).toBe("terminated");
      expect(child.status).toBe(gleanExitCode("invalid_response"));
      expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
        status: "failed",
        failure_class: "invalid_response",
        submitted: false,
      });
    } finally {
      rmSync(resultPath, { force: true });
      rmSync(markerPath, { force: true });
    }
  });
});

describe("glean run deadline", () => {
  test("times out before submission with response_timeout and exit 15", async () => {
    vi.useFakeTimers();
    const resultPath = path.join(os.tmpdir(), `oracle-glean-deadline-${process.pid}-pre.json`);
    new GleanResultWriter(resultPath);
    const terminateBrowser = vi.fn(async () => {});
    const exit = vi.fn();
    armGleanRunDeadline(100, terminateBrowser, exit);
    await vi.advanceTimersByTimeAsync(100);
    expect(terminateBrowser).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(15);
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
      status: "failed",
      failure_class: "response_timeout",
      submitted: false,
    });
    clearGleanRunDeadline();
    rmSync(resultPath, { force: true });
    vi.useRealTimers();
  });

  test("times out after submission with delivery_uncertain and exit 17", async () => {
    vi.useFakeTimers();
    const resultPath = path.join(os.tmpdir(), `oracle-glean-deadline-${process.pid}-post.json`);
    const writer = new GleanResultWriter(resultPath);
    writer.setSubmitted(true);
    const exit = vi.fn();
    armGleanRunDeadline(100, async () => {}, exit);
    await vi.advanceTimersByTimeAsync(100);
    expect(exit).toHaveBeenCalledWith(17);
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
      status: "failed",
      failure_class: "delivery_uncertain",
      submitted: true,
    });
    clearGleanRunDeadline();

    rmSync(resultPath, { force: true });
    vi.useRealTimers();
  });
  test("writes the deadline envelope before a never-resolving cleanup, then still exits once the shared teardown deadline elapses", async () => {
    vi.useFakeTimers();
    const resultPath = path.join(os.tmpdir(), `oracle-glean-deadline-${process.pid}-wedged.json`);
    new GleanResultWriter(resultPath);
    const exit = vi.fn();
    const terminateBrowser = vi.fn(() => new Promise<void>(() => {}));
    armGleanRunDeadline(100, terminateBrowser, exit);
    await vi.advanceTimersByTimeAsync(100);
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
      status: "failed",
      failure_class: "response_timeout",
      submitted: false,
    });
    expect(exit).not.toHaveBeenCalled();
    // The wedged cleanup never resolves on its own; the coordinator's single
    // absolute teardown deadline (not a second, independent outer timeout)
    // is what forces the exit.
    await vi.advanceTimersByTimeAsync(4_000);
    expect(exit).toHaveBeenCalledWith(15);
    clearGleanRunDeadline();
    rmSync(resultPath, { force: true });
    vi.useRealTimers();
  });

  test("a completed run's stray timer preserves the completed envelope", async () => {
    vi.useFakeTimers();
    const resultPath = path.join(os.tmpdir(), `oracle-glean-deadline-${process.pid}-clear.json`);
    const writer = new GleanResultWriter(resultPath);
    writer.complete({ answer: "DONE" });
    writer.writeSync();
    const terminateBrowser = vi.fn(async () => {});
    const exit = vi.fn();
    armGleanRunDeadline(100, terminateBrowser, exit);
    await vi.advanceTimersByTimeAsync(100);
    expect(terminateBrowser).toHaveBeenCalledOnce();
    expect(exit).toHaveBeenCalledWith(0);
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
      status: "completed",
      failure_class: "",
      answer: "DONE",
    });
    clearGleanRunDeadline();
    rmSync(resultPath, { force: true });
    vi.useRealTimers();
  });

  test("signal path writes a terminal pre-submission envelope", () => {
    const resultPath = path.join(os.tmpdir(), `oracle-glean-signal-${process.pid}.json`);
    const script = `
      import { GleanResultWriter, installGleanSignalHandlers } from ${JSON.stringify(resultModule)};
      new GleanResultWriter(${JSON.stringify(resultPath)});
      installGleanSignalHandlers();
      process.kill(process.pid, "SIGTERM");
    `;
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", "--input-type=module", "-e", script],
      { cwd: root, encoding: "utf8" },
    );
    try {
      expect(child.status).toBe(15);
      expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
        failure_class: "response_timeout",
        submitted: false,
      });
    } finally {
      rmSync(resultPath, { force: true });
    }
  });

  test("waits for browser cleanup after a completed result signal", async () => {
    const resultPath = path.join(os.tmpdir(), `oracle-glean-signal-${process.pid}-complete.json`);
    const writer = new GleanResultWriter(resultPath);
    writer.complete({ answer: "DONE" });
    writer.writeSync();
    const terminateBrowser = vi.fn(async () => {});
    const previousExitCode = process.exitCode;
    const exit = vi.spyOn(process, "exit").mockImplementation((() => undefined) as never);
    installGleanSignalHandlers();
    const unregister = registerGleanBrowserTermination(terminateBrowser);
    try {
      process.emit("SIGTERM");
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(terminateBrowser).toHaveBeenCalledOnce();
      expect(exit).toHaveBeenCalledWith(0);
      expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
        status: "completed",
        answer: "DONE",
      });
    } finally {
      unregister?.();
      removeGleanSignalHandlers();
      exit.mockRestore();
      process.exitCode = previousExitCode;
      rmSync(resultPath, { force: true });
    }
  });

  test("submission state cannot be downgraded", () => {
    const resultPath = path.join(os.tmpdir(), `oracle-glean-submitted-${process.pid}.json`);
    const writer = new GleanResultWriter(resultPath);
    writer.setSubmitted(true);
    writer.setSubmitted(false);
    writer.fail(new Error("cancelled"), false);
    // fail() only mutates the envelope; the file exists once it is written.
    writer.writeSync();
    expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
      submitted: true,
      failure_class: "delivery_uncertain",
    });
    rmSync(resultPath, { force: true });
  });
  test("writes a completed non-submitting session envelope without cookie values", () => {
    const resultPath = path.join(os.tmpdir(), `oracle-glean-session-${process.pid}.json`);
    const writer = new GleanResultWriter(resultPath);
    writer.completeSession({
      authenticated: true,
      checked_at: "2026-08-10T00:00:00.000Z",
      cookies: [
        {
          name: "__Secure-next-auth.session-token",
          domain: ".chatgpt.com",
          expires_at: "2026-11-07T00:00:00.000Z",
        },
      ],
    });
    writer.writeSync();
    const raw = readFileSync(resultPath, "utf8");
    const envelope = JSON.parse(raw);
    expect(envelope).toMatchObject({
      status: "completed",
      submitted: false,
      session: {
        authenticated: true,
        cookies: [
          {
            name: "__Secure-next-auth.session-token",
            domain: ".chatgpt.com",
            expires_at: "2026-11-07T00:00:00.000Z",
          },
        ],
      },
    });
    expect(envelope.answer).toBeUndefined();
    expect(Object.keys(envelope.session.cookies[0])).toEqual(["name", "domain", "expires_at"]);
    expect(raw).not.toContain("cookie-value");
    rmSync(resultPath, { force: true });
  });

  test("maps a logged-out probe to auth_expired exit 10", () => {
    const failure = classifyGleanFailure(new Error("ChatGPT session not detected"));
    expect(failure).toBe("auth_expired");
    expect(gleanExitCode(failure)).toBe(10);
  });

  test("maps an unavailable thinking tier to exit 22", () => {
    const error = Object.assign(
      new Error(
        "Thinking time: Pro is unavailable on this account (Limit reached. Try again after Aug 16, 2026.); refusing to submit without confirmed Pro.",
      ),
      {
        name: "ThinkingTierUnavailableError",
        requestedLevel: "pro",
        notice: "Limit reached. Try again after Aug 16, 2026.",
      },
    );
    const failure = classifyGleanFailure(error);
    expect(failure).toBe("tier_limited");
    expect(gleanExitCode(failure)).toBe(22);
  });

  test("keeps an unverified picker message in model_selection_failed", () => {
    expect(
      classifyGleanFailure(
        new Error("Thinking time: selection unverified after picker verification"),
      ),
    ).toBe("model_selection_failed");
  });

  test("keeps submitted tier failures in delivery_uncertain", () => {
    const error = Object.assign(
      new Error(
        "Thinking time: Pro is unavailable on this account (Limit reached. Try again after Aug 16, 2026.); refusing to submit without confirmed Pro.",
      ),
      {
        name: "ThinkingTierUnavailableError",
        requestedLevel: "pro",
        notice: "Limit reached. Try again after Aug 16, 2026.",
      },
    );
    expect(classifyGleanFailure(error, true)).toBe("delivery_uncertain");
  });

  test("writes requested tier and scrubbed upstream notice to a failed envelope", () => {
    const resultPath = path.join(os.tmpdir(), `oracle-glean-tier-limited-${process.pid}.json`);
    const error = Object.assign(
      new Error(
        "Thinking time: Pro is unavailable on this account (Limit reached. Try again after Aug 16, 2026.); refusing to submit without confirmed Pro.",
      ),
      {
        name: "ThinkingTierUnavailableError",
        requestedLevel: "pro",
        notice: "Limit reached. Try again after Aug 16, 2026.",
      },
    );
    const writer = new GleanResultWriter(resultPath);
    try {
      writer.fail(error);
      writer.writeSync();
      expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
        failure_class: "tier_limited",
        effort_requested: "pro",
        effort_notice: "Limit reached. Try again after Aug 16, 2026.",
      });
    } finally {
      rmSync(resultPath, { force: true });
    }
  });
});

describe("terminal envelope finalization", () => {
  test("starts with a durable non-terminal envelope", () => {
    const resultPath = path.join(os.tmpdir(), `oracle-glean-in-progress-${process.pid}.json`);
    new GleanResultWriter(resultPath);
    try {
      expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
        status: "in_progress",
        failure_class: "",
        submitted: false,
      });
    } finally {
      rmSync(resultPath, { force: true });
    }
  });

  test("pre-try validation rejection writes one terminal envelope", () => {
    const resultPath = path.join(os.tmpdir(), `oracle-glean-cli-validation-${process.pid}.json`);
    const child = spawnSync(
      process.execPath,
      ["--import", "tsx", cliModule, "--glean-result", resultPath, "--perf-trace-path"],
      { cwd: root, encoding: "utf8" },
    );
    try {
      expect(child.status).toBe(1);
      const first = readFileSync(resultPath, "utf8");
      expect(JSON.parse(first)).toMatchObject({
        status: "failed",
        failure_class: "invalid_response",
      });
      expect(readFileSync(resultPath, "utf8")).toBe(first);
    } finally {
      rmSync(resultPath, { force: true });
    }
  });

  test("fallback SIGINT finalizes once when the managed handler is absent", async () => {
    const suffix = `${process.pid}-${Date.now()}`;
    const resultPath = path.join(os.tmpdir(), `oracle-glean-cli-signal-${suffix}.json`);
    const homePath = path.join(os.tmpdir(), `oracle-glean-cli-home-${suffix}`);
    const factoryPath = path.join(homePath, "slowFactory.cjs");
    mkdirSync(homePath, { recursive: true, mode: 0o700 });
    writeFileSync(
      factoryPath,
      `
        module.exports = () => ({
          responses: {
            create: async () => await new Promise(() => {}),
            stream: async () => await new Promise(() => {}),
            retrieve: async (id) => ({ id, status: "completed" }),
          },
        });
      `,
      { encoding: "utf8", mode: 0o600 },
    );
    const child = spawn(
      process.execPath,
      [
        "--import",
        "tsx",
        cliModule,
        "--glean-result",
        resultPath,
        "--provider",
        "openai",
        "--model",
        "gpt-5.1",
        "--no-background",
        "-p",
        "interrupt this run",
      ],
      {
        cwd: root,
        env: {
          ...process.env,
          OPENAI_API_KEY: "sk-glean-sigint",
          ORACLE_HOME_DIR: homePath,
          ORACLE_CLIENT_FACTORY: factoryPath,
          ORACLE_NO_DETACH: "1",
          ORACLE_DISABLE_KEYTAR: "1",
        },
        stdio: ["ignore", "pipe", "pipe"],
      },
    );
    const started = new Promise<void>((resolve) => {
      child.stdout?.once("data", () => resolve());
      child.stderr?.once("data", () => resolve());
    });
    const exit = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve) => {
      child.once("exit", (code, signal) => resolve({ code, signal }));
    });
    try {
      await started;
      child.kill("SIGINT");
      const exited = await exit;
      expect(exited).toMatchObject({ code: 130, signal: null });
      const first = readFileSync(resultPath, "utf8");
      expect(JSON.parse(first)).toMatchObject({
        status: "failed",
        failure_class: "response_timeout",
      });
      expect(readFileSync(resultPath, "utf8")).toBe(first);
    } finally {
      if (!child.killed) child.kill("SIGKILL");
      rmSync(resultPath, { force: true });
      rmSync(homePath, { recursive: true, force: true });
    }
  });

  const terminalCases = [
    {
      name: "normal success",
      resultPath: path.join(os.tmpdir(), `oracle-glean-terminal-success-${process.pid}.json`),
      prepare: (writer: GleanResultWriter) => writer.complete({ answer: "DONE" }),
    },
    {
      name: "caught classified failure",
      resultPath: path.join(os.tmpdir(), `oracle-glean-terminal-failure-${process.pid}.json`),
      prepare: (writer: GleanResultWriter) => writer.fail(new Error("response timed out")),
    },
    {
      name: "early validation rejection",
      resultPath: path.join(os.tmpdir(), `oracle-glean-terminal-validation-${process.pid}.json`),
      prepare: (writer: GleanResultWriter) => writer.fail(new Error("invalid CLI option")),
    },
  ];

  test.each(terminalCases)(
    "$name writes one terminal record at finalization",
    async ({ resultPath, prepare }) => {
      const writer = new GleanResultWriter(resultPath);
      try {
        prepare(writer);
        await writer.write();
        const first = readFileSync(resultPath, "utf8");
        await writer.write();
        expect(readFileSync(resultPath, "utf8")).toBe(first);
        expect(JSON.parse(first).status).toMatch(/^(completed|failed)$/);
      } finally {
        rmSync(resultPath, { force: true });
      }
    },
  );

  test("a second terminal outcome cannot degrade the first", () => {
    const resultPath = path.join(os.tmpdir(), `oracle-glean-write-once-${process.pid}.json`);
    const writer = new GleanResultWriter(resultPath);
    try {
      writer.complete({ answer: "STRONG" });
      writer.writeSync();
      const first = readFileSync(resultPath, "utf8");
      writer.fail(new Error("weaker late failure"));
      writer.writeSync();
      expect(readFileSync(resultPath, "utf8")).toBe(first);
      expect(JSON.parse(first)).toMatchObject({ status: "completed", answer: "STRONG" });
    } finally {
      rmSync(resultPath, { force: true });
    }
  });
});

describe("tier failures that lost their class", () => {
  // finalizePrivateGleanSession rebuilds a failed run from sessionStore's
  // errorMessage, so the named error is gone and only its text survives. Live
  // proof: a real capped-account run reported model_selection_failed (exit 14)
  // and no reset reason, because classification only looked at the object.
  const flattened = new Error(
    "Thinking time: Pro is unavailable on this account (Limit reached. Try again after Aug 16, 2026.); refusing to submit without confirmed Pro.",
  );

  it("classifies a flattened tier refusal as tier_limited", () => {
    expect(classifyGleanFailure(flattened, false)).toBe("tier_limited");
    expect(gleanExitCode(classifyGleanFailure(flattened, false))).toBe(22);
  });

  it("recovers the notice from a wrapper that kept only the cause", () => {
    const wrapped = new Error("Browser automation failed", { cause: flattened });
    expect(classifyGleanFailure(wrapped, false)).toBe("tier_limited");
    expect(tierNoticeFromError(flattened)).toBe("Limit reached. Try again after Aug 16, 2026.");
  });

  it("still classifies a genuine picker fault as model_selection_failed", () => {
    const drift = new Error("Thinking time: selection unverified for pro (requested Pro).");
    expect(classifyGleanFailure(drift, false)).toBe("model_selection_failed");
  });

  it("does not invent a notice when the message says none was given", () => {
    const silent = new Error(
      "Thinking time: Pro is unavailable on this account (no reason given); refusing to submit without confirmed Pro.",
    );
    expect(classifyGleanFailure(silent, false)).toBe("tier_limited");
    expect(tierNoticeFromError(silent)).toBeUndefined();
  });
});

// This pins a DELIBERATE non-feature. An earlier version of this fix let the
// commit probe clear the submission latch, so a unanimous all-false read
// reported submitted:false and the consumer retried the work. Review showed the
// evidence cannot support that: composerCleared cannot separate "never
// dispatched" from "awaiting a response", baseline is compared with no document
// identity check, and any read is an instant rather than an interval - the
// backend can accept, and charge, after teardown.
//
// The consumer's rule (rumen ADR-0041) is that absence of evidence is unchanged
// ambiguity and only a PROVEN pre-submission failure may be reported as never
// attempted. So the latch stays and a human resolves the fence. If someone
// re-adds a downgrade here, this fails.
describe("a commit-probe observation never clears the submission latch", () => {
  for (const [name, details] of [
    [
      "unanimous no-commit observation",
      {
        stage: "submit-prompt",
        code: "prompt-commit-timeout",
        noCommitObserved: true,
        commitProbe: { baseline: 0, hasNewTurn: false, composerCleared: false },
      },
    ],
    [
      "too-large branch with the same observation",
      { stage: "submit-prompt", code: "prompt-too-large", noCommitObserved: true },
    ],
    // A field name from the withdrawn design. If it ever reappears as a live
    // signal, this case is what notices.
    [
      "a resurrected proof-shaped field",
      { stage: "submit-prompt", code: "prompt-commit-timeout", provenNotSubmitted: true },
    ],
  ] as const) {
    test(`${name} leaves the run reported as spent`, () => {
      const resultPath = path.join(
        os.tmpdir(),
        `oracle-glean-nodowngrade-${process.pid}-${Math.random()}.json`,
      );
      const writer = new GleanResultWriter(resultPath);
      writer.setSubmitted(true);
      writer.fail(
        new BrowserAutomationError(
          "Prompt did not appear in conversation before timeout (send may have failed). No turn was created and the composer still held the prompt when checked.",
          details as Record<string, unknown>,
        ),
      );
      writer.writeSync();
      try {
        expect(JSON.parse(readFileSync(resultPath, "utf8"))).toMatchObject({
          status: "failed",
          submitted: true,
          failure_class: "delivery_uncertain",
        });
      } finally {
        rmSync(resultPath, { force: true });
      }
    });
  }
});
