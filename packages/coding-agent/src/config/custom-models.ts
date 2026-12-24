import type { Api, Model, ModelSpec } from "@oh-my-pi/pi-ai/types";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { resolveVariantSelector } from "@oh-my-pi/pi-catalog/compat/collapse";
import { runnerApiKind } from "@oh-my-pi/pi-catalog/types";
import { mergeCompat, mergeRemoteCompactionConfig } from "./model-patch";
import type { ProviderConfigInput } from "./model-registry";
import { parseModelString } from "./model-selector";
import { createConfigHeaderResolver } from "./resolve-config-value";

/** Build from the registration, never a same-named model in a vendor catalog. */
export function buildRegisteredModel(
	provider: string,
	config: ProviderConfigInput,
	model: NonNullable<ProviderConfigInput["models"]>[number],
	override?: ProviderConfigInput,
): Model<Api> {
	// Registration validation requires a base URL and an API for each row.
	const api = model.api ?? config.api!;
	const resolveHeaders = createConfigHeaderResolver([config.headers, model.headers, override?.headers], {
		authHeader: override?.authHeader ?? config.authHeader,
		apiKeyConfig: override?.apiKey ?? config.apiKey,
	});
	const built = buildModel({
		...model,
		provider,
		api,
		kindConfig: model.kind ?? runnerApiKind(api),
		baseUrl: override?.baseUrl ?? model.baseUrl ?? config.baseUrl!,
		input: model.input ?? ["text"],
		headers: undefined,
		resolveHeaders,
		compat: mergeCompat(config.compat, model.compat),
		transport: override?.transport ?? config.transport,
		promptCacheConfig: model.promptCache,
		remoteCompaction: mergeRemoteCompactionConfig(
			mergeRemoteCompactionConfig(config.remoteCompaction, override?.remoteCompaction),
			model.remoteCompaction,
		),
		isOAuth: api === "anthropic-messages" ? true : undefined,
	} as ModelSpec<Api>);
	// Wire rules can shape requests but cannot replace Chorus's declared
	// modalities, even when a same-named upstream model has different inputs.
	if (provider.startsWith("cgs-")) built.input = model.input ?? ["text"];
	built.cost = { ...model.cost };
	built.contextWindow = model.contextWindow;
	built.maxTokens = model.maxTokens;
	return built;
}

export function normalizeSuppressedSelector(
	selector: string,
	hasLiveModel?: (provider: string, id: string) => boolean,
): string {
	const trimmed = selector.trim();
	if (!trimmed) return trimmed;
	const parsed = parseModelString(trimmed, {
		allowMaxSuffix: true,
		allowAutoAlias: true,
		isLiteralModelId: (provider, id) => hasLiveModel?.(provider, id) === true,
	});
	if (!parsed) return trimmed;
	// Retired effort-tier variant ids normalize to their collapsed logical id
	// so persisted suppressions keyed by raw member ids still bind.
	const aliasId = resolveVariantSelector(parsed.provider, parsed.id);
	return `${parsed.provider}/${aliasId ?? parsed.id}`;
}
