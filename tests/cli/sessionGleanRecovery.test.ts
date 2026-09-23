import { Readable } from "node:stream";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { describe, expect, test, afterEach, beforeEach, vi } from "vitest";
import { Command } from "commander";
import {
  addPrivateGleanSessionOptions,
  resolvePrivateGleanSessionBrowserOverrides,
} from "../../bin/privateGleanCommand.js";
import { handleSessionCommand } from "../../src/cli/sessionCommand.js";

vi.mock("../../src/browser/reattach.js", () => ({ resumeBrowserSession: vi.fn() }));

/** Temporarily replaces process.stdin for the duration of `fn`, restoring it afterward. */
async function withStdin<T>(payload: string, fn: () => Promise<T>): Promise<T> {
  const original = Object.getOwnPropertyDescriptor(process, "stdin");
  Object.defineProperty(process, "stdin", {
    value: Readable.from([Buffer.from(payload)]),
    configurable: true,
  });
  try {
    return await fn();
  } finally {
    if (original) {
      Object.defineProperty(process, "stdin", original);
    }
  }
}

function createSessionCommandDeps() {
  return {
    showStatus: vi.fn(),
    attachSession: vi.fn(),
    harvestSessionBrowserOutput: vi.fn(),
    liveTailSessionBrowserOutput: vi.fn(),
    usesDefaultStatusFilters: vi.fn(),
    deleteSessionsOlderThan: vi.fn(),
    getSessionPaths: vi.fn(),
  };
}

function createSessionCommand(): Command {
  const command = new Command();
  command.setOptionValueWithSource("hours", 24, "cli");
  command.setOptionValueWithSource("limit", 100, "cli");
  command.setOptionValueWithSource("all", false, "cli");
  return command;
}

describe("resolvePrivateGleanSessionBrowserOverrides", () => {
  test("returns undefined when neither flag is supplied, leaving offline --render untouched", async () => {
    await expect(resolvePrivateGleanSessionBrowserOverrides({})).resolves.toBeUndefined();
  });

  test("resolves --glean-profile-dir into a manual-login browser override", async () => {
    const overrides = await resolvePrivateGleanSessionBrowserOverrides({
      gleanProfileDir: "/tmp/oracle-recovery-profile",
    });
    expect(overrides).toEqual({
      manualLogin: true,
      manualLoginProfileDir: "/tmp/oracle-recovery-profile",
    });
  });

  test("resolves --glean-inline-cookies-stdin into inline cookies for the recovery browser", async () => {
    const payload = JSON.stringify([
      { name: "__Secure-next-auth.session-token", value: "tok", domain: "chatgpt.com" },
    ]);
    const overrides = await withStdin(payload, () =>
      resolvePrivateGleanSessionBrowserOverrides({ gleanInlineCookiesStdin: true }),
    );
    expect(overrides).toEqual({
      inlineCookies: [
        { name: "__Secure-next-auth.session-token", value: "tok", domain: "chatgpt.com" },
      ],
      inlineCookiesSource: "inline-arg",
      manualLoginCookieSync: true,
    });
  });

  test("resolves both flags together into a single override", async () => {
    const payload = JSON.stringify([{ name: "session", value: "tok", domain: "chatgpt.com" }]);
    const overrides = await withStdin(payload, () =>
      resolvePrivateGleanSessionBrowserOverrides({
        gleanProfileDir: "/tmp/oracle-recovery-profile",
        gleanInlineCookiesStdin: true,
      }),
    );
    expect(overrides).toMatchObject({
      manualLogin: true,
      manualLoginProfileDir: "/tmp/oracle-recovery-profile",
      manualLoginCookieSync: true,
    });
    expect(overrides?.inlineCookies).toHaveLength(1);
  });

  test("rejects --glean-inline-cookies-stdin with empty stdin", async () => {
    await expect(
      withStdin("   ", () =>
        resolvePrivateGleanSessionBrowserOverrides({ gleanInlineCookiesStdin: true }),
      ),
    ).rejects.toThrow(/stdin was empty/i);
  });

  test("registers the two recovery flags on an arbitrary command", () => {
    const command = new Command("session");
    addPrivateGleanSessionOptions(command);
    const flags = command.options.map((option) => option.long);
    expect(flags).toContain("--glean-profile-dir");
    expect(flags).toContain("--glean-inline-cookies-stdin");
  });
});

describe("handleSessionCommand browser override forwarding", () => {
  test("forwards a resolved browserOverrides object through to attachSession", async () => {
    const deps = createSessionCommandDeps();
    const overrides = { manualLogin: true, manualLoginProfileDir: "/tmp/recovery" };

    await handleSessionCommand("sess-1", createSessionCommand(), deps, overrides);

    expect(deps.attachSession).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ browserOverrides: overrides }),
    );
  });

  test("omits browserOverrides when neither private-glean flag was supplied", async () => {
    const deps = createSessionCommandDeps();

    await handleSessionCommand("sess-1", createSessionCommand(), deps);

    expect(deps.attachSession).toHaveBeenCalledWith(
      "sess-1",
      expect.objectContaining({ browserOverrides: undefined }),
    );
  });
});

