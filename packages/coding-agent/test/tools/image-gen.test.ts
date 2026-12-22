import * as fs from "node:fs";
import * as path from "node:path";
import { afterAll, describe, expect, it } from "bun:test";
import { type Api, type FetchImpl, type Model } from "@oh-my-pi/pi-ai";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { modelKind } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { CustomToolContext, CustomToolResult } from "@oh-my-pi/pi-coding-agent/extensibility/custom-tools";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import {
	getImageGenTools,
	getImageGenToolsWithRegistry,
	imageGenTool,
} from "@oh-my-pi/pi-coding-agent/tools/image-gen";
import { encodeRawPng } from "@oh-my-pi/pi-coding-agent/utils/png-encode";
import { hasFsCode, removeWithRetries, TempDir } from "@oh-my-pi/pi-utils";
import { createInMemoryAuthStorage } from "../helpers/agent-session-setup";

const generatedImagePaths: string[] = [];
const PNG_DATA = Buffer.from("catalog-image").toString("base64");
const WEBP_DATA = Buffer.from("hosted-image").toString("base64");
/** A real 3x2 PNG, for the paths that decode the image. */
const REAL_PNG_DATA = encodeRawPng(new Uint8Array(3 * 2 * 3), 3, 2, 3).toBase64();

afterAll(async () => {
	await Promise.all(generatedImagePaths.map(imagePath => removeWithRetries(imagePath)));
});

function catalogModel(provider: string, id: string, api: Api, kind: "chat" | "image" = "image"): Model<Api> {
	return buildModel({
		id,
		name: `${provider}/${id}`,
		api,
		provider,
		baseUrl: `https://${provider}.example/v1`,
		kind,
		reasoning: false,
		input: kind === "image" ? ["text", "image"] : ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 8_192,
	});
}

function createRegistry(models: Model<Api>[], credentials: Record<string, string | undefined> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const model of models) {
		const credential = credentials[model.provider];
		if (credential !== undefined) authStorage.keys.setRuntime(model.provider, credential);
		else if (!(model.provider in credentials)) {
			const token = `key-${model.provider}`;
			authStorage.keys.setRuntime(model.provider, model.api === "google-gemini-cli" ? JSON.stringify({ token, projectId: "project" }) : token);
		}
	}
	const registry = new ModelRegistry(authStorage);
	registry.getAvailable = (kind = "chat") =>
		kind === "all" ? [...models] : models.filter(model => modelKind(model) === kind);
	registry.getAll = () => [...models];
	registry.find = (provider, modelId) => models.find(model => model.provider === provider && model.id === modelId);
	return registry;
}

function createContext(options: {
	models: Model<Api>[];
	settings: Settings;
	fetch: FetchImpl;
	activeModel?: Model<Api>;
	credentials?: Record<string, string | undefined>;
}): CustomToolContext {
	return {
		fetch: options.fetch,
		sessionManager: SessionManager.inMemory("/tmp"),
		modelRegistry: createRegistry(options.models, options.credentials),
		model: options.activeModel,
		settings: options.settings,
		isIdle: () => true,
		hasQueuedMessages: () => false,
		abort: () => {},
	};
}

function imageResponse(): Response {
	const inlineData = { data: PNG_DATA, mimeType: "image/png" };
	const response = { candidates: [{ content: { parts: [{ inlineData }] } }] };
	return new Response(`data: ${JSON.stringify({ response })}\n\n`, { headers: { "content-type": "text/event-stream" } });
}

function hostedResponse(): Response {
	const response = { output: [{ type: "image_generation_call", result: WEBP_DATA }] };
	return new Response(`data: ${JSON.stringify({ type: "response.completed", response })}\n\n`, {
		headers: { "content-type": "text/event-stream" },
	});
}

function collectPaths(result: CustomToolResult<{ imagePaths: string[] }>): void {
	generatedImagePaths.push(...(result.details?.imagePaths ?? []));
}

