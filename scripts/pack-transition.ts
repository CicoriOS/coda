#!/usr/bin/env bun
// Input: an unpacked, trusted build of the final old-line package. Never changes
// the source package, chooses its release number, contacts npm or publishes.
import { chmod, copyFile, cp, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const [input, output] = process.argv.slice(2);
if (!input || !output) throw new Error("Usage: pack-transition.ts <legacy-package-dir> <output-dir>");
const meta = await Bun.file(join(input, "package.json")).json();
if (meta.name !== "@cicori/cgs" || !/^19\.\d+\.\d+-cgs\.\d+(?:\.\d+)?$/.test(meta.version) || meta.bin?.cgs !== "scripts/cgs.ts") {
  throw new Error("Expected a verified old-line @cicori/cgs package");
}
const stage = await mkdtemp(join(tmpdir(), "cgs-transition-"));
try {
  await cp(input, stage, { recursive: true, filter: path => !path.endsWith("node_modules") });
  const entry = "scripts/cgs.ts";
  await copyFile(join(stage, entry), join(stage, "scripts/legacy-core.ts"));
  await copyFile(join(import.meta.dir, "legacy-launcher.ts"), join(stage, entry));
  await chmod(join(stage, entry), 0o755);
  await Bun.write(join(stage, "package.json"), JSON.stringify({ ...meta, bin: { cgs: entry } }, null, 2));
  const pack = Bun.spawn([process.execPath, "pm", "pack", "--ignore-scripts", "--destination", resolve(output)], {
    cwd: stage, stdout: "inherit", stderr: "inherit",
  });
  if (await pack.exited !== 0) throw new Error("Legacy pack failed");
} finally {
  await rm(stage, { recursive: true, force: true });
}
