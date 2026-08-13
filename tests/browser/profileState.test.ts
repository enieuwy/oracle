import { describe, expect, test, vi } from "vitest";
import os from "node:os";
import path from "node:path";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import * as profileState from "../../src/browser/profileState.js";

describe("profileState", () => {
  test("writes DevToolsActivePort to both root and Default", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    try {
      await profileState.writeDevToolsActivePort(dir, 12345);
      const root = path.join(dir, "DevToolsActivePort");
      const nested = path.join(dir, "Default", "DevToolsActivePort");
      expect(existsSync(root)).toBe(true);
      expect(existsSync(nested)).toBe(true);
      expect((await readFile(root, "utf8")).split("\n")[0]?.trim()).toBe("12345");
      expect((await readFile(nested, "utf8")).split("\n")[0]?.trim()).toBe("12345");
      await expect(profileState.readDevToolsPort(dir)).resolves.toBe(12345);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("cleans DevToolsActivePort, but only removes locks when oracle pid is dead", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    const lockFiles = [
      path.join(dir, "lockfile"),
      path.join(dir, "SingletonLock"),
      path.join(dir, "SingletonSocket"),
      path.join(dir, "SingletonCookie"),
    ];
    try {
      await profileState.writeDevToolsActivePort(dir, 12345);
      for (const lock of lockFiles) {
        await writeFile(lock, "x");
      }

      // Alive pid => keep locks
      await profileState.writeChromePid(dir, process.pid);
      await profileState.cleanupStaleProfileState(dir, undefined, {
        lockRemovalMode: "if_oracle_pid_dead",
      });
      expect(existsSync(path.join(dir, "DevToolsActivePort"))).toBe(false);
      for (const lock of lockFiles) {
        expect(existsSync(lock)).toBe(true);
      }

      // Dead pid => remove locks
      for (const lock of lockFiles) {
        await writeFile(lock, "x");
      }
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
      await once(child, "exit");
      await profileState.writeChromePid(dir, child.pid ?? 0);
      await profileState.cleanupStaleProfileState(dir, undefined, {
        lockRemovalMode: "if_oracle_pid_dead",
      });
      for (const lock of lockFiles) {
        expect(existsSync(lock)).toBe(false);
      }
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skips manual-login cleanup when DevTools port is still reachable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    try {
      await profileState.writeDevToolsActivePort(dir, 12345);
      await expect(
        profileState.shouldCleanupManualLoginProfileState(dir, undefined, {
          connectionClosedUnexpectedly: true,
          probe: async () => ({ ok: true }),
        }),
      ).resolves.toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("skips normal manual-login cleanup when reused Chrome is still reachable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    try {
      await profileState.writeDevToolsActivePort(dir, 12345);
      await expect(
        profileState.shouldCleanupManualLoginProfileState(dir, undefined, {
          connectionClosedUnexpectedly: false,
          probe: async () => ({ ok: true }),
        }),
      ).resolves.toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("runs manual-login cleanup when DevTools port is unreachable", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    try {
      await profileState.writeDevToolsActivePort(dir, 12345);
      await expect(
        profileState.shouldCleanupManualLoginProfileState(dir, undefined, {
          connectionClosedUnexpectedly: true,
          probe: async () => ({ ok: false, error: "offline" }),
        }),
      ).resolves.toBe(true);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("acquires and releases the manual-login profile lock", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    try {
      const lock = await profileState.acquireProfileRunLock(dir, { timeoutMs: 500, pollMs: 50 });
      expect(lock).not.toBeNull();
      const lockPath = path.join(dir, "oracle-automation.lock");
      expect(existsSync(lockPath)).toBe(true);
      await lock?.release();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("waits for profile lock and errors on timeout", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    try {
      const lock = await profileState.acquireProfileRunLock(dir, { timeoutMs: 500, pollMs: 50 });
      await expect(
        profileState.acquireProfileRunLock(dir, { timeoutMs: 150, pollMs: 50 }),
      ).rejects.toThrow(/profile lock/i);
      await lock?.release();
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("clears stale profile lock when pid is dead", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    try {
      const child = spawn(process.execPath, ["-e", "process.exit(0)"], { stdio: "ignore" });
      await once(child, "exit");
      if (!child.pid) {
        throw new Error("Missing child pid");
      }
      const lockPath = path.join(dir, "oracle-automation.lock");
      await writeFile(
        lockPath,
        JSON.stringify({ pid: child.pid, lockId: "stale", createdAt: new Date().toISOString() }),
      );
      const lock = await profileState.acquireProfileRunLock(dir, { timeoutMs: 500, pollMs: 50 });
      expect(lock).not.toBeNull();
      await lock?.release();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("deletes unreadable profile lock and continues", async () => {
    const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-profile-"));
    try {
      const lockPath = path.join(dir, "oracle-automation.lock");
      await writeFile(lockPath, "not-json");
      const lock = await profileState.acquireProfileRunLock(dir, { timeoutMs: 2000, pollMs: 50 });
      expect(lock).not.toBeNull();
      expect(existsSync(lockPath)).toBe(true);
      await lock?.release();
      expect(existsSync(lockPath)).toBe(false);
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  });

  test("matches recorded Chrome commands to the expected profile", () => {
    const dir = "/Users/example/.oracle/browser-profile";
    expect(
      profileState.isChromeCommandForUserDataDirForTest(
        `/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=${dir}`,
        dir,
      ),
    ).toBe(true);
    expect(
      profileState.isChromeCommandForUserDataDirForTest(
        "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome --user-data-dir=/tmp/other",
        dir,
      ),
    ).toBe(false);
    expect(profileState.isChromeCommandForUserDataDirForTest("node worker.js", dir)).toBe(false);
  });

  test("discovers running Chrome DevTools port from process list", () => {
    const dir = "/Users/example/.oracle/browser-profile";
    const processList = `
      123 node worker.js
      456 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=64305 --user-data-dir=${dir} about:blank
      789 /Applications/Google Chrome.app/Contents/MacOS/Google Chrome --remote-debugging-port=9222 --user-data-dir=/tmp/other
    `;

    expect(
      profileState.findChromeDebugTargetForProfileFromProcessListForTest(processList, dir),
    ).toEqual({
      pid: 456,
      port: 64305,
    });
  });
  describe("chrome owner record", () => {
    test("writes and reads back a record using snake_case keys on disk", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-owner-"));
      try {
        const record = {
          pid: 4242,
          pgid: 4242,
          executable: "/Applications/Chrome.app/Contents/MacOS/Chrome",
          profileDir: dir,
          generation: "11111111-1111-1111-1111-111111111111",
          birth: "Mon Aug 11 20:26:04 2026",
          controllerAlive: true,
          leaseCount: 1,
          updatedAt: "2026-08-11T20:26:04.000Z",
        };
        await profileState.writeChromeOwnerRecord(dir, record);
        const raw = JSON.parse(await readFile(path.join(dir, "oracle-owner.json"), "utf8"));
        expect(raw).toMatchObject({
          version: 1,
          pid: 4242,
          pgid: 4242,
          profile_dir: dir,
          controller_alive: true,
          lease_count: 1,
          updated_at: "2026-08-11T20:26:04.000Z",
        });
        expect(await profileState.readChromeOwnerRecord(dir)).toEqual(record);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("returns null for a missing, corrupt, or incomplete record", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-owner-"));
      try {
        expect(await profileState.readChromeOwnerRecord(dir)).toBeNull();
        await writeFile(path.join(dir, "oracle-owner.json"), "not json", "utf8");
        expect(await profileState.readChromeOwnerRecord(dir)).toBeNull();
        await writeFile(
          path.join(dir, "oracle-owner.json"),
          JSON.stringify({ version: 1, pid: 1 }),
          "utf8",
        );
        expect(await profileState.readChromeOwnerRecord(dir)).toBeNull();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("updateChromeOwnerLeaseState patches only the heartbeat fields", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-owner-"));
      try {
        const record = {
          pid: 55,
          pgid: 55,
          executable: "/bin/chrome",
          profileDir: dir,
          generation: "gen-1",
          birth: "birth-1",
          controllerAlive: false,
          leaseCount: 0,
          updatedAt: "2026-01-01T00:00:00.000Z",
        };
        await profileState.writeChromeOwnerRecord(dir, record);
        await profileState.updateChromeOwnerLeaseState(dir, {
          controllerAlive: true,
          leaseCount: 1,
        });
        const updated = await profileState.readChromeOwnerRecord(dir);
        expect(updated).toMatchObject({
          pid: 55,
          pgid: 55,
          executable: "/bin/chrome",
          generation: "gen-1",
          birth: "birth-1",
          controllerAlive: true,
          leaseCount: 1,
        });
        expect(updated?.updatedAt).not.toBe("2026-01-01T00:00:00.000Z");
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
    test("serializes concurrent read-modify-write heartbeats and never exposes torn JSON", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-owner-"));
      try {
        await profileState.writeChromeOwnerRecord(dir, {
          pid: 55,
          pgid: 55,
          executable: "/bin/chrome",
          profileDir: dir,
          generation: "gen-1",
          birth: "birth-1",
          controllerAlive: false,
          leaseCount: 0,
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        const updates = Array.from({ length: 20 }, (_, index) =>
          profileState.updateChromeOwnerLeaseState(dir, {
            controllerAlive: index % 2 === 0,
            leaseCount: index,
          }),
        );
        const reads = Array.from({ length: 100 }, async () => {
          const record = await profileState.readChromeOwnerRecord(dir);
          if (record) {
            expect(record.pid).toBe(55);
            expect(record.profileDir).toBe(dir);
            expect(record.leaseCount).toBeGreaterThanOrEqual(0);
          }
        });
        await Promise.all([...updates, ...reads]);
        expect(await profileState.readChromeOwnerRecord(dir)).not.toBeNull();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("updateChromeOwnerLeaseState is a no-op without an existing record", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-owner-"));
      try {
        await profileState.updateChromeOwnerLeaseState(dir, {
          controllerAlive: true,
          leaseCount: 1,
        });
        expect(await profileState.readChromeOwnerRecord(dir)).toBeNull();
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });

    test("removeChromeOwnerRecord deletes the record", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-owner-"));
      try {
        await profileState.writeChromeOwnerRecord(dir, {
          pid: 1,
          pgid: 1,
          executable: "/bin/chrome",
          profileDir: dir,
          generation: "gen",
          birth: "birth",
          controllerAlive: false,
          leaseCount: 0,
          updatedAt: "2026-01-01T00:00:00.000Z",
        });
        await profileState.removeChromeOwnerRecord(dir);
        expect(existsSync(path.join(dir, "oracle-owner.json"))).toBe(false);
      } finally {
        await rm(dir, { recursive: true, force: true });
      }
    });
  });

  describe("verifyLiveChromeOwnerIdentity", () => {
    const baseRecord = {
      pid: 9001,
      pgid: 9001,
      executable: "/Applications/Chrome.app/Contents/MacOS/Chrome",
      profileDir: "/tmp/oracle-profile-x",
      birth: "Mon Aug 11 20:26:04 2026",
    };

    test("is dead when the pid is not alive", async () => {
      const result = await profileState.verifyLiveChromeOwnerIdentity(baseRecord, {
        isProcessAlive: () => false,
      });
      expect(result).toBe("dead");
    });

    test("is verified when pgid, birth, executable, and profile dir all match", async () => {
      const result = await profileState.verifyLiveChromeOwnerIdentity(baseRecord, {
        isProcessAlive: () => true,
        readProcessGroupId: async () => 9001,
        readProcessBirth: async () => baseRecord.birth,
        readProcessCommand: async () =>
          `${baseRecord.executable} --user-data-dir=${baseRecord.profileDir} --remote-debugging-port=9333`,
      });
      expect(result).toBe("verified");
    });

    test("is a mismatch (pid reuse refusal) when the live pgid differs even though the pid is alive", async () => {
      const result = await profileState.verifyLiveChromeOwnerIdentity(baseRecord, {
        isProcessAlive: () => true,
        readProcessGroupId: async () => 424242,
        readProcessBirth: async () => baseRecord.birth,
        readProcessCommand: async () =>
          `${baseRecord.executable} --user-data-dir=${baseRecord.profileDir}`,
      });
      expect(result).toBe("mismatch");
    });

    test("is a mismatch when the birth marker differs even though pgid and command match", async () => {
      const result = await profileState.verifyLiveChromeOwnerIdentity(baseRecord, {
        isProcessAlive: () => true,
        readProcessGroupId: async () => baseRecord.pgid,
        readProcessBirth: async () => "Tue Aug 12 09:00:00 2026",
        readProcessCommand: async () =>
          `${baseRecord.executable} --user-data-dir=${baseRecord.profileDir}`,
      });
      expect(result).toBe("mismatch");
    });
  });

  describe("process-group polling and termination", () => {
    test("pollProcessGroupGone resolves true once the group empties", async () => {
      let calls = 0;
      const result = await profileState.pollProcessGroupGone(555, 1000, {
        listProcessGroupPids: async () => {
          calls += 1;
          return calls < 3 ? [601] : [];
        },
      });
      expect(result).toBe(true);
      expect(calls).toBeGreaterThanOrEqual(3);
    });

    test("pollProcessGroupGone resolves false when members never disappear before the deadline", async () => {
      const result = await profileState.pollProcessGroupGone(555, 60, {
        listProcessGroupPids: async () => [601],
      });
      expect(result).toBe(false);
    });

    test("terminateOwnedProcessGroup signals the whole group and reaps a leader-exits-first descendant", async () => {
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        let membersAfterSignal: number[] | null = null;
        const killed = await profileState.terminateOwnedProcessGroup(
          { pid: 7001, pgid: 7001 },
          undefined,
          {},
          {
            // The browser leads its own group, and the test process is in a
            // different group, so group signalling is allowed.
            readProcessGroupId: async (pid) => {
              // Once the leader has exited, probe the surviving descendant:
              // its pgid still identifies the exited browser leader.
              if (pid === 7001 || pid === 7002) return 7001;
              return 1234;
            },
            // The leader already exited; only a descendant remains until the
            // group is signalled.
            isProcessAlive: () => false,
            listProcessGroupPids: async () => {
              if (killSpy.mock.calls.length === 0) return [7002];
              membersAfterSignal ??= [];
              return membersAfterSignal;
            },
          },
        );
        expect(killed).toBe(true);
        expect(killSpy).toHaveBeenCalledWith(-7001, "SIGTERM");
        expect(killSpy).not.toHaveBeenCalledWith(-7001, "SIGKILL");
      } finally {
        killSpy.mockRestore();
      }
    });
    test("falls back to the verified leader when its process group fails the safety guard", async () => {
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      const logs: string[] = [];
      try {
        const killed = await profileState.terminateOwnedProcessGroup(
          { pid: 7201, pgid: 7201 },
          (message) => logs.push(message),
          {},
          {
            readProcessGroupId: async (pid) => (pid === 7201 ? 7202 : 1234),
            isProcessAlive: () => true,
            listProcessGroupPids: async () => (killSpy.mock.calls.length ? [] : [7201]),
          },
        );
        expect(killed).toBe(true);
        expect(killSpy).toHaveBeenCalledWith(7201, "SIGTERM");
        expect(killSpy).not.toHaveBeenCalledWith(-7201, "SIGTERM");
        expect(logs.join(" ")).toMatch(/safety check/i);
      } finally {
        killSpy.mockRestore();
      }
    });

    test("terminateOwnedProcessGroup escalates to SIGKILL and reports failure when a member survives", async () => {
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        const killed = await profileState.terminateOwnedProcessGroup(
          { pid: 7101, pgid: 7101 },
          undefined,
          { gracefulTimeoutMs: 30, killTimeoutMs: 30 },
          {
            readProcessGroupId: async (pid) => (pid === 7101 ? 7101 : 1234),
            isProcessAlive: () => true,
            listProcessGroupPids: async () => [7101, 7102],
          },
        );
        expect(killed).toBe(false);
        expect(killSpy).toHaveBeenCalledWith(-7101, "SIGTERM");
        expect(killSpy).toHaveBeenCalledWith(-7101, "SIGKILL");
      } finally {
        killSpy.mockRestore();
      }
    });
  });

  describe("terminateRecordedChromeForProfile with a persisted owner record", () => {
    test("refuses to signal when the recorded pid now belongs to a different process (pid reuse)", async () => {
      const dir = await mkdtemp(path.join(os.tmpdir(), "oracle-owner-term-"));
      const killSpy = vi.spyOn(process, "kill").mockImplementation(() => true);
      try {
        await writeFile(path.join(dir, "chrome.pid"), `${process.pid}\n`, "utf8");
        await profileState.writeChromeOwnerRecord(dir, {
          pid: process.pid,
          pgid: process.pid,
          executable: "/Applications/Chrome.app/Contents/MacOS/Chrome",
          profileDir: dir,
          generation: "gen",
          // This process is real and alive, but its birth marker will never
          // match this deliberately wrong value: a live pid whose identity no
          // longer matches must never be signalled.
          birth: "this-does-not-match",
          controllerAlive: false,
          leaseCount: 0,
          updatedAt: new Date().toISOString(),
        });
        const result = await profileState.terminateRecordedChromeForProfile(dir);
        expect(result).toBe(false);
        // process.kill(pid, 0) liveness probes are expected and harmless;
        // the refusal is proven by never sending an actual termination
        // signal to this pid or its process group.
        expect(killSpy.mock.calls.every(([, signal]) => signal === 0)).toBe(true);
      } finally {
        killSpy.mockRestore();
        await rm(dir, { recursive: true, force: true });
      }
    });
  });
});
