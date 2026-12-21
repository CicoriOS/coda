import { Database } from "bun:sqlite";
import { closeSync, copyFileSync, constants, cpSync, existsSync, lstatSync, mkdtempSync, openSync, readdirSync, readFileSync, readlinkSync, readSync, renameSync, rmSync, rmdirSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { createRequire } from "node:module";
import { dirname, join, resolve, sep } from "node:path";
import { credentialsPath, readAccount } from "../packages/connect/src/account.ts";
import { seedDistributionDefaults } from "../packages/connect/src/agent-config.ts";

const receipt = ".coda-migrated";
const runtimeConnectFiles: Record<string, true> = {
  "device-seed": true, "cloudflare-ranges.json": true, "tunnel.json": true,
  "inference.sqlite": true, "inference.sqlite-wal": true, "inference.sqlite-shm": true,
};

/** Coda can initialize these runtime files before the first migration. They carry no user configuration or sessions. */
function targetState(target: string): "empty" | "runtime" | undefined {
  const stat = lstatSync(target, { throwIfNoEntry: false });
  if (!stat?.isDirectory()) return;
  const entries = readdirSync(target);
  if (!entries.length) return "empty";
  if (entries.length !== 1 || entries[0] !== "connect") return;
  const connect = join(target, "connect");
  if (!lstatSync(connect, { throwIfNoEntry: false })?.isDirectory()) return;
  return readdirSync(connect).every((name) => runtimeConnectFiles[name]) ? "runtime" : undefined;
}

// Old standalone processes do not participate in the daemon lock. Never print
// process arguments (they can contain prompts). Fail closed if enumeration fails.
const legacyExecutable = /^"?(?:[^"\n=]*?\/)?(?:cgs|CGS Desktop)(?:\.exe)?"?(?:\s|$)/i;
const legacyPackage = /\/@cicori\/cgs\/(?:scripts|dist|packages)\//i;

/** Match the executable/script, not Electron arguments such as `--user-data-dir=.../CGS Desktop`. */
export function isLegacyProcessCommand(cmd: string, path: string, local: boolean): boolean {
  return cmd.includes(path) || (local && (legacyExecutable.test(cmd) || legacyPackage.test(cmd)));
}

function assertIdle(source: string) {
  const windows = process.platform === "win32";
  const home = dirname(source);
  const path = source.replaceAll("\\", "/") + "/";
  const result = Bun.spawnSync(windows
    ? ["powershell.exe", "-NoProfile", "-NonInteractive", "-Command",
      "$ErrorActionPreference='Stop'; Get-CimInstance Win32_Process | ForEach-Object { \"$($_.ProcessId) $($_.CommandLine)\" }"]
    : ["ps", "-ww", "-U", String(process.getuid!()), "-o", "pid=,args="],
    { timeout: 15_000, stderr: "pipe" });
  if (!result.success) throw new Error("Could not check for previous CGS processes. Migration cancelled.");
  for (const line of result.stdout.toString().split("\n")) {
    const match = /^\s*(\d+)\s+(.+)/.exec(line);
    if (!match || Number(match[1]) === process.pid) continue;
    const cmd = match[2]!.replaceAll("\\", "/");
    if (Number(match[1]) === process.ppid && process.env.CICORI_TRANSITION_PARENT === match[1]) continue;
    const local = home === homedir() || cmd.includes(home.replaceAll("\\", "/") + "/");
    if (isLegacyProcessCommand(cmd, path, local)) {
      throw new Error(`Close the old CGS process (${match[1]}) before migrating.`);
    }
    if (process.platform === "linux") {
      const dir = join("/proc", match[1]!, "fd");
      let descriptors: string[];
      try { descriptors = readdirSync(dir); } catch { continue; } // exited or inaccessible
      for (const fd of descriptors) {
        let file: string;
        try { file = readlinkSync(join(dir, fd)); } catch { continue; }
        if (file.startsWith(path)) throw new Error("Close all applications using the old data directory before migrating.");
      }
    }
  }
}

