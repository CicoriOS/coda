import { afterEach, describe, expect, it, spyOn, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import * as pluginCli from "@oh-my-pi/pi-coding-agent/cli/plugin-cli";
import * as updateCli from "@oh-my-pi/pi-coding-agent/cli/update-cli";
import { parseReportedVersion, verifyInstalledVersion } from "@oh-my-pi/pi-coding-agent/cli/update-cli";
import Update from "@oh-my-pi/pi-coding-agent/commands/update";
import { removeWithRetries } from "@oh-my-pi/pi-utils";
import type { CliConfig } from "@oh-my-pi/pi-utils/cli";

const tempDirs: string[] = [];

async function makeTempDir(): Promise<string> {
	const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-update-test-")));
	tempDirs.push(dir);
	return dir;
}

afterEach(async () => {
	vi.restoreAllMocks();

	await Promise.all(tempDirs.splice(0).map(dir => removeWithRetries(dir)));
});
const TEST_CONFIG: CliConfig = {
	bin: "omp",
	version: "0.0.0-test",
	commands: new Map(),
};

describe("update command plugin dispatch", () => {
	it("routes -l to plugin upgrade instead of the app updater", async () => {
		const pluginSpy = spyOn(pluginCli, "runPluginCommand").mockResolvedValue(undefined);
		const updateSpy = spyOn(updateCli, "runUpdateCommand").mockResolvedValue({ kind: "current" });

		const command = new Update(["-l"], TEST_CONFIG);
		await command.run();

		expect(pluginSpy).toHaveBeenCalledWith({ action: "upgrade", args: [], flags: {} });
		expect(updateSpy).not.toHaveBeenCalled();
	});

	it("keeps normal update flags on the app updater path", async () => {
		const pluginSpy = spyOn(pluginCli, "runPluginCommand").mockResolvedValue(undefined);
		const updateSpy = spyOn(updateCli, "runUpdateCommand").mockResolvedValue({ kind: "current" });

		const command = new Update(["--check", "--force"], TEST_CONFIG);
		await command.run();

		expect(updateSpy).toHaveBeenCalledWith({ force: true, check: true });
		expect(pluginSpy).not.toHaveBeenCalled();
	});
});

describe("parseReportedVersion", () => {
	it("preserves prerelease suffixes during launcher verification", () => {
		expect(parseReportedVersion("coda/18.0.6-canary.1")).toBe("18.0.6-canary.1");
		expect(parseReportedVersion("coda/18.0.5")).toBe("18.0.5");
		expect(parseReportedVersion("not a version")).toBeUndefined();
	});

	it("rejects version output from a different executable", () => {
		expect(parseReportedVersion("node/18.0.5")).toBeUndefined();
		expect(parseReportedVersion("codex/18.0.5")).toBeUndefined();
	});
});

describe("verifyInstalledVersion", () => {
	it.skipIf(process.platform === "win32")("re-resolves PATH after an install moves the launcher", async () => {
		const [first, second] = [await makeTempDir(), await makeTempDir()];
		await Bun.write(path.join(first, "coda"), "#!/bin/sh\necho coda/1.0.0\n");
		await Bun.write(path.join(second, "coda"), "#!/bin/sh\necho coda/2.0.0\n");
		await fs.chmod(path.join(first, "coda"), 0o755);
		await fs.chmod(path.join(second, "coda"), 0o755);
		const originalPath = process.env.PATH;
		process.env.PATH = [first, second, originalPath].join(path.delimiter);
		try {
			expect((await verifyInstalledVersion("2.0.0")).actual).toBe("1.0.0");
			await fs.rm(path.join(first, "coda"));
			expect(await verifyInstalledVersion("2.0.0")).toEqual({
				ok: true,
				actual: "2.0.0",
				path: path.join(second, "coda"),
			});
		} finally {
			process.env.PATH = originalPath;
		}
	});
});
