import path from "node:path";
import { randomUUID } from "node:crypto";
import { mkdir, readFile, rename, rm, writeFile } from "node:fs/promises";
import { execFile } from "node:child_process";
import { promisify } from "node:util";
import { countActiveBrowserTabLeases } from "./tabLeaseRegistry.js";
import { delay } from "./utils.js";
import { formatWebSocketHost } from "./detect.js";

export type ProfileStateLogger = (message: string) => void;

const DEVTOOLS_ACTIVE_PORT_FILENAME = "DevToolsActivePort";
const DEVTOOLS_ACTIVE_PORT_RELATIVE_PATHS = [
  DEVTOOLS_ACTIVE_PORT_FILENAME,
  path.join("Default", DEVTOOLS_ACTIVE_PORT_FILENAME),
] as const;

const CHROME_PID_FILENAME = "chrome.pid";
const ORACLE_PROFILE_LOCK_FILENAME = "oracle-automation.lock";
const CHROME_OWNER_FILENAME = "oracle-owner.json";
const CHROME_OWNER_RECORD_LOCK_DIRNAME = "oracle-owner-record.lock";
const OWNER_RECORD_LOCK_TIMEOUT_MS = 10_000;

const execFileAsync = promisify(execFile);
let ownProcessStartTime: Promise<number | null> | undefined;

export function getDevToolsActivePortPaths(userDataDir: string): string[] {
  return DEVTOOLS_ACTIVE_PORT_RELATIVE_PATHS.map((relative) => path.join(userDataDir, relative));
}

export async function readDevToolsPort(userDataDir: string): Promise<number | null> {
  for (const candidate of getDevToolsActivePortPaths(userDataDir)) {
    try {
      const raw = await readFile(candidate, "utf8");
      const firstLine = raw.split(/\r?\n/u)[0]?.trim();
      const port = Number.parseInt(firstLine ?? "", 10);
      if (Number.isFinite(port)) {
        return port;
      }
    } catch {
      // ignore missing/unreadable candidates
    }
  }
  return null;
}

export async function writeDevToolsActivePort(userDataDir: string, port: number): Promise<void> {
  const contents = `${port}\n/devtools/browser`;
  for (const candidate of getDevToolsActivePortPaths(userDataDir)) {
    try {
      await mkdir(path.dirname(candidate), { recursive: true });
      await writeFile(candidate, contents, "utf8");
    } catch {
      // best effort
    }
  }
}

export async function readChromePid(userDataDir: string): Promise<number | null> {
  const pidPath = path.join(userDataDir, CHROME_PID_FILENAME);
  try {
    const raw = (await readFile(pidPath, "utf8")).trim();
    const pid = Number.parseInt(raw, 10);
    if (!Number.isFinite(pid) || pid <= 0) {
      return null;
    }
    return pid;
  } catch {
    return null;
  }
}

export async function writeChromePid(userDataDir: string, pid: number): Promise<void> {
  if (!Number.isFinite(pid) || pid <= 0) return;
  const pidPath = path.join(userDataDir, CHROME_PID_FILENAME);
  try {
    await mkdir(path.dirname(pidPath), { recursive: true });
    await writeFile(pidPath, `${Math.trunc(pid)}\n`, "utf8");
  } catch {
    // best effort
  }
}

// A ChromeOwnerRecord is Oracle's proof of exclusive local-Chrome ownership,
// written once a launch's DevTools port is reachable and read back by both
// Oracle (before signalling anything) and glean's own reaper (which must
// never terminate a browser another controller or tab lease still owns).
// On-disk keys are snake_case: this file is a cross-repo contract with
// glean's Go reaper, which reads it directly without an Oracle dependency.
export interface ChromeOwnerRecord {
  pid: number;
  pgid: number;
  executable: string;
  profileDir: string;
  generation: string;
  birth: string;
  controllerAlive: boolean;
  controllerPid?: number;
  controllerProcessStartedAtMs?: number;
  leaseCount: number;
  updatedAt: string;
}

interface ChromeOwnerRecordFile {
  version: 1;
  pid: number;
  pgid: number;
  executable: string;
  profile_dir: string;
  generation: string;
  birth: string;
  controller_alive: boolean;
  controller_pid?: number;
  controller_process_started_at_ms?: number;
  lease_count: number;
  updated_at: string;
}

function chromeOwnerRecordPath(userDataDir: string): string {
  return path.join(userDataDir, CHROME_OWNER_FILENAME);
}

