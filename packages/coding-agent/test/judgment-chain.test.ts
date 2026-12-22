import { afterEach, describe, expect, it, vi } from "bun:test";
import type { ChatUsageEvent } from "@oh-my-pi/pi-agent-core";
import type {
	Api,
	AssistantMessage,
	ChoiceQuestion,
	ImageContent,
	Model,
} from "@oh-my-pi/pi-ai";
import * as ai from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { cfgModelRoles } from "@oh-my-pi/pi-coding-agent/config/model-settings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { ChainJudge, journalJudgmentUsage } from "@oh-my-pi/pi-coding-agent/judgment";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createInMemoryAuthStorage } from "./helpers/agent-session-setup";
const ONLINE = getBundledModel("anthropic", "claude-sonnet-4-6");
if (!ONLINE) throw new Error("Expected a chat model");

const ONLINE_BACKUP = { ...ONLINE, id: "claude-sonnet-judge-backup", name: "Judge Backup" } as Model<Api>;

const TEXT_ONLY = { ...ONLINE, id: "text-only-judge", name: "Text-only judge", input: ["text"] } as Model<Api>;

const VISION_CHAT = {
	...ONLINE,
	id: "vision-chat-judge",
	name: "Vision chat judge",
	input: ["text", "image"],
} as Model<Api>;
const IMAGE_ONE: ImageContent = {
	type: "image",
	data: "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAIAAACQd1PeAAAADElEQVR4nGP4z8AAAAMBAQDJ/pLvAAAAAElFTkSuQmCC",
	mimeType: "image/png",
};
const TIER_QUESTION: ChoiceQuestion<"low" | "high"> = {
	type: "choice",
	instructions: "Choose the reasoning tier.",
	criteria: { low: "simple", high: "complex" },
};

function makeRegistry(models: Model<Api>[], keys: Record<string, string> = {}): ModelRegistry {
	const authStorage = createInMemoryAuthStorage();
	for (const provider in keys) authStorage.keys.setRuntime(provider, keys[provider]!);
	const registry = new ModelRegistry(authStorage, "/nonexistent/judgment-chain-models.yml");
	// Return the supplied fixtures directly; getAvailable's normal auth filtering is intentionally bypassed.
	vi.spyOn(registry, "getAvailable").mockReturnValue(models);
	return registry;
}

