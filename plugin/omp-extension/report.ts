import { CHORUS, codaLocale, t } from "../../packages/utils/src/coda-i18n";
import { createHash, randomBytes } from "node:crypto";
import { constants, type Dirent } from "node:fs";
import fs from "node:fs/promises";
import { Session as InspectorSession } from "node:inspector/promises";
import os from "node:os";
import path from "node:path";
import { createInterface } from "node:readline";
import { Readable } from "node:stream";
import * as v8 from "node:v8";
import { createGzip } from "node:zlib";
import { type HeapStats, heapStats } from "bun:jsc";
import { getWorkProfile, type WorkProfile } from "@oh-my-pi/pi-natives";
import { getLogsDir, isEnoent, localDay, logger, PROCESS_LOG_PATTERN, VERSION } from "@oh-my-pi/pi-utils";
import { resolveAgentDir, type RoutedConnection, type RouterImpl } from "@cgscli/connect";
import { trafficFor } from "../../packages/connect/src/desktop/traffic.ts";
import { createTokenManager, TokenRevokedError, type TokenManager } from "./account.ts";

export const MAX_REPORT_BYTES = 32 * 1024 * 1024;
const TRANSCRIPT_TAIL_BYTES = 8 * 1024 * 1024;
const LOG_TAIL_BYTES = 512 * 1024;
const MAX_LOG_FILES = 6;
const MAX_LOG_LINES = 5000;
const MAX_LOG_BYTES = 2 * 1024 * 1024;
const MAX_SCREENSHOTS = 8;
const REDACTED = "[REDACTED]";
const SECRET_KEY = String.raw`(?:authorization|proxy[_-]?authorization|bearer|(?:set[_-]?)?cookies?|[\w-]*(?:password|passwd|secret(?:[_-]?key)?|credentials)|(?:[\w-]+[_-])?(?:api[_-]?key|access[_-]?token|refresh[_-]?token|session[_-]?token|id[_-]?token|auth[_-]?token|private[_-]?key|device[_-]?code|user[_-]?code|otp)|token|ticket|code[_-]?verifier|x-amz-(?:credential|signature|security-token)|signature|cgs[_-]?secret[_-]?\d+)`;
const SECRET_FIELD = new RegExp(`^${SECRET_KEY}$`, "i");
const QUOTED = String.raw`"(?:\\.|[^"\\])*"|'(?:\\.|[^'\\])*'`;
const SECRET_ASSIGNMENT = new RegExp(
	String.raw`\b(${SECRET_KEY})(["']?[ \t]*[:=][ \t]*)(\[REDACTED\]|${QUOTED}|[^\s,;&"'<>}\]]+)`,
	"gi",
);
const SECRET_ARGUMENT = new RegExp(String.raw`(--${SECRET_KEY})([\t ]+)(?:${QUOTED}|[^\s;&|]+)`, "gi");
const ESCAPES = /\x1b(?:\[[0-?]*[ -/]*[@-~]|\][^\x07\x1b]*(?:\x07|\x1b\\))/g;
const IMAGE_DATA = /^data:image\/(png|jpeg|webp|gif);base64,([A-Za-z0-9+/]+={0,2})$/;

