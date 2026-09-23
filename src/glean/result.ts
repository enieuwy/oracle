import { mkdtemp, readFile, rm } from "node:fs/promises";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";

export const GLEAN_PROTOCOL = "glean.web.v1";

export type GleanFailureClass =
  | "auth_expired"
  | "profile_locked"
  | "cloudflare_challenge"
  | "dom_changed"
  | "model_selection_failed"
  | "tier_limited"
  | "response_timeout"
  | "invalid_response"
  | "rate_limited"
  | "browser_busy"
  | "delivery_uncertain";

export type GleanSessionCookie = {
  name: string;
  domain: string;
  expires_at: string | null;
};

export type GleanSessionReport = {
  authenticated: boolean;
  checked_at: string;
  cookies: GleanSessionCookie[];
};

export type GleanResultEnvelope = {
  protocol: string;
  status: "in_progress" | "completed" | "failed";
  failure_class: string;
  submitted: boolean;
  answer?: string;
  model_requested?: string;
  model_observed?: string;
  selection_verified: boolean;
  conversation_url?: string;
  started_at: string;
  ended_at: string;
  session?: GleanSessionReport;
  // detail carries a short, scrubbed upstream reason so a caller is never left
  // with a bare class. Without it an upstream refusal is indistinguishable from
  // a malformed payload and callers bisect their own input for nothing.
  detail?: string;
  // These additive fields preserve the effort tier requested by the run and
  // the verbatim upstream reason it was unavailable, so callers can remember
  // the wait without re-deriving it from prose.
  effort_requested?: string;
  effort_notice?: string;
};

const EXIT_CODES: Record<GleanFailureClass, number> = {
  auth_expired: 10,
  profile_locked: 11,
  cloudflare_challenge: 12,
  dom_changed: 13,
  model_selection_failed: 14,
  response_timeout: 15,
  invalid_response: 16,
  rate_limited: 20,
  browser_busy: 21,
  delivery_uncertain: 17,
  tier_limited: 22,
};

// TIER_UNAVAILABLE_MESSAGE_RE matches the message ThinkingTierUnavailableError
// builds, capturing the account-provided reason.
//
// The object identity does not always survive: a failing session can be
// reconstructed from sessionStore's errorMessage string
// (finalizePrivateGleanSession builds a plain Error from it), and a wrapper may
// keep the text while dropping the class. The message is authored in this repo
// and asserted by tests, so recognising it is a backstop, not a guess.
const TIER_UNAVAILABLE_MESSAGE_RE =
  /is unavailable on this account \(([^)]*)\); refusing to submit without confirmed /;

export function isThinkingTierUnavailable(error: unknown): boolean {
  // Duck-typing avoids a browser-layer import and survives bundling boundaries.
  // The cause chain is walked because BrowserAutomationError and friends wrap a
  // cause rather than replacing it.
  for (let current: unknown = error, depth = 0; current !== undefined && depth < 5; depth += 1) {
    if (current instanceof Error) {
      if (current.name === "ThinkingTierUnavailableError") return true;
      if (TIER_UNAVAILABLE_MESSAGE_RE.test(current.message)) return true;
      current = (current as Error & { cause?: unknown }).cause;
      continue;
    }
    if (typeof current === "string") return TIER_UNAVAILABLE_MESSAGE_RE.test(current);
    break;
  }
  return false;
}

// tierNoticeFromError recovers the account-provided reason when the structured
// error was flattened into text, so a caller still learns WHY the tier is shut.
export function tierNoticeFromError(error: unknown): string | undefined {
  const text = error instanceof Error ? error.message : typeof error === "string" ? error : "";
  const notice = TIER_UNAVAILABLE_MESSAGE_RE.exec(text)?.[1]?.trim();
  if (!notice || notice === "no reason given") return undefined;
  return notice;
}

