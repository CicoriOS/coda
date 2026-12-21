#!/usr/bin/env bun
// Included only in the final @cicori/cgs release. Its original launcher is retained
// for desktop workers, version probes and updates until the data handoff completes.
import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";
import { isatty } from "node:tty";

const root = resolve(import.meta.dir, "..");
const args = process.argv.slice(2);
const home = homedir();
const receipt = join(home, ".cicori", ".coda-migrated");
const coda = resolve(root, "../coda/scripts/coda.ts");
const version = "1.0.0";
const old = join(home, ".cgs");
const forward = (entry: string): never => {
  const command = [process.execPath, entry, ...args];
  const execve = (process as typeof process & { execve?: (file: string, argv: string[], env: NodeJS.ProcessEnv) => never }).execve;
  if (process.platform !== "win32" && execve) execve(process.execPath, command, process.env);
  const result = Bun.spawnSync(command, { stdin: "inherit", stdout: "inherit", stderr: "inherit" });
  process.exit(result.exitCode);
};
if (existsSync(receipt) && readFileSync(receipt, "utf8") === old) forward(coda);
if (args.length === 1 && ["--version", "-v"].includes(args[0]!)) {
  console.log("cgs/" + (await Bun.file(join(root, "package.json")).json()).version);
  process.exit(0);
}
if (args.length || !isatty(0) || !isatty(1) || process.env.PI_CONFIG_DIR) forward(join(root, "scripts/legacy-core.ts"));
const marker = Bun.file(join(old, "desktop.json"));
if (await marker.exists()) {
  const { desktop } = await marker.json();
  if (typeof desktop === "string" && existsSync(desktop)) forward(join(root, "scripts/legacy-core.ts"));
}
if (!existsSync(coda)) {
  console.error("CGS is now Cicori Coda. Installing @cicori/coda@" + version);
  const install = Bun.spawnSync([process.execPath, "add", "-g", "@cicori/coda@" + version], {
    stdin: "inherit", stdout: "inherit", stderr: "inherit",
  });
  if (!install.success) process.exit(install.exitCode || 1);
}
const probe = Bun.spawnSync([process.execPath, coda, "--version"]);
if (!probe.success || probe.stdout.toString().trim() !== "coda/" + version) throw new Error("Coda 1.0.0 verification failed");
const migration = Bun.spawnSync([process.execPath, coda, "migrate-home"], {
  stdout: "inherit", stderr: "inherit", env: { ...process.env, CICORI_TRANSITION_PARENT: String(process.pid) },
});
if (!migration.success) process.exit(migration.exitCode || 1);
console.error("Cicori Coda is ready. Use coda from now on; cgs remains available.");
forward(coda);
