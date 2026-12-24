import { afterEach, describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { withCgsSessionIdentity } from "../src/cgs-session";
import { ANTHROPIC_PROVIDER_SESSION_STATE_KEY, anthropicProviderSessionStateKey } from "../src/providers/anthropic-state";
import { getAntigravityProviderSessionState } from "../src/providers/google-gemini-cli";
import { cgsInference } from "../src/cgs-inference";
import { stream } from "../src/stream";
import type { Model, ProviderSessionState } from "../src/types";

const HOOK = Symbol.for("cgscli.sessionIdentity");
type States = Map<string, ProviderSessionState>;

/** The resolver cgsconnect installs: per channel epoch, a different wire id per base session. */
function install(epochs: Record<string, number>): void {
	Reflect.set(globalThis, HOOK, (provider: string, base: string) => ((epochs[provider] ?? 0) === 0 ? base : `${base}#${provider}#${epochs[provider]}`));
}

afterEach(() => {
	Reflect.deleteProperty(globalThis, HOOK);
});

function claudeThreads(states: States): Map<string, unknown> {
	const state = { close: () => {}, threads: new Map<string, unknown>([["t1", {}]]) };
	states.set(anthropicProviderSessionStateKey("http://cgsconnect.invalid", "claude-haiku-5-5"), state);
	return state.threads;
}

describe("CGS session identity switch (cgscli patch P9)", () => {
	it("independent side calls reuse only their own opaque transport slots and honor explicit no-retention", async () => {
		const model = buildModel({
			id: "chat", name: "Chat", provider: "cgs-openai", api: "openai-completions",
			baseUrl: "https://relay.example", reasoning: false, input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 }, contextWindow: 8192, maxTokens: 1024,
		});
		const seen: { slot?: string; retain?: boolean }[] = [];
		for (const sessionId of ["main", "title", "main"]) {
			await stream(model, { messages: [{ role: "user", content: "test", timestamp: 0 }] }, {
				apiKey: "test",
				sessionId,
				cacheRetention: sessionId === "title" ? "none" : "short",
				fetch: async () => {
					const state = cgsInference.getStore();
					seen.push({ slot: state?.contextId, retain: state?.retain });
					return Response.json({ error: { message: "Invalid request" } }, { status: 400 });
				},
			}).result();
		}
		expect(seen).toHaveLength(3);
		expect(seen[0]?.slot).not.toBe("main");
		expect(seen[0]?.slot).not.toBe(seen[1]?.slot);
		expect(seen[0]?.slot).toBe(seen[2]?.slot);
		expect(seen[1]?.retain).toBe(false);
	});

	it.each(["success", "repeat", "never", "inner-stop", "exhausted", "unsafe"])("Gemini rotation: %s", async mode => {
		const repeated = mode === "repeat";
		let epoch = 0;
		const baseIds: string[] = [];
		Reflect.set(globalThis, HOOK, (_provider: string, base: string) => {
			baseIds.push(base);
			return epoch === 0 ? base : `${base}#${epoch}`;
		});
		const model: Model<"google-gemini-cli"> = buildModel({
			id: "gemini-4-hydrogen",
			name: "Gemini",
			api: "google-gemini-cli",
			provider: "cgs-antigravity",
			baseUrl: "https://relay.example",
			reasoning: false,
			input: ["text"],
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
			contextWindow: 100_000,
			maxTokens: 8_192,
		});
		const attempts: Array<{ request: { sessionId: string; labels: Record<string, string>; contents: unknown } }> = [];
		const mockCredential = JSON.stringify({ token: "synthetic", projectId: "test-project" });
		const result = await stream(
			model,
			{ messages: [{ role: "user", content: "Continue", timestamp: 0 }] },
			{
				apiKey: mockCredential,
				sessionId: "base",
				fetch: async (_input, init) => {
					attempts.push(JSON.parse(String(init?.body)));
					if (attempts.length === 1 || repeated) {
						epoch++;
						const state = cgsInference.getStore()!;
						if (mode === "exhausted") state.sent = state.limit;
						if (mode === "unsafe") state.unsafe = true;
						return new Response("temporarily unavailable", {
							status: 503,
							headers: { ...(mode === "never" ? { "x-cgs-retry": "never" } : {}), ...(mode === "inner-stop" ? { "x-should-retry": "false" } : {}), "x-cgs-upstream": "v=1; rotate=1; reason=rate_limit", "Retry-After": "0" },
						});
					}
					return new Response(
						'data: {"response":{"candidates":[{"content":{"parts":[{"text":"continued"}]},"finishReason":"STOP"}]}}\n\n',
						{ headers: { "Content-Type": "text/event-stream" } },
					);
				},
			},
		).result();
		if (mode !== "success" && !repeated) {
			expect(attempts).toHaveLength(1);
			expect(baseIds).toEqual(["base"]);
			expect(result.stopReason).toBe("error");
			return;
		}
		expect(baseIds).toEqual(["base", "base"]);
		expect(attempts.map(({ request }) => request.labels.request_id.split("-").at(-1))).toEqual(["0", "0"]);
		const first = attempts[0]!.request;
		const second = attempts[1]!.request;
		expect(second.sessionId).not.toBe(first.sessionId);
		expect(second.labels.trajectory_id).not.toBe(first.labels.trajectory_id);
		expect(second.contents).toEqual(first.contents);
		if (repeated) {
			expect(result.stopReason).toBe("error");
			expect(result.errorStatus).toBe(503);
		} else {
			expect(result.stopReason).toBe("stop");
			expect(result.content).toContainEqual({ type: "text", text: "continued" });
		}
	});

	it("leaves other providers and a missing resolver alone", () => {
		const options = { sessionId: "s1", providerSessionState: new Map() as States };
		expect(withCgsSessionIdentity("cgs-claude", options)).toBe(options);
		install({ anthropic: 3, "cgs-claude": 3 });
		expect(withCgsSessionIdentity("anthropic", options)).toBe(options);
	});

	it("puts the channel's current wire id on the request, and keeps it while the epoch holds", () => {
		const options = { sessionId: "s1", providerSessionState: new Map() as States };
		install({});
		expect(withCgsSessionIdentity("cgs-claude", options).sessionId).toBe("s1");
		install({ "cgs-claude": 1 });
		expect(withCgsSessionIdentity("cgs-claude", options).sessionId).toBe("s1#cgs-claude#1");
		expect(withCgsSessionIdentity("cgs-claude", options).sessionId).toBe("s1#cgs-claude#1");
		expect(withCgsSessionIdentity("cgs-codex", options).sessionId).toBe("s1");
	});

	it("a new identity clears what the old one left: Claude threads and Antigravity ids", () => {
		const states: States = new Map();
		const threads = claudeThreads(states);
		const agy = getAntigravityProviderSessionState(states)!;
		Object.assign(agy, { agentId: "a", trajectoryId: "t", sessionId: "7", stepIndex: 4, requestCount: 2, lastExecutionId: "x" });
		install({});
		withCgsSessionIdentity("cgs-claude", { sessionId: "s1", providerSessionState: states });
		expect(threads.size).toBe(1); // a first sighting only records
		install({ "cgs-claude": 1 });
		withCgsSessionIdentity("cgs-claude", { sessionId: "s1", providerSessionState: states });
		expect(threads.size).toBe(0);
		expect(agy).toMatchObject({ agentId: undefined, trajectoryId: undefined, sessionId: undefined, stepIndex: undefined, requestCount: undefined, lastExecutionId: undefined });
		// later calls in the same epoch do not clear again
		threads.set("t2", {});
		withCgsSessionIdentity("cgs-claude", { sessionId: "s1", providerSessionState: states });
		expect(threads.size).toBe(1);
	});

	it("the main agent and a subagent (own session id, own state map) both follow the switch", () => {
		const main: States = new Map();
		const sub: States = new Map();
		const mainThreads = claudeThreads(main);
		const subThreads = claudeThreads(sub);
		install({});
		withCgsSessionIdentity("cgs-claude", { sessionId: "main", providerSessionState: main });
		withCgsSessionIdentity("cgs-claude", { sessionId: "sub", providerSessionState: sub });
		install({ "cgs-claude": 1 });
		expect(withCgsSessionIdentity("cgs-claude", { sessionId: "main", providerSessionState: main }).sessionId).toBe("main#cgs-claude#1");
		expect(withCgsSessionIdentity("cgs-claude", { sessionId: "sub", providerSessionState: sub }).sessionId).toBe("sub#cgs-claude#1");
		expect([mainThreads.size, subThreads.size]).toEqual([0, 0]);
		expect(ANTHROPIC_PROVIDER_SESSION_STATE_KEY).toBe("anthropic-messages");
	});
});