type GleanResultState = {
  writer?: GleanResultWriter;
  envelope?: GleanResultEnvelope;
  // `written` tracks the terminal write, not the durable in-progress sample.
  // The latter is intentionally rewritten during a run as progress changes.
  written: boolean;
  crashScheduled: boolean;
};

// A single process-wide state record is deliberate: browser callbacks should not
// need to thread result plumbing through every execution layer.
const activeState: GleanResultState = {
  written: false,
  crashScheduled: false,
};

let handlersInstalled = false;
let signalHandlersInstalled = false;
let activeDeadlineTimer: NodeJS.Timeout | undefined;

// The single clock a teardown sequence is bounded by: created once when
// teardown begins and shared by every step downstream of it — this file's
// own exit race and the browser-side kill/verify/cleanup sequence alike —
// so no step can outlive what earlier steps already spent. This replaces
// the old pair of independent windows (a 1.5s wrapper here racing an inner
// sequence that could itself take up to 3.5s): with two unsynchronized
// clocks the outer one could — and did — win the race and exit while the
// inner sequence was still deleting profile state.
export interface TeardownDeadline {
  remainingMs(): number;
}

const TEARDOWN_BUDGET_MS = 4_000;

function makeTeardownDeadline(budgetMs: number): TeardownDeadline {
  const deadlineAt = Date.now() + budgetMs;
  return { remainingMs: () => Math.max(0, deadlineAt - Date.now()) };
}

// Bounds an already-started operation by the deadline that governs it. Node
// cannot cancel an in-flight promise, so a caller that ignores the deadline
// object it was handed keeps running in the background once abandoned here —
// but nothing downstream waits on it, attributes its outcome to this run, or
// lets it gate a later ownership release: this is strictly a backstop for
// callers that do not self-bound, on top of every in-scope caller in this
// codebase honoring the same deadline internally.
function raceTeardownDeadline<T>(
  promise: Promise<T>,
  deadline: TeardownDeadline,
): Promise<T | undefined> {
  // Promise.withResolvers is unavailable at this project's configured
  // ES2022 lib target, so this stays in executor form.
  return new Promise<T | undefined>((resolve) => {
    let settled = false;
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      resolve(undefined);
    }, deadline.remainingMs());
    promise.then(
      (value) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(value);
      },
      () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        resolve(undefined);
      },
    );
  });
}

let activeBrowserTermination: ((deadline: TeardownDeadline) => Promise<void>) | null = null;

// The one idempotent teardown sequence for this run: whichever trigger
// (a signal, the run deadline, or a fatal error) reaches this first owns the
// run's single absolute deadline and its exit call. A process can receive
// more than one signal, or a deadline can race a fatal error; every later
// trigger just awaits the same in-flight sequence instead of layering
// another timeout and another exit on top of it.
let teardownSettled: Promise<void> | null = null;

function beginTeardown(
  finalize: () => number,
  exit: (code: number) => void,
  terminateOverride?: (deadline: TeardownDeadline) => Promise<void>,
): Promise<void> {
  if (teardownSettled) return teardownSettled;
  // The envelope must be durable before teardown starts: browser cleanup can
  // reject or wedge indefinitely, but neither case may erase the terminal
  // result, and no later continuation may touch it once teardown is running.
  const exitCode = finalize();
  process.exitCode = exitCode;
  const deadline = makeTeardownDeadline(TEARDOWN_BUDGET_MS);
  const terminate = terminateOverride ?? activeBrowserTermination;
  teardownSettled = (
    terminate ? raceTeardownDeadline(terminate(deadline), deadline) : Promise.resolve()
  ).then(() => {
    exit(exitCode);
  });
  return teardownSettled;
}

function writeAtomicSync(resultPath: string, envelope: GleanResultEnvelope): void {
  const directory = path.dirname(resultPath);
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const tempPath = path.join(
    directory,
    `.${path.basename(resultPath)}.${process.pid}.${Date.now()}.tmp`,
  );
  try {
    writeFileSync(tempPath, `${JSON.stringify(envelope)}\n`, { encoding: "utf8", mode: 0o600 });
    renameSync(tempPath, resultPath);
  } finally {
    try {
      rmSync(tempPath, { force: true });
    } catch {
      // The rename succeeded, or the process is already failing; either way
      // there is no useful recovery action here.
    }
  }
}