function toOwnerRecordFile(record: ChromeOwnerRecord): ChromeOwnerRecordFile {
  return {
    version: 1,
    pid: record.pid,
    pgid: record.pgid,
    executable: record.executable,
    profile_dir: record.profileDir,
    generation: record.generation,
    birth: record.birth,
    controller_alive: record.controllerAlive,
    controller_pid: record.controllerPid,
    controller_process_started_at_ms: record.controllerProcessStartedAtMs,
    lease_count: record.leaseCount,
    updated_at: record.updatedAt,
  };
}

function parseChromeOwnerRecordFile(payload: string): ChromeOwnerRecord | null {
  let parsed: Partial<ChromeOwnerRecordFile>;
  try {
    parsed = JSON.parse(payload) as Partial<ChromeOwnerRecordFile>;
  } catch {
    return null;
  }
  if (
    parsed.version !== 1 ||
    typeof parsed.pid !== "number" ||
    !Number.isFinite(parsed.pid) ||
    parsed.pid <= 0 ||
    typeof parsed.pgid !== "number" ||
    !Number.isFinite(parsed.pgid) ||
    parsed.pgid <= 0 ||
    typeof parsed.executable !== "string" ||
    !parsed.executable ||
    typeof parsed.profile_dir !== "string" ||
    !parsed.profile_dir ||
    typeof parsed.generation !== "string" ||
    !parsed.generation ||
    typeof parsed.birth !== "string" ||
    !parsed.birth ||
    typeof parsed.controller_alive !== "boolean" ||
    typeof parsed.lease_count !== "number" ||
    !Number.isFinite(parsed.lease_count) ||
    parsed.lease_count < 0 ||
    typeof parsed.updated_at !== "string" ||
    !parsed.updated_at
  ) {
    return null;
  }
  return {
    pid: parsed.pid,
    pgid: parsed.pgid,
    executable: parsed.executable,
    profileDir: parsed.profile_dir,
    generation: parsed.generation,
    birth: parsed.birth,
    controllerAlive: parsed.controller_alive,
    controllerPid: parsed.controller_pid,
    controllerProcessStartedAtMs: parsed.controller_process_started_at_ms,
    leaseCount: parsed.lease_count,
    updatedAt: parsed.updated_at,
  };
}

async function withChromeOwnerRecordLock<T>(
  userDataDir: string,
  callback: () => Promise<T>,
): Promise<T> {
  const lockPath = path.join(userDataDir, CHROME_OWNER_RECORD_LOCK_DIRNAME);
  const startedAt = Date.now();
  await mkdir(userDataDir, { recursive: true });
  for (;;) {
    try {
      await mkdir(lockPath);
      break;
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error && typeof error.code === "string"
          ? error.code
          : null;
      if (code !== "EEXIST") throw error;
      if (Date.now() - startedAt >= OWNER_RECORD_LOCK_TIMEOUT_MS) {
        await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
        continue;
      }
      await delay(10);
    }
  }
  try {
    return await callback();
  } finally {
    await rm(lockPath, { recursive: true, force: true }).catch(() => undefined);
  }
}

async function writeChromeOwnerRecordUnlocked(
  userDataDir: string,
  record: ChromeOwnerRecord,
): Promise<void> {
  const recordPath = chromeOwnerRecordPath(userDataDir);
  const temporaryPath = `${recordPath}.${process.pid}.${randomUUID()}.tmp`;
  await mkdir(path.dirname(recordPath), { recursive: true });
  try {
    // The reaper treats a missing or malformed record as permission to kill a
    // browser. A direct write can expose a torn JSON document during a crash
    // or concurrent read, so replace the complete payload with rename.
    await writeFile(temporaryPath, JSON.stringify(toOwnerRecordFile(record)), "utf8");
    await rename(temporaryPath, recordPath);
  } finally {
    await rm(temporaryPath, { force: true }).catch(() => undefined);
  }
}

export async function writeChromeOwnerRecord(
  userDataDir: string,
  record: ChromeOwnerRecord,
): Promise<void> {
  try {
    await withChromeOwnerRecordLock(userDataDir, () =>
      writeChromeOwnerRecordUnlocked(userDataDir, record),
    );
  } catch {
    // best effort
  }
}

export async function readChromeOwnerRecord(
  userDataDir: string,
): Promise<ChromeOwnerRecord | null> {
  try {
    const raw = await readFile(chromeOwnerRecordPath(userDataDir), "utf8");
    return parseChromeOwnerRecordFile(raw);
  } catch {
    return null;
  }
}

