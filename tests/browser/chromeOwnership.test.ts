import { describe, expect, test } from "vitest";
import { spawn } from "node:child_process";
import type { ChildProcess } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import type { LaunchedChrome } from "chrome-launcher";
import {
  __test__,
  acquireLocalChromeForRunForTest,
  acquireManualLoginChromeForRunForTest,
  handleFailedChromeAcquisitionSetupForTest,
  terminateActiveBrowser,
} from "../../src/browser/index.js";
import { resolveBrowserConfig } from "../../src/browser/config.js";
import {
  acquireBrowserTabLease,
  hasOtherActiveBrowserTabLeases,
} from "../../src/browser/tabLeaseRegistry.js";
import {
  readChromeOwnerRecord,
  readProcessBirth,
  readProcessGroupId,
  publishChromeOwnerLeaseAcquired,
  publishChromeOwnerLeaseReleased,
  writeChromeOwnerRecord,
  writeChromePid,
} from "../../src/browser/profileState.js";

const noopLogger = () => {};

// The optional profileDirMarker is appended as a bare positional argument
// (never a `--flag`, which node's own CLI parser rejects) so the process's
// real OS command line — as `ps` reports it — contains the profile path an
// identity check must find, the same way real Chrome's command line
// contains `--user-data-dir=<profile>`.
function spawnLongLivedProcess(profileDirMarker?: string): ChildProcess {
  const args = ["-e", "setInterval(() => {}, 1000);"];
  if (profileDirMarker) args.push(profileDirMarker);
  const child = spawn(process.execPath, args, {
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

describe("copy-profile acquisition guard", () => {
  test("a launch rejection before any identity is known preserves the throwaway profile but clears the acquisition guard", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-copy-profile-reject-"));
    try {
      const config = resolveBrowserConfig({});
      await expect(
        acquireLocalChromeForRunForTest(tmpDir, config, true, noopLogger, {
          launch: async () => {
            throw new Error("DevTools never became reachable");
          },
        }),
      ).rejects.toThrow("DevTools never became reachable");
      // Unknown identity (no pid was ever observed) is never a safe cleanup
      // state: the throwaway copy is preserved rather than guessed away.
      expect(existsSync(tmpDir)).toBe(true);
      // The acquisition guard itself must still be torn down so a later
      // deadline/signal does not find a dangling registration.
      await expect(terminateActiveBrowser()).resolves.toBeUndefined();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("a successful local launch persists chrome.pid and a full, verifiable owner record", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-copy-profile-launch-ok-"));
    const child = spawnLongLivedProcess(tmpDir);
    try {
      const config = resolveBrowserConfig({});
      const launchedChrome = {
        pid: child.pid,
        port: 45123,
        resolvedExecutable: process.execPath,
        kill: async () => {
          child.kill("SIGTERM");
        },
        process: child,
        remoteDebuggingPipes: null,
      } as unknown as LaunchedChrome & { resolvedExecutable?: string };
      const { chrome, reusedChrome } = await acquireLocalChromeForRunForTest(
        tmpDir,
        config,
        true,
        noopLogger,
        { launch: async () => launchedChrome },
      );
      expect(reusedChrome).toBeNull();
      expect(chrome.pid).toBe(child.pid);
      expect(existsSync(path.join(tmpDir, "chrome.pid"))).toBe(true);
      const record = await readChromeOwnerRecord(tmpDir);
      expect(record).toMatchObject({
        pid: child.pid,
        executable: process.execPath,
        profileDir: tmpDir,
        controllerAlive: false,
        leaseCount: 0,
      });
      expect(record?.pgid).toBeGreaterThan(0);
      expect(record?.generation).toBeTruthy();
      expect(record?.birth).toBeTruthy();
    } finally {
      child.kill("SIGKILL");
      await waitForProcessExit(child);
      await terminateActiveBrowser();
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("known-gone copied profile", () => {
  test("a persisted owner record proven dead is a safe cleanup state for a throwaway copied profile", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-known-gone-"));
    const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
    await once(child, "exit");
    const deadPid = child.pid;
    if (!deadPid) throw new Error("test process did not expose a pid");
    try {
      await writeChromePid(tmpDir, deadPid);
      await writeChromeOwnerRecord(tmpDir, {
        pid: deadPid,
        pgid: deadPid,
        executable: "/Applications/fake-chrome/Contents/MacOS/fake-chrome",
        profileDir: tmpDir,
        generation: "known-gone-generation",
        birth: "Mon Aug 11 20:26:04 2026",
        controllerAlive: false,
        leaseCount: 0,
        updatedAt: new Date().toISOString(),
      });
      let cleaned = false;
      const chrome = {
        pid: deadPid,
        kill: async () => {
          throw new Error("launcher handle cannot confirm the crash");
        },
      } as unknown as LaunchedChrome;
      const terminate = __test__.createBrowserTermination(
        chrome,
        tmpDir,
        noopLogger,
        undefined,
        async () => {
          cleaned = true;
          await fs.rm(tmpDir, { recursive: true, force: true });
        },
      );
      await terminate();
      expect(cleaned).toBe(true);
      expect(existsSync(tmpDir)).toBe(false);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true }).catch(() => undefined);
    }
  });

  test("an owner record whose identity no longer matches (pid reuse) is never a safe cleanup trigger for signalling, but is still proof the owned browser is gone", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-pid-reuse-"));
    try {
      await writeChromePid(tmpDir, process.pid);
      await writeChromeOwnerRecord(tmpDir, {
        pid: process.pid,
        pgid: process.pid,
        executable: "/Applications/fake-chrome/Contents/MacOS/fake-chrome",
        profileDir: tmpDir,
        generation: "reuse-generation",
        // This test process is real and alive but was never our launched
        // Chrome; the birth marker will never match, proving the guard
        // refuses to treat pid equality alone as ownership.
        birth: "not-the-real-birth-marker",
        controllerAlive: false,
        leaseCount: 0,
        updatedAt: new Date().toISOString(),
      });
      let cleaned = false;
      const chrome = { pid: process.pid, kill: async () => {} } as unknown as LaunchedChrome;
      const terminate = __test__.createBrowserTermination(
        chrome,
        tmpDir,
        noopLogger,
        undefined,
        async () => {
          cleaned = true;
        },
      );
      await terminate();
      // The mismatch is proof our real chrome already exited (a pid is never
      // reused while its original owner is alive), so cleanup still runs —
      // but nothing was ever signalled at this still-alive, unrelated pid.
      expect(cleaned).toBe(true);
      expect(process.exitCode).toBeUndefined();
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
  test("a mismatched leader with a surviving descendant retains ownership state", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-pid-reuse-descendant-"));
    const descendant = spawnLongLivedProcess();
    try {
      if (!descendant.pid) throw new Error("test process did not expose a pid");
      await writeChromePid(tmpDir, process.pid);
      await writeChromeOwnerRecord(tmpDir, {
        pid: process.pid,
        pgid: descendant.pid,
        executable: "/Applications/fake-chrome/Contents/MacOS/fake-chrome",
        profileDir: tmpDir,
        generation: "reuse-with-descendant",
        birth: "not-the-real-birth-marker",
        controllerAlive: true,
        leaseCount: 1,
        updatedAt: new Date().toISOString(),
      });
      let cleaned = false;
      const chrome = { pid: process.pid, kill: async () => {} } as unknown as LaunchedChrome;
      const terminate = __test__.createBrowserTermination(
        chrome,
        tmpDir,
        noopLogger,
        undefined,
        async () => {
          cleaned = true;
        },
      );
      await terminate();
      expect(cleaned).toBe(false);
      expect(existsSync(path.join(tmpDir, "oracle-owner.json"))).toBe(true);
      expect(descendant.exitCode).toBeNull();
    } finally {
      descendant.kill("SIGKILL");
      await waitForProcessExit(descendant);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("two concurrent tab leases", () => {
  test("releasing one lease leaves the other correctly observed as still active, and the owner heartbeat reflects it", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-two-leases-"));
    try {
      await writeChromeOwnerRecord(tmpDir, {
        pid: process.pid,
        pgid: process.pid,
        executable: "/Applications/fake-chrome/Contents/MacOS/fake-chrome",
        profileDir: tmpDir,
        generation: "shared-generation",
        birth: "shared-birth",
        controllerAlive: false,
        leaseCount: 0,
        updatedAt: new Date().toISOString(),
      });
      const leaseA = await acquireBrowserTabLease(tmpDir, { logger: noopLogger });
      const leaseB = await acquireBrowserTabLease(tmpDir, { logger: noopLogger });
      await Promise.all([
        publishChromeOwnerLeaseAcquired(tmpDir),
        publishChromeOwnerLeaseAcquired(tmpDir),
      ]);
      expect((await readChromeOwnerRecord(tmpDir))?.leaseCount).toBe(2);

      expect(await hasOtherActiveBrowserTabLeases(tmpDir, leaseA.id)).toBe(true);
      expect(await hasOtherActiveBrowserTabLeases(tmpDir, leaseB.id)).toBe(true);

      await publishChromeOwnerLeaseReleased(tmpDir, leaseA.id);
      expect((await readChromeOwnerRecord(tmpDir))?.leaseCount).toBe(1);
      await leaseA.release();

      // B is still live: an external reaper must still see this as busy.
      expect(await hasOtherActiveBrowserTabLeases(tmpDir, leaseB.id)).toBe(false);
      const stillBusyRecord = await readChromeOwnerRecord(tmpDir);
      expect(stillBusyRecord?.controllerAlive).toBe(true);

      await publishChromeOwnerLeaseReleased(tmpDir, leaseB.id);
      await leaseB.release();
      const idleRecord = await readChromeOwnerRecord(tmpDir);
      expect(idleRecord?.controllerAlive).toBe(false);
      expect(idleRecord?.leaseCount).toBe(0);
    } finally {
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("failed post-launch lease update", () => {
  test("terminates a freshly launched (non-reused) browser and releases only this run's own lease", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-lease-update-fail-"));
    const child = spawnLongLivedProcess();
    try {
      const chrome = {
        pid: child.pid,
        kill: async () => {
          child.kill("SIGTERM");
        },
      } as unknown as LaunchedChrome;
      const terminateChrome = __test__.createBrowserTermination(chrome, tmpDir, noopLogger);
      const tabLease = await acquireBrowserTabLease(tmpDir, { logger: noopLogger });
      let released = false;

      await handleFailedChromeAcquisitionSetupForTest({
        tabLease,
        reusedChrome: null,
        chrome,
        terminateChrome,
        releaseTabLease: async (handle) => {
          released = true;
          await handle.release();
        },
      });

      expect(released).toBe(true);
      expect(await hasOtherActiveBrowserTabLeases(tmpDir, tabLease.id)).toBe(false);
      await waitForProcessExit(child);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });

  test("never terminates a reused (shared) browser, releasing only this run's own lease", async () => {
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-lease-update-fail-shared-"));
    const child = spawnLongLivedProcess();
    try {
      const chrome = {
        pid: child.pid,
        kill: async () => {
          child.kill("SIGTERM");
        },
      } as unknown as LaunchedChrome;
      const terminateChrome = __test__.createBrowserTermination(chrome, tmpDir, noopLogger);
      const tabLease = await acquireBrowserTabLease(tmpDir, { logger: noopLogger });
      let released = false;

      await handleFailedChromeAcquisitionSetupForTest({
        tabLease,
        // Truthy reusedChrome: another run launched this browser; it may
        // still be shared with other leases we cannot see from here.
        reusedChrome: chrome,
        chrome,
        terminateChrome,
        releaseTabLease: async (handle) => {
          released = true;
          await handle.release();
        },
      });

      expect(released).toBe(true);
      // The shared browser must still be alive: it was never signalled.
      expect(child.exitCode).toBeNull();
      expect(child.signalCode).toBeNull();
    } finally {
      child.kill("SIGKILL");
      await waitForProcessExit(child);
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

describe("leader-exits-first descendant via the real acquisition path", () => {
  test("a wedged launcher handle still reaches process-group termination through terminateBrowserFromProfile", async () => {
    // Exercises the production fallback wiring end to end: chrome.kill()
    // rejects, forcing createBrowserTermination to fall back to
    // terminateBrowserFromProfile, which must verify identity and terminate
    // the real process group rather than trusting the inert launcher handle.
    const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-owner-fallback-"));
    const child = spawnLongLivedProcess(tmpDir);
    try {
      const pid = child.pid;
      if (!pid) throw new Error("test process did not expose a pid");
      await writeChromePid(tmpDir, pid);
      const pgid = (await readProcessGroupId(pid)) ?? pid;
      const birth = await readProcessBirth(pid);
      if (!birth) throw new Error("could not capture a real birth marker for the spawned process");
      await writeChromeOwnerRecord(tmpDir, {
        pid,
        pgid,
        executable: process.execPath,
        profileDir: tmpDir,
        generation: "fallback-generation",
        birth,
        controllerAlive: false,
        leaseCount: 0,
        updatedAt: new Date().toISOString(),
      });
      const chrome = {
        pid,
        kill: async () => {
          throw new Error("launcher handle is inert");
        },
      } as unknown as LaunchedChrome;
      const terminate = __test__.createBrowserTermination(chrome, tmpDir, noopLogger);
      await terminate();
      await waitForProcessExit(child);
      expect(child.exitCode !== null || child.signalCode !== null).toBe(true);
      expect(await readChromeOwnerRecord(tmpDir)).toBeNull();
    } finally {
      if (child.exitCode === null && child.signalCode === null) {
        child.kill("SIGKILL");
      }
      await fs.rm(tmpDir, { recursive: true, force: true });
    }
  });
});

test("acquireManualLoginChromeForRunForTest never terminates a reused shared browser when acquisition later fails", async () => {
  const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), "oracle-reused-acquisition-fail-"));
  const child = spawnLongLivedProcess();
  try {
    const config = resolveBrowserConfig({
      manualLogin: true,
      manualLoginProfileDir: tmpDir,
    });
    const reusedChrome = {
      pid: child.pid,
      port: 45999,
      kill: async () => {
        child.kill("SIGTERM");
      },
      process: child,
      remoteDebuggingPipes: null,
    } as unknown as LaunchedChrome;
    await expect(
      acquireManualLoginChromeForRunForTest(tmpDir, config, noopLogger, "reused-then-fail", {
        maybeReuse: async () => reusedChrome,
        launch: async () => {
          throw new Error("must not launch when a reusable browser was found");
        },
      }),
    ).resolves.toMatchObject({ reusedChrome });
    // A run that reused this browser must not have armed a termination that
    // would kill it out from under whoever launched it.
    expect(child.exitCode).toBeNull();
    expect(child.signalCode).toBeNull();
  } finally {
    child.kill("SIGKILL");
    await waitForProcessExit(child);
    await terminateActiveBrowser();
    await fs.rm(tmpDir, { recursive: true, force: true });
  }
});
