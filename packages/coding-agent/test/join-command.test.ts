import { expect, test } from "bun:test";
import { isSubcommand, resolveCliArgv } from "@oh-my-pi/pi-coding-agent/cli-commands";

test("live-session CLI commands are not registered or forwarded as prompts", () => {
	for (const name of ["join", "collab"]) {
		expect(isSubcommand(name)).toBe(false);
		expect(resolveCliArgv([name, "wss://my.omp.sh/s/abc#key"])).toHaveProperty("error");
	}
	expect(resolveCliArgv(["--cwd", "/tmp", "join", "wss://my.omp.sh/s/abc#key"])).toHaveProperty("error");
	expect(isSubcommand("share")).toBe(true);
});
