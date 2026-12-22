import * as jsc from "bun:jsc";
import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { RawSseDebugBuffer } from "../../../packages/coding-agent/src/debug/raw-sse-buffer";
import { getLogsDir, localDay, logger, removeWithRetries } from "@oh-my-pi/pi-utils";
import { type ReportEntry, collectMemoryStats, collectReport, packReport, startCpuProfile } from "../report";

const originalXdgStateHome = process.env.XDG_STATE_HOME;
const originalHome = process.env.HOME;
const originalUserProfile = process.env.USERPROFILE;
const tmpEnvNames = ["TMPDIR", "TMP", "TEMP"] as const;
const originalTmpEnv = tmpEnvNames.map(name => process.env[name]);
let cleanupRoot: string | undefined;

function restoreEnv(name: string, value: string | undefined): void {
	if (value === undefined) delete process.env[name];
	else process.env[name] = value;
}

async function isolateRoot(prefix: string): Promise<string> {
	cleanupRoot = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
	if (process.platform === "linux" || process.platform === "darwin") {
		const xdgStateHome = path.join(cleanupRoot, "state");
		await fs.mkdir(path.join(xdgStateHome, "coda"), { recursive: true });
		process.env.XDG_STATE_HOME = xdgStateHome;
	} else {
		process.env.HOME = cleanupRoot;
		process.env.USERPROFILE = cleanupRoot;
	}
	for (const name of tmpEnvNames) process.env[name] = cleanupRoot;
	return cleanupRoot;
}

afterEach(async () => {
	vi.restoreAllMocks();
	restoreEnv("XDG_STATE_HOME", originalXdgStateHome);
	restoreEnv("HOME", originalHome);
	restoreEnv("USERPROFILE", originalUserProfile);
	tmpEnvNames.forEach((name, index) => restoreEnv(name, originalTmpEnv[index]));
	if (cleanupRoot) {
		await removeWithRetries(cleanupRoot);
		cleanupRoot = undefined;
	}
});

function entry(entries: readonly ReportEntry[], name: string) {
	return entries.find(candidate => candidate.name === name);
}

