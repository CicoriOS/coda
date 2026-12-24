import { resolveRequestBodyByteLimit } from "@oh-my-pi/pi-catalog/compat/request-size";
import { isRecord } from "@oh-my-pi/pi-utils";
import { t } from "@oh-my-pi/pi-utils/coda-i18n";
import { reachesBudgetedHost } from "./providers/anthropic-state";
import type { AudioContent, Model } from "./types";

// Chorus's request ceiling. The device MUX independently checks the negotiated
// limit against the entire serialized body before computing a delta.
export const MAX_AUDIO_REQUEST_BYTES = 16 * 1024 * 1024;

export function supportsAudioInput(model: Pick<Model, "api" | "input"> | undefined): boolean {
	return (
		(model?.api === "openai-codex-responses" || model?.api === "openai-responses") &&
		model.input.includes("audio")
	);
}

export function checkAudioSize(encodedBytes: number, model?: Model): void {
	const hostLimit = model && resolveRequestBodyByteLimit(model, reachesBudgetedHost(model));
	if (encodedBytes > Math.min(MAX_AUDIO_REQUEST_BYTES, hostLimit ?? Infinity)) throw new Error(t("coda.audio.limit"));
}

export function hasResponsesAudio(body: unknown): boolean {
	if (!isRecord(body) || !Array.isArray(body.input)) return false;
	return body.input.some(item => {
		if (!isRecord(item)) return false;
		const blocks = item.content ?? item.output;
		return Array.isArray(blocks) && blocks.some(block => block?.type === "input_audio");
	});
}

/** JSON replacer for transcript diagnostics, including native replay snapshots. */
export function redactAudioForDiagnostics(_key: string, value: unknown): unknown {
	if (isRecord(value) && (value.type === "audio" || value.type === "input_audio")) {
		return { type: value.type, redacted: true };
	}
	return typeof value === "string" && value.startsWith("data:audio/") ? "[redacted]" : value;
}

/** Native snapshots bypass the canonical block encoder on replay. */
export function validateNativeAudio(items: readonly unknown[], model: Model): void {
	for (const item of items) {
		if (!isRecord(item)) continue;
		const blocks = item.content ?? item.output;
		if (!Array.isArray(blocks)) continue;
		for (const part of blocks) {
			if (part?.type !== "input_audio") continue;
			if (!supportsAudioInput(model)) throw new Error(t("coda.audio.unsupported"));
			const prefix = "data:audio/ogg;base64,";
			if (typeof part.audio_url !== "string" || !part.audio_url.startsWith(prefix)) throw new Error(t("coda.audio.invalid"));
			validateAudioInput({ type: "audio", mimeType: "audio/ogg", data: part.audio_url.slice(prefix.length), format: part.format });
		}
	}
}

// Ogg uses a non-reflected CRC with zero initial/final values, unlike ZIP's CRC32.
let crcTable: Uint32Array | undefined;
function oggChecksum(bytes: Uint8Array, start: number, end: number): number {
	if (!crcTable) {
		crcTable = new Uint32Array(256);
		for (let i = 0; i < 256; i++) {
			let value = i << 24;
			for (let bit = 0; bit < 8; bit++) value = (value << 1) ^ (value < 0 ? 0x04c11db7 : 0);
			crcTable[i] = value;
		}
	}
	let crc = 0;
	for (let i = start; i < end; i++) {
		const byte = i >= start + 22 && i < start + 26 ? 0 : bytes[i];
		crc = (crc << 8) ^ crcTable[(crc >>> 24) ^ byte];
	}
	return crc >>> 0;
}

/** Validate one complete logical Ogg Opus stream, including continued packets. */
function isOggOpus(bytes: Uint8Array): boolean {
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	let serial = 0;
	let sequence = 0;
	let packets = 0;
	let packetBytes = 0;
	for (let page = 0; page + 27 <= bytes.length; ) {
		if (view.getUint32(page) !== 0x4f676753 || bytes[page + 4] !== 0) return false;
		const flags = bytes[page + 5];
		if (flags & ~7 || Boolean(flags & 2) !== (page === 0) || Boolean(flags & 1) !== (packetBytes > 0)) return false;
		if (page === 0) serial = view.getUint32(page + 14, true);
		if (view.getUint32(page + 14, true) !== serial || view.getUint32(page + 18, true) !== sequence++) return false;
		const segments = bytes[page + 26];
		let end = page + 27 + segments;
		if (end > bytes.length) return false;
		for (let index = 0; index < segments; index++) {
			const length = bytes[page + 27 + index];
			if (end + length > bytes.length) return false;
			if (!packetBytes && packets < 2) {
				if (length < (packets === 0 ? 19 : 16) || view.getUint32(end) !== 0x4f707573) return false;
				if (packets === 0) {
					if (view.getUint32(end + 4) !== 0x48656164 || bytes[end + 8] !== 1 || !bytes[end + 9]) return false;
				} else if (view.getUint32(end + 4) !== 0x54616773) return false;
			}
			end += length;
			packetBytes += length;
			if (length < 255) {
				if (!packetBytes) return false;
				packets++;
				packetBytes = 0;
			}
		}
		if (page === 0 && (packets !== 1 || packetBytes)) return false;
		if (oggChecksum(bytes, page, end) !== view.getUint32(page + 22, true)) return false;
		if (flags & 4) return end === bytes.length && packets > 2 && !packetBytes;
		page = end;
	}
	return false;
}

// Keep validation local to a particular block and immutable byte string. Replaying
// history must not repeatedly decode large attachments or reopen local files.
const validated = new WeakMap<AudioContent, string>();

export function oggOpusAttachment(bytes: Uint8Array, sourcePath: string): AudioContent {
	checkAudioSize(4 * Math.ceil(bytes.length / 3));
	if (!isOggOpus(bytes)) throw new Error(t("coda.audio.invalid"));
	const audio: AudioContent = { type: "audio", mimeType: "audio/ogg", data: bytes.toBase64(), sourcePath };
	validated.set(audio, audio.data);
	return audio;
}

export function validateAudioInput(audio: AudioContent): void {
	if (
		audio.mimeType !== "audio/ogg" ||
		(audio.format !== undefined && audio.format?.type !== audio.mimeType) ||
		typeof audio.data !== "string" ||
		!audio.data
	) {
		throw new Error(t("coda.audio.invalid"));
	}
	if (validated.get(audio) === audio.data) return;
	checkAudioSize(audio.data.length);
	let bytes: Uint8Array;
	try {
		bytes = Uint8Array.fromBase64(audio.data, { lastChunkHandling: "strict" });
	} catch {
		throw new Error(t("coda.audio.invalid"));
	}
	if (audio.data.length !== 4 * Math.ceil(bytes.length / 3) || !isOggOpus(bytes)) {
		throw new Error(t("coda.audio.invalid"));
	}
	validated.set(audio, audio.data);
}
