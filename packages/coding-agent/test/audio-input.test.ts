import { describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import { type Model, supportsAudioInput } from "@oh-my-pi/pi-ai";
import { buildTransformedCodexRequestBody } from "@oh-my-pi/pi-ai/providers/openai-codex-responses";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { processFileArguments } from "@oh-my-pi/pi-coding-agent/cli/file-processor";
import { buildRegisteredModel } from "@oh-my-pi/pi-coding-agent/config/custom-models";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { BlobStore } from "@oh-my-pi/pi-coding-agent/session/blob-store";
import { convertToLlm } from "@oh-my-pi/pi-coding-agent/session/messages";
import type { SessionMessageEntry } from "@oh-my-pi/pi-coding-agent/session/session-entries";
import { resolveBlobRefsInEntries } from "@oh-my-pi/pi-coding-agent/session/session-loader";
import { prepareEntryForPersistence } from "@oh-my-pi/pi-coding-agent/session/session-persistence";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { ReadTool } from "@oh-my-pi/pi-coding-agent/tools/read";
import { generateFileMentionMessages } from "@oh-my-pi/pi-coding-agent/utils/file-mentions";
import { TempDir } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/coda-i18n";
import { OPUS_A, OPUS_B } from "../../ai/test/fixtures/ogg-opus";

const model = buildModel({
	id: "contract", name: "Contract", provider: "cgs-codex", api: "openai-codex-responses",
	baseUrl: "https://example.invalid", input: ["text", "audio"], reasoning: false,
	contextWindow: 128000, maxTokens: 1000, cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
});

function readTool(cwd: string, active?: Model): ReadTool {
	return new ReadTool({ cwd, settings: Settings.isolated(), hasUI: false, getActiveModel: () => active } as ToolSession);
}

describe("local Ogg Opus input", () => {
	it("uses the registered CGS modalities and API, never the upstream model name", () => {
		const spec = {
			id: "gpt-6.3-astra", name: "Astra", contextWindow: 128000, maxTokens: 1000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		};
		const config = { baseUrl: model.baseUrl, api: model.api };
		const selected = buildRegisteredModel("cgs-codex", config, { ...spec, input: ["text", "audio"] });
		expect(supportsAudioInput(selected)).toBe(true);
		expect(supportsAudioInput(buildRegisteredModel("cgs-codex", config, { ...spec, input: ["text", "image"] }))).toBe(false);
		expect(supportsAudioInput(buildRegisteredModel("cgs-openai", { ...config, api: "openai-completions" },
			{ ...spec, input: ["text", "audio"] }))).toBe(false);
	});

	it("recognizes byte signatures, preserving file order and payload across CLI, mentions and read", async () => {
		using dir = TempDir.createSync("@coda-audio-");
		const first = dir.join("first.bin");
		const second = dir.join("second.opus");
		await Bun.write(first, Uint8Array.fromBase64(OPUS_A));
		await Bun.write(second, Uint8Array.fromBase64(OPUS_B));
		const files = await processFileArguments([first, second], { model });
		expect(files.attachments.map(part => part.data)).toEqual([OPUS_A, OPUS_B]);
		expect(files.text).not.toContain(dir.path());
		const mentions = await generateFileMentionMessages([second, first], dir.path(), { model });
		const context = { messages: convertToLlm(mentions, model) };
		const body = await buildTransformedCodexRequestBody(model, context, undefined);
		expect(body.input?.[0].content).toEqual([OPUS_B, OPUS_A].map(data => ({ type: "input_audio", audio_url: `data:audio/ogg;base64,${data}` })));
		const result = await readTool(dir.path(), model).execute("read_audio", { path: first });
		expect(result.content).toEqual([{ type: "audio", data: OPUS_A, mimeType: "audio/ogg", sourcePath: first }]);
	});

	it("refuses URLs, ranges, fake files, unsupported models and oversized files without a text fallback", async () => {
		using dir = TempDir.createSync("@coda-audio-");
		const file = dir.join("invalid.ogg");
		await Bun.write(file, "not an audio stream");
		const tool = readTool(dir.path(), model);
		expect(supportsAudioInput({ api: "openai-completions", input: ["audio", "image"] })).toBe(false);
		await expect(readTool(dir.path()).execute("read", { path: file })).rejects.toThrow(t("coda.audio.unsupported"));
		await expect(tool.execute("read", { path: "https://example.invalid/a.ogg" })).rejects.toThrow(t("coda.audio.local"));
		await expect(tool.execute("read", { path: `${file}:1-2` })).rejects.toThrow(t("coda.audio.local"));
		await expect(processFileArguments([file], { model })).rejects.toThrow(t("coda.audio.invalid"));
		await expect(generateFileMentionMessages([file], dir.path(), { model })).rejects.toThrow(t("coda.audio.invalid"));
		await fs.truncate(file, 13 * 1024 * 1024);
		await expect(tool.execute("read", { path: file })).rejects.toThrow(t("coda.audio.limit"));
	});

	it("replays long attachments from the blob store without truncating or exposing missing data", async () => {
		using dir = TempDir.createSync("@coda-audio-");
		const store = new BlobStore(dir.path());
		const data = Buffer.alloc(400_000, 42).toString("base64");
		const entry: SessionMessageEntry = {
			type: "message", id: "entry", parentId: null, timestamp: new Date(0).toISOString(),
			message: { role: "user", content: [{ type: "audio", mimeType: "audio/ogg", data }], timestamp: 1 },
		};
		const persisted = prepareEntryForPersistence(entry, store) as SessionMessageEntry;
		expect(JSON.stringify(persisted)).toContain("blob:sha256:");
		const missing = structuredClone(persisted);
		await resolveBlobRefsInEntries([persisted], store);
		expect(persisted).toEqual(entry);
		await resolveBlobRefsInEntries([missing], new BlobStore(dir.join("empty")));
		await expect(buildTransformedCodexRequestBody(model, { messages: convertToLlm([missing.message], model) }, undefined))
			.rejects.toThrow(t("coda.audio.invalid"));
	});
});