/** Applies known credential patterns to free-form text (including strings nested in session JSON). */
export function redactDiagnosticText(text: string): string {
	return text
		.replace(ESCAPES, "")
		.replace(/-----BEGIN [A-Z ]*PRIVATE KEY-----[\s\S]*?(?:-----END [A-Z ]*PRIVATE KEY-----|$)/g, REDACTED)
		.replace(/(\b(?:set-cookie|cookie|authorization|proxy-authorization)\s*:\s*)[^\r\n]+/gi, `$1${REDACTED}`)
		.replace(/((?:^|[\t ])(?:set-cookie|cookie)\s*=\s*)(?!['"])[^\r\n]+/gim, `$1${REDACTED}`)
		.replace(/(\b(?:Bearer|Basic)\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED}`)
		.replace(
			/(?<![\w-])(?:cg[cr]_[\w-]+|sk-[\w-]{8,}|(?:gh[pousr]_|github_pat_|xox[baprs]-)[\w-]+|AKIA[A-Z0-9]{16}|eyJ[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+)/g,
			REDACTED,
		)
		.replace(/data:image\/[a-z0-9.+-]+;base64,[A-Za-z0-9+/=]+/gi, REDACTED)
		.replace(/(\b[a-z][a-z0-9+.-]*:\/\/)[^/?#\s"'@]+@/gi, `$1${REDACTED}@`)
		.replace(SECRET_ASSIGNMENT, (_match, key: string, sep: string, value: string) => {
			const quote = value[0] === '"' || value[0] === "'" ? value[0] : "";
			return `${key}${sep}${quote}${REDACTED}${quote}`;
		})
		.replace(SECRET_ARGUMENT, `$1$2${REDACTED}`);
}

function redactValue(value: unknown): unknown {
	if (typeof value === "string") return redactDiagnosticText(value);
	if (Array.isArray(value)) {
		if (value.length === 2 && typeof value[0] === "string" && SECRET_FIELD.test(value[0]))
			return [value[0], REDACTED];
		return value.map(redactValue);
	}
	if (!value || typeof value !== "object") return value;
	const pairs = Object.entries(value);
	const image = Reflect.get(value, "type") === "image";
	const key = Reflect.get(value, "key") ?? Reflect.get(value, "name");
	const secretPair = typeof key === "string" && SECRET_FIELD.test(key);
	return Object.fromEntries(
		pairs.map(([k, v]) => [
			redactDiagnosticText(k),
			SECRET_FIELD.test(k) || (image && k === "data") || (secretPair && k === "value") ? REDACTED : redactValue(v),
		]),
	);
}

export interface ReportEntry {
	name: string;
	bytes: Buffer;
}

interface ReportSource {
	name: string;
	text: string;
	jsonl?: boolean;
	json?: boolean;
}

/** Builds the exact in-memory snapshot later packed, keeping JSON/JSONL valid and omitting truncated/malformed records. */
export function buildReportManifest(sources: readonly ReportSource[]): ReportEntry[] {
	return sources.map(({ name, text, jsonl, json }) => {
		if (json) {
			try {
				return { name, bytes: Buffer.from(JSON.stringify(redactValue(JSON.parse(text)), null, 2)) };
			} catch {
				return { name, bytes: Buffer.from(redactDiagnosticText(text)) };
			}
		}
		if (!jsonl) return { name, bytes: Buffer.from(redactDiagnosticText(text)) };
		const records: string[] = [];
		for (const line of text.split(/\r?\n/)) {
			if (!line.trim()) continue;
			try {
				records.push(JSON.stringify(redactValue(JSON.parse(line))));
			} catch {
				// A partially written record is untrustworthy; never fall back to copying it raw.
			}
		}
		return { name, bytes: Buffer.from(records.length ? `${records.join("\n")}\n` : "") };
	});
}

export interface CpuProfile {
	data: string;
	markdown: string;
}

export interface ProfilerSession {
	/** Stop profiling and return the profile data */
	stop(): Promise<CpuProfile>;
}

interface CpuProfileNode {
	id: number;
	callFrame?: {
		functionName?: string;
		url?: string;
		lineNumber?: number;
	};
	hitCount?: number;
	children?: number[];
}

interface CpuProfileData {
	nodes?: CpuProfileNode[];
	samples?: number[];
	timeDeltas?: number[];
	startTime?: number;
	endTime?: number;
}

function formatProfileAsMarkdown(profileJson: string): string {
	try {
		const profile = JSON.parse(profileJson) as CpuProfileData;
		const nodes = profile.nodes ?? [];
		const nodeMap = new Map<
			number,
			{ id: number; functionName: string; url: string; lineNumber: number; selfTime: number }
		>();
		for (const node of nodes) {
			nodeMap.set(node.id, {
				id: node.id,
				functionName: node.callFrame?.functionName ?? "(anonymous)",
				url: node.callFrame?.url ?? "",
				lineNumber: node.callFrame?.lineNumber ?? 0,
				selfTime: 0,
			});
		}
		const samples = profile.samples ?? [];
		const timeDeltas = profile.timeDeltas ?? [];
		for (let i = 0; i < samples.length; i++) {
			const nodeId = samples[i];
			const info = nodeId !== undefined ? nodeMap.get(nodeId) : undefined;
			if (info) info.selfTime += timeDeltas[i] ?? 0;
		}
		const sorted = Array.from(nodeMap.values())
			.filter(n => n.selfTime > 0 && n.functionName !== "(root)" && n.functionName !== "(idle)")
			.sort((a, b) => b.selfTime - a.selfTime)
			.slice(0, 30);
		if (sorted.length === 0) return "# CPU Profile Summary\n\nNo significant CPU activity recorded.";
		const totalTime = sorted.reduce((sum, n) => sum + n.selfTime, 0);
		const lines = [
			"# CPU Profile Summary",
			"",
			`Total profiled time: ${(totalTime / 1000).toFixed(1)}ms`,
			"",
			"## Top Functions by Self Time",
			"",
			"| Function | Self Time (ms) | % | Location |",
			"|----------|----------------|---|----------|",
		];
		for (const node of sorted) {
			lines.push(
				`| ${node.functionName} | ${(node.selfTime / 1000).toFixed(1)} | ${((node.selfTime / totalTime) * 100).toFixed(1)}% | ${node.url ? `${node.url}:${node.lineNumber}` : "-"} |`,
			);
		}
		return lines.join("\n");
	} catch {
		return "# CPU Profile Summary\n\nFailed to parse profile data.";
	}
}

export async function startCpuProfile(): Promise<ProfilerSession> {
	try {
		v8.setFlagsFromString("--allow-natives-syntax");
	} catch {}
	const session = new InspectorSession();
	session.connect();
	await session.post("Profiler.enable");
	await session.post("Profiler.setSamplingInterval", { interval: 100 });
	await session.post("Profiler.start");
	return {
		async stop(): Promise<CpuProfile> {
			const result = await session.post("Profiler.stop");
			await session.post("Profiler.disable");
			session.disconnect();
			const data = JSON.stringify(result.profile, null, 2);
			return { data, markdown: formatProfileAsMarkdown(data) };
		},
	};
}

/** Numeric-only process and heap statistics for memory reports, without heap contents. */
export interface MemoryStats {
	process: NodeJS.MemoryUsage;
	heap: Pick<
		HeapStats,
		| "heapSize"
		| "heapCapacity"
		| "extraMemorySize"
		| "objectCount"
		| "protectedObjectCount"
		| "globalObjectCount"
		| "protectedGlobalObjectCount"
	>;
}

export function collectMemoryStats(): MemoryStats {
	Bun.gc(true);
	const heap = heapStats();
	return {
		process: process.memoryUsage(),
		heap: {
			heapSize: heap.heapSize,
			heapCapacity: heap.heapCapacity,
			extraMemorySize: heap.extraMemorySize,
			objectCount: heap.objectCount,
			protectedObjectCount: heap.protectedObjectCount,
			globalObjectCount: heap.globalObjectCount,
			protectedGlobalObjectCount: heap.protectedGlobalObjectCount,
		},
	};
}

function beneath(root: string, file: string): boolean {
	const relative = path.relative(root, file);
	return !!relative && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative);
}

async function readTail(file: string, max: number): Promise<{ text: string; truncated: boolean }> {
	// O_NOFOLLOW complements realpath checks and O_NONBLOCK avoids blocking on a FIFO substituted for a file.
	const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		const stat = await handle.stat();
		if (!stat.isFile()) throw new Error("report_invalid_session");
		const offset = Math.max(0, stat.size - max);
		const buffer = Buffer.allocUnsafe(stat.size - offset);
		let read = 0;
		while (read < buffer.length) {
			const { bytesRead } = await handle.read(buffer, read, buffer.length - read, offset + read);
			if (!bytesRead) break;
			read += bytesRead;
		}
		const newline = offset ? buffer.subarray(0, read).indexOf(10) : -1;
		return {
			text: buffer.toString("utf8", offset ? (newline < 0 ? read : newline + 1) : 0, read),
			truncated: offset > 0,
		};
	} finally {
		await handle.close();
	}
}

async function sessionHeader(file: string): Promise<string> {
	const handle = await fs.open(file, constants.O_RDONLY | (constants.O_NOFOLLOW ?? 0) | (constants.O_NONBLOCK ?? 0));
	try {
		if (!(await handle.stat()).isFile()) throw new Error("report_invalid_session");
		const prefix = Buffer.allocUnsafe(64 * 1024);
		const { bytesRead } = await handle.read(prefix, 0, prefix.length, 0);
		const head = prefix.subarray(0, bytesRead);
		const end = head.indexOf(10);
		let parsed = JSON.parse(head.toString("utf8", 0, end < 0 ? bytesRead : end));
		// Current omp puts a mutable title slot before the session header; older sessions start at the header.
		if (end >= 0 && parsed?.type === "title" && parsed.v === 1) {
			const start = end + 1;
			const headerEnd = head.indexOf(10, start);
			parsed = JSON.parse(head.toString("utf8", start, headerEnd < 0 ? bytesRead : headerEnd));
		}
		if (parsed?.type !== "session" || typeof parsed.id !== "string" || !parsed.id)
			throw new Error("report_invalid_session");
		return parsed.id;
	} finally {
		await handle.close();
	}
}

async function desktopSession(root: string, sessionPath?: string, sessionId?: string): Promise<string> {
	const canonicalRoot = await fs.realpath(root);
	if (sessionPath && path.isAbsolute(sessionPath)) {
		const file = await fs.realpath(sessionPath);
		if (
			beneath(canonicalRoot, file) &&
			file.endsWith(".jsonl") &&
			(!sessionId || (await sessionHeader(file)) === sessionId)
		)
			return file;
	} else if (!sessionPath && sessionId) {
		// Sessions use a workspace bucket and a `<timestamp>_<id>.jsonl` filename. Verify the ID in the actual file.
		const entries = await fs.readdir(canonicalRoot, { recursive: true, withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile() || (entry.name !== `${sessionId}.jsonl` && !entry.name.endsWith(`_${sessionId}.jsonl`)))
				continue;
			const file: string = await fs.realpath(path.join(entry.parentPath, entry.name)).catch(() => "");
			if (file && beneath(canonicalRoot, file) && (await sessionHeader(file).catch(() => "")) === sessionId)
				return file;
		}
	}
	throw new Error("report_invalid_session");
}

const LOG_NAME = /^(?:cgs\.\d{4}-\d{2}-\d{2}\.\d+|(?:omp|cgsconnect|daemon)(?:[.-][\w.-]+)?)\.log(?:\.\d+)?$/i;

async function recentLogs(roots: readonly string[]): Promise<string[]> {
	const candidates = new Map<string, number>();
	for (const root of new Set(roots)) {
		const canonical = await fs.realpath(root).catch(() => undefined);
		if (!canonical) continue;
		for (const entry of await fs.readdir(canonical, { withFileTypes: true }).catch(() => [])) {
			if (!entry.isFile() || !LOG_NAME.test(entry.name)) continue;
			const file = path.join(canonical, entry.name);
			const stat = await fs.lstat(file).catch(() => undefined);
			if (stat?.isFile()) candidates.set(file, stat.mtimeMs);
		}
	}
	return [...candidates]
		.sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
		.slice(0, MAX_LOG_FILES)
		.map(([file]) => file);
}

export interface ReportContext {
	error_code: string;
	connection_id?: string | null;
	generation?: number | null;
	request_id?: string | null;
	session_id?: string;
}

function lastLines(text: string, startsMidLine: boolean, n: number): string {
	const lines = text.split("\n");
	if (startsMidLine) lines.shift();
	return lines.slice(-n).join("\n");
}

function sanitizeEnv(env: NodeJS.ProcessEnv): Record<string, string> {
	const sensitive = /key|secret|token|pass|auth|credential|api|private/i;
	const result: Record<string, string> = {};
	for (const [key, value] of Object.entries(env)) {
		if (value === undefined) continue;
		result[key] = sensitive.test(key) ? REDACTED : redactDiagnosticText(value);
	}
	return result;
}

async function collectSystemInfo(): Promise<Record<string, unknown>> {
	let cpuModel = "Unknown CPU";
	try {
		cpuModel = os.cpus()[0]?.model ?? cpuModel;
	} catch {
		// Keep diagnostic collection best-effort when CPU probing fails.
	}
	const shell = process.env.SHELL ?? process.env.ComSpec ?? "unknown";
	const terminal = process.env.TERM_PROGRAM ?? process.env.TERM;
	let osStr = `${os.type()} ${os.release()} (${os.platform()})`;
	if (os.platform() === "darwin") {
		const names: Record<number, string> = {
			25: "Tahoe",
			24: "Sequoia",
			23: "Sonoma",
			22: "Ventura",
			21: "Monterey",
			20: "Big Sur",
		};
		const name = names[Number.parseInt(os.release().split(".")[0] ?? "", 10)];
		if (name) osStr = `${osStr} ${name}`;
	}
	return {
		os: osStr,
		arch: os.arch(),
		cpu: cpuModel,
		memory: { total: os.totalmem(), free: os.freemem() },
		versions: { app: VERSION, bun: Bun.version, node: process.version },
		cwd: process.cwd(),
		shell,
		terminal,
	};
}

function archiveSegment(segment: string): string {
	return segment.replace(/[^A-Za-z0-9_.-]/g, "_").replace(/^\.+$/, "_") || "_";
}

async function collectArtifacts(sessionFile: string): Promise<ReportSource[]> {
	const root = sessionFile.slice(0, -6);
	const sources: ReportSource[] = [];
	async function walk(dir: string, relative: string[]): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		entries.sort((a, b) => a.name.localeCompare(b.name));
		for (const entry of entries) {
			const entryPath = path.join(dir, entry.name);
			const segments = [...relative, archiveSegment(entry.name)];
			if (entry.isDirectory()) {
				await walk(entryPath, segments);
				continue;
			}
			if (!entry.isFile()) continue;
			try {
				const stat = await fs.lstat(entryPath);
				if (!stat.isFile()) continue;
				const text = await Bun.file(entryPath).text();
				sources.push({ name: `artifacts/${segments.join("/")}`, text, jsonl: entry.name.endsWith(".jsonl") });
			} catch {
				// Skip files we cannot read.
			}
		}
	}
	await walk(root, []);
	return sources;
}

async function collectSessionIds(sessionFile: string, sessionId: string): Promise<Set<string>> {
	const ids = new Set<string>([sessionId]);
	async function walk(dir: string): Promise<void> {
		let entries: Dirent[];
		try {
			entries = await fs.readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		const fileNames = new Set<string>();
		const directories = new Set<string>();
		for (const entry of entries) {
			if (entry.isFile()) fileNames.add(entry.name);
			else if (entry.isDirectory()) directories.add(entry.name);
		}
		for (const name of [...fileNames].sort()) {
			if (!name.endsWith(".jsonl") || name.includes(".bak") || name.startsWith("__advisor")) continue;
			const file = path.join(dir, name);
			const id = await sessionHeader(file).catch(() => undefined);
			if (id) ids.add(id);
			const agentId = name.slice(0, -6);
			if (directories.has(agentId)) await walk(path.join(dir, agentId));
		}
	}
	await walk(sessionFile.slice(0, -6));
	return ids;
}

async function collectSameDayLogs(sessionIds: ReadonlySet<string>): Promise<{ tails: string; sessionLines: string }> {
	logger.flush();
	const logsDir = getLogsDir();
	const today = localDay(new Date());
	const sameDay: Array<{ name: string; mtimeMs: number }> = [];
	try {
		const entries = await fs.readdir(logsDir, { withFileTypes: true });
		for (const entry of entries) {
			if (!entry.isFile()) continue;
			const match = PROCESS_LOG_PATTERN.exec(entry.name);
			if (!match || match[1] !== today) continue;
			try {
				const stat = await fs.stat(path.join(logsDir, entry.name));
				sameDay.push({ name: entry.name, mtimeMs: stat.mtimeMs });
			} catch {
				// File may have rotated away between readdir and stat.
			}
		}
	} catch {
		return { tails: "", sessionLines: "" };
	}
	sameDay.sort((a, b) => a.mtimeMs - b.mtimeMs);
	const chunks: string[] = [];
	const sessionLines: string[] = [];
	const decoder = new TextDecoder();
	for (const { name } of sameDay) {
		const filePath = path.join(logsDir, name);
		let bytes: Uint8Array;
		try {
			bytes = await fs.readFile(filePath);
		} catch (err) {
			if (isEnoent(err)) continue;
			throw err;
		}
		const tailStart = Math.max(0, bytes.length - MAX_LOG_BYTES);
		const text = lastLines(decoder.decode(bytes.subarray(tailStart)), tailStart > 0, 1000);
		if (text) chunks.push(`===== ${name} =====\n${text}`);
		if (sessionIds.size === 0) continue;
		const lines = decoder.decode(bytes).split("\n");
		for (const line of lines) {
			if (!line.includes('"sessionId":')) continue;
			try {
				const { sessionId } = JSON.parse(line) as { sessionId?: unknown };
				if (typeof sessionId === "string" && sessionIds.has(sessionId)) sessionLines.push(line);
			} catch {
				// A torn last line of a live file.
			}
		}
		if (sessionLines.length > MAX_LOG_LINES) sessionLines.splice(0, sessionLines.length - MAX_LOG_LINES);
	}
	return { tails: chunks.join("\n\n"), sessionLines: sessionLines.join("\n") };
}

async function collectConfig(agentDir: string, settings?: Record<string, unknown>): Promise<ReportSource | undefined> {
	if (settings) return { name: "config.json", text: JSON.stringify(settings), json: true };
	const files: Record<string, string> = {};
	for (const name of ["config.yml", "settings.json"]) {
		try {
			files[name] = await Bun.file(path.join(agentDir, name)).text();
		} catch (err) {
			if (!isEnoent(err)) throw err;
		}
	}
	if (Object.keys(files).length === 0) return undefined;
	return { name: "config.json", text: JSON.stringify({ files }), json: true };
}

export interface CollectReportOptions {
	agentDir: string;
	home: string;
	sessionPath?: string;
	sessionId?: string;
	sidecarLog?: string;
	desktopVersion?: string;
	context?: ReportContext;
	desktop?: boolean;
	settings?: Record<string, unknown>;
	rawSseText?: string;
	cpuProfile?: CpuProfile;
	memoryStats?: MemoryStats;
	workProfile?: WorkProfile;
}

export async function collectReport(options: CollectReportOptions): Promise<ReportEntry[]> {
	const sources: ReportSource[] = [];
	let sessionId: string | undefined;
	let sessionFile: string | undefined;
	let sessionTruncated = false;
	if (options.sessionPath || options.sessionId) {
		try {
			sessionFile = options.desktop
				? await desktopSession(path.join(options.agentDir, "sessions"), options.sessionPath, options.sessionId)
				: await fs.realpath(options.sessionPath!);
			if (!sessionFile.endsWith(".jsonl")) throw new Error("report_invalid_session");
			sessionId = await sessionHeader(sessionFile);
			const tail = await readTail(sessionFile, TRANSCRIPT_TAIL_BYTES);
			sessionTruncated = tail.truncated;
			sources.push({ name: "session.jsonl", text: tail.text, jsonl: true });
		} catch {
			throw new Error("report_invalid_session");
		}
	}
	if (sessionFile) sources.push(...(await collectArtifacts(sessionFile)));
	const logs = await recentLogs([
		getLogsDir(),
		path.join(options.home, "logs"),
		path.join(path.dirname(options.agentDir), "logs"),
		path.join(options.agentDir, "logs"),
	]);
	for (const [i, file] of logs.entries()) {
		const tail = await readTail(file, LOG_TAIL_BYTES).catch(() => undefined);
		if (tail?.text) {
			const kind = path.basename(file).split(/[.-]/, 1)[0]!.toLowerCase();
			sources.push({ name: `logs/${i + 1}-${kind}.log`, text: tail.text });
		}
	}
	if (options.sidecarLog) {
		const tail = await readTail(options.sidecarLog, LOG_TAIL_BYTES).catch(() => undefined);
		if (tail?.text) sources.push({ name: "logs/sidecar.log", text: tail.text });
	}
	const sessionIds = sessionFile && sessionId ? await collectSessionIds(sessionFile, sessionId) : new Set<string>();
	const sameDay = await collectSameDayLogs(sessionIds);
	if (sameDay.tails) sources.push({ name: "logs.txt", text: sameDay.tails });
	if (sameDay.sessionLines) sources.push({ name: "session-logs.txt", text: sameDay.sessionLines, jsonl: true });
	const config = await collectConfig(options.agentDir, options.settings);
	if (config) sources.push(config);
	if (options.rawSseText && options.rawSseText.trim().length > 0) {
		sources.push({ name: "raw-sse.txt", text: options.rawSseText });
	}
	if (options.cpuProfile) {
		sources.push({ name: "profile.cpuprofile", text: options.cpuProfile.data, json: true });
		sources.push({ name: "profile.md", text: options.cpuProfile.markdown });
	}
	if (options.memoryStats) {
		sources.push({ name: "memory.json", text: JSON.stringify(options.memoryStats), json: true });
	}
	if (options.workProfile) {
		sources.push({ name: "work.folded", text: options.workProfile.folded });
		sources.push({ name: "work.md", text: options.workProfile.summary });
		if (options.workProfile.svg) sources.push({ name: "work.svg", text: options.workProfile.svg });
	}
	sources.push({ name: "system.json", text: JSON.stringify(await collectSystemInfo()), json: true });
	sources.push({ name: "env.json", text: JSON.stringify(sanitizeEnv(process.env)), json: true });
	const context = options.context;
	const safeId = (v: unknown) => (typeof v === "string" && /^[\w-]{1,128}$/.test(v) ? redactDiagnosticText(v) : null);
	sources.push({
		name: "system-summary.json",
		text: `${JSON.stringify(
			{
				platform: process.platform,
				arch: process.arch,
				os_release: os.release(),
				logical_cpu_count: os.availableParallelism(),
				memory_bytes: os.totalmem(),
				runtime: process.versions.bun ? `bun/${process.versions.bun}` : `node/${process.versions.node}`,
				...(options.desktopVersion ? { desktop_version: options.desktopVersion } : {}),
				session_id: safeId(sessionId ?? context?.session_id),
				session_tail_only: sessionTruncated,
				...(context
					? {
							interruption: {
								error_code: safeId(context.error_code),
								connection_id: safeId(context.connection_id),
								generation: Number.isSafeInteger(context.generation) ? context.generation : null,
								request_id: safeId(context.request_id),
							},
						}
					: {}),
			},
			null,
			2,
		)}\n`,
	});
	const entries = buildReportManifest(sources);
	const session = entries.find(entry => entry.name === "session.jsonl");
	if (session) {
		// Render only the already-redacted, complete records included in this archive.
		const html = [
			`<!doctype html><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'">`,
			"<title>Session</title><style>pre{white-space:pre-wrap;overflow-wrap:anywhere}</style>",
		];
		for (const line of session.bytes.toString("utf8").split("\n")) {
			if (!line) continue;
			const record = JSON.parse(line);
			const label = record?.message?.role ?? record?.type;
			const content = record?.message?.content;
			html.push("<article><b>", Bun.escapeHTML(typeof label === "string" ? label : ""), "</b><pre>");
			if (Array.isArray(content)) {
				for (const block of content) {
					html.push(Bun.escapeHTML(typeof block?.text === "string" ? block.text : JSON.stringify(block)), "\n");
				}
			} else {
				html.push(Bun.escapeHTML(typeof content === "string" ? content : line));
			}
			html.push("</pre></article>");
		}
		entries.push({ name: "session.html", bytes: Buffer.from(html.join("")) });
	}
	return entries;
}

export interface ReportChallenge {
	challenge: string;
	difficulty: number;
	expires_at: string;
}

/** Common native SHA-256 proof solver; yield between batches so the CLI and worker can still be stopped. */
export async function solvePow(
	challenge: string,
	fpHash: string,
	difficulty: number,
	expiresAt = Infinity,
): Promise<string> {
	if (!Number.isInteger(difficulty) || difficulty < 0 || difficulty > 28) throw new Error("report_invalid_response");
	const prefix = createHash("sha256").update(`${challenge}:${fpHash}:`);
	const zeroBytes = difficulty >>> 3;
	const remainingBits = difficulty & 7;
	for (let i = 0; ; i++) {
		if ((i & 4095) === 0) {
			if (Date.now() >= expiresAt) throw new Error("report_challenge_expired");
			if (i > 0) await new Promise<void>(resolve => setImmediate(resolve));
		}
		const nonce = i.toString(16);
		const digest = prefix.copy().update(nonce).digest();
		let j = 0;
		while (j < zeroBytes && digest[j] === 0) j++;
		if (j === zeroBytes && (remainingBits === 0 || digest[j]! < 1 << (8 - remainingBits))) return nonce;
	}
}

function tarHeader(entry: ReportEntry): Buffer {
	if (!/^(?:[A-Za-z0-9_-]+\/)*[A-Za-z0-9][\w.-]*$/.test(entry.name) || entry.name.length > 100) {
		throw new Error("report_invalid_manifest");
	}
	const header = Buffer.alloc(512);
	header.write(entry.name);
	header.write("0000600\0", 100);
	header.write("0000000\0", 108);
	header.write("0000000\0", 116);
	header.write(`${entry.bytes.length.toString(8).padStart(11, "0")}\0`, 124);
	header.write("00000000000\0", 136);
	header.fill(32, 148, 156);
	header.write("0", 156);
	header.write("ustar\0" + "00", 257);
	header.write(
		`${header
			.reduce((sum, byte) => sum + byte, 0)
			.toString(8)
			.padStart(6, "0")}\0 `,
		148,
	);
	return header;
}

export async function packReport(entries: readonly ReportEntry[]): Promise<Buffer<ArrayBuffer>> {
	const pad = Buffer.alloc(1024);
	function* chunks() {
		for (const entry of entries) {
			yield tarHeader(entry);
			yield entry.bytes;
			if (entry.bytes.length % 512) yield pad.subarray(0, 512 - (entry.bytes.length % 512));
		}
		yield pad;
	}

	const tar = Readable.from(chunks(), { objectMode: false });
	const gzip = createGzip();
	tar.on("error", error => gzip.destroy(error));
	const output: Buffer[] = [];
	let size = 0;
	try {
		for await (const chunk of tar.pipe(gzip)) {
			size += chunk.length;
			if (size > MAX_REPORT_BYTES) throw new Error("report_too_large");
			output.push(chunk);
		}
	} finally {
		tar.destroy();
		gzip.destroy();
	}
	return Buffer.concat(output, size);
}

export interface ReportReceipt {
	ticket_id: number;
	ticket_no: string;
}

// Scoped to one confirmed dialog. No credentials or signed URLs are retained.
interface ReportProgress {
	pending?: {
		baseUrl: string;
		userId: number | undefined;
		orgId: number | undefined;
		entries: readonly ReportEntry[];
		reportId: string;
		archive?: Buffer<ArrayBuffer>;
	};
}

interface UploadOptions {
	entries: readonly ReportEntry[];
	progress?: ReportProgress;
	title: string;
	body: string;
	orgId?: number;
	fetchApi: RouterImpl["fetch"];
	startConnection: RouterImpl["startConnection"];
	fetchUpload?: (request: Request) => Promise<Response>;
	logFailure?: (message: string) => void;
	logRoute?: (message: string) => void;
	getAccount: () => Promise<{ baseUrl: string; accessToken: string; userId?: number } | null>;
}

function cleanReportText(title: string, body: string) {
	const subject = redactDiagnosticText(title).trim();
	const message = redactDiagnosticText(body).trim();
	if (
		!subject ||
		!message ||
		[...subject].length > 200 ||
		[...message].length > 20_000 ||
		`${subject}${message}`.includes("\0")
	) {
		throw new Error("report_invalid_text");
	}
	return { subject, body: message };
}

async function responseJson(response: Response, diagnostic: { stage: string; code?: string }): Promise<Record<string, unknown>> {
	if (response.status === 401) throw new Error("report_not_signed_in");
	const data = await response.json().catch(() => undefined);
	if (!response.ok) {
		const code = data?.error?.code ?? data?.code;
		if (typeof code === "string" && /^[a-z][a-z_]{0,63}$/.test(code)) diagnostic.code = code;
		if (code === "report_upload_unverified" || code === "report_verification_unavailable") diagnostic.stage = "verification";
		if (code === "daily_ticket_limit_reached" || response.status === 429) throw new Error("report_rate_limited");
		throw new Error("report_request_failed");
	}
	if (!data || typeof data !== "object") throw new Error("report_invalid_response");
	return data;
}

/** Packs locally and sends only after the caller's user confirmation. Dependencies allow headless reuse and testing. */
export async function packAndUploadReport(options: UploadOptions): Promise<ReportReceipt> {
	const diagnostic: { stage: string; status?: number; code?: string } = { stage: "pack" };
	try {
		return await uploadReport(options, diagnostic);
	} catch (error) {
		if (diagnostic.status === 404 && diagnostic.code === "report_upload_not_found" && options.progress) {
			delete options.progress.pending;
		}
		options.logFailure?.(
			`report failed stage=${diagnostic.stage} status=${diagnostic.status ?? "-"} code=${diagnostic.code ?? errorCode(error)}`,
		);
		throw error;
	}
}

async function uploadReport(
	options: UploadOptions,
	diagnostic: { stage: string; status?: number; code?: string },
): Promise<ReportReceipt> {
	const description = cleanReportText(options.title, options.body);
	diagnostic.stage = "account";
	const account = await options.getAccount().catch((error: unknown) => {
		if (error instanceof TokenRevokedError) throw new Error("report_not_signed_in");
		throw error;
	});
	if (!account?.accessToken.startsWith("cgc_")) throw new Error("report_not_signed_in");
	const progress = options.progress ?? {};
	const previous = progress.pending;
	if (previous && (previous.baseUrl !== account.baseUrl || previous.userId !== account.userId)) {
		throw new Error("report_not_signed_in");
	}
	if (previous && (previous.orgId !== options.orgId ||
		previous.entries.length !== options.entries.length ||
		previous.entries.some((entry, i) => entry.name !== options.entries[i]!.name ||
			!entry.bytes.equals(options.entries[i]!.bytes)))) {
		// Editing the screenshots changes the bytes and requires a new reservation.
		delete progress.pending;
	}
	const api = async (
		stage: string,
		pathname: string,
		value: unknown,
		authenticated = false,
		send = options.fetchApi,
	) => {
		Object.assign(diagnostic, { stage, status: undefined, code: undefined });
		const request = new Request(new URL(pathname, account.baseUrl), {
			method: "POST",
			headers: {
				"content-type": "application/json",
				...(authenticated ? { authorization: `Bearer ${account.accessToken}` } : {}),
			},
			body: JSON.stringify(value),
			redirect: "error",
			signal: AbortSignal.timeout(30_000),
		});
		const { logRoute } = options;
		let attempt: { mode: "direct" | "pinned" | "relay"; route: number } | undefined;
		const logAttempt = (status: number | "-") => {
			if (attempt)
				logRoute?.(`report route stage=${stage} mode=${attempt.mode} route=${attempt.route} status=${status}`);
		};
		let response: Response;
		try {
			response = await send(
				request,
				logRoute &&
					((mode, route) => {
						// A new attempt supersedes the prior one; only the returned response has a known status.
						logAttempt("-");
						attempt = { mode, route };
					}),
			);
			diagnostic.status = response.status;
		} finally {
			logAttempt(diagnostic.status ?? "-");
		}
		return responseJson(response, diagnostic);
	};
	const org = options.orgId === undefined ? {} : { org_id: options.orgId };
	const submit = async (id: string): Promise<ReportReceipt> => {
		const receipt = await api("complete", `/cgi/client/reports/${id}/complete`, { ...description, ...org }, true);
		if (typeof receipt.ticket_no !== "string" || !receipt.ticket_no || !Number.isSafeInteger(receipt.ticket_id)) {
			throw new Error("report_invalid_response");
		}
		delete progress.pending;
		return { ticket_id: receipt.ticket_id as number, ticket_no: receipt.ticket_no };
	};
	if (progress.pending && !progress.pending.archive) return submit(progress.pending.reportId);

	diagnostic.stage = "pack";
	const archive = progress.pending?.archive ?? await packReport(options.entries);
	const sha = createHash("sha256").update(archive).digest("hex");
	const md5 = createHash("md5").update(archive).digest("base64");
	let connection: RoutedConnection | undefined;
	let presign: Record<string, unknown>;
	try {
		const challenge = await api(
			"challenge",
			"/cgi/risk/challenge",
			{ action: "support_ticket" },
			false,
			async (request, onRoute) => (connection = await options.startConnection(request, onRoute)).response,
		);
		const expires = typeof challenge.expires_at === "string" ? Date.parse(challenge.expires_at) : NaN;
		if (
			typeof challenge.challenge !== "string" ||
			typeof challenge.difficulty !== "number" ||
			!Number.isFinite(expires)
		) {
			throw new Error("report_invalid_response");
		}
		const fpHash = createHash("sha256").update(randomBytes(32)).digest("hex");
		Object.assign(diagnostic, { stage: "proof_of_work", status: undefined });
		const nonce = await solvePow(challenge.challenge, fpHash, challenge.difficulty, expires);
		presign = await api(
			progress.pending ? "renew" : "presign",
			"/cgi/client/reports/presign",
			{
				report_id: progress.pending?.reportId,
				report_type: "improvement",
				sha256: sha,
				content_md5: md5,
				size_bytes: archive.length,
				...org,
				risk: { challenge: challenge.challenge, nonce, fp_hash: fpHash },
			},
			true,
			connection!.fetch,
		);
	} finally {
		connection?.close();
	}
	if (
		typeof presign.report_id !== "string" ||
		!/^[\w-]{1,128}$/.test(presign.report_id) ||
		(progress.pending && progress.pending.reportId !== presign.report_id) ||
		typeof presign.upload_url !== "string" ||
		!presign.required_headers ||
		typeof presign.required_headers !== "object"
	) {
		throw new Error("report_invalid_response");
	}
	const uploadUrl = new URL(presign.upload_url);
	const loopbackUpload =
		uploadUrl.protocol === "http:" &&
		(uploadUrl.hostname === "127.0.0.1" || uploadUrl.hostname === "localhost" || uploadUrl.hostname === "[::1]");
	if (
		(uploadUrl.protocol !== "https:" && !loopbackUpload) ||
		uploadUrl.username ||
		uploadUrl.password ||
		uploadUrl.hash
	) {
		throw new Error("report_invalid_response");
	}
	const headers = new Headers();
	for (const [key, value] of Object.entries(presign.required_headers)) {
		if (typeof value !== "string" || !/^(?:content-type|content-length|content-md5|x-amz-checksum-sha256)$/i.test(key) ||
			headers.has(key)) {
			throw new Error("report_invalid_response");
		}
		headers.set(key, value);
	}
	if (
		headers.get("content-type") !== "application/gzip" ||
		headers.get("content-length") !== String(archive.length) ||
		(headers.has("content-md5") === headers.has("x-amz-checksum-sha256")) ||
		(headers.has("content-md5")
			? headers.get("content-md5") !== md5
			: headers.get("x-amz-checksum-sha256") !== Buffer.from(sha, "hex").toString("base64"))
	) {
		throw new Error("report_invalid_response");
	}
	progress.pending = {
		baseUrl: account.baseUrl, userId: account.userId, orgId: options.orgId,
		entries: options.entries, archive, reportId: presign.report_id,
	};
	Object.assign(diagnostic, { stage: "upload", status: undefined });
	const uploaded = await (options.fetchUpload ?? fetch)(
		new Request(uploadUrl, {
			method: "PUT",
			headers,
			body: archive,
			redirect: "error",
			signal: AbortSignal.timeout(150_000),
		}),
	);
	diagnostic.status = uploaded.status;
	await uploaded.body?.cancel().catch(() => {});
	if (!uploaded.ok) throw new Error("report_upload_failed");
	delete progress.pending.archive;
	return submit(presign.report_id);
}

export interface ReportCommandContext {
	hasUI?: boolean;
	sessionManager?: { getSessionFile(): string | undefined };
	signal?: AbortSignal;
	ui: {
		input?(title: string, placeholder?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
		editor?(title: string, prefill?: string, options?: { signal?: AbortSignal }): Promise<string | undefined>;
		confirm?(title: string, message: string, options?: { signal?: AbortSignal }): Promise<boolean>;
		notify(message: string, level?: "info" | "warning" | "error"): void;
	};
}

function reportError(code: string): string {
	switch (code) {
		case "report_not_signed_in": return t("coda.auth.notSignedIn", { brand: CHORUS });
		case "report_invalid_session": return t("coda.report.invalidSession");
		case "report_invalid_text": return t("coda.report.invalidText");
		case "report_too_large": return t("coda.report.large");
		case "report_rate_limited": return t("coda.report.rate");
		default: return t("coda.report.failed");
	}
}

function errorCode(error: unknown): string {
	return error instanceof Error && /^report_[a-z_]+$/.test(error.message) ? error.message : "report_request_failed";
}

export function createReportCommand(options: {
	agentDir: string;
	home: string;
	tokenManager: TokenManager;
	fetchApi: UploadOptions["fetchApi"];
	startConnection: UploadOptions["startConnection"];
	logFailure?: UploadOptions["logFailure"];
	logRoute?: UploadOptions["logRoute"];
	settings?: Record<string, unknown> | (() => Record<string, unknown> | undefined);
	rawSseText?: string | (() => string | undefined);
	cpuProfile?: CpuProfile;
}) {
	return {
		get description() { return t("coda.report.description"); },
		handler: async (args: string, ctx: ReportCommandContext): Promise<void> => {
			const { ui, signal } = ctx;
			if (signal?.aborted) return;
			if (ctx.hasUI === false || !ui.input || !ui.confirm) {
				ui.notify(t("coda.report.noUi"), "error");
				return;
			}
			const explicit = args.trim().replace(/^(["'])(.*)\1$/, "$2");
			const sessionPath = /^[~][/\\]/.test(explicit)
				? path.join(os.homedir(), explicit.slice(2))
				: explicit
					? path.resolve(explicit)
					: ctx.sessionManager?.getSessionFile();
			if (!sessionPath) {
				ui.notify(t("coda.report.noSession"), "warning");
				return;
			}
			let submitting = false;
			try {
				const dialogOptions = signal ? { signal } : undefined;
				const title = await ui.input(t("coda.report.title"), undefined, dialogOptions);
				if (title === undefined || signal?.aborted) return;
				const body = await (ui.editor
					? ui.editor(t("coda.report.body"), undefined, dialogOptions)
					: ui.input(t("coda.report.body"), undefined, dialogOptions));
				if (body === undefined || signal?.aborted) return;
				cleanReportText(title, body);
				const settings = typeof options.settings === "function" ? options.settings() : options.settings;
				const rawSseText = typeof options.rawSseText === "function" ? options.rawSseText() : options.rawSseText;
				const workProfile = getWorkProfile(30);
				const entries = await collectReport({
					agentDir: options.agentDir,
					home: options.home,
					sessionPath,
					...(settings ? { settings } : {}),
					...(rawSseText ? { rawSseText } : {}),
					...(options.cpuProfile ? { cpuProfile: options.cpuProfile } : {}),
					memoryStats: collectMemoryStats(),
					...(workProfile.sampleCount > 0 ? { workProfile } : {}),
				});
				if (signal?.aborted) return;
				const file = t("coda.report.file");
				const width = Math.max(12, ...entries.map(entry => Bun.stringWidth(entry.name)));
				const row = (name: string, size: string) => name + " ".repeat(width + 2 - Bun.stringWidth(name)) + size;
				const table = [
					row(file, t("coda.report.bytes")),
					...entries.map(entry => row(entry.name, entry.bytes.length.toLocaleString(codaLocale()))),
				].join("\n");
				if (
					!(await ui.confirm(
						t("coda.report.confirm", { brand: CHORUS }),
						`${table}\n\n${t("coda.report.privacy")}`,
						dialogOptions,
					)) ||
					signal?.aborted
				)
					return;
				submitting = true;
				const progress: ReportProgress = {};
				while (!signal?.aborted) {
					try {
						const receipt = await packAndUploadReport({
							...options,
							progress, entries, title, body,
							getAccount: () => options.tokenManager.getAccount(),
						});
						ui.notify(t("coda.report.sent", { ticket: receipt.ticket_no }), "info");
						return;
					} catch (error) {
						if (!progress.pending || signal?.aborted) throw error;
						if (!(await ui.confirm(t("coda.report.confirm", { brand: CHORUS }), reportError(errorCode(error)), dialogOptions))) return;
					}
				}
			} catch (error) {
				if (signal?.aborted) return;
				if (!submitting) options.logFailure?.(`report failed stage=prepare status=- code=${errorCode(error)}`);
				ui.notify(reportError(errorCode(error)), "error");
			}
		},
	};
}

function screenshotEntries(dataUrls: unknown, manifestBytes: number): ReportEntry[] {
	if (!Array.isArray(dataUrls) || dataUrls.length > MAX_SCREENSHOTS) throw new Error("report_invalid_screenshot");
	let size = manifestBytes;
	return dataUrls.map((dataUrl, i) => {
		if (typeof dataUrl !== "string" || dataUrl.length > 4 * Math.ceil(MAX_REPORT_BYTES / 3) + 32)
			throw new Error("report_too_large");
		const match = IMAGE_DATA.exec(dataUrl);
		if (!match || match[2]!.length % 4 !== 0) throw new Error("report_invalid_screenshot");
		const encoded = match[2]!;
		const length = (encoded.length / 4) * 3 - (encoded.endsWith("==") ? 2 : encoded.endsWith("=") ? 1 : 0);
		size += length;
		if (size > MAX_REPORT_BYTES) throw new Error("report_too_large");
		const bytes = Buffer.from(encoded, "base64");
		const format = match[1]!;
		const valid =
			format === "png"
				? bytes.subarray(0, 8).equals(Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]))
				: format === "jpeg"
					? bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255
					: format === "webp"
						? bytes.toString("ascii", 0, 4) === "RIFF" && bytes.toString("ascii", 8, 12) === "WEBP"
						: /^GIF8[79]a$/.test(bytes.toString("ascii", 0, 6));
		if (!valid) throw new Error("report_invalid_screenshot");
		return { name: `screenshots/${i + 1}.${format === "jpeg" ? "jpg" : format}`, bytes };
	});
}

/** Stdio bridge invoked through the published extension entry. Only manifest metadata and the receipt return to Electron. */
export async function runReportWorker(): Promise<void> {
	const lines = createInterface({ input: process.stdin, crlfDelay: Infinity });
	const input = lines[Symbol.asyncIterator]();
	const reply = (value: object) =>
		new Promise<void>((resolve, reject) => {
			process.stdout.write(`${JSON.stringify(value)}\n`, error => (error ? reject(error) : resolve()));
		});
	try {
		const first = await input.next();
		if (first.done) return;
		const payload = JSON.parse(first.value);
		const agentDir = resolveAgentDir();
		const home = process.env.CICORI_HOME?.trim() || path.join(os.homedir(), ".cicori");
		const entries = await collectReport({
			agentDir,
			home,
			desktop: true,
			sessionPath: payload.sessionPath,
			sessionId: payload.sessionId,
			sidecarLog: payload.sidecarLog,
			desktopVersion: payload.desktopVersion,
			context: payload.context,
			...(payload.settings && typeof payload.settings === "object" ? { settings: payload.settings } : {}),
			...(typeof payload.rawSseText === "string" ? { rawSseText: payload.rawSseText } : {}),
			...(payload.cpuProfile && typeof payload.cpuProfile === "object" ? { cpuProfile: payload.cpuProfile } : {}),
			...(payload.memoryStats && typeof payload.memoryStats === "object"
				? { memoryStats: payload.memoryStats }
				: {}),
			...(payload.workProfile && typeof payload.workProfile === "object"
				? { workProfile: payload.workProfile }
				: {}),
		});
		const size = entries.reduce((sum, entry) => sum + entry.bytes.length, 0);
		await reply({
			ok: true,
			value: { items: entries.map(entry => ({ name: entry.name, sizeBytes: entry.bytes.length })), sizeBytes: size },
		});
		const progress: ReportProgress = {};
		for (let next = await input.next(); !next.done; next = await input.next()) {
			try {
				const submission = JSON.parse(next.value);
				const screenshots = screenshotEntries(submission.screenshots, size);
				const traffic = trafficFor();
				const manager = createTokenManager({ agentDir, via: traffic.fetch });
				const value = await packAndUploadReport({
					progress,
					entries: [...entries, ...screenshots],
					title: submission.title,
					body: submission.body,
					fetchApi: traffic.fetch,
					startConnection: (request, onRoute) => traffic.router().startConnection(request, onRoute),
					getAccount: () => manager.getAccount(),
					logFailure: message => logger.warn(message),
					logRoute: message => logger.warn(message),
				});
				await reply({ ok: true, value });
				return;
			} catch (error) {
				await reply({ ok: false, error: errorCode(error) });
			}
		}
	} catch (error) {
		await reply({ ok: false, error: errorCode(error) });
	} finally {
		logger.flush();
		lines.close();
	}
}
