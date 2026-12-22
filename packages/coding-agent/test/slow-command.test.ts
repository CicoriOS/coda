import { afterEach, describe, expect, it } from "bun:test";
import { Agent } from "@oh-my-pi/pi-agent-core";
import type { Api } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { BUILTIN_MODE_SLASH_COMMANDS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-modes";
import type { SlashCommandRuntime } from "@oh-my-pi/pi-coding-agent/slash-commands/types";
import { TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";

describe("/slow", () => {
	const cleanups: Array<() => void> = [];

	afterEach(() => {
		for (const cleanup of cleanups.splice(0)) cleanup();
	});

	function createSession(provider: string, api: Api): AgentSession {
		const tempDir = TempDir.createSync("@slow-command-");
		const authStorage = createInMemoryAuthStorage();
		cleanups.push(() => {
			authStorage.close();
			tempDir.removeSync();
		});
		const model = buildModel({
			id: "test-model",
			name: "test-model",
			api,
			provider,
			baseUrl: "https://example.invalid",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 8192,
			maxTokens: 2048,
		});
		return new AgentSession({
			agent: new Agent({ initialState: { model, systemPrompt: ["test"], tools: [] } }),
			sessionManager: SessionManager.inMemory(tempDir.path()),
			settings: Settings.isolated(),
			modelRegistry: new ModelRegistry(authStorage),
		});
	}

	async function slow(session: AgentSession, args: string): Promise<string> {
		const command = BUILTIN_MODE_SLASH_COMMANDS.find(spec => spec.name === "slow");
		if (!command?.handle) throw new Error("/slow is not registered");
		const outputs: string[] = [];
		const runtime = {
			session,
			settings: session.settings,
			output: async (text: string) => {
				outputs.push(text);
			},
		} as unknown as SlashCommandRuntime;
		await command.handle({ name: "slow", args, text: `/slow ${args}` }, runtime);
		return outputs.join("\n");
	}

	it("switches OpenAI models to the flex tier and leaves a priority tier alone on off", async () => {
		const session = createSession("cgs-codex", "openai-codex-responses");

		await slow(session, "on");
		expect(session.serviceTierByFamily).toEqual({ openai: "flex" });
		expect(await slow(session, "status")).toContain("on (flex tier)");

		await slow(session, "");
		expect(session.serviceTierByFamily).toEqual({});

		session.setServiceTierFamily("openai", "priority");
		await slow(session, "off");
		expect(session.serviceTierByFamily).toEqual({ openai: "priority" });
	});

	it("does not enable subscription low priority for Claude", async () => {
		const session = createSession("cgs-claude", "anthropic-messages");
		expect(session.isSlowModeSupported()).toBe(false);

		expect(await slow(session, "on")).toContain("no slow mode");
		expect(session.serviceTierByFamily).toEqual({});
		expect(await slow(session, "sideways")).toContain("Usage: /slow");
	});
});
