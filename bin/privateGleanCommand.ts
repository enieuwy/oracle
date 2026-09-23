import { execFileSync } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { Command, Option } from "commander";
import type { EngineMode } from "../src/cli/engine.js";
import type { BrowserSessionConfig } from "../src/sessionStore.js";
import { sessionStore } from "../src/sessionStore.js";
import {
  resolveBrowserConfig,
  runBrowserMode,
  terminateActiveBrowser,
} from "../src/browser/index.js";
import { buildBrowserConfig } from "../src/cli/browserConfig.js";
import {
  GLEAN_PROTOCOL,
  GleanResultWriter,
  recordGleanSession,
  gleanExitCode,
  armGleanRunDeadline,
  clearGleanRunDeadline,
  installGleanSignalHandlers,
  removeGleanSignalHandlers,
} from "../src/glean/result.js";

export interface PrivateGleanOptions {
  browserNonInteractive?: boolean;
  gleanCapabilities?: boolean;
  gleanResult?: string;
  gleanNoninteractive?: boolean;
  gleanSession?: boolean;
  gleanProfileDir?: string;
  gleanLogin?: boolean;
  gleanInlineCookiesStdin?: boolean;
  engine?: EngineMode;
  browserManualLogin?: boolean;
  browserKeepBrowser?: boolean;
  browserHeadless?: boolean;
  browserHideWindow?: boolean;
  browserManualLoginProfileDir?: string;
  wait?: boolean;
  browserInlineCookies?: string;
}

export interface PrivateGleanState {
  earlyReturn: boolean;
  login: boolean;
  session: boolean;
  noninteractive: boolean;
  answerPath?: string;
}

let activeGleanResult: GleanResultWriter | undefined;

export function registerPrivateGleanOptions(program: Command): void {
  program
    .addOption(
      new Option("--glean-capabilities", "Print the glean web protocol capabilities and exit."),
    )
    .addOption(
      new Option("--glean-result <path>", "Write a glean.web.v1 result envelope to this path."),
    )
    .addOption(
      new Option(
        "--glean-noninteractive",
        "Never wait for login or open a visible browser window.",
      ),
    )
    .addOption(
      new Option("--glean-session", "Probe the ChatGPT session without submitting a prompt."),
    )
    .addOption(
      new Option("--glean-profile-dir <path>", "Persistent profile directory for glean web runs."),
    )
    .addOption(
      new Option("--glean-login", "Interactively initialize and authenticate the glean profile."),
    )
    .addOption(
      new Option(
        "--glean-inline-cookies-stdin",
        "Read the inline ChatGPT cookie payload from stdin (never a file or argv).",
      ),
    );
}
export function privateGleanCapabilitiesRequested(args: string[]): boolean {
  return args.includes("--glean-capabilities");
}

function resolveGleanCommit(): string {
  const override = process.env.ORACLE_COMMIT?.trim();
  if (override) return override;
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    return execFileSync("git", ["rev-parse", "HEAD"], {
      cwd: here,
      encoding: "utf8",
      stdio: ["ignore", "pipe", "ignore"],
    }).trim();
  } catch {
    return "unknown";
  }
}

export function initializePrivateGleanCommand(userCliArgs: string[]): void {
  const resultArgIndex = userCliArgs.findIndex(
    (arg) => arg === "--glean-result" || arg.startsWith("--glean-result="),
  );
  if (resultArgIndex < 0) return;
  const resultArg = userCliArgs[resultArgIndex] ?? "";
  const resultPath = resultArg.includes("=")
    ? resultArg.slice(resultArg.indexOf("=") + 1)
    : userCliArgs[resultArgIndex + 1];
  if (!resultPath) throw new Error("--glean-result requires a path.");
  activeGleanResult = new GleanResultWriter(resultPath);
  if (userCliArgs.some((arg) => arg === "--glean-noninteractive" || arg === "--glean-session")) {
    installGleanSignalHandlers();
  }
}