function verifySessions(source: string, stage: string, files: Map<string, string>) {
  const left = Buffer.allocUnsafe(64 * 1024);
  const right = Buffer.allocUnsafe(left.length);
  for (const file of files.keys()) {
    if (!file.startsWith(join("agent", "sessions") + sep)
      || !lstatSync(join(source, file)).isFile()) continue;
    const a = openSync(join(source, file), "r");
    try {
      const b = openSync(join(stage, file), "r");
      try {
        for (;;) {
          const size = readSync(a, left);
          if (readSync(b, right) !== size || left.compare(right, 0, size, 0, size) !== 0) {
            throw new Error(`Session copy failed: ${file}`);
          }
          if (!size) break;
        }
      } finally { closeSync(b); }
    } finally { closeSync(a); }
  }
}

function verifyCore(stage: string, root: string) {
  const agent = join(stage, "agent");
  for (const file of [agent, join(agent, "cgs"), credentialsPath(agent), join(agent, "config.yml")]) {
    if (lstatSync(file, { throwIfNoEntry: false })?.isSymbolicLink()) throw new Error("Resolve linked account/configuration files before migrating.");
  }
  if (existsSync(credentialsPath(agent)) && !readAccount(agent)) throw new Error("Invalid migrated account credentials.");
  seedDistributionDefaults(agent, join(root, "plugin/omp-extension/index.ts"));
  // Run the installed core, not the launcher's manifest-only --version shortcut.
  const probe = Bun.spawnSync([process.execPath, join(root, "dist/cli.js"), "--help"], {
    cwd: stage, timeout: 60_000, stdin: "ignore", stdout: "ignore", stderr: "pipe",
    env: { ...process.env, HOME: stage, USERPROFILE: stage, PI_CODING_AGENT_DIR: agent,
      PI_CONFIG_DIR: ".cicori", CGS_DAEMON_DIR: join(stage, "run/daemon") },
  });
  if (!probe.success) throw new Error("Coda startup failed; original data has been retained.");
}

// A manual install can skip the last old package entirely. Preserve the package
// and its bin shim (including Bun's Windows launcher), replacing only its entry.
function legacyPackages(root: string, home: string) {
  const roots = new Set([resolve(root, "../cgs"), join(home, ".bun/install/global/node_modules/@cicori/cgs")]);
  if (home === homedir() && process.env.BUN_INSTALL) roots.add(join(process.env.BUN_INSTALL, "install/global/node_modules/@cicori/cgs"));
  return [...roots].filter(dir => existsSync(join(dir, "package.json")));
}

function takeOverLegacy(root: string, home: string) {
  const roots = legacyPackages(root, home);
  const coda = join(root, "scripts/coda.ts");
  for (const legacy of roots) {
    if (!lstatSync(legacy).isDirectory()) throw new Error("Resolve the linked legacy package before migrating.");
    const meta = JSON.parse(readFileSync(join(legacy, "package.json"), "utf8"));
    if (meta.name !== "@cicori/cgs" || meta.bin?.cgs !== "scripts/cgs.ts") continue;
    const entry = join(legacy, "scripts/cgs.ts");
    if (!lstatSync(entry).isFile() || !lstatSync(dirname(entry)).isDirectory()) throw new Error("Unexpected legacy launcher.");
    const next = `#!/usr/bin/env bun
const args = [process.execPath, ${JSON.stringify(coda)}, ...process.argv.slice(2)];
if (process.platform !== "win32" && process.execve) process.execve(process.execPath, args, process.env);
process.exit(Bun.spawnSync(args, { stdin: "inherit", stdout: "inherit", stderr: "inherit" }).exitCode);
`;
    if (readFileSync(entry, "utf8") === next) continue;
    const backup = entry + ".pre-coda";
    if (!existsSync(backup)) copyFileSync(entry, backup, constants.COPYFILE_EXCL);
    const tmp = entry + "." + crypto.randomUUID();
    writeFileSync(tmp, next, { flag: "wx", mode: 0o755 });
    try { renameSync(tmp, entry); } finally { rmSync(tmp, { force: true }); }
  }
}

function snapshot(root: string) {
  const files = new Map<string, string>();
  function visit(dir: string) {
    for (const name of readdirSync(join(root, dir))) {
      const relative = join(dir, name);
      const stat = lstatSync(join(root, relative), { bigint: true });
      if (stat.isSocket()) continue;
      if (!stat.isDirectory() && !stat.isFile() && !stat.isSymbolicLink()) {
        throw new Error(`Unsupported file: ${relative}`);
      }
      files.set(relative, `${stat.ino}:${stat.size}:${stat.ctimeNs}`);
      if (stat.isDirectory()) visit(relative);
    }
  }
  visit("");
  return files;
}