describe("diagnostic report", () => {
	it("absorbs every diagnostic source and redacts credentials across them", async () => {
		const root = await isolateRoot("coda-report-");
		const agentDir = path.join(root, "agent");
		const home = path.join(root, "home");
		await fs.mkdir(agentDir, { recursive: true });
		await fs.mkdir(home, { recursive: true });
		const sessionFile = path.join(root, "session.jsonl");
		const credential = `sk-ant-ort01-${crypto.randomUUID()}`;
		const message = { role: "user", content: [{ type: "text", text: "</pre><script>unsafe()</script>" }], token: credential };
		await Bun.write(
			sessionFile,
			'{"type":"session","version":3,"id":"main-session","cwd":"/"}\n' +
				JSON.stringify({ type: "message", message }) +
				'\n{"token":"truncated-secret',
		);
		await Bun.write(path.join(root, "session", "artifact.txt"), `artifact ${credential}`);
		await Bun.write(path.join(agentDir, "config.yml"), `api_key: ${credential}\n`);
		const heap = jsc.heapStats();
		vi.spyOn(jsc, "heapStats").mockReturnValue({
			...heap,
			objectTypeCounts: { [credential]: 1 },
			protectedObjectTypeCounts: { [credential]: 1 },
		});
		const buffer = new RawSseDebugBuffer();
		buffer.recordEvent({
			event: "message",
			data: `{"secret":"${credential}"}`,
			raw: ["event: message", `data: {"secret":"${credential}"}`],
		});

		const entries = await collectReport({
			agentDir,
			home,
			sessionPath: sessionFile,
			settings: { apiKey: credential, nested: { token: credential } },
			rawSseText: buffer.toRawText(),
			cpuProfile: { data: JSON.stringify({ nodes: [], samples: [] }), markdown: "# CPU Profile Summary" },
			memoryStats: collectMemoryStats(),
			workProfile: { folded: "main;work 1", summary: "# Work", svg: "<svg/>", totalMs: 1, sampleCount: 1 },
		});
		const names = entries.map(candidate => candidate.name);
		expect(names).toEqual(
			expect.arrayContaining([
				"session.jsonl",
				"session.html",
				"artifacts/artifact.txt",
				"config.json",
				"raw-sse.txt",
				"profile.cpuprofile",
				"profile.md",
				"memory.json",
				"work.folded",
				"work.md",
				"work.svg",
				"system.json",
				"env.json",
				"system-summary.json",
			]),
		);
		expect(names).not.toContain("heap.heapsnapshot");
		const html = entry(entries, "session.html")!.bytes.toString("utf8");
		expect(html).toContain("&lt;script&gt;unsafe()&lt;/script&gt;");
		expect(html).not.toContain("<script");
		expect(html).not.toContain("truncated-secret");
		for (const candidate of entries) {
			expect(candidate.bytes.toString("utf8")).not.toContain(credential);
		}
		const memory = JSON.parse(entry(entries, "memory.json")!.bytes.toString("utf8")) as {
			process: Record<string, unknown>;
			heap: Record<string, unknown>;
		};
		for (const section of [memory.process, memory.heap]) {
			for (const value of Object.values(section)) {
				expect(typeof value).toBe("number");
				expect(Number.isFinite(value)).toBe(true);
			}
		}
		expect(memory.process.rss).toBeGreaterThan(0);
		expect(memory.heap.heapSize).toBeGreaterThan(0);
		await packReport(entries);
	});

	it("bundles only the current session's artifact subtree, not co-located sessions", async () => {
		const root = await isolateRoot("coda-report-sessions-");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(agentDir, { recursive: true });
		const sessionsDir = path.join(root, "sessions");
		await fs.mkdir(sessionsDir, { recursive: true });
		const sessionFile = path.join(sessionsDir, "2026-08-15T00-00-00_CURRENT.jsonl");
		await Bun.write(sessionFile, '{"type":"session","version":3,"id":"CURRENT","cwd":"/"}\n');
		const artifactsDir = sessionFile.slice(0, -6);
		await fs.mkdir(path.join(artifactsDir, "SubTask"), { recursive: true });
		await Bun.write(path.join(artifactsDir, "SubTask.jsonl"), '{"type":"session","id":"SubTask"}\n');
		await Bun.write(path.join(artifactsDir, "SubTask", "NestedTask.jsonl"), '{"type":"session","id":"NestedTask"}\n');
		await Bun.write(
			path.join(sessionsDir, "2026-08-10T00-00-00_OTHERA.jsonl"),
			'{"type":"session","secret":"[REDACTED:SECRET]"}\n',
		);
		await Bun.write(
			path.join(sessionsDir, "2026-08-12T00-00-00_OTHERB.jsonl"),
			'{"type":"session","secret":"[REDACTED:SECRET]"}\n',
		);

		const entries = await collectReport({ agentDir, home: root, sessionPath: sessionFile });
		const names = entries.map(candidate => candidate.name);
		expect(names).toContain("artifacts/SubTask.jsonl");
		expect(names).toContain("artifacts/SubTask/NestedTask.jsonl");
		expect(names.some(name => name.includes("OTHERA") || name.includes("OTHERB"))).toBe(false);
		await packReport(entries);
	});

	it("collects same-day process logs and session/subagent records past the per-file tail", async () => {
		const root = await isolateRoot("coda-report-logs-");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(agentDir, { recursive: true });
		const logsDir = getLogsDir();
		await fs.mkdir(logsDir, { recursive: true });
		const sessionFile = path.join(root, "session-main.jsonl");
		await Bun.write(
			sessionFile,
			'{"type":"title","v":1,"title":"t","updatedAt":"2026-01-01T00:00:00.000Z","pad":""}\n' +
				'{"type":"session","version":3,"id":"main-session","cwd":"/"}\n',
		);
		await Bun.write(
			path.join(root, "session-main", "0-Worker.jsonl"),
			'{"type": "session", "version": 3, "id": "sub-session", "cwd": "/"}\n',
		);
		await Bun.write(
			path.join(root, "session-main", "local", "copied.jsonl"),
			'{"type":"session","version":3,"id":"copied-session","cwd":"/"}\n',
		);
		const record = (message: string, sessionId?: string) =>
			JSON.stringify({ level: "warn", pid: 4242, message, ...(sessionId ? { sessionId } : {}) });
		const lines = [
			record("main early", "main-session"),
			record("subagent early", "sub-session"),
			record("other session", "other-session"),
			record("copied artifact's session", "copied-session"),
			record("nested only").replace("}", ',"detail":{"sessionId":"main-session"}}'),
			...Array.from({ length: 1500 }, (_, i) => record(`filler ${i}`)),
			record("main late", "main-session"),
		];
		await Bun.write(path.join(logsDir, `omp.${localDay(new Date())}.4242.log`), `${lines.join("\n")}\n`);

		const entries = await collectReport({ agentDir, home: root, sessionPath: sessionFile });
		expect(entry(entries, "logs.txt")!.bytes.toString("utf8")).not.toContain("main early");
		const sessionLogs = entry(entries, "session-logs.txt")!.bytes.toString("utf8");
		expect(
			sessionLogs
				.split("\n")
				.filter(Boolean)
				.map(line => JSON.parse(line).message),
		).toEqual(["main early", "subagent early", "main late"]);
	});

	it("keeps the 2 MB tail cap on logs.txt while session-logs keeps the matching record", async () => {
		const root = await isolateRoot("coda-report-tail-");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(agentDir, { recursive: true });
		const logsDir = getLogsDir();
		await fs.mkdir(logsDir, { recursive: true });
		const sessionFile = path.join(root, "session-main.jsonl");
		await Bun.write(sessionFile, '{"type":"session","version":3,"id":"main-session","cwd":"/"}\n');
		const big = JSON.stringify({ level: "warn", message: "big", pad: "x".repeat(3 * 1024 * 1024) });
		const last = JSON.stringify({ level: "warn", message: "last", sessionId: "main-session" });
		await Bun.write(path.join(logsDir, `omp.${localDay(new Date())}.4242.log`), `${big}\n${last}\n`);

		const entries = await collectReport({ agentDir, home: root, sessionPath: sessionFile });
		const logsText = entry(entries, "logs.txt")!.bytes.toString("utf8");
		expect(logsText).not.toContain('"message":"big"');
		expect(logsText).toContain('"message":"last"');
		expect(entry(entries, "session-logs.txt")!.bytes.toString("utf8").trim()).toBe(last);
	});

	it("includes this process's records still buffered by the batching file transport", async () => {
		const root = await isolateRoot("coda-report-buffered-");
		const agentDir = path.join(root, "agent");
		await fs.mkdir(agentDir, { recursive: true });
		const logsDir = getLogsDir();
		logger.setTransports({ console: false, file: logsDir });
		const marker = `report-buffered-${crypto.randomUUID()}`;
		logger.debug("report bundle buffered probe", { marker });

		const entries = await collectReport({ agentDir, home: root }).finally(() => logger.setTransports({ file: true }));
		expect(entry(entries, "logs.txt")?.bytes.toString("utf8") ?? "").toContain(marker);
	});

	it("starts and stops CPU profiling under Bun", async () => {
		const session = await startCpuProfile();
		let acc = 0;
		for (let i = 0; i < 10_000; i++) acc += i;
		expect(acc).toBeGreaterThan(0);
		const profile = await session.stop();
		const parsed = JSON.parse(profile.data) as { nodes: unknown[] };
		expect(Array.isArray(parsed.nodes)).toBe(true);
		expect(parsed.nodes.length).toBeGreaterThan(0);
		expect(profile.markdown.length).toBeGreaterThan(0);
	});
});