async function resolveGleanCookieAndProfileInputs(options: {
  gleanInlineCookiesStdin?: boolean;
  gleanProfileDir?: string;
}): Promise<{ browserInlineCookies?: string; browserManualLoginProfileDir?: string }> {
  const resolved: { browserInlineCookies?: string; browserManualLoginProfileDir?: string } = {};
  if (options.gleanInlineCookiesStdin) {
    const chunks: Buffer[] = [];
    for await (const chunk of process.stdin) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as string));
    }
    const payload = Buffer.concat(chunks).toString("utf8").trim();
    if (!payload) {
      throw new Error("--glean-inline-cookies-stdin was set but stdin was empty");
    }
    resolved.browserInlineCookies = payload;
  }
  if (options.gleanProfileDir) {
    resolved.browserManualLoginProfileDir = options.gleanProfileDir;
  }
  return resolved;
}

export async function preparePrivateGlean(
  options: PrivateGleanOptions,
  version: string,
): Promise<PrivateGleanState> {
  const login = Boolean(options.gleanLogin);
  const session = Boolean(options.gleanSession);
  const noninteractive = Boolean(options.gleanNoninteractive);
  if (options.gleanCapabilities) {
    console.log(
      JSON.stringify({
        protocol: GLEAN_PROTOCOL,
        oracle_version: version,
        commit: resolveGleanCommit(),
      }),
    );
    return { earlyReturn: true, login, session, noninteractive };
  }
  if (login) {
    options.engine = "browser";
    options.browserManualLogin = true;
    options.browserKeepBrowser = true;
    options.browserHeadless = false;
    options.browserHideWindow = false;
    options.wait = true;
  }
  if (session) {
    options.engine = "browser";
    options.browserManualLogin = true;
    options.browserNonInteractive = true;
    options.browserKeepBrowser = false;
    options.wait = true;
    options.browserHideWindow = !options.browserHeadless;
  }
  if (noninteractive) {
    options.engine = "browser";
    options.browserManualLogin = true;
    options.browserNonInteractive = true;
    options.browserKeepBrowser = false;
    options.wait = true;
    options.browserHideWindow = !options.browserHeadless;
  }
  const cookieAndProfile = await resolveGleanCookieAndProfileInputs(options);
  if (cookieAndProfile.browserInlineCookies !== undefined) {
    options.browserInlineCookies = cookieAndProfile.browserInlineCookies;
  }
  if (cookieAndProfile.browserManualLoginProfileDir !== undefined) {
    options.browserManualLoginProfileDir = cookieAndProfile.browserManualLoginProfileDir;
  }
  if (options.gleanResult) {
    options.wait = true;
  }
  const answerPath = activeGleanResult ? await activeGleanResult.answerPath() : undefined;
  return { earlyReturn: false, login, session, noninteractive, answerPath };
}

export interface PrivateGleanSessionOptions {
  gleanProfileDir?: string;
  gleanInlineCookiesStdin?: boolean;
}

/**
 * Registers the two private-glean recovery flags on the `session` command. Kept separate
 * from `registerPrivateGleanOptions` because the session command must not gain the ask-path
 * flags (--glean-capabilities, --glean-result, --glean-login, ...) that don't apply offline.
 */
export function addPrivateGleanSessionOptions(command: Command): Command {
  return command
    .addOption(
      new Option(
        "--glean-profile-dir <path>",
        "Persistent profile directory to use when relaunching Chrome to recover this session.",
      ),
    )
    .addOption(
      new Option(
        "--glean-inline-cookies-stdin",
        "Read the inline ChatGPT cookie payload from stdin to authenticate the recovery browser (never a file or argv).",
      ),
    );
}

/**
 * Resolves --glean-profile-dir / --glean-inline-cookies-stdin into a browser-config overlay
 * for session recovery, reusing preparePrivateGlean's stdin-reading logic and buildBrowserConfig's
 * inline-cookie parsing (the same mechanism the ask path uses) instead of duplicating either.
 * Returns undefined when neither flag is set, so offline `--render` stays untouched.
 */
