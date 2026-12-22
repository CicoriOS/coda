import type { Model } from "@oh-my-pi/pi-catalog/types";
import { getAntigravityHeaders } from "@oh-my-pi/pi-catalog/wire/gemini-headers";
import { readSseJson } from "@oh-my-pi/pi-utils";
import { withAuth } from "../auth-retry";
import * as AIError from "../error";
import { parseGeminiCliCredentials } from "../providers/google-gemini-cli";
import { errorMessage, ImageApiError, imageBaseUrl, modelHeaders, usageFromWire, validateImageInput } from "./shared";
import type { GeneratedImage, ImageGenerationOptions, ImageGenerationRequest, ImageGenerationResult } from "./types";

const IMAGE_SYSTEM_INSTRUCTION =
	"You are an AI image generator. Generate images based on user descriptions. Focus on creating high-quality, visually appealing images that match the user's request.";

interface AntigravityChunk {
	response?: {
		candidates?: Array<{
			content?: { parts?: Array<{ text?: string; inlineData?: { data?: string; mimeType?: string } }> };
		}>;
		usageMetadata?: { promptTokenCount?: number; candidatesTokenCount?: number };
	};
}

function buildRequest(request: ImageGenerationRequest, model: string, projectId: string): Record<string, unknown> {
	const parts: Array<{ text?: string; inlineData?: GeneratedImage }> = (request.inputImages ?? []).map(image => ({
		inlineData: image,
	}));
	parts.push({ text: request.prompt });
	const imageConfig =
		request.aspectRatio || request.imageSize
			? { aspectRatio: request.aspectRatio, imageSize: request.imageSize }
			: undefined;
	return {
		project: projectId,
		model,
		request: {
			contents: [{ role: "user", parts }],
			systemInstruction: { parts: [{ text: IMAGE_SYSTEM_INSTRUCTION }] },
			generationConfig: {
				responseModalities: ["IMAGE"],
				...(imageConfig ? { imageConfig } : {}),
				candidateCount: request.count ?? 1,
			},
			safetySettings: [
				{ category: "HARM_CATEGORY_HARASSMENT", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_HATE_SPEECH", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_SEXUALLY_EXPLICIT", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_DANGEROUS_CONTENT", threshold: "BLOCK_ONLY_HIGH" },
				{ category: "HARM_CATEGORY_CIVIC_INTEGRITY", threshold: "BLOCK_ONLY_HIGH" },
			],
		},
		requestId: `agent-${Date.now()}-${Math.random().toString(36).slice(2, 11)}`,
		userAgent: "antigravity",
	};
}

async function parseSse(response: Response, signal?: AbortSignal): Promise<ImageGenerationResult> {
	if (!response.body) {
		throw new AIError.ProviderResponseError("Antigravity image response has no body", { kind: "empty-body" });
	}
	const images: GeneratedImage[] = [];
	const texts: string[] = [];
	let usage = usageFromWire(undefined);
	for await (const chunk of readSseJson<AntigravityChunk>(response.body, signal)) {
		for (const candidate of chunk.response?.candidates ?? []) {
			for (const part of candidate.content?.parts ?? []) {
				if (part.text) texts.push(part.text);
				if (part.inlineData?.data && part.inlineData.mimeType) {
					images.push({ data: part.inlineData.data, mimeType: part.inlineData.mimeType });
				}
			}
		}
		const metadata = chunk.response?.usageMetadata;
		if (metadata) {
			usage = usageFromWire({
				input_tokens: metadata.promptTokenCount,
				output_tokens: metadata.candidatesTokenCount,
			});
		}
	}
	const text = texts.join(" ").trim();
	return { images, ...(text ? { text } : {}), usage };
}

export async function generateAntigravityImage(
	model: Model,
	request: ImageGenerationRequest,
	options: ImageGenerationOptions,
): Promise<ImageGenerationResult> {
	for (const image of request.inputImages ?? []) validateImageInput(image);
	const endpoint = imageBaseUrl(model);
	const fetchImpl = options.fetch ?? fetch;
	const response = await withAuth(
		options.apiKey,
		async rawKey => {
			const { accessToken, projectId } = parseGeminiCliCredentials(rawKey);
			const body = buildRequest(request, model.requestModelId ?? model.id, projectId);
			const result = await fetchImpl(`${endpoint}/v1internal:streamGenerateContent?alt=sse`, {
				method: "POST",
				headers: {
					...getAntigravityHeaders(),
					...(await modelHeaders(model, options.signal)),
					Authorization: `Bearer ${accessToken}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify(body),
				signal: options.signal,
			});
			if (result.ok) return result;
			throw new ImageApiError(
				`${model.provider}/${model.id} image request failed (${result.status}): ${errorMessage(await result.text())}`,
				result.status,
				{ headers: result.headers },
			);
		},
		{ signal: options.signal },
	);
	return parseSse(response, options.signal);
}