// Updates the controller claim without changing the Chrome identity. The
// dedicated record lock is intentional: finalizers can already hold the
// profile lock, so taking that lock here would deadlock teardown.
export async function updateChromeOwnerLeaseState(
  userDataDir: string,
  patch: { controllerAlive: boolean; leaseCount: number },
): Promise<void> {
  try {
    // The registry identifies each lease holder when leases exist. With no
    // leases, attribute the keep-browser claim to the process publishing it.
    // Use UTC for the cross-process owner record. Keep the existing probe for legacy tab leases.
    const controllerStartedAt =
      patch.controllerAlive && patch.leaseCount === 0
        ? await queryProcessStartTimeMs(process.pid, "UTC0")
        : null;
    await withChromeOwnerRecordLock(userDataDir, async () => {
      const existing = await readChromeOwnerRecord(userDataDir);
      if (!existing) return;
      await writeChromeOwnerRecordUnlocked(userDataDir, {
        ...existing,
        controllerAlive: patch.controllerAlive,
        controllerPid: controllerStartedAt === null ? undefined : process.pid,
        controllerProcessStartedAtMs: controllerStartedAt ?? undefined,
        leaseCount: patch.leaseCount,
        updatedAt: new Date().toISOString(),
      });
    });
  } catch {
    // best effort
  }
}

export async function publishChromeOwnerLeaseAcquired(userDataDir: string): Promise<void> {
  const leaseCount = await countActiveBrowserTabLeases(userDataDir);
  await updateChromeOwnerLeaseState(userDataDir, {
    controllerAlive: leaseCount > 0,
    leaseCount,
  });
}

export async function publishChromeOwnerLeaseReleased(
  userDataDir: string,
  releasingLeaseId?: string,
  keepBrowser = false,
): Promise<void> {
  const leaseCount = await countActiveBrowserTabLeases(userDataDir, {
    excludeLeaseId: releasingLeaseId,
  });
  await updateChromeOwnerLeaseState(userDataDir, {
    controllerAlive: keepBrowser || leaseCount > 0,
    leaseCount,
  });
}

export async function removeChromeOwnerRecord(userDataDir: string): Promise<void> {
  try {
    await withChromeOwnerRecordLock(userDataDir, () =>
      rm(chromeOwnerRecordPath(userDataDir), { force: true }),
    );
  } catch {
    // best effort
  }
}

export async function readProcessGroupId(pid: number): Promise<number | null> {
  if (process.platform === "win32") return null;
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "pgid=", "-p", String(Math.trunc(pid))]);
    const pgid = Number.parseInt(String(stdout ?? "").trim(), 10);
    return Number.isFinite(pgid) && pgid > 0 ? pgid : null;
  } catch {
    return null;
  }
}

// Best-effort process birth marker: the raw, trimmed `ps -o lstart=` string
// for pid. Stable across repeated queries for the same process and distinct
// (at second resolution) across processes, so together with pgid/executable
// it gates against a reused pid impersonating a prior owner.
export async function readProcessBirth(pid: number): Promise<string | null> {
  if (process.platform === "win32") return null;
  try {
    const { stdout } = await execFileAsync("ps", ["-o", "lstart=", "-p", String(Math.trunc(pid))]);
    const birth = String(stdout ?? "").trim();
    return birth || null;
  } catch {
    return null;
  }
}

export async function listProcessGroupPids(pgid: number): Promise<number[]> {
  if (process.platform === "win32") return [];
  try {
    const { stdout } = await execFileAsync("ps", ["-e", "-o", "pid=,pgid="], {
      maxBuffer: 10 * 1024 * 1024,
    });
    const pids: number[] = [];
    for (const line of String(stdout ?? "").split("\n")) {
      const match = line.trim().match(/^(\d+)\s+(\d+)$/);
      if (!match) continue;
      const pid = Number.parseInt(match[1] ?? "", 10);
      const group = Number.parseInt(match[2] ?? "", 10);
      if (Number.isFinite(pid) && group === pgid) pids.push(pid);
    }
    return pids;
  } catch {
    return [];
  }
}

export interface ChromeProcessInspectionDeps {
  isProcessAlive?: (pid: number) => boolean;
  readProcessGroupId?: (pid: number) => Promise<number | null>;
  readProcessBirth?: (pid: number) => Promise<string | null>;
  readProcessCommand?: (pid: number) => Promise<string | null>;
  listProcessGroupPids?: (pgid: number) => Promise<number[]>;
}

