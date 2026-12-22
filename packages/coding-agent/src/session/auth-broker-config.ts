import * as path from "node:path";
import type { AuthAccountPolicies, AuthAccountPolicyConfig, AuthStorageOptions } from "@oh-my-pi/pi-ai/auth-storage";
import { AuthStorage, DEFAULT_USAGE_RESERVE_PCT, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai/auth-storage";
import { setUnpausedProviders } from "@oh-my-pi/pi-ai/oauth";
import { getAgentDbPath, getAgentDir, logger } from "@oh-my-pi/pi-utils";
import type { ModelRegistry } from "../config/model-registry";
import { combine, effectsSettings, type ScopeLike } from "../config/registry";
import { resolveConfigValue } from "../config/resolve-config-value";
import { Settings } from "../config/settings";
import type { AuthStorage as CodingAgentAuthStorage } from "./auth-storage";
import { cfgAuthAccountPolicies, cfgOperatorUnpausedProviders } from "../config/model-settings";
import { cfgRetryUsageReservePct } from "./settings";

/** Where auth discovery reads effective settings from. */
export interface EffectiveSettingsScope {
	/** Already-resolved settings; wins over every other source. */
	settings?: Settings;
	cwd?: string;
	agentDir?: string;
}

/** Options accepted by local auth-storage discovery. */
export interface DiscoverAuthStorageOptions {
	accountPolicies?: AuthAccountPolicies;
	authStorageOptions?: Omit<AuthStorageOptions, "accountPolicies" | "configValueResolver" | "sourceLabel">;
	sourceLabel?: string;
	cachePath?: string;
	settings?: Settings;
	cwd?: string;
}

/**
 * Resolve the settings auth discovery must honor: the explicit instance, else the
 * global instance when it targets the same agent dir (and cwd, when given), else a
 * read-only load so `--config`/`PI_CONFIG_FILES`/project overlays still apply.
 */
export async function resolveEffectiveSettings({
	settings,
	cwd,
	agentDir = getAgentDir(),
}: EffectiveSettingsScope = {}): Promise<Settings> {
	if (settings) return settings;
	const current = await Settings.current;
	if (
		current &&
		current.getAgentDir() === path.normalize(agentDir) &&
		(cwd === undefined || current.getCwd() === path.normalize(cwd))
	) {
		return current;
	}
	return Settings.loadReadOnly({ cwd, agentDir });
}

/** Resolve `auth.accountPolicies` + `retry.usageReservePct` from effective settings. */
export async function loadEffectiveAuthAccountPolicyConfig(
	scope: EffectiveSettingsScope = {},
): Promise<AuthAccountPolicyConfig> {
	const settings = await resolveEffectiveSettings(scope);
	const defaultReservePct = cfgRetryUsageReservePct.get(settings);
	return {
		accountPolicies: cfgAuthAccountPolicies.get(settings) ?? [],
		defaultReservePct:
			typeof defaultReservePct === "number" && Number.isFinite(defaultReservePct)
				? Math.max(0, Math.min(100, defaultReservePct))
				: DEFAULT_USAGE_RESERVE_PCT,
	};
}

/** Local credentials always live in this machine's agent.db. */
export async function credentialStoreLabel(_provider: string): Promise<string> {
	return getAgentDbPath();
}

/** Settings a long-lived auth storage follows. */
const cfgAuthStorageSettings = combine({
	accountPolicies: cfgAuthAccountPolicies,
	usageReservePct: cfgRetryUsageReservePct,
	unpausedProviders: cfgOperatorUnpausedProviders,
});

/** Applies the operator's `auth.unpausedProviders` to this process. */
export function applyUnpausedProviders(settings: Settings): void {
	const owner = effectsSettings();
	if (owner !== undefined && owner !== settings) return;
	setUnpausedProviders(cfgOperatorUnpausedProviders.get(settings));
}

/** Live link between settings and a long-lived `AuthStorage`. */
export interface AuthStorageSettingsSync {
	settled(): Promise<void>;
	stop(): void;
}

/** Keeps a long-lived `authStorage` in step with account policy settings. */
export function createAuthStorageSettingsSync(
	scope: ScopeLike,
	authStorage: CodingAgentAuthStorage | AuthStorage,
	_modelRegistry?: Pick<ModelRegistry, "refreshProvider">,
): AuthStorageSettingsSync {
	const settings = "settings" in scope ? scope.settings : scope;
	let pending: Promise<void> = Promise.resolve();
	const applyPolicies = async () => {
		try {
			authStorage.setAccountPolicies(await loadEffectiveAuthAccountPolicyConfig({ settings }));
		} catch (error) {
			logger.warn("Account policy change not applied; keeping the previous policy", { error: String(error) });
		}
	};
	const stop = cfgAuthStorageSettings.listen(scope, (next, previous) => {
		const policiesChanged =
			next.usageReservePct !== previous.usageReservePct ||
			!Bun.deepEquals(next.accountPolicies, previous.accountPolicies);
		if (!policiesChanged) return pending;
		pending = pending.then(applyPolicies);
		return pending;
	});
	return { settled: () => pending, stop };
}

/** Open this machine's local SQLite credential store. */
export async function discoverAuthStorage(
	agentDir: string = getAgentDir(),
	options: DiscoverAuthStorageOptions = {},
): Promise<AuthStorage> {
	const store = await SqliteAuthCredentialStore.open(getAgentDbPath(agentDir));
	return new AuthStorage(store, {
		...options.authStorageOptions,
		accountPolicies: options.accountPolicies,
		configValueResolver: resolveConfigValue,
		sourceLabel: options.sourceLabel ?? getAgentDbPath(agentDir),
	});
}

/** Create local auth storage with effective account policy settings. */
export async function discoverSessionAuthStorage(
	agentDir: string = getAgentDir(),
	options: Omit<DiscoverAuthStorageOptions, "agentDir"> & Omit<EffectiveSettingsScope, "agentDir"> = {},
): Promise<AuthStorage> {
	const { settings, cwd, ...discoveryOptions } = options;
	const effective = await resolveEffectiveSettings({ settings, cwd, agentDir });
	applyUnpausedProviders(effective);
	const policy = await loadEffectiveAuthAccountPolicyConfig({ settings: effective });
	return discoverAuthStorage(agentDir, {
		...discoveryOptions,
		accountPolicies: discoveryOptions.accountPolicies ?? policy.accountPolicies,
		authStorageOptions: {
			...discoveryOptions.authStorageOptions,
			defaultReservePct: discoveryOptions.authStorageOptions?.defaultReservePct ?? policy.defaultReservePct,
		},
	});
}