function handleUnexpectedTermination(error: unknown): void {
  const writer = activeState.writer;
  if (!writer) return;
  // Route through the same coordinator a signal or run deadline uses: a
  // browser this process launched must be torn down before exit on a crash
  // too, not just on a clean shutdown path.
  void beginTeardown(
    () => {
      if (activeState.envelope?.status === "completed") {
        if (!activeState.written) writer.writeSync();
        return 0;
      }
      writer.failUnexpectedSync(error);
      return gleanExitCode(writer.failureClass);
    },
    (code) => process.exit(code),
  );
}

function handleGleanSignal(): void {
  const writer = activeState.writer;
  if (!writer) return;
  void beginTeardown(
    () => {
      const completed = activeState.envelope?.status === "completed";
      if (completed) {
        if (!activeState.written) writer.writeSync();
        return 0;
      }
      // The envelope is durable before browser teardown starts. A kill can
      // reject or wedge indefinitely, but neither case may erase the
      // terminal result.
      writer.failSignalSync();
      return gleanExitCode(writer.failureClass);
    },
    (code) => process.exit(code),
  );
}

export function registerGleanBrowserTermination(
  terminateBrowser: (deadline: TeardownDeadline) => Promise<void>,
): (() => void) | null {
  if (!activeState.writer || !signalHandlersInstalled) return null;
  const registration = terminateBrowser;
  activeBrowserTermination = registration;
  return () => {
    if (activeBrowserTermination === registration) {
      activeBrowserTermination = null;
    }
  };
}

export function installGleanSignalHandlers(): void {
  if (signalHandlersInstalled) return;
  signalHandlersInstalled = true;
  process.on("SIGTERM", handleGleanSignal);
  process.on("SIGINT", handleGleanSignal);
  process.on("SIGQUIT", handleGleanSignal);
}

export function removeGleanSignalHandlers(): void {
  if (!signalHandlersInstalled) return;
  signalHandlersInstalled = false;
  process.off("SIGTERM", handleGleanSignal);
  process.off("SIGINT", handleGleanSignal);
  process.off("SIGQUIT", handleGleanSignal);
}

export function armGleanRunDeadline(
  timeoutMs: number,
  terminateBrowser: (deadline?: TeardownDeadline) => Promise<void>,
  exit: (code: number) => void = (code) => process.exit(code),
): () => void {
  clearGleanRunDeadline();
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) return () => {};
  const timer = setTimeout(async () => {
    if (activeDeadlineTimer !== timer) return;
    activeDeadlineTimer = undefined;
    const writer = activeState.writer;
    if (!writer) {
      // No glean result to make durable (a plain, non-glean browser run):
      // just bound the browser teardown by the shared deadline and return
      // control to the caller's own exit path.
      const deadline = makeTeardownDeadline(TEARDOWN_BUDGET_MS);
      await raceTeardownDeadline(terminateBrowser(deadline), deadline);
      return;
    }
    await beginTeardown(
      () => {
        const completed = activeState.envelope?.status === "completed";
        if (completed) {
          if (!activeState.written) writer.writeSync();
          return 0;
        }
        // Make the timeout result durable before teardown can block or reject.
        writer.failSignalSync();
        return gleanExitCode(writer.failureClass);
      },
      exit,
      (deadline) => terminateBrowser(deadline),
    );
  }, timeoutMs);
  activeDeadlineTimer = timer;
  timer.unref?.();
  return () => {
    if (activeDeadlineTimer === timer) {
      clearTimeout(timer);
      activeDeadlineTimer = undefined;
    }
  };
}