// "verified": the live process at record.pid is, right now, the exact
// process we launched (pgid + birth + executable + profileDir all match).
// "dead": the leader pid is not alive; a lingering leader-exits-first
// descendant may still share record.pgid, so this is not yet proof the
// whole owned process group is gone (see terminateBrowserFromProfile).
// "mismatch": the pid is alive but under a different identity — a pid is
// never reused while its original owner is still alive, so this is proof
// our owned process already exited, but the current occupant must never be
// signalled (avoids the numeric-pid-equality trap of a reused pid).
export type ChromeOwnerVerification = "verified" | "dead" | "mismatch";

export async function verifyLiveChromeOwnerIdentity(
  record: Pick<ChromeOwnerRecord, "pid" | "pgid" | "executable" | "profileDir" | "birth">,
  deps: ChromeProcessInspectionDeps = {},
): Promise<ChromeOwnerVerification> {
  const alive = deps.isProcessAlive ?? isProcessAlive;
  if (!alive(record.pid)) return "dead";
  const getPgid = deps.readProcessGroupId ?? readProcessGroupId;
  const getBirth = deps.readProcessBirth ?? readProcessBirth;
  const getCommand = deps.readProcessCommand ?? readProcessCommand;
  const [pgid, birth, command] = await Promise.all([
    getPgid(record.pid),
    getBirth(record.pid),
    getCommand(record.pid),
  ]);
  const identityMatches =
    pgid !== null &&
    pgid === record.pgid &&
    birth !== null &&
    birth === record.birth &&
    Boolean(command) &&
    command !== null &&
    command.includes(record.executable) &&
    command.includes(record.profileDir);
  return identityMatches ? "verified" : "mismatch";
}

export async function pollProcessGroupGone(
  pgid: number,
  timeoutMs: number,
  deps: ChromeProcessInspectionDeps = {},
): Promise<boolean> {
  const listGroup = deps.listProcessGroupPids ?? listProcessGroupPids;
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const remaining = await listGroup(pgid);
    if (remaining.length === 0) return true;
    if (Date.now() >= deadline) return false;
    await delay(Math.min(50, Math.max(0, deadline - Date.now())));
  }
}

// Signals the owned process group only after verifying that Chrome leads its
// own group and that group is not ours. If that invariant cannot be proven,
// signals the already identity-verified leader alone and retains the group
// polling check so unsafe descendants are never mistaken for clean shutdown.
export async function terminateOwnedProcessGroup(
  record: Pick<ChromeOwnerRecord, "pid" | "pgid">,
  logger?: ProfileStateLogger,
  options: { gracefulTimeoutMs?: number; killTimeoutMs?: number } = {},
  deps: ChromeProcessInspectionDeps = {},
): Promise<boolean> {
  const alive = deps.isProcessAlive ?? isProcessAlive;
  const listGroup = deps.listProcessGroupPids ?? listProcessGroupPids;
  const getPgid = deps.readProcessGroupId ?? readProcessGroupId;
  let processGroup = process.platform === "win32" ? record.pid : -record.pgid;
  if (process.platform !== "win32") {
    const members = await listGroup(record.pgid);
    if (members.length === 0) return true;
    const probePid = alive(record.pid) ? record.pid : members.find((pid) => pid !== process.pid);
    const [resolvedPgid, ownPgid] = await Promise.all([
      probePid === undefined ? Promise.resolve(null) : getPgid(probePid),
      getPgid(process.pid),
    ]);
    const safeGroup =
      record.pgid === record.pid &&
      resolvedPgid === record.pid &&
      ownPgid !== null &&
      ownPgid !== resolvedPgid;
    if (!safeGroup) {
      logger?.(
        `Chrome process group ${record.pgid} failed the leader-group safety check; signalling verified leader ${record.pid} only`,
      );
      processGroup = record.pid;
    }
  }
  const waitForGone = async (timeoutMs: number): Promise<boolean> => {
    if (process.platform === "win32") {
      const deadline = Date.now() + timeoutMs;
      while (alive(record.pid) && Date.now() < deadline) {
        await delay(50);
      }
      return !alive(record.pid);
    }
    return pollProcessGroupGone(record.pgid, timeoutMs, deps);
  };
  let signalled = false;
  try {
    process.kill(processGroup, "SIGTERM");
    signalled = true;
  } catch {
    // Already gone between the liveness check and the signal.
  }
  if (await waitForGone(options.gracefulTimeoutMs ?? 500)) {
    return true;
  }
  try {
    process.kill(processGroup, "SIGKILL");
    signalled = true;
  } catch {
    // Best effort; the poll below still verifies liveness.
  }
  const finalGone = await waitForGone(options.killTimeoutMs ?? 500);
  if (!finalGone) {
    logger?.(`Process group ${record.pgid} still has live members after SIGKILL`);
  }
  return finalGone && signalled;
}

