import { afterEach, expect, test, vi } from "bun:test";
import { streamGoogleGeminiCli } from "@oh-my-pi/pi-ai/providers/google-gemini-cli";
import type { Context, FetchImpl, Model } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";

const ENDPOINT = "https://relay.example";
const FLASH_FIRST_EVENT_TIMEOUT_MS = 60_000;
const context: Context = { messages: [{ role: "user", content: "hi", timestamp: 1 }] };
const antigravityModel: Model<"google-gemini-cli"> = buildModel({
	id: "gemini-3-flash",
	name: "Gemini 3 Flash (Antigravity)",
	api: "google-gemini-cli",
	provider: "cgs-antigravity",
	baseUrl: ENDPOINT,
	reasoning: true,
	input: ["text"],
	cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
	contextWindow: 200_000,
	maxTokens: 32_000,
});

afterEach(() => vi.useRealTimers());

test("a silent first response times out without sending the credential to another host", async () => {
	const requestedEndpoints: string[] = [];
	let dailyBodyCancelled = false;
	const dailyBodyReadStarted = Promise.withResolvers<void>();
	const dailyBodyStall = Promise.withResolvers<void>();
	vi.useFakeTimers();

	const fetchMock: FetchImpl = async input => {
		requestedEndpoints.push(new URL(input instanceof Request ? input.url : input.toString()).origin);
		return new Response(
			new ReadableStream({
				pull() {
					dailyBodyReadStarted.resolve();
					return dailyBodyStall.promise;
				},
				cancel() {
					dailyBodyStall.resolve();
					dailyBodyCancelled = true;
				},
			}),
			{ status: 200, headers: { "content-type": "text/event-stream" } },
		);
	};

	const stream = streamGoogleGeminiCli(antigravityModel, context, {
		apiKey: JSON.stringify({ token: "token", projectId: "proj-123" }),
		streamFirstEventTimeoutMs: FLASH_FIRST_EVENT_TIMEOUT_MS,
		fetch: fetchMock,
	});
	const resultPromise = stream.result();
	await dailyBodyReadStarted.promise;
	expect(vi.getTimerCount()).toBeGreaterThan(0);
	vi.advanceTimersByTime(FLASH_FIRST_EVENT_TIMEOUT_MS * 2);
	const result = await resultPromise;

	expect(requestedEndpoints).toEqual([ENDPOINT]);
	expect(dailyBodyCancelled).toBe(true);
	expect(result.stopReason).toBe("error");
});
