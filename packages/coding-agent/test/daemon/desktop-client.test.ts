import { afterEach, beforeEach, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as path from "node:path";
import { type IpcConnection, IpcServer } from "@oh-my-pi/pi-natives";
import { daemonBuildId } from "../../src/daemon/build";
import { desktopDaemonClient, probeDesktopDaemon } from "../../src/daemon/client";
import { daemonEndpoint, daemonTokenPath } from "../../src/daemon/paths";
import { DAEMON_PROTOCOL_VERSION, type DaemonWelcome } from "../../src/daemon/protocol";
import { IsolatedDaemon, waitFor } from "../fixtures/daemon-harness";

type Generation = DaemonWelcome["daemon"];
const current = { pid: process.pid, build: daemonBuildId(), startedAt: 1 };
const older = { ...current, build: "0.0.0+1", startedAt: 2 };
const newer = { ...current, build: "999.0.0+1", startedAt: 3 };
const token = "desktop-test-token";
let harness: IsolatedDaemon;
let endpoint: Awaited<ReturnType<typeof listen>> | undefined;

beforeEach(async () => {
	harness = await IsolatedDaemon.create();
});
afterEach(async () => {
	await endpoint?.close();
	endpoint = undefined;
	await harness.dispose();
});

// Use actual lines IPC and authenticate hello; the test controls which generation each link reaches
// and when its transport closes, without relying on millisecond timings between real processes.
async function listen(first: Generation, restarting = false) {
	await fs.writeFile(daemonTokenPath(), token, { mode: 0o600 });
	let daemon = first;
	const peers = new Set<IpcConnection>();
	const operations: { daemon: Generation; op: string }[] = [];
	const listener = await IpcServer.listen(daemonEndpoint(), { framing: "lines" }, conn => {
		peers.add(conn);
		let welcomed: Generation | undefined;
		conn.start(
			line => {
				const request = JSON.parse(line);
				if (!welcomed) {
					if (request.v !== DAEMON_PROTOCOL_VERSION || request.token !== token) {
						conn.send(JSON.stringify({ error: "Daemon authentication failed" }));
						conn.end();
						return;
					}
					welcomed = daemon;
					conn.send(JSON.stringify({ v: DAEMON_PROTOCOL_VERSION, daemon: welcomed, caps: {} }));
					return;
				}
				const { id, op } = request;
				operations.push({ daemon: welcomed, op });
				if (restarting && op === "shutdown") {
					conn.send(JSON.stringify({ id, ok: false, error: "Daemon is restarting" }));
					conn.end();
					return;
				}
				conn.send(JSON.stringify({ id, ok: true, result: welcomed }));
			},
			() => peers.delete(conn),
		);
	});
	return {
		operations,
		replace(next: Generation) {
			daemon = next;
			for (const peer of peers) peer.destroy();
		},
		async close() {
			await listener.close();
			for (const peer of peers) peer.destroy();
		},
	};
}

it("shares one guarded attempt and only shuts down the approved generation", async () => {
	const daemon = (endpoint = await listen(older));
	const prompted: Generation[] = [];
	const pending = desktopDaemonClient(async generation => {
		prompted.push(generation);
		return generation.build === older.build;
	});
	expect(desktopDaemonClient(async () => true)).toBe(pending);
	await waitFor(() => daemon.operations[0], "shutdown on the approved link", 1_000);
	// Release the original link before Bun's rejection matcher waits on the guarded attempt.
	daemon.replace(newer);
	await expect(pending).rejects.toThrow("daemon_takeover_cancelled");
	expect(prompted).toEqual([older, newer]);
	expect(daemon.operations).toEqual([{ daemon: older, op: "shutdown" }]);
});

it("does not send shutdown after approval on a stale link", async () => {
	const daemon = (endpoint = await listen(older));
	const prompted: Generation[] = [];
	await expect(desktopDaemonClient(async generation => {
		prompted.push(generation);
		if (generation.build !== older.build) return false;
		daemon.replace(newer);
		return true;
	})).rejects.toThrow("daemon_takeover_cancelled");
	expect(prompted).toEqual([older, newer]);
	expect(daemon.operations).toEqual([]);
});

it("does not expose a successor on reconnect after Desktop declines", async () => {
	const daemon = (endpoint = await listen(current));
	const prompted: Generation[] = [];
	const client = await desktopDaemonClient(async generation => {
		prompted.push(generation);
		return false;
	});
	const reconnected: Generation[] = [];
	client.onReconnect(() => reconnected.push(client.welcome.daemon));
	expect(client.welcome.daemon).toEqual(current);
	expect(prompted).toEqual([]);
	daemon.replace(newer);
	await waitFor(() => prompted[0], "takeover prompt on reconnect", 1_000);
	await expect(client.request({ op: "ping" })).rejects.toThrow("daemon_takeover_cancelled");
	expect(prompted).toEqual([newer]);
	expect(reconnected).toEqual([]);
	expect(daemon.operations).toEqual([]);
});

it.skipIf(process.platform !== "linux")("guards Bun under a still-present AppImage mount even on the same build", async () => {
	const executable = path.join(harness.dir, ".mount_CGS123", "resources", "tools", "bun");
	await fs.mkdir(path.dirname(executable), { recursive: true });
	await fs.symlink(process.execPath, executable);
	const child = Bun.spawn([executable, "-e", "setInterval(() => {}, 1000)"], { stdout: "ignore", stderr: "ignore" });
	try {
		const daemon = (endpoint = await listen({ ...current, pid: child.pid }));
		await expect(desktopDaemonClient(async () => false)).rejects.toThrow("daemon_takeover_cancelled");
		expect(daemon.operations).toEqual([]);
	} finally {
		child.kill();
		await child.exited;
	}
});

it("does not spawn or create a token for a Desktop probe, or redirect a pinned probe", async () => {
	expect(await probeDesktopDaemon()).toBeUndefined();
	expect(await Bun.file(daemonTokenPath()).exists()).toBe(false);
	const daemon = (endpoint = await listen(current, true));
	const probe = await probeDesktopDaemon();
	expect(probe).toBeDefined();
	try {
		await expect(probe!.request({ op: "shutdown" })).rejects.toThrow("Daemon is restarting");
		daemon.replace(newer);
		await expect(probe!.request({ op: "shutdown" })).rejects.toThrow(/Daemon connection (is unavailable|closed)/);
		expect(daemon.operations).toEqual([{ daemon: current, op: "shutdown" }]);
	} finally {
		probe?.close();
	}
});