export interface RunningChromeDebugTarget {
  pid: number;
  port: number;
}

export async function findRunningChromeDebugTargetForProfile(
  userDataDir: string,
): Promise<RunningChromeDebugTarget | null> {
  if (process.platform === "win32") {
    return null;
  }

  try {
    const { stdout } = await execFileAsync("ps", ["-ax", "-o", "pid=", "-o", "command="], {
      maxBuffer: 10 * 1024 * 1024,
    });
    return findChromeDebugTargetForProfileFromProcessList(String(stdout ?? ""), userDataDir);
  } catch {
    return null;
  }
}

function findChromeDebugTargetForProfileFromProcessList(
  processList: string,
  userDataDir: string,
): RunningChromeDebugTarget | null {
  for (const line of processList.split("\n")) {
    const match = line.match(/^\s*(\d+)\s+(.+)$/);
    if (!match) continue;
    const pid = Number.parseInt(match[1] ?? "", 10);
    const command = match[2] ?? "";
    const lower = command.toLowerCase();
    if (!Number.isFinite(pid) || pid <= 0) continue;
    if (!lower.includes("chrome") && !lower.includes("chromium")) continue;
    if (!isChromeCommandForUserDataDir(command, userDataDir)) continue;
    const portMatch = command.match(/--remote-debugging-port(?:=|\s+)(\d+)/);
    const port = Number.parseInt(portMatch?.[1] ?? "", 10);
    if (!Number.isFinite(port) || port <= 0) continue;
    return { pid, port };
  }
  return null;
}

export function findChromeDebugTargetForProfileFromProcessListForTest(
  processList: string,
  userDataDir: string,
): RunningChromeDebugTarget | null {
  return findChromeDebugTargetForProfileFromProcessList(processList, userDataDir);
}

export async function terminateRecordedChromeForProfile(
  userDataDir: string,
  logger?: ProfileStateLogger,
): Promise<boolean> {
  const pid = await readChromePid(userDataDir);
  if (!pid || !isProcessAlive(pid)) {
    return false;
  }
  const record = await readChromeOwnerRecord(userDataDir);
  if (record && record.pid === pid) {
    const verification = await verifyLiveChromeOwnerIdentity(record);
    if (verification === "mismatch") {
      logger?.(
        `Recorded Chrome pid ${pid} no longer matches its persisted identity for ${userDataDir}; refusing to signal a possibly reused pid`,
      );
      return false;
    }
    // "dead" here still runs the group-signal pass: the leader already
    // exited, but a leader-exits-first descendant can still share pgid, and
    // kill(-pgid, …) reaches it without needing the leader to be alive.
    const killed = await terminateOwnedProcessGroup(record, logger);
    logger?.(
      killed
        ? `Terminated shared manual-login Chrome pid ${pid} (process group ${record.pgid})`
        : `Failed to fully terminate Chrome process group ${record.pgid} for pid ${pid}`,
    );
    return killed;
  }
  // No persisted identity (or it no longer matches chrome.pid): fall back to
  // the coarser single-pid command-line check for profiles predating the
  // owner record.
  let command = await readProcessCommand(pid);
  if (command === null && isProcessAlive(pid)) {
    // A failed process query is not evidence of a different owner; retry the read once.
    logger?.(`Could not read Chrome pid ${pid} command; retrying identity probe once.`);
    command = await readProcessCommand(pid);
  }
  if (command === null) {
    logger?.(`Could not verify Chrome pid ${pid} command; skipping termination.`);
    return false;
  }
  if (!isChromeCommandForUserDataDir(command, userDataDir)) {
    logger?.(`Recorded Chrome pid ${pid} does not match ${userDataDir}; skipping termination`);
    return false;
  }
  try {
    if (process.platform === "win32") {
      await execFileAsync("taskkill.exe", ["/PID", String(pid), "/T", "/F"], {
        maxBuffer: 1024 * 1024,
        windowsHide: true,
        timeout: 5000,
      });
    } else {
      process.kill(pid, "SIGTERM");
    }
    for (let attempt = 0; attempt < 30 && isProcessAlive(pid); attempt += 1) {
      await delay(100);
    }
    if (isProcessAlive(pid)) {
      logger?.(`Shared manual-login Chrome pid ${pid} remained alive after termination.`);
      return false;
    }
    logger?.(`Terminated shared manual-login Chrome pid ${pid}`);
    return true;
  } catch (error) {
    if (!isProcessAlive(pid)) {
      logger?.(`Terminated shared manual-login Chrome pid ${pid}`);
      return true;
    }
    const message = error instanceof Error ? error.message : String(error);
    logger?.(`Failed to terminate shared manual-login Chrome pid ${pid}: ${message}`);
    return false;
  }
}

