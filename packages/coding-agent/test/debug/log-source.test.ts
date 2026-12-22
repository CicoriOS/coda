import { afterEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { getLogPath, localDay, removeWithRetries } from "@oh-my-pi/pi-utils";
import { createDebugLogSource } from "@oh-my-pi/pi-coding-agent/debug/log-source";

const originalXdgStateHome = process.env.XDG_STATE_HOME;
let cleanupRoot: string | undefined;

afterEach(async () => {
	if (originalXdgStateHome === undefined) delete process.env.XDG_STATE_HOME;
	else process.env.XDG_STATE_HOME = originalXdgStateHome;
	if (cleanupRoot) {
		await removeWithRetries(cleanupRoot);
		cleanupRoot = undefined;
	}
});

describe("debug log source", () => {
	it("starts with today's log and loads older same-day PID logs newest-first", async () => {
		cleanupRoot = await fs.mkdtemp(path.join(os.tmpdir(), "omp-debug-log-source-"));
		const xdgStateHome = path.join(cleanupRoot, "state");
		await fs.mkdir(path.join(xdgStateHome, "coda"), { recursive: true });
		process.env.XDG_STATE_HOME = xdgStateHome;
		const logsDir = path.dirname(getLogPath());
		await fs.mkdir(logsDir, { recursive: true });
		const today = localDay(new Date());
		const older = `omp.${today}.4242.log`;
		await Bun.write(path.join(logsDir, older), '{"pid":4242,"message":"older pid log"}\n');
		await Bun.write(getLogPath(), '{"pid":0,"message":"current pid log"}\n');

		const viewer = await createDebugLogSource();
		expect(await viewer.getInitialText()).toContain("current pid log");
		expect(viewer.hasOlderLogs()).toBe(true);
		expect(await viewer.loadOlderLogs(3)).toContain("older pid log");
		expect(viewer.hasOlderLogs()).toBe(false);
	});
});
