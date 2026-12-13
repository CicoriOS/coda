import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { runCli } from "../src/cli";
import { CGS_WORKER_MODULE_ARG } from "../src/cli/worker-selectors";

// P19: the CGS desktop's sidecar runs inside this process because `daemonClient` exists only in the omp runtime.
// The selector imports the module by absolute path, hands it the shared daemon client and its own argv, and never
// reaches the command graph, an agent session or the user's configuration.

const cliEntry = path.join(import.meta.dir, "../src/cli.ts");

let root: string;
beforeEach(() => {
	root = fs.mkdtempSync(path.join(os.tmpdir(), "omp-cgs-worker-module-"));
	process.exitCode = 0;
});
afterEach(() => {
	vi.restoreAllMocks();
	process.exitCode = 0;
	fs.rmSync(root, { recursive: true, force: true });
});

function writeModule(name: string, body: string): string {
	const file = path.join(root, name);
	fs.writeFileSync(file, body);
	return file;
}

/** A module that records what `main` received, so assertions do not depend on stdout buffering. */
function reportModule(out: string): string {
	return `
import * as fs from "node:fs";
export async function main(host) {
	fs.writeFileSync(${JSON.stringify(out)}, JSON.stringify({
		keys: Object.keys(host).sort(),
		daemonClient: typeof host.daemonClient,
		desktopDaemonClient: typeof host.desktopDaemonClient,
		probeDaemon: typeof host.probeDaemon,
		argv: host.argv,
	}));
}`;
}

/** The real environment minus anything that would point the child at another omp profile, config root or daemon. */
function isolatedEnv(): Record<string, string> {
	const env: Record<string, string> = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined || /^(PI_|OMP_|CGS_|XDG_)/.test(key)) continue;
		env[key] = value;
	}
	return env;
}

describe("coda worker module selector", () => {
	it("hands the module the daemon client and its own argv", async () => {
		const out = path.join(root, "report.json");
		const file = writeModule("report.mjs", reportModule(out));

		await runCli([CGS_WORKER_MODULE_ARG, file, "--sidecar-flag", "value", "positional"]);

		expect(JSON.parse(fs.readFileSync(out, "utf8"))).toEqual({
			keys: ["argv", "daemonClient", "desktopDaemonClient", "probeDaemon"],
			daemonClient: "function",
			desktopDaemonClient: "function",
			probeDaemon: "function",
			argv: ["--sidecar-flag", "value", "positional"],
		});
		expect(process.exitCode).toBe(0);
	});

	it("reports a rejection on stderr and exits nonzero", async () => {
		const file = writeModule("boom.mjs", `export async function main() { throw new Error("sidecar exploded"); }`);
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		await runCli([CGS_WORKER_MODULE_ARG, file]);

		expect(process.exitCode).toBe(1);
		expect(stderr).toHaveBeenCalledWith("Error: sidecar exploded\n");
	});

	it("refuses a module that does not export main()", async () => {
		const file = writeModule("no-main.mjs", "export const open = 1;");
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		await runCli([CGS_WORKER_MODULE_ARG, file]);

		expect(process.exitCode).toBe(1);
		expect(stderr).toHaveBeenCalledWith(`Error: ${file} does not export main()\n`);
	});

	it("requires an absolute module path", async () => {
		const stderr = vi.spyOn(process.stderr, "write").mockImplementation(() => true);

		await runCli([CGS_WORKER_MODULE_ARG, "relative.mjs"]);

		expect(process.exitCode).toBe(1);
		expect(stderr).toHaveBeenCalledWith(`Error: ${CGS_WORKER_MODULE_ARG} expects an absolute module path\n`);
	});

	// The real entry, not `runCli` in-process: only a child proves the process waits for `main` and then exits 0
	// instead of lingering on a handle (the daemon connection, stdin), and that no configuration was touched.
	it("exits 0 once main resolves, with no daemon and no configuration written", async () => {
		const home = path.join(root, "home");
		fs.mkdirSync(home);
		const daemon = path.join(root, "daemon");
		const marker = path.join(root, "marker.txt");
		fs.writeFileSync(marker, "ready\n");
		const file = writeModule(
			"done.mjs",
			`export async function main(host) {
	if (await host.probeDaemon()) throw new Error("Unexpected daemon");
	const value = await Bun.file(${JSON.stringify(marker)}).text();
	process.stdout.write("hosted " + host.argv.length + " " + value.trim() + "\\n");
}`,
		);

		const proc = Bun.spawn({
			cmd: [process.execPath, cliEntry, CGS_WORKER_MODULE_ARG, file],
			env: { ...isolatedEnv(), HOME: home, PI_CONFIG_DIR: ".cicori", CGS_DAEMON_DIR: daemon, NO_COLOR: "1" },
			stdin: "ignore",
			stdout: "pipe",
			stderr: "pipe",
		});
		const [code, stdout, stderr] = await Promise.all([
			proc.exited,
			new Response(proc.stdout).text(),
			new Response(proc.stderr).text(),
		]);

		expect({ code, stdout, stderr }).toEqual({ code: 0, stdout: "hosted 0 ready\n", stderr: "" });
		// No daemon and no agent session/config: only the module ran.
		expect(fs.existsSync(daemon)).toBe(false);
		expect(fs.existsSync(path.join(home, ".cicori", "agent"))).toBe(false);
	}, 30_000);
});
