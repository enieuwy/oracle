import { afterEach, describe, expect, test, vi } from "vitest";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import {
  __test__,
  acquireManualLoginChromeForRunForTest,
  terminateActiveBrowser,
} from "../../src/browser/index.js";
import { releaseProjectSourcesBrowserTabLeaseForTest } from "../../src/browser/projectSourcesRunner.js";
import { resolveBrowserConfig } from "../../src/browser/config.js";
import { maybeReuseRunningChrome as maybeReuseRunningChromeForTest } from "../../src/browser/reuseChrome.js";
import type { LaunchedChrome } from "chrome-launcher";

const noopLogger = () => {};
describe("bounded browser termination", () => {
  test("runs fallback cleanup when chrome.kill rejects", async () => {
    vi.useFakeTimers();
    try {
      const fallback = vi.fn().mockResolvedValue(undefined);
      const terminate = __test__.createBrowserTermination(
        {
          kill: vi.fn().mockRejectedValue(new Error("launcher failed")),
          pid: 1234,
        } as unknown as LaunchedChrome,
        "/tmp/oracle-termination-reject",
        noopLogger,
        fallback,
      );
      await terminate();
      expect(fallback).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });

  test("times out a wedged chrome.kill before running fallback cleanup", async () => {
    vi.useFakeTimers();
    try {
      const fallback = vi.fn().mockResolvedValue(undefined);
      const terminate = __test__.createBrowserTermination(
        {
          kill: vi.fn(() => new Promise<void>(() => {})),
          pid: 1234,
        } as unknown as LaunchedChrome,
        "/tmp/oracle-termination-timeout",
        noopLogger,
        fallback,
      );
      const pending = terminate();
      await vi.advanceTimersByTimeAsync(500);
      await pending;
      expect(fallback).toHaveBeenCalledOnce();
    } finally {
      vi.useRealTimers();
    }
  });
});
const reusePaths = [["browser runs", maybeReuseRunningChromeForTest]] as const;

function createTestLaunchedChrome(port: number): LaunchedChrome {
  const chromeProcess = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
  return {
    port,
    pid: chromeProcess.pid ?? process.pid,
    kill: () => {
      chromeProcess.kill();
    },
    process: chromeProcess,
    remoteDebuggingPipes: null,
  };
}

async function writeChromeLocks(dir: string): Promise<string[]> {
  const lockFiles = [
    path.join(dir, "lockfile"),
    path.join(dir, "SingletonLock"),
    path.join(dir, "SingletonSocket"),
    path.join(dir, "SingletonCookie"),
  ];
  for (const lock of lockFiles) {
    await fs.writeFile(lock, "x");
  }
  return lockFiles;
}

function spawnUncooperativeBrowser(userDataDir?: string): ChildProcess {
  const args = ["-e", "process.on('SIGTERM', () => {}); setInterval(() => {}, 1000);"];
  // Profile matching accepts only a command line that starts with a Chrome
  // executable and names exactly one --user-data-dir, so present one via argv0.
  const child = spawn(process.execPath, args, {
    ...(userDataDir ? { argv0: `chrome --user-data-dir=${userDataDir} --no-first-run` } : {}),
    detached: true,
    stdio: "ignore",
  });
  child.unref();
  return child;
}

async function waitForProcessExit(child: ChildProcess): Promise<void> {
  if (child.exitCode !== null || child.signalCode !== null) {
    return;
  }
  await once(child, "exit");
}

describe("maybeReuseRunningChrome", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  test("waits for a shared Chrome port before reusing", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-reuse-"));
    const port = 9222;

    void (async () => {
      await new Promise((resolve) => setTimeout(resolve, 150));
      await fs.writeFile(
        path.join(tmpDir, "DevToolsActivePort"),
        `${port}\n/devtools/browser`,
        "utf8",
      );
    })();

    const probe = vi.fn(async () => ({ ok: true as const }));
    const reusePromise = maybeReuseRunningChromeForTest(tmpDir, noopLogger, {
      waitForPortMs: 1000,
      probe,
    });

    const reused = await reusePromise;
    expect(reused?.port).toBe(port);
    expect(probe).toHaveBeenCalled();

    await fs.rm(tmpDir, { recursive: true, force: true });
  }, 10_000);

  test("returns null immediately when no port and no wait", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-reuse-"));
    const probe = vi.fn(async () => ({ ok: true as const }));
    const reused = await maybeReuseRunningChromeForTest(tmpDir, noopLogger, {
      waitForPortMs: 0,
      probe,
    });
    expect(reused).toBeNull();
    expect(probe).not.toHaveBeenCalled();
    await fs.rm(tmpDir, { recursive: true, force: true });
  });

  test.each(reusePaths)(
    "cleans stale locks for %s when a recorded Chrome pid is dead and no DevTools target is reachable",
    async (_label, maybeReuse) => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-reuse-"));
      try {
        const lockFiles = await writeChromeLocks(tmpDir);
        const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
        await once(child, "exit");
        await fs.writeFile(path.join(tmpDir, "chrome.pid"), `${child.pid ?? 0}\n`, "utf8");

        const logger = vi.fn();
        const probe = vi.fn(async () => ({ ok: true as const }));
        const reused = await maybeReuse(tmpDir, logger, {
          waitForPortMs: 0,
          probe,
        });

        expect(reused).toBeNull();
        expect(probe).not.toHaveBeenCalled();
        for (const lock of lockFiles) {
          expect(existsSync(lock)).toBe(false);
        }
        expect(logger).toHaveBeenCalledWith(
          expect.stringContaining("clearing stale profile state"),
        );
        expect(logger).toHaveBeenCalledWith("Cleaned up stale Chrome profile locks");
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  test.each(reusePaths)(
    "preserves locks for %s when the recorded Chrome pid is still alive",
    async (_label, maybeReuse) => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-reuse-"));
      try {
        const lockFiles = await writeChromeLocks(tmpDir);
        await fs.writeFile(path.join(tmpDir, "chrome.pid"), `${process.pid}\n`, "utf8");

        const logger = vi.fn();
        const reused = await maybeReuse(tmpDir, logger, {
          waitForPortMs: 0,
          probe: vi.fn(async () => ({ ok: true as const })),
        });

        expect(reused).toBeNull();
        for (const lock of lockFiles) {
          expect(existsSync(lock)).toBe(true);
        }
        expect(logger).toHaveBeenCalledWith(
          expect.stringContaining("skipping profile lock cleanup"),
        );
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  test.each(reusePaths)(
    "preserves locks for %s when no Oracle Chrome pid was recorded",
    async (_label, maybeReuse) => {
      const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-reuse-"));
      try {
        const lockFiles = await writeChromeLocks(tmpDir);
        const logger = vi.fn();

        const reused = await maybeReuse(tmpDir, logger, {
          waitForPortMs: 0,
          probe: vi.fn(async () => ({ ok: true as const })),
        });

        expect(reused).toBeNull();
        for (const lock of lockFiles) {
          expect(existsSync(lock)).toBe(true);
        }
        expect(logger).not.toHaveBeenCalledWith("Cleaned up stale Chrome profile locks");
      } finally {
        await fs.rm(tmpDir, { recursive: true, force: true });
      }
    },
  );

  test("warns when a configured executable cannot replace shared Chrome", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-reuse-"));
    try {
      await fs.writeFile(path.join(tmpDir, "DevToolsActivePort"), "45678\n/devtools/browser");
      await fs.writeFile(path.join(tmpDir, "chrome.pid"), "12345");
      const logger = vi.fn();
      const reused = await maybeReuseRunningChromeForTest(tmpDir, logger, {
        chromePath: "/custom/stable-chrome",
        probe: async () => ({ ok: true }),
      });
      expect(reused?.pid).toBe(12345);
      expect(logger).toHaveBeenCalledWith(
        expect.stringContaining("configured executable /custom/stable-chrome"),
      );
      expect(logger).toHaveBeenCalledWith(expect.stringContaining("pid 12345, port 45678"));
      expect(logger).toHaveBeenCalledWith(expect.stringContaining("finish active runs and close"));
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("serializes manual-login Chrome launch so parallel runs reuse the first browser", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-launch-lock-"));
    try {
      const config = resolveBrowserConfig({
        manualLogin: true,
        manualLoginProfileDir: tmpDir,
        profileLockTimeoutMs: 2_000,
        reuseChromeWaitMs: 0,
        chromePath: "/custom/stable-chrome",
      });
      const launch = vi.fn(async () => {
        await new Promise((resolve) => setTimeout(resolve, 100));
        return createTestLaunchedChrome(45678);
      });
      const maybeReuse = vi.fn(async (dir: string) => {
        try {
          const raw = await fs.readFile(path.join(dir, "DevToolsActivePort"), "utf8");
          const port = Number.parseInt(raw.split(/\r?\n/u)[0] ?? "", 10);
          if (Number.isFinite(port)) {
            return createTestLaunchedChrome(port);
          }
        } catch {
          // no reusable browser yet
        }
        return null;
      });

      const first = acquireManualLoginChromeForRunForTest(tmpDir, config, noopLogger, "first", {
        maybeReuse,
        launch,
      });
      const second = acquireManualLoginChromeForRunForTest(tmpDir, config, noopLogger, "second", {
        maybeReuse,
        launch,
      });

      const [firstResult, secondResult] = await Promise.all([first, second]);

      expect(launch).toHaveBeenCalledTimes(1);
      expect(maybeReuse).toHaveBeenCalledWith(tmpDir, noopLogger, {
        waitForPortMs: 0,
        chromePath: "/custom/stable-chrome",
      });
      const results = [firstResult, secondResult];
      expect(results.filter((result) => result.reusedChrome === null)).toHaveLength(1);
      expect(results.filter((result) => result.reusedChrome?.port === 45678)).toHaveLength(1);
    } finally {
      await terminateActiveBrowser();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("does not reuse an existing Chrome for non-interactive manual-login runs", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-noninteractive-"));
    try {
      const config = resolveBrowserConfig({
        manualLogin: true,
        nonInteractive: true,
        manualLoginProfileDir: tmpDir,
        profileLockTimeoutMs: 2_000,
      });
      const maybeReuse = vi.fn(async () => {
        throw new Error("non-interactive runs must not probe reuse");
      });
      const launch = vi.fn(async () => createTestLaunchedChrome(45679));

      const result = await acquireManualLoginChromeForRunForTest(
        tmpDir,
        config,
        noopLogger,
        "non-interactive",
        { maybeReuse, launch },
      );

      expect(result.reusedChrome).toBeNull();
      expect(launch).toHaveBeenCalledTimes(1);
      expect(maybeReuse).not.toHaveBeenCalled();
    } finally {
      await terminateActiveBrowser();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("arms termination during manual-login acquisition before run-mode handoff", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-acquisition-"));
    const child = spawnUncooperativeBrowser();
    if (!child.pid) {
      throw new Error("test browser did not expose a pid");
    }
    let deadlineTermination: Promise<void> | null = null;
    try {
      const config = resolveBrowserConfig({
        manualLogin: true,
        manualLoginProfileDir: tmpDir,
      });
      const chrome = {
        get port() {
          deadlineTermination ??= terminateActiveBrowser();
          return 0;
        },
        pid: child.pid,
        kill: async () => {},
        process: child,
        remoteDebuggingPipes: null,
      } as unknown as LaunchedChrome;
      await acquireManualLoginChromeForRunForTest(tmpDir, config, noopLogger, "acquisition", {
        maybeReuse: async () => null,
        launch: async () => {
          await fs.writeFile(path.join(tmpDir, "chrome.pid"), `${child.pid}\n`, "utf8");
          await fs.writeFile(path.join(tmpDir, "DevToolsActivePort"), "45680\n/devtools", "utf8");
          await fs.writeFile(path.join(tmpDir, "oracle-automation.lock"), "stale");
          await fs.writeFile(
            path.join(tmpDir, "oracle-tab-leases.json"),
            '{"version":1,"leases":[]}',
          );
          return chrome;
        },
      });
      await deadlineTermination;
      await waitForProcessExit(child);

      expect(existsSync(path.join(tmpDir, "chrome.pid"))).toBe(false);
      expect(existsSync(path.join(tmpDir, "Default", "DevToolsActivePort"))).toBe(false);
      expect(existsSync(path.join(tmpDir, "DevToolsActivePort"))).toBe(false);
      expect(existsSync(path.join(tmpDir, "oracle-automation.lock"))).toBe(false);
      expect(existsSync(path.join(tmpDir, "oracle-tab-leases.json"))).toBe(false);
      expect(existsSync(tmpDir)).toBe(true);
    } finally {
      await terminateActiveBrowser();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
  test("terminates a spawned browser when acquisition persistence rejects", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-acquisition-reject-"));
    const child = spawnUncooperativeBrowser();
    if (!child.pid) throw new Error("test browser did not expose a pid");
    const kill = vi.fn().mockRejectedValue(new Error("launcher kill failed"));
    const chrome = {
      get port(): number {
        throw new Error("DevTools persistence failed");
      },
      pid: child.pid,
      kill,
      process: child,
      remoteDebuggingPipes: null,
    } as unknown as LaunchedChrome;
    try {
      const config = resolveBrowserConfig({
        manualLogin: true,
        manualLoginProfileDir: tmpDir,
      });
      await fs.writeFile(path.join(tmpDir, "chrome.pid"), `${child.pid}\n`, "utf8");
      await expect(
        acquireManualLoginChromeForRunForTest(tmpDir, config, noopLogger, "acquisition-reject", {
          maybeReuse: async () => null,
          launch: async () => chrome,
        }),
      ).rejects.toThrow("DevTools persistence failed");
      await waitForProcessExit(child);
      expect(kill).toHaveBeenCalledOnce();
    } finally {
      await terminateActiveBrowser();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("kills the pidfile process group when the launcher handle is inert", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-chrome-pidfile-"));
    const child = spawnUncooperativeBrowser(tmpDir);
    if (!child.pid) {
      throw new Error("test browser did not expose a pid");
    }
    try {
      const config = resolveBrowserConfig({
        manualLogin: true,
        manualLoginProfileDir: tmpDir,
      });
      const chrome = {
        port: 45681,
        kill: async () => {},
        process: undefined,
        remoteDebuggingPipes: null,
      } as unknown as LaunchedChrome;
      await acquireManualLoginChromeForRunForTest(tmpDir, config, noopLogger, "pidfile", {
        maybeReuse: async () => null,
        launch: async () => chrome,
      });
      await fs.writeFile(path.join(tmpDir, "chrome.pid"), `${child.pid}\n`, "utf8");

      await terminateActiveBrowser();
      await waitForProcessExit(child);

      expect(existsSync(path.join(tmpDir, "chrome.pid"))).toBe(false);
      expect(existsSync(path.join(tmpDir, "DevToolsActivePort"))).toBe(false);
      expect(existsSync(tmpDir)).toBe(true);
    } finally {
      await terminateActiveBrowser();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("Project Sources surfaces unlock failure after final-lease cleanup succeeds", async () => {
    const logger = vi.fn();
    const releaseFailure = new Error("project sources registry unlock exhausted");
    const lease = {
      id: "project-sources-unlock-failure",
      update: vi.fn(async () => undefined),
      release: vi.fn(async ({ onRelease }) => {
        await onRelease?.({ isLastLease: true });
        throw releaseFailure;
      }),
    };

    const result = await releaseProjectSourcesBrowserTabLeaseForTest({
      lease,
      terminateSharedChrome: async () => true,
      logger,
    });

    expect(result).toEqual({
      keepBrowserOpen: false,
      terminationHandled: true,
      releaseError: releaseFailure,
    });
    expect(logger).toHaveBeenCalledWith(expect.stringContaining("restart Oracle/Codex MCP"));
  });
});

test("terminateActiveBrowser is a safe no-op with no active browser", async () => {
  await expect(terminateActiveBrowser()).resolves.toBeUndefined();
});
