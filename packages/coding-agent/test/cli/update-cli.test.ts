import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import { removeWithRetries, setAgentDir, setProjectDir } from "@oh-my-pi/pi-utils";

import { runUpdateCommand } from "../../src/cli/update-cli";
import { AgentStorage } from "../../src/session/agent-storage";
import { beginSettingsTest, restoreSettingsTestState, type SettingsTestState } from "../helpers/settings-test-state";

type FetchInput = string | URL | Request;
type FetchInit = RequestInit | BunFetchRequestInit;

describe("runUpdateCommand version source", () => {
	const dirs: string[] = [];
	let settingsState: SettingsTestState | undefined;

	beforeEach(async () => {
		settingsState = beginSettingsTest();
		const scratch = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-update-settings-")));
		dirs.push(scratch);
		setProjectDir(scratch);
		setAgentDir(path.join(scratch, "agent"));
	});

	afterEach(async () => {
		AgentStorage.close();
		restoreSettingsTestState(settingsState);
		settingsState = undefined;
		await Promise.all(dirs.splice(0).map(dir => removeWithRetries(dir)));
	});

	async function isolatePath(): Promise<string> {
		const dir = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "omp-update-path-")));
		dirs.push(dir);
		process.env.PATH = dir;
		return dir;
	}

	/** Route global fetch through `respond`, recording each request. */
	function stubFetch(respond: (url: string) => Response): Array<{ url: string; signal?: AbortSignal | null }> {
		const requests: Array<{ url: string; signal?: AbortSignal | null }> = [];
		const fetchStub = Object.assign(
			async (input: FetchInput, init?: FetchInit) => {
				requests.push({ url: String(input), signal: init?.signal });
				return respond(String(input));
			},
			{ preconnect: globalThis.fetch.preconnect },
		);
		vi.spyOn(globalThis, "fetch").mockImplementation(fetchStub);
		return requests;
	}

	function quiet(): void {
		vi.spyOn(console, "log").mockImplementation(() => {});
	}

	it("checks npm, with a timeout, when no standalone binary is on PATH", async () => {
		await isolatePath();
		process.env.PI_BUILD_URL = "https://build.test";
		quiet();
		const requests = stubFetch(() => Response.json({ version: "999.0.0", dist: { tarball: "https://registry.test/cgs.tgz" } }));

		await runUpdateCommand({ force: false, check: true });

		expect(requests.length).toBeGreaterThan(0);
		expect(requests.some(request => request.url.startsWith("https://build.test/"))).toBe(false);
		for (const request of requests) expect(request.signal).toBeInstanceOf(AbortSignal);
	});

	it.skipIf(process.platform === "win32")(
		"installs the CGS registry tarball even with a standalone executable on PATH",
		async () => {
			const dir = await isolatePath();
			const launcher = path.join(dir, "coda");
			const installer = path.join(dir, "bun");
			await Bun.write(launcher, "#!/bin/sh\necho coda/1.0.0\n");
			await Bun.write(installer, `#!/bin/sh
[ "$1 $2" = "install -g" ] || exit 1
[ "$4" = "https://registry.test/cgs.tgz" ] || exit 2
printf '#!/bin/sh\\necho coda/999.0.0\\n' > "${launcher}"
`);
			await fs.chmod(launcher, 0o755);
			await fs.chmod(installer, 0o755);
			quiet();
			const requests = stubFetch(() => Response.json({ version: "999.0.0", dist: { tarball: "https://registry.test/cgs.tgz" } }));
			expect(await runUpdateCommand({ force: false, check: false })).toEqual({ kind: "installed", version: "999.0.0" });
			expect(requests.map(r => new URL(r.url).pathname)).toContain("/@cicori%2fcoda/latest");
			expect(await Bun.file(launcher).text()).toContain("coda/999.0.0");
		},
	);
});