/** Asserts the result carries a leading text block and one image block per generated image. */
function expectGeneratedImageBlocks(
	result: CustomToolResult<{ imagePaths: string[] }>,
	expected: Array<{ data: string; mimeType: string }>,
): void {
	const [text, ...images] = result.content;
	expect(text?.type).toBe("text");
	expect(images).toEqual(expected.map(image => ({ type: "image", data: image.data, mimeType: image.mimeType })));
	expect(result.details?.imagePaths).toHaveLength(expected.length);
}

describe("imageGenTool catalog routing", () => {
	it("offline skips a foreign image backend and uses a same-provider fallback", async () => {
		const foreign = catalogModel("channel-a", "foreign-image", "google-gemini-cli");
		const local = catalogModel("channel-c", "same-image", "google-gemini-cli");
		const active = catalogModel("channel-c", "active-chat", "google-gemini-cli", "chat");
		const urls: string[] = [];
		const settings = Settings.isolated({
			"models.offline": true,
			modelRoles: { image: "channel-a/foreign-image" },
			"retry.fallbackChains": { image: ["channel-c/same-image"] },
		});
		const ctx = createContext({
			models: [foreign, local, active],
			settings,
			activeModel: active,
			fetch: async input => {
				urls.push(input.toString());
				return imageResponse();
			},
		});

		const result = await imageGenTool.execute("offline", { subject: "a harbor" }, undefined, ctx);
		collectPaths(result);
		expect(urls).toEqual(["https://channel-c.example/v1/v1internal:streamGenerateContent?alt=sse"]);
		expect(result.details?.model).toBe("same-image");
	});

	it("registers without resolving credentials", async () => {
		const registry = createRegistry([]);
		expect(await getImageGenTools(registry)).toEqual([imageGenTool]);
		expect(await getImageGenToolsWithRegistry(registry)).toEqual([imageGenTool]);
		const schema = JSON.stringify(imageGenTool.parameters.toJsonSchema());
		expect(schema).toContain('"model"');
		expect(schema).not.toContain('"provider"');
	});

	it("uses a request model override as a single explicit candidate", async () => {
		const configured = catalogModel("channel-a", "configured-image", "google-gemini-cli");
		const requested = catalogModel("channel-b", "requested-image", "google-gemini-cli");
		const urls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			urls.push(input.toString());
			return imageResponse();
		};
		const settings = Settings.isolated({
			modelRoles: { image: "channel-a/configured-image" },
			"retry.fallbackChains": { image: ["channel-b/requested-image"] },
		});
		const ctx = createContext({ models: [configured, requested], settings, fetch: fetchMock });

		const result = await imageGenTool.execute(
			"override",
			{ subject: "a catalog override", model: "channel-b/requested-image" },
			undefined,
			ctx,
		);
		collectPaths(result);

		expect(urls).toEqual(["https://channel-b.example/v1/v1internal:streamGenerateContent?alt=sse"]);
		expect(result.details?.model).toBe("requested-image");
	});

	it("tries the session model's same-provider image swap before the default image chain", async () => {
		const alternate = catalogModel("channel-a", "alternate-image", "google-gemini-cli");
		const swap = catalogModel("channel-c", "active-image", "google-gemini-cli");
		const active = { ...catalogModel("channel-c", "active-chat", "google-gemini-cli", "chat"), imageModel: "active-image" };
		const urls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			urls.push(input.toString());
			return imageResponse();
		};
		const ctx = createContext({
			models: [alternate, swap, active],
			settings: Settings.isolated(),
			fetch: fetchMock,
			activeModel: active,
		});

		const result = await imageGenTool.execute("swap", { subject: "active provider" }, undefined, ctx);
		collectPaths(result);

		expect(urls).toEqual(["https://channel-c.example/v1/v1internal:streamGenerateContent?alt=sse"]);
		expect(result.details?.provider).toBe("channel-c");
	});

	it("skips a candidate whose configured authentication is unavailable", async () => {
		const unavailable = catalogModel("channel-a", "first-image", "google-gemini-cli");
		const fallback = catalogModel("channel-b", "fallback-image", "google-gemini-cli");
		const urls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			urls.push(input.toString());
			return imageResponse();
		};
		const settings = Settings.isolated({
			modelRoles: { image: "channel-a/first-image" },
			"retry.fallbackChains": { image: ["channel-b/fallback-image"] },
		});
		const ctx = createContext({
			models: [unavailable, fallback],
			settings,
			fetch: fetchMock,
			credentials: { "channel-a": undefined },
		});

		const result = await imageGenTool.execute("auth-skip", { subject: "fallback" }, undefined, ctx);
		collectPaths(result);

		expect(urls).toEqual(["https://channel-b.example/v1/v1internal:streamGenerateContent?alt=sse"]);
		expect(result.details?.model).toBe("fallback-image");
	});

	it("skips unsupported image APIs and continues the resolved chain", async () => {
		const unsupported = catalogModel("custom", "unsupported-image", "openai-completions");
		const fallback = catalogModel("channel-b", "fallback-image", "google-gemini-cli");
		const settings = Settings.isolated({
			modelRoles: { image: "custom/unsupported-image" },
			"retry.fallbackChains": { image: ["channel-b/fallback-image"] },
		});
		const urls: string[] = [];
		const fetchMock: FetchImpl = async input => {
			urls.push(input.toString());
			return imageResponse();
		};
		const ctx = createContext({ models: [unsupported, fallback], settings, fetch: fetchMock });

		const result = await imageGenTool.execute("unsupported", { subject: "fallback" }, undefined, ctx);
		collectPaths(result);

		expect(urls).toEqual(["https://channel-b.example/v1/v1internal:streamGenerateContent?alt=sse"]);
		expect(result.details?.model).toBe("fallback-image");
	});

	it("advances after provider HTTP failures and aggregates an exhausted chain", async () => {
		const first = catalogModel("channel-a", "first-image", "google-gemini-cli");
		const second = catalogModel("channel-b", "second-image", "google-gemini-cli");
		const settings = Settings.isolated({
			modelRoles: { image: "channel-a/first-image" },
			"retry.fallbackChains": { image: ["channel-b/second-image"] },
		});
		let calls = 0;
		const succeedingFetch: FetchImpl = async () => {
			calls++;
			if (calls === 1) return new Response(JSON.stringify({ error: { message: "first failed" } }), { status: 503 });
			return imageResponse();
		};
		const successContext = createContext({ models: [first, second], settings, fetch: succeedingFetch });
		const result = await imageGenTool.execute("http-fallback", { subject: "fallback" }, undefined, successContext);
		collectPaths(result);
		expect(result.details?.model).toBe("second-image");

		const gatewayPage = `<!DOCTYPE html>\n<html>\n<body>\n${"<p>Bad gateway</p>\n".repeat(500)}</body>\n</html>`;
		const failingFetch: FetchImpl = async input =>
			input.toString().startsWith("https://channel-a.example")
				? new Response(JSON.stringify({ error: { message: "Duplicate parameter: 'image'." } }), { status: 400 })
				: new Response(gatewayPage, { status: 502 });
		const failingContext = createContext({ models: [first, second], settings, fetch: failingFetch });
		const failure = await imageGenTool
			.execute("aggregate", { subject: "fails" }, undefined, failingContext)
			.catch((error: unknown) => error);
		if (!(failure instanceof AggregateError)) throw new Error("Expected an exhausted image chain");
		expect(failure.errors).toHaveLength(2);
		expect(failure.message).toContain(
			"channel-a/first-image image request failed (400): Duplicate parameter: 'image'",
		);
		expect(failure.message).toContain("channel-b/second-image image request failed (502)");
		expect(failure.message).not.toContain("\n");
		expect(failure.message.length).toBeLessThan(gatewayPage.length / 4);
	});

	it("propagates transport I/O failures without trying the next model", async () => {
		const first = catalogModel("channel-a", "first-image", "google-gemini-cli");
		const second = catalogModel("channel-b", "second-image", "google-gemini-cli");
		const settings = Settings.isolated({
			modelRoles: { image: "channel-a/first-image" },
			"retry.fallbackChains": { image: ["channel-b/second-image"] },
		});
		let calls = 0;
		const fetchMock: FetchImpl = async () => {
			calls++;
			throw new TypeError("socket closed");
		};
		const ctx = createContext({ models: [first, second], settings, fetch: fetchMock });

		await expect(imageGenTool.execute("io", { subject: "network" }, undefined, ctx)).rejects.toThrow("socket closed");
		expect(calls).toBe(1);
	});

	it("uses the configured Antigravity image id without discovery", async () => {
		const model = catalogModel("google-antigravity", "gemini-selected-image", "google-gemini-cli");
		const requestBodies: Array<Record<string, unknown>> = [];
		const fetchMock: FetchImpl = async (input, init) => {
			const url = input.toString();
			expect(url).toBe("https://google-antigravity.example/v1/v1internal:streamGenerateContent?alt=sse");
			requestBodies.push(JSON.parse(String(init?.body)));
			return new Response(
				`data: ${JSON.stringify({ response: { candidates: [{ content: { role: "model", parts: [{ inlineData: { data: PNG_DATA, mimeType: "image/png" } }] } }] } })}\n\n`,
				{ status: 200, headers: { "content-type": "text/event-stream" } },
			);
		};
		const credentials = JSON.stringify({ token: "antigravity-token", projectId: "catalog-project" });
		const settings = Settings.isolated({ modelRoles: { image: "google-antigravity/gemini-selected-image" } });
		const ctx = createContext({
			models: [model],
			settings,
			fetch: fetchMock,
			credentials: { "google-antigravity": credentials },
		});

		const result = await imageGenTool.execute("antigravity", { subject: "fallback id" }, undefined, ctx);
		collectPaths(result);

		expect(requestBodies[0]).toMatchObject({ model: "gemini-selected-image", project: "catalog-project" });
		expectGeneratedImageBlocks(result, [{ data: PNG_DATA, mimeType: "image/png" }]);
		expect(result.details?.model).toBe("gemini-selected-image");
	});

	it("lets a hosted-image session model generate by itself when its proxy lacks the swap target", async () => {
		const proxied = { ...catalogModel("my-proxy", "gpt-5.6-sol", "openai-codex-responses", "chat"), hostedImage: true };
		let requestBody: Record<string, unknown> | undefined;
		const fetchMock: FetchImpl = async (_input, init) => {
			requestBody = JSON.parse(String(init?.body));
			return hostedResponse();
		};
		const ctx = createContext({
			models: [proxied],
			settings: Settings.isolated(),
			fetch: fetchMock,
			activeModel: proxied,
		});

		const result = await imageGenTool.execute("as-is", { subject: "proxy" }, undefined, ctx);
		collectPaths(result);

		expect(requestBody?.model).toBe("gpt-5.6-sol");
		const tools = requestBody?.tools;
		if (!Array.isArray(tools)) throw new Error("Expected hosted image tools");
		expect(tools[0]).not.toHaveProperty("model");
		expect(result.details?.imageCount).toBe(1);
	});

	it("labels a LiteLLM hosted image request with the conversation session header", async () => {
		const proxied = { ...catalogModel("litellm", "gpt-5.6-sol", "openai-codex-responses", "chat"), hostedImage: true };
		const sessionHeaders: (string | null)[] = [];
		const fetchMock: FetchImpl = async (_input, init) => {
			sessionHeaders.push(new Headers(init?.headers).get("x-litellm-session-id"));
			return hostedResponse();
		};
		const ctx = createContext({
			models: [proxied],
			settings: Settings.isolated(),
			fetch: fetchMock,
			activeModel: proxied,
		});

		const result = await imageGenTool.execute("litellm-hosted", { subject: "proxy" }, undefined, ctx);
		collectPaths(result);

		expect(sessionHeaders).toEqual([ctx.sessionManager.getSessionId()]);
	});

	it("omits the image tool model for Codex hosted image requests", async () => {
		const image = catalogModel("openai-codex", "gpt-image-selected", "openai-codex-responses");
		const carrier = catalogModel("openai-codex", "gpt-5.5", "openai-codex-responses", "chat");
		let requestBody: Record<string, unknown> | undefined;
		const fetchMock: FetchImpl = async (_input, init) => {
			requestBody = JSON.parse(String(init?.body));
			const event = {
				type: "response.completed",
				response: { output: [{ type: "image_generation_call", result: WEBP_DATA }] },
			};
			return new Response(`data: ${JSON.stringify(event)}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const settings = Settings.isolated({ modelRoles: { image: "openai-codex/gpt-image-selected" } });
		const ctx = createContext({ models: [image, carrier], settings, fetch: fetchMock });

		const result = await imageGenTool.execute("codex-hosted", { subject: "codex" }, undefined, ctx);
		collectPaths(result);

		expect(requestBody?.model).toBe("gpt-5.5");
		const tools = requestBody?.tools;
		if (!Array.isArray(tools)) throw new Error("Expected hosted image tools");
		expect(tools[0]).toMatchObject({ type: "image_generation" });
		expect(tools[0]).not.toHaveProperty("model");
	});

	it("reports the image model, size, and quality the Codex backend actually ran", async () => {
		const image = catalogModel("openai-codex", "gpt-image-2", "openai-codex-responses");
		const carrier = catalogModel("openai-codex", "gpt-5.5", "openai-codex-responses", "chat");
		// The Codex backend streams the image in `output_item.done`, leaves `response.completed.output` empty,
		// and echoes its own tool configuration, ignoring the requested model/size/quality.
		const events = [
			{
				type: "response.output_item.done",
				item: { type: "image_generation_call", result: WEBP_DATA, size: "1774x887", quality: "low" },
			},
			{
				type: "response.completed",
				response: {
					output: [],
					tools: [{ type: "image_generation", model: "gpt-image-2-codex", size: "auto", quality: "auto" }],
				},
			},
		];
		const fetchMock: FetchImpl = async () =>
			new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(""), {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		const settings = Settings.isolated({ modelRoles: { image: "openai-codex/gpt-image-2" } });
		const ctx = createContext({ models: [image, carrier], settings, fetch: fetchMock });

		const result = await imageGenTool.execute(
			"codex-actual",
			{ subject: "codex", aspect_ratio: "16:9" },
			undefined,
			ctx,
		);
		collectPaths(result);

		expect(result.details?.model).toBe("gpt-image-2-codex");
		expect(result.content[1]).toMatchObject({ type: "image", data: WEBP_DATA });
		const text = result.content[0]?.type === "text" ? result.content[0].text : "";
		expect(text).toContain("Model: gpt-image-2-codex (catalog entry openai-codex/gpt-image-2)");
		expect(text).toContain("(1774x887, quality low)");
	});

	it("fails when the provider returns no image", async () => {
		const image = catalogModel("openai-codex", "gpt-image-2", "openai-codex-responses");
		const carrier = catalogModel("openai-codex", "gpt-5.5", "openai-codex-responses", "chat");
		const fetchMock: FetchImpl = async () => {
			const event = { type: "response.completed", response: { output: [] } };
			return new Response(`data: ${JSON.stringify(event)}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const settings = Settings.isolated({ modelRoles: { image: "openai-codex/gpt-image-2" } });
		const ctx = createContext({ models: [image, carrier], settings, fetch: fetchMock });
		await expect(imageGenTool.execute("empty", { subject: "apple" }, undefined, ctx)).rejects.toThrow(
			/returned no image/,
		);
	});

	it("spells the requested shape into the Codex prompt because the backend ignores the size field", async () => {
		const image = catalogModel("openai-codex", "gpt-image-2", "openai-codex-responses");
		const carrier = catalogModel("openai-codex", "gpt-5.5", "openai-codex-responses", "chat");
		const requests: Record<string, unknown>[] = [];
		const fetchMock: FetchImpl = async (_input, init) => {
			requests.push(JSON.parse(String(init?.body)));
			const event = {
				type: "response.completed",
				response: { output: [{ type: "image_generation_call", result: REAL_PNG_DATA }] },
			};
			return new Response(`data: ${JSON.stringify(event)}\n\n`, {
				status: 200,
				headers: { "content-type": "text/event-stream" },
			});
		};
		const settings = Settings.isolated({ modelRoles: { image: "openai-codex/gpt-image-2" } });
		const ctx = createContext({ models: [image, carrier], settings, fetch: fetchMock });

		const results = [];
		for (const params of [{ aspect_ratio: "3:2" as const }, { image_size: "1024x1536" as const }]) {
			const result = await imageGenTool.execute("codex-shape", { subject: "apple", ...params }, undefined, ctx);
			collectPaths(result);
			results.push(result);
		}
		// The provider's own size comes back resampled to the requested image_size.
		const sized = results[1]!;
		const sizedBlock = sized.content[1];
		expect(sizedBlock?.type).toBe("image");
		const sizedData = sizedBlock?.type === "image" ? sizedBlock.data : "";
		expect(await new Bun.Image(Buffer.from(sizedData, "base64")).metadata()).toMatchObject({
			width: 1024,
			height: 1536,
		});
		expect(await new Bun.Image(fs.readFileSync(sized.details!.imagePaths[0]!)).metadata()).toMatchObject({
			width: 1024,
			height: 1536,
		});

		const sent = requests.map(body => {
			const input = body.input as Array<{ content: Array<{ text?: string }> }>;
			const tools = body.tools as Array<{ size?: string }>;
			return { text: input[0]?.content[0]?.text, size: tools[0]?.size };
		});
		expect(sent).toEqual([
			{ text: "apple.\n\nOutput format: landscape image, 3:2 aspect ratio.", size: "1536x1024" },
			{ text: "apple.\n\nOutput format: portrait image, 1024x1536 pixels.", size: "1024x1536" },
		]);
	});

	it.skipIf(process.platform === "win32")(
		"rejects a FIFO image input before reading or contacting the provider",
		async () => {
			// Real kernel FIFO I/O cannot be driven by fake timers; the race proves the async read rejects boundedly.
			const tempDir = TempDir.createSync("@omp-image-special-file-");
			const fifo = path.join(tempDir.path(), "input.png");
			try {
				expect(Bun.spawnSync(["mkfifo", fifo]).exitCode).toBe(0);
				let fetchCalls = 0;
				const model = catalogModel("channel-a", "test-image", "google-gemini-cli");
				const ctx = createContext({
					models: [model],
					settings: Settings.isolated(),
					fetch: async () => {
						fetchCalls++;
						return imageResponse();
					},
				});
				const loading = imageGenTool
					.execute(
						"special-image",
						{ subject: "edit", model: "channel-a/test-image", input: [{ path: fifo }] },
						undefined,
						ctx,
					)
					.then(
						() => undefined,
						error => error,
					);
				const outcome = await Promise.race([loading, Bun.sleep(1_500).then(() => "HUNG" as const)]);
				if (outcome === "HUNG") {
					try {
						fs.closeSync(fs.openSync(fifo, fs.constants.O_WRONLY | fs.constants.O_NONBLOCK));
					} catch (error) {
						if (!hasFsCode(error, "ENXIO")) throw error;
					}
					await loading;
				}
				expect(outcome).toBeInstanceOf(Error);
				expect(outcome).toHaveProperty(
					"message",
					`Cannot load '${fifo}': it is a FIFO, not a regular file or directory.`,
				);
				expect(fetchCalls).toBe(0);
			} finally {
				tempDir.removeSync();
			}
		},
		10_000,
	);
});