function isChromeCommandForUserDataDir(command: string | null, userDataDir: string): boolean {
  if (!command) return false;
  // ps flattens POSIX argv: an unquoted profile may contain spaces, so its
  // boundary is the next Chrome switch/startup URL or the end, not the first whitespace.
  const matches = [
    ...command.matchAll(
      /(?:^|\s)(?:"--user-data-dir=([^"]*)"|--user-data-dir(?:=|\s+)(?:"([^"]*)"|'([^']*)'|([^\r\n]+?)(?=\s+(?:"?--|about:blank(?:\s|$))|\s*$)))/giu,
    ),
  ];
  if (matches.length !== 1) return false;
  const match = matches[0]!;
  const commandProfile = match[1] ?? match[2] ?? match[3] ?? match[4];
  if (!commandProfile || !startsWithChromeExecutable(command)) return false;
  return (
    normalizeProfilePathForComparison(commandProfile) ===
    normalizeProfilePathForComparison(userDataDir)
  );
}

function startsWithChromeExecutable(command: string): boolean {
  const names =
    /^(?:google chrome(?: canary| beta| dev| for testing)?|google-chrome(?:-stable|-beta|-dev|-unstable)?|chrome|chromium|chromium-browser|chrome-headless-shell)(?:\.exe)?$/iu;
  const trimmed = command.trimStart();
  const quoted = trimmed.match(/^(?:"([^"]+)"|'([^']+)')(?=\s|$)/u);
  let executable: string;
  if (quoted) {
    executable = quoted[1] ?? quoted[2]!;
  } else {
    const optionsStart = trimmed.search(/\s+"?--/u);
    executable = optionsStart < 0 ? trimmed : trimmed.slice(0, optionsStart);
    // macOS ps leaves the standard Google Chrome bundle path unquoted. Other
    // whitespace is ambiguous with argv entries; never mistake a later argument
    // named chrome for the executable that owns this PID.
    if (
      /\s/u.test(
        executable.replace(
          /google chrome(?: canary| beta| dev| for testing)?(?:\.app)?/giu,
          "chrome",
        ),
      )
    )
      return false;
  }
  return names.test(executable.split(/[\\/]/u).at(-1) ?? "");
}

function normalizeProfilePathForComparison(value: string): string {
  let normalized = path.normalize(path.resolve(value));
  if (process.platform === "win32") {
    normalized = normalized.replace(/^\\\\\?\\/u, "").toLowerCase();
  }
  const root = path.parse(normalized).root;
  while (normalized.length > root.length && /[\\/]$/u.test(normalized)) {
    normalized = normalized.slice(0, -1);
  }
  return normalized;
}

export function isChromeCommandForUserDataDirForTest(
  command: string | null,
  userDataDir: string,
): boolean {
  return isChromeCommandForUserDataDir(command, userDataDir);
}

export function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    // EPERM means "exists but no permission"; treat as alive.
    if (
      error &&
      typeof error === "object" &&
      "code" in error &&
      (error as { code?: string }).code === "EPERM"
    ) {
      return true;
    }
    return false;
  }
}

export async function readProcessStartTimeMs(pid: number): Promise<number | null> {
  if (!Number.isFinite(pid) || pid <= 0) return null;
  if (Math.trunc(pid) === process.pid) {
    // Use the same OS identity as peer controllers, not wall time minus uptime.
    // Cache our own PID only: it cannot be reused during this process's lifetime.
    return (ownProcessStartTime ??= queryProcessStartTimeMs(process.pid).then((startedAt) => {
      // A transient probe failure is not a permanent process identity.
      if (startedAt === null) ownProcessStartTime = undefined;
      return startedAt;
    }));
  }
  return queryProcessStartTimeMs(pid);
}

async function queryProcessStartTimeMs(pid: number, timezone?: "UTC0"): Promise<number | null> {
  try {
    const executable = process.platform === "win32" ? "powershell.exe" : "ps";
    const args =
      process.platform === "win32"
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `$process = Get-Process -Id ${Math.trunc(pid)} -ErrorAction Stop; $process.StartTime.ToUniversalTime().ToString('o')`,
          ]
        : ["-p", String(Math.trunc(pid)), "-o", "lstart="];
    const { stdout } = await execFileAsync(executable, args, {
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      timeout: 5000,
      // Keep ps timestamps parseable regardless of the user's locale.
      env: { ...process.env, LC_ALL: "C", ...(timezone ? { TZ: timezone } : {}) },
    });
    const output = String(stdout ?? "").trim();
    // ps lstart omits the timezone. PowerShell already returns an ISO timestamp in UTC.
    const startedAt = Date.parse(
      timezone && process.platform !== "win32" ? `${output} GMT` : output,
    );
    return Number.isFinite(startedAt) ? startedAt : null;
  } catch {
    return null;
  }
}