/** Both Canvas and interactive Coda enter here. SQLite releases the lock even if the process is killed. */
export function migrateHome(home = homedir(), canvas = false, root?: string) {
  const source = join(home, ".cgs");
  const target = join(home, ".cicori");
  if (!existsSync(source) && (!root || !legacyPackages(root, home).length)) return;
  const lock = new Database(join(home, ".coda-migration.sqlite"));
  let daemonLock: { acquired: boolean; release(): void } | undefined;
  try {
    lock.exec("BEGIN IMMEDIATE");
    if (root && !existsSync(source)) {
      // An installed, never-run package still owns the old command.
      takeOverLegacy(root, home);
      return;
    }
    if (!lstatSync(source).isDirectory()) throw new Error("Expected a local .cgs directory");
    let targetKind: "empty" | "runtime" | undefined;
    if (existsSync(target)) {
      if (lstatSync(target).isDirectory() && existsSync(join(target, receipt))
        && readFileSync(join(target, receipt), "utf8") === source) {
        if (root) takeOverLegacy(root, home);
        return;
      }
      targetKind = targetState(target);
      if (!targetKind) {
        const stat = lstatSync(target, { throwIfNoEntry: false });
        const entries = stat?.isDirectory() ? readdirSync(target).slice(0, 8).join(", ") : "not a directory";
        throw new Error(`Both .cgs and .cicori exist; resolve the conflict without overwriting either directory (.cicori: ${entries || "unreadable"}).`);
      }
    }
    if (!canvas && existsSync(join(source, "desktop.json"))) {
      const marker = JSON.parse(readFileSync(join(source, "desktop.json"), "utf8"));
      if (typeof marker?.desktop === "string" && existsSync(marker.desktop)) {
        throw new Error("Start Cicori Canvas first to migrate this desktop-managed installation.");
      }
    }
    const daemon = join(source, "run", "daemon");
    if (existsSync(daemon)) {
      const { FileLock } = createRequire(import.meta.url)("@oh-my-pi/pi-natives");
      daemonLock = FileLock.tryAcquire(join(daemon, "daemon.lock"));
      if (!daemonLock?.acquired) throw new Error("Stop the old CGS daemon before migrating.");
    }
    assertIdle(source);
    const before = snapshot(source);
    const stage = mkdtempSync(join(home, ".coda-stage-"));
    try {
      cpSync(source, stage, {
        recursive: true, verbatimSymlinks: true, preserveTimestamps: true,
        filter: file => !lstatSync(file).isSocket(),
      });
      verifySessions(source, stage, before);
      if (root) verifyCore(stage, root);
      writeFileSync(join(stage, receipt), source, { flag: "wx", mode: 0o600 });
      assertIdle(source);
      if (!targetKind && lstatSync(target, { throwIfNoEntry: false })) throw new Error("The destination appeared during migration.");
      if (root) takeOverLegacy(root, home);
      // Recheck after replacing all old entry points, including writers that
      // started and finished while the launchers were being switched.
      assertIdle(source);
      const after = snapshot(source);
      if (after.size !== before.size) throw new Error("The old data changed during migration. Close CGS and retry.");
      for (const [file, stamp] of before) if (after.get(file) !== stamp) {
        throw new Error("The old data changed during migration. Close CGS and retry.");
      }
      if (!targetKind && lstatSync(target, { throwIfNoEntry: false })) throw new Error("The destination appeared during migration.");
      let movedTarget: string | undefined;
      if (targetKind) {
        if (targetState(target) !== targetKind) throw new Error("The destination changed during migration.");
        if (targetKind === "empty") rmdirSync(target);
        else {
          movedTarget = `${target}.pre-migration-${crypto.randomUUID()}`;
          renameSync(target, movedTarget);
        }
      }
      if (lstatSync(target, { throwIfNoEntry: false })) throw new Error("The destination appeared during migration.");
      try {
        renameSync(stage, target);
        movedTarget = undefined;
      } catch (error) {
        if (movedTarget && !existsSync(target)) {
          try { renameSync(movedTarget, target); } catch { /* keep the preserved copy */ }
        }
        throw error;
      }
    } finally {
      rmSync(stage, { recursive: true, force: true });
    }
  } finally {
    daemonLock?.release();
    lock.close();
  }
}