export function clearGleanRunDeadline(): void {
  if (!activeDeadlineTimer) return;
  clearTimeout(activeDeadlineTimer);
  activeDeadlineTimer = undefined;
}

function installUnexpectedErrorHandlers(): void {
  if (handlersInstalled) return;
  handlersInstalled = true;
  process.on("uncaughtException", handleUnexpectedTermination);
  process.on("unhandledRejection", handleUnexpectedTermination);
}

export function recordGleanSubmitted(): void {
  const writer = activeState.writer;
  if (!writer) return;
  writer.setSubmitted(true);
  writer.writeSync();
}

export function recordGleanAnswer(params: {
  answer: string;
  modelRequested?: string;
  modelObserved?: string;
  selectionVerified?: boolean;
  conversationUrl?: string;
}): void {
  const writer = activeState.writer;
  if (!writer) return;
  writer.complete({ ...params, submitted: true });
  writer.writeSync();
}
export function recordGleanSession(session: GleanSessionReport): void {
  const writer = activeState.writer;
  if (!writer) return;
  writer.completeSession(session);
  writer.writeSync();
}

// Test-only fault injection. It is inert unless the exact environment variable
// is explicitly set by a synthetic-crash test; production runs never schedule it.
export function scheduleGleanCrash(stage: "submitted" | "answer"): void {
  if (activeState.crashScheduled || process.env.ORACLE_GLEAN_CRASH_AFTER !== stage) return;
  activeState.crashScheduled = true;
  setImmediate(() => {
    throw new Error(`synthetic glean crash after ${stage}`);
  });
}

export class GleanResultWriter {
  private readonly resultPath: string;
  private readonly startedAt = new Date();
  private answerTempDir: string | undefined;
  private answerTempPath: string | undefined;
  private terminalWritten = false;
  private envelope: GleanResultEnvelope;

  constructor(resultPath: string, modelRequested?: string) {
    this.resultPath = path.resolve(resultPath);
    this.envelope = {
      protocol: GLEAN_PROTOCOL,
      status: "in_progress",
      failure_class: "",
      submitted: false,
      model_requested: modelRequested,
      selection_verified: false,
      started_at: this.startedAt.toISOString(),
      ended_at: this.startedAt.toISOString(),
    };
    activeState.writer = this;
    activeState.envelope = this.envelope;
    activeState.written = false;
    activeState.crashScheduled = false;
    // A fresh writer means a fresh run: any prior run's teardown sequence
    // (and whatever it terminated) must never gate or short-circuit this
    // one's.
    teardownSettled = null;
    installUnexpectedErrorHandlers();
    // Persist an explicitly non-terminal sample immediately. A caller can
    // distinguish a live run from a failed run even before the first browser
    // callback arrives.
    this.writeSync();
  }

  async answerPath(): Promise<string> {
    if (!this.answerTempPath) {
      this.answerTempDir = await mkdtemp(path.join(os.tmpdir(), "oracle-glean-"));
      this.answerTempPath = path.join(this.answerTempDir, "answer.txt");
    }
    return this.answerTempPath;
  }

  setSubmitted(submitted: boolean): void {
    if (this.terminalWritten) return;
    const effectiveSubmitted = submitted || this.envelope.submitted;
    this.envelope.submitted = effectiveSubmitted;
    if (this.envelope.status === "failed" && effectiveSubmitted) {
      this.envelope.failure_class = "delivery_uncertain";
    }
    activeState.envelope = this.envelope;
  }

  complete(params: {
    answer: string;
    modelRequested?: string;
    modelObserved?: string;
    selectionVerified?: boolean;
    conversationUrl?: string;
    submitted?: boolean;
  }): void {
    if (this.terminalWritten) return;
    const answer = scrub(params.answer).trim();
    if (!answer) {
      this.fail(
        new Error("assistant response was empty"),
        params.submitted === true || this.envelope.submitted,
      );
      return;
    }
    const submitted = params.submitted === true || this.envelope.submitted;
    this.envelope = {
      ...this.envelope,
      status: "completed",
      failure_class: "",
      submitted,
      answer,
      model_requested: params.modelRequested ?? this.envelope.model_requested,
      model_observed: params.modelObserved,
      selection_verified: params.selectionVerified === true,
      conversation_url: params.conversationUrl,
      ended_at: new Date().toISOString(),
    };
    activeState.envelope = this.envelope;
  }

