import { describe, expect, it } from "bun:test";
import { OAuthManualInputManager } from "@oh-my-pi/pi-coding-agent/modes/oauth-manual-input";
import type { InteractiveModeContext } from "@oh-my-pi/pi-coding-agent/modes/types";
import { executeBuiltinSlashCommand } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";

function harness() {
	const actions: string[] = [];
	const oauthManualInput = new OAuthManualInputManager();
	const ctx = {
		oauthManualInput,
		composer: { setText() {} },
		showStatus() {},
		showWarning() { actions.push("warning"); },
		async authenticateChorus(mode: "login" | "logout") { actions.push(mode); },
	} as unknown as InteractiveModeContext;
	return { actions, oauthManualInput, run: (input: string) => executeBuiltinSlashCommand(input, { ctx }) };
}

describe("Chorus authentication", () => {
	it("never dispatches provider arguments or forwards pasted credentials to chat", async () => {
		const { actions, run } = harness();
		await run("/login");
		expect(await run("/login other")).toBe(true);
		expect(await run("/logout other")).toBe(true);
		await run("/logout");
		expect(actions).toEqual(["login", "warning", "warning", "logout"]);
	});

	it("delivers a pending MCP callback without starting a second login", async () => {
		const { actions, oauthManualInput, run } = harness();
		const pending = oauthManualInput.waitForInput("mcp:docs");
		await run("/login");
		const url = "http://localhost/callback?code=abc&state=xyz";
		expect(await run(`/login ${url}`)).toBe(true);
		expect(await pending).toBe(url);
		expect(actions).toEqual(["warning"]);
	});
});
