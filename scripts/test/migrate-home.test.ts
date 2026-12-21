import { expect, test } from "bun:test";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isLegacyProcessCommand, migrateHome } from "../migrate-home.ts";

test("desktop ownership, failed startup, recovery and manual legacy command takeover", () => {
  const home = mkdtempSync(join(tmpdir(), "canvas-takeover-"));
  try {
    const old = join(home, ".cgs");
    const sessions = join(old, "agent/sessions/project");
    const root = join(home, "@cicori/coda");
    const legacy = join(home, "@cicori/cgs");
    const entry = join(legacy, "scripts/cgs.ts");
    for (const dir of [sessions, join(root, "dist"), join(root, "scripts"), join(legacy, "scripts")]) mkdirSync(dir, { recursive: true });
    writeFileSync(join(old, "desktop.json"), JSON.stringify({ desktop: process.execPath }));
    writeFileSync(join(sessions, "one.jsonl"), '{"type":"session"}\n');
    writeFileSync(join(legacy, "package.json"), JSON.stringify({ name: "@cicori/cgs", bin: { cgs: "scripts/cgs.ts" } }));
    writeFileSync(entry, 'console.error("legacy");');
    writeFileSync(join(root, "scripts/coda.ts"), 'console.log(process.argv[2], await Bun.stdin.text()); console.error("err"); process.exit(23);');
    expect(() => migrateHome(home, false, root)).toThrow("Canvas");
    expect(() => migrateHome(home, true, root)).toThrow("startup");
    expect(existsSync(join(home, ".cicori"))).toBe(false);
    expect(readFileSync(entry, "utf8")).toContain("legacy");
    writeFileSync(join(root, "dist/cli.js"), 'if (!Bun.file(process.env.PI_CODING_AGENT_DIR + "/config.yml").size) process.exit(1);');
    migrateHome(home, true, root);
    expect(readFileSync(join(home, ".cicori/agent/sessions/project/one.jsonl"), "utf8")).toBe('{"type":"session"}\n');
    const forwarded = Bun.spawnSync([process.execPath, entry, "a b"], { stdin: Buffer.from("input") });
    expect(forwarded.exitCode).toBe(23);
    expect(forwarded.stdout.toString()).toBe("a b input\n");
    expect(forwarded.stderr.toString()).toBe("err\n");
  } finally { rmSync(home, { recursive: true, force: true }); }
});

test("active legacy writer prevents cutover until it exits", async () => {
  const home = mkdtempSync(join(tmpdir(), "coda-busy-"));
  const old = join(home, ".cgs");
  mkdirSync(old);
  const writer = Bun.spawn([process.execPath, "-e", 'console.log("ready"); setInterval(() => {}, 1000)', join(old, "session")], { stdout: "pipe" });
  try {
    await writer.stdout.getReader().read();
    expect(() => migrateHome(home)).toThrow("Close");
    expect(existsSync(join(home, ".cicori"))).toBe(false);
  } finally {
    writer.kill();
    await writer.exited;
    rmSync(home, { recursive: true, force: true });
  }
});

test("legacy process detection ignores Canvas's own CGS Desktop user-data argument", () => {
  const path = "/home/u/.cgs/";
  expect(isLegacyProcessCommand("/tmp/.mount_Cicori/cgs-desktop --user-data-dir=/home/u/.config/CGS Desktop --type=renderer", path, true)).toBe(false);
  expect(isLegacyProcessCommand("--user-data-dir=/home/u/.config/CGS Desktop", path, true)).toBe(false);
  expect(isLegacyProcessCommand("/usr/bin/cgs --version", path, true)).toBe(true);
  expect(isLegacyProcessCommand("/opt/CGS Desktop/cgs --version", path, true)).toBe(true);
  expect(isLegacyProcessCommand("/mnt/bun/bin/bun /home/u/.bun/install/global/node_modules/@cicori/cgs/dist/cli.js", path, true)).toBe(true);
  expect(isLegacyProcessCommand("cat /home/u/.cgs/run/daemon/daemon.lock", path, false)).toBe(true);
});

test("migration preserves old sessions, never overwrites target changes and rejects conflicting homes", () => {
  const home = mkdtempSync(join(tmpdir(), "coda-home-"));
  try {
    const old = join(home, ".cgs", "agent");
    const next = join(home, ".cicori");
    mkdirSync(old, { recursive: true });
    writeFileSync(join(old, "session"), "first");
    mkdirSync(next);
    writeFileSync(join(next, "existing"), "keep");
    expect(() => migrateHome(home)).toThrow("conflict");
    expect(readFileSync(join(next, "existing"), "utf8")).toBe("keep");
    rmSync(next, { recursive: true });
    migrateHome(home);
    expect(readFileSync(join(next, "agent/session"), "utf8")).toBe("first");
    writeFileSync(join(next, "agent/session"), "second");
    migrateHome(home);
    expect(readFileSync(join(next, "agent/session"), "utf8")).toBe("second");
    expect(readFileSync(join(old, "session"), "utf8")).toBe("first");
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
});

test("migration accepts an empty or runtime-only .cicori target and keeps a backup", () => {
  const emptyHome = mkdtempSync(join(tmpdir(), "coda-empty-"));
  try {
    mkdirSync(join(emptyHome, ".cgs", "agent"), { recursive: true });
    writeFileSync(join(emptyHome, ".cgs", "agent/session"), "old");
    mkdirSync(join(emptyHome, ".cicori"));
    migrateHome(emptyHome);
    expect(readFileSync(join(emptyHome, ".cicori/agent/session"), "utf8")).toBe("old");
    expect(existsSync(join(emptyHome, ".cicori", ".coda-migrated"))).toBe(true);
  } finally {
    rmSync(emptyHome, { recursive: true, force: true });
  }

  const runtimeHome = mkdtempSync(join(tmpdir(), "coda-runtime-"));
  try {
    mkdirSync(join(runtimeHome, ".cgs", "agent"), { recursive: true });
    mkdirSync(join(runtimeHome, ".cgs", "connect"), { recursive: true });
    writeFileSync(join(runtimeHome, ".cgs", "agent/session"), "old");
    writeFileSync(join(runtimeHome, ".cgs", "connect/device-seed"), "old-seed\n");
    const runtime = join(runtimeHome, ".cicori", "connect");
    mkdirSync(runtime, { recursive: true });
    writeFileSync(join(runtime, "cloudflare-ranges.json"), "{}");
    writeFileSync(join(runtime, "device-seed"), "runtime-seed\n");
    writeFileSync(join(runtime, "inference.sqlite"), "");
    migrateHome(runtimeHome);
    expect(readFileSync(join(runtimeHome, ".cicori/agent/session"), "utf8")).toBe("old");
    expect(readFileSync(join(runtimeHome, ".cicori/connect/device-seed"), "utf8")).toBe("old-seed\n");
    const backups = readdirSync(runtimeHome).filter((name) => name.startsWith(".cicori.pre-migration-"));
    expect(backups).toHaveLength(1);
    expect(readFileSync(join(runtimeHome, backups[0]!, "connect/cloudflare-ranges.json"), "utf8")).toBe("{}");
    expect(readFileSync(join(runtimeHome, backups[0]!, "connect/device-seed"), "utf8")).toBe("runtime-seed\n");
  } finally {
    rmSync(runtimeHome, { recursive: true, force: true });
  }
});