  completeSession(session: GleanSessionReport): void {
    if (this.terminalWritten) return;
    const safeSession: GleanSessionReport = {
      authenticated: session.authenticated === true,
      checked_at: session.checked_at,
      cookies: session.cookies.map(({ name, domain, expires_at }) => ({
        name,
        domain,
        expires_at,
      })),
    };
    this.envelope = {
      ...this.envelope,
      status: "completed",
      failure_class: "",
      submitted: false,
      session: safeSession,
      answer: undefined,
      ended_at: new Date().toISOString(),
    };
    delete this.envelope.answer;
    activeState.envelope = this.envelope;
  }

  fail(error: unknown, submitted = this.envelope.submitted): void {
    if (this.terminalWritten || this.envelope.status === "completed") return;
    const effectiveSubmitted = submitted || this.envelope.submitted;
    const failure = classifyGleanFailure(error, effectiveSubmitted);
    // Always carry a scrubbed reason. A bare class strands the caller: it
    // cannot tell an upstream refusal from a broken payload, which is exactly
    // the confusion that made a real session bisect its own input for nothing.
    const raw = scrub(error instanceof Error ? error.message : String(error));
    // Prefer the structured error, but fall back to the message: a session
    // reconstructed from sessionStore text still knows which tier was refused and
    // why, and dropping the reason there would make the caller wait out a blind
    // default instead of the stated reset.
    const tierError =
      failure === "tier_limited"
        ? (error as Error & { requestedLevel?: unknown; notice?: unknown })
        : undefined;
    const tierNotice =
      failure === "tier_limited"
        ? typeof tierError?.notice === "string"
          ? tierError.notice
          : tierNoticeFromError(error)
        : undefined;
    const tierFields =
      failure === "tier_limited"
        ? {
            ...(typeof tierError?.requestedLevel === "string"
              ? { effort_requested: scrub(tierError.requestedLevel).slice(0, 300) }
              : {}),
            ...(tierNotice ? { effort_notice: scrub(tierNotice).slice(0, 300) } : {}),
          }
        : {};
    this.envelope = {
      ...this.envelope,
      status: "failed",
      failure_class: failure,
      submitted: effectiveSubmitted,
      detail: raw.slice(0, 300),
      ...tierFields,
      ended_at: new Date().toISOString(),
    };
    activeState.envelope = this.envelope;
  }

  failUnexpectedSync(error?: unknown): void {
    if (this.terminalWritten || this.envelope.status === "completed") return;
    // An uncaught exception is the one failure with no other trace: the child
    // is about to die, so whatever it says is the only diagnostic glean gets.
    const detail =
      error === undefined ? "" : scrub(error instanceof Error ? error.message : String(error));
    this.envelope = {
      ...this.envelope,
      status: "failed",
      failure_class: this.envelope.submitted ? "delivery_uncertain" : "invalid_response",
      ...(detail ? { detail: detail.slice(0, 300) } : {}),
      ended_at: new Date().toISOString(),
    };
    activeState.envelope = this.envelope;
    this.writeSync();
  }

  failSignalSync(): void {
    if (this.terminalWritten || this.envelope.status === "completed") return;
    const submitted = this.envelope.submitted;
    this.envelope = {
      ...this.envelope,
      status: "failed",
      failure_class: submitted ? "delivery_uncertain" : "response_timeout",
      submitted,
      ended_at: new Date().toISOString(),
    };
    activeState.envelope = this.envelope;
    this.writeSync();
  }

  get failureClass(): GleanFailureClass {
    return this.envelope.failure_class as GleanFailureClass;
  }