export async function resolvePrivateGleanSessionBrowserOverrides(
  options: PrivateGleanSessionOptions,
): Promise<Partial<BrowserSessionConfig> | undefined> {
  const cookieAndProfile = await resolveGleanCookieAndProfileInputs(options);
  if (
    cookieAndProfile.browserInlineCookies === undefined &&
    cookieAndProfile.browserManualLoginProfileDir === undefined
  ) {
    return undefined;
  }
  const built = await buildBrowserConfig({
    model: "gpt-5.6",
    browserModelStrategy: "current",
    browserManualLogin: true,
    browserManualLoginProfileDir: cookieAndProfile.browserManualLoginProfileDir,
    browserInlineCookies: cookieAndProfile.browserInlineCookies,
  });
  const overrides: Partial<BrowserSessionConfig> = {};
  if (cookieAndProfile.browserManualLoginProfileDir !== undefined) {
    overrides.manualLogin = true;
    overrides.manualLoginProfileDir = built.manualLoginProfileDir;
  }
  if (cookieAndProfile.browserInlineCookies !== undefined) {
    overrides.inlineCookies = built.inlineCookies;
    overrides.inlineCookiesSource = built.inlineCookiesSource;
    overrides.manualLoginCookieSync = true;
  }
  return overrides;
}

export function applyPrivateGleanBrowserOverrides(
  options: PrivateGleanOptions,
  state: PrivateGleanState,
): void {
  if (state.login) {
    options.engine = "browser";
    options.browserManualLogin = true;
    options.browserKeepBrowser = true;
    options.browserHeadless = false;
    options.browserHideWindow = false;
  } else if (state.noninteractive || state.session) {
    options.engine = "browser";
    options.browserManualLogin = true;
    options.browserNonInteractive = true;
    options.browserKeepBrowser = false;
    if (!options.browserHideWindow) {
      options.browserHeadless = true;
    }
  }
}

export async function runPrivateGleanSession(
  state: PrivateGleanState,
  browserConfig: BrowserSessionConfig | undefined,
): Promise<boolean> {
  if ((!state.session && !state.login) || !browserConfig) return false;
  if ((state.noninteractive || state.session) && activeGleanResult) {
    const resolvedBrowserConfig = resolveBrowserConfig(browserConfig);
    armGleanRunDeadline(resolvedBrowserConfig.timeoutMs, terminateActiveBrowser);
  }
  const result = await runBrowserMode({
    prompt: "",
    gleanSession: true,
    config: browserConfig,
    log: console.log,
  });
  if (activeGleanResult && result.session) {
    recordGleanSession({
      authenticated: result.session.authenticated,
      checked_at: result.session.checked_at,
      cookies: result.session.cookies.map(({ name, domain, expires_at }) => ({
        name,
        domain,
        expires_at,
      })),
    });
  }
  return true;
}

export async function finalizePrivateGleanSession(
  sessionId: string,
  error?: unknown,
): Promise<void> {
  if (!activeGleanResult) return;
  const latest = await sessionStore.readSession(sessionId).catch(() => null);
  const submitted = latest?.browser?.runtime?.promptSubmitted === true;
  activeGleanResult.setSubmitted(submitted);
  if (latest?.status === "completed") {
    const answer = await activeGleanResult.readAnswer();
    activeGleanResult.complete({
      answer,
      modelRequested: latest.model ?? latest.options?.model,
      modelObserved: latest.browser?.modelSelection?.resolvedLabel ?? undefined,
      selectionVerified: latest.browser?.modelSelection?.verified === true,
      conversationUrl: latest.browser?.runtime?.tabUrl ?? undefined,
      submitted,
    });
    return;
  }
  activeGleanResult.fail(
    error ?? new Error(latest?.errorMessage ?? "Oracle session failed without a result."),
    submitted,
  );
}

export function failPrivateGlean(error: unknown): void {
  activeGleanResult?.fail(error);
}

export function handlePrivateGleanSigint(): void {
  activeGleanResult?.failSignalSync();
  activeGleanResult?.writeSync();
}

export async function finalizePrivateGleanCommand(): Promise<void> {
  clearGleanRunDeadline();
  removeGleanSignalHandlers();
  if (!activeGleanResult) return;
  await activeGleanResult.write();
  if (activeGleanResult.failureClass && process.exitCode === undefined) {
    process.exitCode = gleanExitCode(activeGleanResult.failureClass);
  }
}

export function privateGleanExitCode(defaultCode: number): number | undefined {
  return activeGleanResult ? gleanExitCode(activeGleanResult.failureClass) : defaultCode;
}