export interface ProfileRunLock {
  path: string;
  lockId: string;
  release: () => Promise<void>;
}

interface ProfileRunLockRecord {
  pid: number;
  lockId: string;
  createdAt: string;
  sessionId?: string;
}

function parseProfileRunLock(payload: string | null): ProfileRunLockRecord | null {
  if (!payload) return null;
  try {
    const parsed = JSON.parse(payload) as ProfileRunLockRecord;
    if (!Number.isFinite(parsed.pid) || parsed.pid <= 0) return null;
    if (!parsed.lockId || typeof parsed.lockId !== "string") return null;
    return parsed;
  } catch {
    return null;
  }
}

export async function acquireProfileRunLock(
  userDataDir: string,
  options: {
    timeoutMs: number;
    pollMs?: number;
    logger?: ProfileStateLogger;
    sessionId?: string;
    signal?: AbortSignal;
  },
): Promise<ProfileRunLock | null> {
  const timeoutMs = options.timeoutMs;
  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return null;
  }
  const pollMs =
    typeof options.pollMs === "number" && Number.isFinite(options.pollMs) && options.pollMs > 0
      ? options.pollMs
      : 1000;
  const lockPath = path.join(userDataDir, ORACLE_PROFILE_LOCK_FILENAME);
  const lockId = randomUUID();
  const startedAt = Date.now();
  let warned = false;

  for (;;) {
    options.signal?.throwIfAborted();
    try {
      const payload: ProfileRunLockRecord = {
        pid: process.pid,
        lockId,
        createdAt: new Date().toISOString(),
        sessionId: options.sessionId,
      };
      await mkdir(path.dirname(lockPath), { recursive: true });
      await writeFile(lockPath, JSON.stringify(payload), { encoding: "utf8", flag: "wx" });
      options.logger?.(`Acquired Oracle profile lock at ${lockPath}`);
      return {
        path: lockPath,
        lockId,
        release: async () => releaseProfileRunLock(lockPath, lockId, options.logger),
      };
    } catch (error) {
      const code = (error as { code?: string }).code;
      if (code !== "EEXIST") {
        throw error;
      }
      let existing = parseProfileRunLock(await readFile(lockPath, "utf8").catch(() => null));
      if (!existing) {
        // Likely partial write / corruption; re-read once, then delete (user preference: delete unreadable lockfiles).
        await delay(200, options.signal);
        existing = parseProfileRunLock(await readFile(lockPath, "utf8").catch(() => null));
        if (!existing) {
          options.logger?.("Oracle profile lock unreadable; deleting lockfile.");
          await rm(lockPath, { force: true }).catch(() => undefined);
          continue;
        }
      }
      if (!existing || !isProcessAlive(existing.pid)) {
        await rm(lockPath, { force: true }).catch(() => undefined);
        continue;
      }
      if (!warned) {
        const waited = Math.round(timeoutMs / 1000);
        options.logger?.(
          `Oracle profile lock held by pid ${existing.pid}; waiting up to ${waited}s.`,
        );
        warned = true;
      }
      const elapsed = Date.now() - startedAt;
      if (elapsed >= timeoutMs) {
        throw new Error(
          `Oracle profile lock still held by pid ${existing.pid} after ${Math.round(elapsed / 1000)}s`,
        );
      }
      await delay(Math.min(pollMs, timeoutMs - elapsed), options.signal);
    }
  }
}

export async function releaseProfileRunLock(
  lockPath: string,
  lockId: string,
  logger?: ProfileStateLogger,
): Promise<void> {
  try {
    const existing = parseProfileRunLock(await readFile(lockPath, "utf8").catch(() => null));
    if (!existing || existing.lockId !== lockId) {
      return;
    }
    await rm(lockPath, { force: true });
    logger?.(`Released Oracle profile lock ${lockPath}`);
  } catch {
    // best effort
  }
}