describe("attachSession merges browserOverrides into the recovery browser config", () => {
  beforeEach(() => {
    vi.resetModules();
  });

  afterEach(() => {
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  test("threads --glean-profile-dir / --glean-inline-cookies-stdin overrides into resumeBrowserSession", async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-session-glean-recovery-"));
    const { setOracleHomeDirOverrideForTest } = await import("../../src/oracleHome.js");
    setOracleHomeDirOverrideForTest(tmpHome);

    try {
      const { resumeBrowserSession } = await import("../../src/browser/reattach.js");
      const resumeMock = vi.mocked(resumeBrowserSession);
      resumeMock.mockResolvedValue({ answerText: "recovered", answerMarkdown: "recovered" });

      const { sessionStore } = await import("../../src/sessionStore.js");
      const { attachSession } = await import("../../src/cli/sessionDisplay.js");

      await sessionStore.ensureStorage();
      const originalConfig = {
        manualLogin: true,
        manualLoginProfileDir: "/original/unauthenticated-profile",
      };
      const sessionMeta = await sessionStore.createSession(
        {
          prompt: "Test prompt",
          model: "gpt-5.2-pro",
          mode: "browser",
          browserConfig: originalConfig,
        },
        "/repo",
      );
      await sessionStore.updateModelRun(sessionMeta.id, "gpt-5.2-pro", {
        status: "running",
        startedAt: new Date().toISOString(),
      });
      await sessionStore.updateSession(sessionMeta.id, {
        status: "running",
        startedAt: new Date().toISOString(),
        mode: "browser",
        browser: {
          config: originalConfig,
          runtime: {
            chromePort: 51559,
            chromeHost: "127.0.0.1",
            chromeTargetId: "t-1",
            tabUrl: "https://chatgpt.com/c/demo",
          },
        },
        response: { status: "running", incompleteReason: "chrome-disconnected" },
      });

      const inlineCookies = [
        { name: "__Secure-next-auth.session-token", value: "tok", domain: "chatgpt.com" },
      ];
      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      await attachSession(sessionMeta.id, {
        suppressMetadata: true,
        renderPrompt: false,
        browserOverrides: {
          manualLogin: true,
          manualLoginProfileDir: "/recovered/authenticated-profile",
          inlineCookies,
          inlineCookiesSource: "inline-arg",
          manualLoginCookieSync: true,
        },
      });

      logSpy.mockRestore();

      expect(resumeMock).toHaveBeenCalledTimes(1);
      const configArg = resumeMock.mock.calls[0]?.[1];
      // The recovery relaunch must use the overridden profile dir and inline cookies, not the
      // original (unauthenticated) stored config that lost the answer in the first place.
      expect(configArg).toMatchObject({
        manualLogin: true,
        manualLoginProfileDir: "/recovered/authenticated-profile",
        inlineCookies,
        inlineCookiesSource: "inline-arg",
        manualLoginCookieSync: true,
      });

      const updated = await sessionStore.readSession(sessionMeta.id);
      expect(updated?.status).toBe("completed");
    } finally {
      setOracleHomeDirOverrideForTest(null);
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  }, 20_000);

  test("without browserOverrides, the relaunch reuses the original stored config unchanged", async () => {
    const tmpHome = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-session-glean-recovery-"));
    const { setOracleHomeDirOverrideForTest } = await import("../../src/oracleHome.js");
    setOracleHomeDirOverrideForTest(tmpHome);

    try {
      const { resumeBrowserSession } = await import("../../src/browser/reattach.js");
      const resumeMock = vi.mocked(resumeBrowserSession);
      resumeMock.mockResolvedValue({ answerText: "recovered", answerMarkdown: "recovered" });

      const { sessionStore } = await import("../../src/sessionStore.js");
      const { attachSession } = await import("../../src/cli/sessionDisplay.js");

      await sessionStore.ensureStorage();
      const originalConfig = {
        manualLogin: true,
        manualLoginProfileDir: "/original/unauthenticated-profile",
      };
      const sessionMeta = await sessionStore.createSession(
        {
          prompt: "Test prompt",
          model: "gpt-5.2-pro",
          mode: "browser",
          browserConfig: originalConfig,
        },
        "/repo",
      );
      await sessionStore.updateModelRun(sessionMeta.id, "gpt-5.2-pro", {
        status: "running",
        startedAt: new Date().toISOString(),
      });
      await sessionStore.updateSession(sessionMeta.id, {
        status: "running",
        startedAt: new Date().toISOString(),
        mode: "browser",
        browser: {
          config: originalConfig,
          runtime: {
            chromePort: 51559,
            chromeHost: "127.0.0.1",
            chromeTargetId: "t-1",
            tabUrl: "https://chatgpt.com/c/demo",
          },
        },
        response: { status: "running", incompleteReason: "chrome-disconnected" },
      });

      const logSpy = vi.spyOn(console, "log").mockImplementation(() => {});

      await attachSession(sessionMeta.id, { suppressMetadata: true, renderPrompt: false });

      logSpy.mockRestore();

      expect(resumeMock).toHaveBeenCalledTimes(1);
      const configArg = resumeMock.mock.calls[0]?.[1];
      expect(configArg).toEqual(originalConfig);
    } finally {
      setOracleHomeDirOverrideForTest(null);
      await fs.rm(tmpHome, { recursive: true, force: true });
    }
  }, 20_000);
});