function reply(model: Model<Api>, text: string, stopReason: AssistantMessage["stopReason"] = "stop"): AssistantMessage {
	return {
		role: "assistant",
		content: [{ type: "text", text }],
		api: model.api,
		provider: model.provider,
		model: model.id,
		usage: {
			input: 3,
			output: 1,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 4,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		stopReason,
		timestamp: Date.now(),
	};
}

afterEach(() => {
	vi.restoreAllMocks();
});

describe("ChainJudge", () => {
	it.each(["models.noJudge", "models.offline"])(
		"%s prevents foreign judge requests and retains same-provider fallback",
		async key => {
			const foreign = { ...ONLINE, id: "foreign-judge", provider: "foreign" } as Model<Api>;
			const settings = Settings.isolated({ [key]: true, modelRoles: { judge: "foreign/foreign-judge" } });
			const registry = makeRegistry([foreign, ONLINE], { foreign: "key", [ONLINE.provider]: "online-key" });
			const complete = vi.spyOn(ai, "completeSimple").mockImplementation(async model => reply(model, "level: low"));
			const judge = new ChainJudge({ settings, registry, purpose: "test", sessionModel: ONLINE });

			const result = await judge.judge({ state: "rename a local", questions: { level: TIER_QUESTION } });

			expect(result.answers.level.choice).toBe("low");
			expect(complete.mock.calls.map(([model]) => model.id)).toEqual([ONLINE.id]);
		},
	);
	it.each([false, true])("tries the lead first and falls back on failure (%s)", async leadFails => {
		const settings = Settings.isolated({
			modelRoles: { judge: `${ONLINE.provider}/${ONLINE.id}` },
			"retry.fallbackChains": { judge: [`${ONLINE_BACKUP.provider}/${ONLINE_BACKUP.id}`] },
		});
		const registry = makeRegistry([ONLINE, ONLINE_BACKUP], { [ONLINE.provider]: "key" });
		const attempted: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			attempted.push(model.id);
			if (leadFails && model.id === ONLINE_BACKUP.id) throw new Error("unavailable");
			return reply(model, "level: high");
		});
		const judge = new ChainJudge({
			settings, registry, purpose: "test", leadModel: `${ONLINE_BACKUP.provider}/${ONLINE_BACKUP.id}`,
		});
		const result = await judge.judge({ state: "find references", questions: { level: TIER_QUESTION } });
		expect(result.answers.level.choice).toBe("high");
		expect(attempted).toEqual(leadFails ? [ONLINE_BACKUP.id, ONLINE.id] : [ONLINE_BACKUP.id]);
	});

	it("ignores an unmatched lead and does not retry a lead already in the chain", async () => {
		const settings = Settings.isolated({ modelRoles: { judge: `${ONLINE.provider}/${ONLINE.id}` } });
		const registry = makeRegistry([ONLINE], { [ONLINE.provider]: "key" });
		const deps = { settings, registry, purpose: "test" };
		expect(new ChainJudge({ ...deps, leadModel: "missing/unknown" }).primaryModel()?.id).toBe(ONLINE.id);
		const judge = new ChainJudge({ ...deps, leadModel: `${ONLINE.provider}/${ONLINE.id}` });
		const complete = vi.spyOn(ai, "completeSimple").mockRejectedValue(new Error("unavailable"));
		await expect(judge.judge({ state: "x", questions: { level: TIER_QUESTION } })).rejects.toThrow("unavailable");
		expect(complete).toHaveBeenCalledTimes(1);
	});

	it("journals judgment usage on the active branch and stops once the session changes", async () => {
		const settings = Settings.isolated({ modelRoles: { judge: `${ONLINE.provider}/${ONLINE.id}` } });
		const registry = makeRegistry([ONLINE], { [ONLINE.provider]: "key" });
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _context, options) => {
			const response = reply(model, "level: high");
			options?.onAttempt?.(response);
			return response;
		});
		const manager = SessionManager.inMemory();
		manager.appendMessage({ role: "user", content: "locate the scheduler", timestamp: 1 });
		const leafBefore = manager.getLeafId();
		const judge = new ChainJudge({ settings, registry, purpose: "find", onUsage: journalJudgmentUsage(manager) });
		const request = { state: "redesign the scheduler", questions: { level: TIER_QUESTION } };

		await judge.judge(request);
		const usage = manager.getBranch().filter(entry => entry.type === "model_usage");
		expect(usage).toHaveLength(1);
		expect(usage[0]).toMatchObject({
			parentId: leafBefore,
			purpose: "find",
			role: "judge",
			model: ONLINE.id,
			usage: { input: 3, output: 1 },
		});
		expect(manager.getLeafId()).toBe(usage[0]!.id);

		await manager.newSession();
		await judge.judge(request);
		expect(manager.getBranch().filter(entry => entry.type === "model_usage")).toHaveLength(0);
	});

	it("skips a rejected candidate on later calls and goes straight to the fallback", async () => {
		const settings = Settings.isolated({
			modelRoles: { judge: `${ONLINE.provider}/${ONLINE.id}` },
			"retry.fallbackChains": { judge: [`${ONLINE_BACKUP.provider}/${ONLINE_BACKUP.id}`] },
		});
		const registry = makeRegistry([ONLINE, ONLINE_BACKUP], { [ONLINE.provider]: "key" });
		const attempted: string[] = [];
		vi.spyOn(registry, "getApiKey").mockImplementation(async model => {
			attempted.push(model.id);
			if (model.id === ONLINE.id) throw Object.assign(new Error("not found"), { status: 404 });
			return "key";
		});
		vi.spyOn(ai, "completeSimple").mockImplementation(async model => reply(model, "level: high"));
		const request = { state: "x", questions: { level: TIER_QUESTION } };
		for (let i = 0; i < 2; i++) {
			const result = await new ChainJudge({ settings, registry, purpose: "test" }).judge(request);
			expect(result.answers.level.choice).toBe("high");
		}
		expect(attempted).toEqual([ONLINE.id, ONLINE_BACKUP.id, ONLINE_BACKUP.id]);
	});

	it("reports an explicit error when no candidate supports image judgments", async () => {
		const settings = Settings.isolated({ modelRoles: { judge: `${TEXT_ONLY.provider}/${TEXT_ONLY.id}` } });
		const registry = makeRegistry([TEXT_ONLY], { [TEXT_ONLY.provider]: "key" });
		const chat = vi.spyOn(ai, "completeSimple");

		await expect(
			new ChainJudge({ settings, registry, purpose: "test" }).judge({
				state: "look at this",
				questions: { visible: { type: "noul", instructions: "Is an object visible?" } },
				images: [IMAGE_ONE],
			}),
		).rejects.toThrow("judgment: no compatible judge candidate supports images");

		expect(chat).not.toHaveBeenCalled();
	});

	it("uses vision chat after filtering the text-only candidate", async () => {
		const settings = Settings.isolated({
			modelRoles: { judge: `${TEXT_ONLY.provider}/${TEXT_ONLY.id}` },
			"retry.fallbackChains": {
				judge: [`${VISION_CHAT.provider}/${VISION_CHAT.id}`],
			},
		});
		const registry = makeRegistry([TEXT_ONLY, VISION_CHAT], { [VISION_CHAT.provider]: "vision-key" });
		let userContent: unknown;
		const chat = vi.spyOn(ai, "completeSimple").mockImplementation(async (model, context, options) => {
			userContent = context.messages.find(message => message.role === "user")?.content;
			const response = reply(model, "visible: yes");
			options?.onAttempt?.(response);
			return response;
		});

		const result = await new ChainJudge({ settings, registry, purpose: "test" }).judge({
			state: "look at this",
			questions: { visible: { type: "noul", instructions: "Is an object visible?" } },
			images: [IMAGE_ONE],
		});

		expect(result.answers.visible.noul).toBe(1);
		expect(chat.mock.calls.map(([model]) => model.id)).toEqual([VISION_CHAT.id]);
		const imageBlocks = Array.isArray(userContent)
			? userContent.filter((block): block is ImageContent => block.type === "image")
			: [];
		expect(imageBlocks).toHaveLength(1);
		const imageMetadata = await new Bun.Image(Buffer.from(imageBlocks[0]!.data, "base64")).metadata();
		expect(Math.min(imageMetadata.width, imageMetadata.height)).toBeGreaterThanOrEqual(200);
		expect(imageBlocks[0]?.data).not.toBe(IMAGE_ONE.data);
	});

	it("normalizes prompted image inputs for each selected model without mutating originals", async () => {
		const stbModel = {
			...VISION_CHAT,
			id: "stb-vision-chat-judge",
			name: "STB vision chat judge",
			imageInputDecoder: "stb",
		} as Model<Api>;
		const settings = Settings.isolated({
			modelRoles: { judge: `${stbModel.provider}/${stbModel.id}` },
			"retry.fallbackChains": { judge: [`${VISION_CHAT.provider}/${VISION_CHAT.id}`] },
		});
		const registry = makeRegistry([stbModel, VISION_CHAT], { [VISION_CHAT.provider]: "vision-key" });
		const tinyImage: ImageContent = { ...IMAGE_ONE, detail: "original" };
		const webpBytes = await new Bun.Image(Buffer.from(IMAGE_ONE.data, "base64"))
			.resize(200, 200, { filter: "nearest" })
			.webp({ quality: 90 })
			.bytes();
		const webpImage: ImageContent = {
			type: "image",
			data: Buffer.from(webpBytes).toString("base64"),
			mimeType: "image/webp",
			detail: "high",
		};
		const attempts: Array<{ model: Model<Api>; images: ImageContent[] }> = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, context, options) => {
			const user = context.messages.find(message => message.role === "user");
			const images = Array.isArray(user?.content)
				? user.content.filter((block): block is ImageContent => block.type === "image")
				: [];
			attempts.push({ model, images });
			if (attempts.length === 1) throw new Error("first prompted candidate failed");
			const response = reply(model, "visible: yes");
			options?.onAttempt?.(response);
			return response;
		});

		const result = await new ChainJudge({ settings, registry, purpose: "test" }).judge({
			state: "look at this",
			questions: { visible: { type: "noul", instructions: "Is an object visible?" } },
			images: [tinyImage, webpImage],
		});

		expect(result.answers.visible.noul).toBe(1);
		expect(attempts.map(({ model }) => model.id)).toEqual([stbModel.id, VISION_CHAT.id]);
		const [stbImages, fallbackImages] = attempts.map(attempt => attempt.images);
		expect(stbImages).toHaveLength(2);
		expect(stbImages[0]?.detail).toBe("original");
		expect(stbImages[0]?.data).not.toBe(tinyImage.data);
		const tinyMetadata = await new Bun.Image(Buffer.from(stbImages[0]!.data, "base64")).metadata();
		expect(Math.min(tinyMetadata.width, tinyMetadata.height)).toBeGreaterThanOrEqual(200);
		expect(stbImages[1]?.mimeType).not.toBe("image/webp");
		expect(stbImages[1]?.data).not.toBe(webpImage.data);
		expect(stbImages[1]?.detail).toBe("high");
		const convertedWebpMetadata = await new Bun.Image(Buffer.from(stbImages[1]!.data, "base64")).metadata();
		expect(Math.min(convertedWebpMetadata.width, convertedWebpMetadata.height)).toBeGreaterThanOrEqual(200);
		expect(fallbackImages?.[1]).toEqual(webpImage);
		expect(fallbackImages?.[0]?.detail).toBe("original");
		expect(fallbackImages?.[0]?.data).not.toBe(tinyImage.data);
		expect(tinyImage).toEqual({ ...IMAGE_ONE, detail: "original" });
		expect(webpImage.mimeType).toBe("image/webp");
	});

	it("rejects a malformed image as caller error without trying any candidate", async () => {
		const settings = Settings.isolated({ modelRoles: { judge: `${VISION_CHAT.provider}/${VISION_CHAT.id}` } });
		const registry = makeRegistry([VISION_CHAT], { [VISION_CHAT.provider]: "key" });
		const chat = vi.spyOn(ai, "completeSimple");

		await expect(
			new ChainJudge({ settings, registry, purpose: "test" }).judge({
				state: "look at this",
				questions: { visible: { type: "noul", instructions: "Is an object visible?" } },
				images: [{ ...IMAGE_ONE, data: "not base64!" }],
			}),
		).rejects.toThrow("judgment: images[0] must contain non-empty base64 data");

		expect(chat).not.toHaveBeenCalled();
	});

	it("uses a capable session model when all role candidates are text-only", async () => {
		const settings = Settings.isolated({ modelRoles: { judge: `${TEXT_ONLY.provider}/${TEXT_ONLY.id}` } });
		const registry = makeRegistry([TEXT_ONLY], { [VISION_CHAT.provider]: "vision-key" });
		const chat = vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _context, options) => {
			const response = reply(model, "visible: yes");
			options?.onAttempt?.(response);
			return response;
		});

		const result = await new ChainJudge({
			settings,
			registry,
			purpose: "test",
			sessionModel: VISION_CHAT,
		}).judge({
			state: "look at this",
			questions: { visible: { type: "noul", instructions: "Is an object visible?" } },
			images: [IMAGE_ONE],
		});

		expect(result.answers.visible.noul).toBe(1);
		expect(chat).toHaveBeenCalledTimes(1);
	});

	it("propagates caller abort without attempting a fallback", async () => {
		const settings = Settings.isolated({
			modelRoles: { judge: `${ONLINE.provider}/${ONLINE.id}` },
			"retry.fallbackChains": { judge: [`${ONLINE_BACKUP.provider}/${ONLINE_BACKUP.id}`] },
		});
		const registry = makeRegistry([ONLINE, ONLINE_BACKUP], { [ONLINE.provider]: "online-key" });
		const controller = new AbortController();
		vi.spyOn(registry, "getApiKey").mockImplementation(async () => {
			controller.abort(new Error("caller stopped"));
			throw new Error("credential refresh interrupted");
		});
		const chat = vi.spyOn(ai, "completeSimple");

		await expect(
			new ChainJudge({ settings, registry, purpose: "test" }).judge(
				{ state: "x", questions: { level: TIER_QUESTION } },
				{ signal: controller.signal },
			),
		).rejects.toThrow("caller stopped");
		expect(chat).not.toHaveBeenCalled();
	});

	it("does not append a session model already present in the configured chain", async () => {
		const settings = Settings.isolated({
			modelRoles: { judge: `${ONLINE.provider}/${ONLINE.id}` },
			"retry.fallbackChains": { judge: [`${ONLINE_BACKUP.provider}/${ONLINE_BACKUP.id}`] },
		});
		const registry = makeRegistry([ONLINE, ONLINE_BACKUP], { [ONLINE.provider]: "online-key" });
		const attempted: string[] = [];
		vi.spyOn(ai, "completeSimple").mockImplementation(async model => {
			attempted.push(model.id);
			if (model.id === ONLINE.id) return reply(model, "unparseable");
			return reply(model, "level: low");
		});

		const result = await new ChainJudge({ settings, registry, purpose: "test", sessionModel: ONLINE }).judge({
			state: "rename a local",
			questions: { level: TIER_QUESTION },
		});

		expect(result.answers.level.choice).toBe("low");
		// The primary's three entries are its initial completion plus two format
		// corrections. A duplicated session fallback would add another three.
		expect(attempted).toEqual([ONLINE.id, ONLINE.id, ONLINE.id, ONLINE_BACKUP.id]);
	});

	it("follows a judge role change inside the chain reuse window", () => {
		const settings = Settings.isolated({ modelRoles: { judge: `${ONLINE.provider}/${ONLINE.id}` } });
		const registry = makeRegistry([ONLINE, ONLINE_BACKUP], { [ONLINE.provider]: "key" });
		const judge = new ChainJudge({ settings, registry, purpose: "test" });
		expect(judge.primaryModel()?.id).toBe(ONLINE.id);
		cfgModelRoles.override(settings, { judge: `${ONLINE_BACKUP.provider}/${ONLINE_BACKUP.id}` });
		expect(judge.primaryModel()?.id).toBe(ONLINE_BACKUP.id);
	});

	it("bills a chat-backed judgment once per completion attempt on the ledger and in telemetry", async () => {
		const settings = Settings.isolated({ modelRoles: { judge: `${ONLINE.provider}/${ONLINE.id}` } });
		const registry = makeRegistry([ONLINE], { [ONLINE.provider]: "online-key" });
		const replies = ["no idea", "level: high"];
		vi.spyOn(ai, "completeSimple").mockImplementation(async (model, _context, options) => {
			const response = reply(model, replies.shift() ?? "");
			response.usage.cost = { input: 0.01, output: 0, cacheRead: 0, cacheWrite: 0, total: 0.01 };
			options?.onAttempt?.(response);
			return response;
		});
		const onUsage = vi.fn();
		const events: ChatUsageEvent[] = [];
		const judge = new ChainJudge({
			settings,
			registry,
			purpose: "test",
			onUsage,
			telemetry: { onChatUsage: event => void events.push(event) },
		});

		// Telemetry hooks fire synchronously inside the attempt report.
		const result = await judge.judge({ state: "redesign the scheduler", questions: { level: TIER_QUESTION } });

		expect(result.answers.level.choice).toBe("high");
		// Two attempts (initial + format correction): each billed once, never re-billed from the aggregate result.
		expect(onUsage.mock.calls.map(([usage]) => usage.usage.cost.total)).toEqual([0.01, 0.01]);
		expect(events.map(event => [event.operation, event.cost])).toEqual([
			["judgment", { usd: 0.01, inputUsd: 0.01, outputUsd: 0 }],
			["judgment", { usd: 0.01, inputUsd: 0.01, outputUsd: 0 }],
		]);
	});
});