export async function verifyDevToolsReachable({
  port,
  host = "127.0.0.1",
  attempts = 3,
  timeoutMs = 3000,
}: {
  port: number;
  host?: string;
  attempts?: number;
  timeoutMs?: number;
}): Promise<{ ok: true } | { ok: false; error: string }> {
  const versionUrl = `http://${formatWebSocketHost(host)}:${port}/json/version`;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(), timeoutMs);
      try {
        const response = await fetch(versionUrl, { signal: controller.signal });
        if (!response.ok) {
          throw new Error(`HTTP ${response.status}`);
        }
        return { ok: true };
      } finally {
        // Headers can arrive before a stalled body; bound and clean up the whole request.
        clearTimeout(timeout);
        controller.abort();
      }
    } catch (error) {
      if (attempt < attempts - 1) {
        await new Promise((resolve) => setTimeout(resolve, 500 * (attempt + 1)));
        continue;
      }
      const message = error instanceof Error ? error.message : String(error);
      return { ok: false, error: message };
    }
  }
  return { ok: false, error: "unreachable" };
}

export async function shouldCleanupManualLoginProfileState(
  userDataDir: string,
  logger?: ProfileStateLogger,
  options: {
    connectionClosedUnexpectedly?: boolean;
    host?: string;
    probe?: typeof verifyDevToolsReachable;
  } = {},
): Promise<boolean> {
  const port = await readDevToolsPort(userDataDir);
  if (!port) {
    return true;
  }
  const probe = await (options.probe ?? verifyDevToolsReachable)({ port, host: options.host });
  if (probe.ok) {
    logger?.(`DevTools port ${port} still reachable; preserving manual-login profile state`);
    return false;
  }
  logger?.(`DevTools port ${port} unreachable (${probe.error}); clearing stale profile state`);
  return true;
}

export async function cleanupStaleProfileState(
  userDataDir: string,
  logger?: ProfileStateLogger,
  options: { lockRemovalMode?: "never" | "if_oracle_pid_dead" } = {},
): Promise<void> {
  for (const candidate of getDevToolsActivePortPaths(userDataDir)) {
    try {
      await rm(candidate, { force: true });
      logger?.(`Removed stale DevToolsActivePort: ${candidate}`);
    } catch {
      // ignore cleanup errors
    }
  }

  const lockRemovalMode = options.lockRemovalMode ?? "never";
  if (lockRemovalMode === "never") {
    return;
  }

  const pid = await readChromePid(userDataDir);
  if (!pid) {
    return;
  }
  if (isProcessAlive(pid)) {
    logger?.(`Chrome pid ${pid} still alive; skipping profile lock cleanup`);
    return;
  }

  // Extra safety: if Chrome is running with this profile (but with a different PID, e.g. user relaunched
  // without remote debugging), never delete lock files.
  if (await isChromeUsingUserDataDir(userDataDir)) {
    logger?.("Detected running Chrome using this profile; skipping profile lock cleanup");
    return;
  }

  const lockFiles = [
    path.join(userDataDir, "lockfile"),
    path.join(userDataDir, "SingletonLock"),
    path.join(userDataDir, "SingletonSocket"),
    path.join(userDataDir, "SingletonCookie"),
  ];
  for (const lock of lockFiles) {
    await rm(lock, { force: true }).catch(() => undefined);
  }
  logger?.("Cleaned up stale Chrome profile locks");
}

async function isChromeUsingUserDataDir(userDataDir: string): Promise<boolean> {
  if (process.platform === "win32") {
    // On Windows, lockfiles are typically held open and removal should fail anyway; avoid expensive process scans.
    return false;
  }

  try {
    const { stdout } = await execFileAsync("ps", ["-ax", "-o", "command="], {
      maxBuffer: 10 * 1024 * 1024,
    });
    const lines = String(stdout ?? "").split("\n");
    const needle = userDataDir;
    for (const line of lines) {
      if (!line) continue;
      const lower = line.toLowerCase();
      if (!lower.includes("chrome") && !lower.includes("chromium")) continue;
      if (line.includes(needle) && lower.includes("user-data-dir")) {
        return true;
      }
    }
  } catch {
    // best effort
  }
  return false;
}

async function readProcessCommand(pid: number): Promise<string | null> {
  try {
    const executable = process.platform === "win32" ? "powershell.exe" : "ps";
    const args =
      process.platform === "win32"
        ? [
            "-NoProfile",
            "-NonInteractive",
            "-Command",
            `(Get-CimInstance Win32_Process -Filter 'ProcessId = ${Math.trunc(pid)}').CommandLine`,
          ]
        : ["-p", String(Math.trunc(pid)), "-o", "command="];
    const { stdout } = await execFileAsync(executable, args, {
      maxBuffer: 1024 * 1024,
      windowsHide: true,
      timeout: 5000,
    });
    const command = String(stdout ?? "").trim();
    return command || null;
  } catch {
    return null;
  }
}
