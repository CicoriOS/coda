import { afterEach, describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { Agent, type StreamFn, ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { FetchImpl, Message, Model } from "@oh-my-pi/pi-ai";
import { streamOpenAICodexResponses } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { getFixtureModel } from "../../catalog/test/model-fixtures";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";

const model = getFixtureModel<"openai-codex-responses">("openai-codex", "gpt-6.1-sol");

function response(id: string): Response {
	const events = [
		{ type: "response.created", response: { id } },
		{
			type: "response.output_item.added",
			item: { type: "message", id: `msg_${id}`, role: "assistant", status: "in_progress", content: [] },
		},
		{ type: "response.content_part.added", part: { type: "output_text", text: "" } },
		{ type: "response.output_text.delta", delta: "Answer" },
		{
			type: "response.output_item.done",
			item: {
				type: "message",
				id: `msg_${id}`,
				role: "assistant",
				status: "completed",
				content: [{ type: "output_text", text: "Answer" }],
			},
		},
		{
			type: "response.completed",
			response: { id, status: "completed", usage: { input_tokens: 5, output_tokens: 1, total_tokens: 6 } },
		},
	];
	return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
		headers: { "content-type": "text/event-stream" },
	});
}

/** Fields of an OpenAI Responses request body that the effort-replay test inspects. */
const responsesRequest = type({
	input: type({
		"type?": "string",
		"role?": "string",
		"content?": "unknown",
		"reasoning?": { effort: "string" },
	}).array(),
	"reasoning?": { "effort?": "string" },
});
type ResponsesRequest = typeof responsesRequest.infer;

const userContent = type({ text: "string" }).array();

describe("one-shot side request state", () => {
	const sessions: AgentSession[] = [];

	afterEach(async () => {
		for (const session of sessions.splice(0)) await session.dispose();
	});

	function createSession(sideStreamFn: StreamFn, sessionModel: Model<"openai-codex-responses"> = model): AgentSession {
		const session = new AgentSession({
			agent: new Agent({
				promptCacheKey: "main-cache",
				initialState: {
					model: sessionModel,
					systemPrompt: ["system prompt"],
					messages: [{ role: "user", content: "Main question", timestamp: 1 }],
					tools: [],
				},
			}),
			sessionManager: SessionManager.inMemory(),
			settings: Settings.isolated({ "compaction.enabled": false }),
			modelRegistry: {
				resolver: () => async () => "test-key",
				authStorage: { usage: { ingestHeaders() {} }, oauth: { identity() {} } },
				hasLazyRuntimeMetadata: () => false,
			} as never,
			sideStreamFn,
		});
		sessions.push(session);
		return session;
	}

	it("replays the main conversation's effort updates on side requests and minimizes effort as one more update", async () => {
		const astra = getFixtureModel<"openai-codex-responses">("openai-codex", "gpt-6-astra");
		const bodies: ResponsesRequest[] = [];
		const onPayload = (body: unknown) => {
			bodies.push(responsesRequest.assert(body));
		};
		const fetch: FetchImpl = async () => response(`resp_${bodies.length}`);
		const session = createSession(
			(_model, context, options) =>
				streamOpenAICodexResponses(astra, context, { ...options, apiKey: "test-key", preferWebsockets: false, onPayload, fetch }),
			astra,
		);
		const main = (messages: Message[], reasoning: "high" | "medium") =>
			streamOpenAICodexResponses(
				astra,
				{ systemPrompt: ["system prompt"], messages },
				{
					apiKey: "test-key",
					sessionId: session.sessionId,
					providerSessionState: session.providerSessionState,
					preferWebsockets: false,
					onPayload,
					reasoning,
					fetch,
				},
			).result();
		const first: Message = { role: "user", content: "Main question", timestamp: 1 };
		const firstReply = await main([first], "high");
		const second: Message = { role: "user", content: "Follow-up", timestamp: 2 };
		const secondReply = await main([first, firstReply, second], "medium");
		const history = [first, firstReply, second, secondReply];
		session.agent.replaceMessages(history);
		session.setThinkingLevel(ThinkingLevel.Medium);

		await session.runEphemeralTurn({ promptText: "Side question" });
		await session.runEphemeralTurn({ promptText: "Predict.", minimizeEffort: true });
		await main([...history, { role: "user", content: "Third", timestamp: 3 }], "medium");

		// Updates, developer messages and user turns, in wire order; assistant output is irrelevant here.
		const shape = (body: ResponsesRequest | undefined) =>
			(body?.input ?? []).flatMap(item => {
				if (item.type === "configuration_update") return [`update:${item.reasoning?.effort}`];
				if (item.role === "developer") return ["developer"];
				if (item.role !== "user") return [];
				const [part] = userContent.assert(item.content);
				return [`user:${part?.text}`];
			});
		const [, mainFollowUp, side, minimized, mainNext] = bodies;
		const prefix = shape(mainFollowUp);
		expect(prefix).toContain("update:medium");
		// Side requests keep the main request-level effort and its update, so they reuse its cached prefix.
		for (const body of [side, minimized, mainNext]) {
			expect(body?.reasoning?.effort).toBe("high");
			expect(shape(body).slice(0, prefix.length)).toEqual(prefix);
		}
		// Each side request appends its no-tools reminder, then the prompt.
		expect(shape(side).slice(prefix.length)).toEqual(["developer", "user:Side question"]);
		expect(shape(minimized).slice(prefix.length)).toEqual(["developer", "update:low", "user:Predict."]);
		// The minimized side request's update never reaches the main conversation.
		expect(shape(mainNext).slice(prefix.length)).toEqual(["user:Third"]);
	});

	it("cleans up a rejected stream factory without masking its error when another provider cleanup throws", async () => {
		const retained = new Set<string>();
		const session = createSession(async (_model, _context, options) => {
			const sessionId = options?.sessionId;
			if (!sessionId) throw new Error("Missing side session id");
			retained.add(sessionId);
			throw new Error("Factory failed");
		});
		session.providerSessionState.set("throwing", {
			close() {},
			releaseSession() {
				throw new Error("Cleanup failed");
			},
		});
		session.providerSessionState.set("retaining", {
			close() {},
			releaseSession: sessionId => retained.delete(sessionId),
		});
		await expect(session.runEphemeralTurn({ promptText: "Question" })).rejects.toThrow("Factory failed");
		expect(retained.size).toBe(0);
	});
});