  writeSync(): void {
    // Once a terminal outcome is durable, later cleanup/error paths must not
    // overwrite it with a weaker or merely different outcome.
    if (this.terminalWritten) return;
    if (this.envelope.status !== "in_progress") {
      this.envelope.ended_at = new Date().toISOString();
    }
    writeAtomicSync(this.resultPath, this.envelope);
    activeState.envelope = this.envelope;
    if (this.envelope.status !== "in_progress") {
      this.terminalWritten = true;
      activeState.written = true;
    }
  }

  async write(): Promise<void> {
    if (!this.terminalWritten && this.envelope.status === "in_progress") {
      this.fail(new Error("Oracle run ended without a terminal result."));
    }
    this.writeSync();
    if (this.answerTempDir) await rm(this.answerTempDir, { recursive: true, force: true });
  }

  async readAnswer(): Promise<string> {
    if (!this.answerTempPath) return "";
    return readFile(this.answerTempPath, "utf8").catch(() => "");
  }
}

function scrub(value: string): string {
  const runToken = process.env.GLEAN_RUN_TOKEN;
  let result = value;
  if (runToken) result = result.split(runToken).join("[redacted]");
  return result
    .replace(/set-cookie\s*:[^\r\n]*/giu, "set-cookie: [redacted]")
    .replace(
      /(?:cookie|authorization|bearer|access[_ -]?token)\s*[:=]\s*[^\s,;]+/giu,
      "$1=[redacted]",
    );
}

export function classifyGleanFailure(error: unknown, submitted = false): GleanFailureClass {
  if (submitted) return "delivery_uncertain";
  // The named tier error must win before message heuristics: its message says
  // "Thinking time", which would otherwise be swallowed as model_selection_failed.
  if (isThinkingTierUnavailable(error)) return "tier_limited";
  const message = scrub(error instanceof Error ? error.message : String(error)).toLowerCase();
  // Upstream REFUSALS are not malformed payloads. A rate limit, quota block, or
  // capacity refusal means "back off and retry later"; conflating it with
  // invalid_response tells the caller their input is broken and sends them
  // bisecting prompt size for nothing (reported from a real session: a 40 KB
  // attachment failed while an 80 KB one succeeded minutes later).
  if (
    /too many requests|rate.?limit|you're making requests too quickly|temporarily limited|429|slow down|usage limit|quota/.test(
      message,
    )
  ) {
    return "rate_limited";
  }
  // Another automation already owns a browser/slot. Distinct from our own
  // profile lock and from a broken response.
  if (/browser slot|no browser slot|another (automation|instance)|keep-?browser/.test(message)) {
    return "browser_busy";
  }
  if (/cloudflare|challenge|verify you are human|checking your browser/.test(message)) {
    return "cloudflare_challenge";
  }
  // "Thinking time: ... refusing to submit without confirmed Pro" is a tier
  // selection failure, not a generic invalid response: the caller asked for an
  // effort it did not get, which is the difference between paying for Pro
  // reasoning and silently receiving a cheaper tier.
  if (
    /model.{0,24}(select|picker)|picker.{0,24}(model|effort)|effort.{0,24}(menu|select)|thinking time|model switcher|model option matching/.test(
      message,
    )
  ) {
    return "model_selection_failed";
  }
  if (/timed? ?out|timeout|deadline|response wait/.test(message)) return "response_timeout";
  if (/profile.{0,24}(lock|busy)|lock.{0,24}profile|already in use/.test(message)) {
    return "profile_locked";
  }
  if (/auth|cookie|login|log in|sign[ -]?in|session not detected|not initialized/.test(message)) {
    return "auth_expired";
  }
  if (/selector|dom|no element|element not found|composer|navigation/.test(message)) {
    return "dom_changed";
  }
  return "invalid_response";
}

export function gleanExitCode(failure: GleanFailureClass): number {
  return EXIT_CODES[failure];
}
