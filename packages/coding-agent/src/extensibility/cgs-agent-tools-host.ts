/**
 * Narrow host surface for the bundled CGS extension's Claude tool discovery.
 *
 * The extension is staged outside the omp package and cannot import runtime
 * sources. Its extension context carries a host bound to the runner. The host only
 * exposes what subagent management needs: role model configuration (through the
 * Agent Hub's exact resolver/setter), per-spawn approval data (through the same
 * task `model` policy), and the model each registered subagent actually used.
 */
import type { Api, Model } from "@oh-my-pi/pi-ai";
import {
	formatModelStringWithRouting,
	getModelMatchPreferences,
	resolveAgentModelPatterns,
	resolveModelOverride,
} from "../config/model-resolver";
import type { ModelRegistry } from "../config/model-registry";
import type { Settings } from "../config/settings";
import { AgentRegistry } from "../registry/agent-registry";
import type { AgentSessionHandle } from "../session/agent-session-handle";
import { writeAgentModelOverride, type AgentModelWriteScope } from "../task/agent-model-settings";
import { INSTANT_SUBAGENT_DISABLED, INSTANT_SUBAGENT_MODEL_ERROR, isInstantModel, isInstantSubagentSelector } from "../task/cgs-instant-policy";
import { discoverAgents } from "../task/discovery";
import {
	assertPerCallModelApproved,
	getPerCallModelAdvertisement,
	PerCallModelError,
	type PerCallModelGrants,
} from "../task/model-approval";
import { cfgTaskAgentModelOverrides, cfgTaskDisabledAgents, perCallModelEnabled } from "../task/settings";
import type { AgentDefinition } from "../task/types";

type CgsRegistry = Pick<ModelRegistry, "getAvailable" | "getAll">;

export interface CgsAgentRoleInfo {
	name: string;
	description: string;
	source: AgentDefinition["source"];
	disabled: boolean;
	/** Selector currently configured for this session (override, else frontmatter), joined for display. */
	configuredSelector: string | null;
	/** Exact source of {@link configuredSelector}; never inferred from a whole-map layer. */
	configuredSource: "task.agentModelOverrides" | "agent-frontmatter" | "inherited";
	/** Agent frontmatter selectors, when any. */
	agentSelectors: string[];
	/** Selectors the next spawn would try, in order (Agent Hub's effective resolution). */
	effectiveSelectors: string[];
}

export interface CgsAgentRunInfo {
	id: string;
	agent: string;
	/** Registry status: running, idle, parked, or aborted. */
	status: string;
	/** running while the ref is actively running; completed for every settled/idle ref. */
	phase: "running" | "completed";
	/** Model the run actually used, from the live session or its transcript summary. */
	model: string | null;
	modelSource: "live" | "history" | "none";
	modelIsFallback: boolean;
	modelRole?: string;
	parentId?: string;
}

export interface CgsAvailableModel {
	selector: string;
	provider: string;
	id: string;
	name: string;
}

export interface CgsPerSpawnSelectors {
	roles: { role: string; selectors: string[] }[];
	allowlist: string[];
	/** Union of role selectors the configuration grants for a per-call task model. */
	selectors: string[];
	parentModelWithheld: boolean;
}

export interface CgsSpawnModelCheck {
	approved: boolean;
	selector: string;
	model?: string;
	reason?: string;
}

export interface CgsSetRoleModelInput {
	agent: string;
	selector?: string | null;
	scope: AgentModelWriteScope;
}

export interface CgsSetRoleModelResult {
	agent: string;
	scope: AgentModelWriteScope;
	selector: string | null;
	configuredSource: "task.agentModelOverrides" | "agent-frontmatter" | "inherited";
	effectiveSelectors: string[];
}

export interface CgsAgentToolsHost {
	listRoles(): Promise<CgsAgentRoleInfo[]>;
	listRuns(): CgsAgentRunInfo[];
	listModels(): CgsAvailableModel[];
	perSpawnSelectors(): CgsPerSpawnSelectors | null;
	checkSpawnModel(agent: string, selector: string): Promise<CgsSpawnModelCheck>;
	setRoleModel(input: CgsSetRoleModelInput): Promise<CgsSetRoleModelResult>;
}

export interface CgsAgentToolsHostOptions {
	getSession?: () =>
		| Pick<
				AgentSessionHandle,
				"instanceKey" | "effectiveExtensionRoots" | "isDesktopAutoManaged" | "getDesktopAutoLayout"
		  >
		| undefined;
	getCwd: () => string;
	settings?: Settings;
	modelRegistry: CgsRegistry;
	getModel: () => Model | undefined;
	/** Test seam; production discovers the same roles the task tool sees. */
	loadAgents?: () => Promise<AgentDefinition[]>;
}

function joinSelectors(value: string | string[] | undefined): string[] {
	if (Array.isArray(value)) return value.map(entry => entry.trim()).filter(Boolean);
	return typeof value === "string" && value.trim() ? [value.trim()] : [];
}

function currentModelPattern(model: Model | undefined): string | undefined {
	return model ? formatModelStringWithRouting(model) : undefined;
}

function configuredSource(
	hasOverride: boolean,
	agentSelectors: readonly string[],
): "task.agentModelOverrides" | "agent-frontmatter" | "inherited" {
	if (hasOverride) return "task.agentModelOverrides";
	return agentSelectors.length > 0 ? "agent-frontmatter" : "inherited";
}

/**
 * Build a host for one session runner. Reads are live: settings, the model
 * registry, and the agent registry are consulted on every call.
 */
export function createCgsAgentToolsHost(options: CgsAgentToolsHostOptions): CgsAgentToolsHost {
	const { getSession, getCwd, settings, modelRegistry } = options;
	const loadAgents =
		options.loadAgents ??
		(async () => (await discoverAgents(getCwd(), undefined, getSession?.()?.effectiveExtensionRoots)).agents);
	const requireSettings = (): Settings => {
		if (!settings) throw new Error("Settings are unavailable for this session.");
		return settings;
	};
	const activeModelPattern = (): string | undefined => currentModelPattern(options.getModel());
	const availableChatModels = (): Model<Api>[] => modelRegistry.getAvailable("chat").filter(model => !isInstantModel(model));

	const effectiveSelectors = (agent: AgentDefinition, liveSettings: Settings): string[] => {
		const managedLayout = getSession?.()?.getDesktopAutoLayout?.();
		if (managedLayout) {
			const entry = managedLayout.agents.find(candidate => candidate.name === agent.name) ?? managedLayout.orchestrator;
			return [entry.thinking ? `${entry.model}:${entry.thinking}` : entry.model];
		}
		const overrides = cfgTaskAgentModelOverrides.get(liveSettings);
		return resolveAgentModelPatterns({
			settings: liveSettings,
			settingsOverride: Object.hasOwn(overrides, agent.name) ? overrides[agent.name] : undefined,
			agentModel: agent.model,
			activeModelPattern: activeModelPattern(),
			fallbackModelPattern: liveSettings.getModelRole("default")?.trim() || undefined,
		});
	};

	const findRole = async (name: string): Promise<AgentDefinition> => {
		const agents = await loadAgents();
		const agent = agents.find(candidate => candidate.name === name);
		if (!agent) {
			const known = agents.map(candidate => candidate.name).sort();
			throw new Error(
				known.length > 0
					? `Unknown subagent role "${name}". Known roles: ${known.join(", ")}.`
					: `Unknown subagent role "${name}"; no roles are available in this session.`,
			);
		}
		return agent;
	};

	return {
		async listRoles() {
			const liveSettings = requireSettings();
			const agents = [...(await loadAgents())].sort((a, b) => a.name.localeCompare(b.name));
			const overrides = cfgTaskAgentModelOverrides.get(liveSettings);
			const disabled = new Set(cfgTaskDisabledAgents.get(liveSettings));
			return agents.map(agent => {
				const hasOverride = Object.hasOwn(overrides, agent.name);
				const overrideSelectors = joinSelectors(overrides[agent.name]);
				const agentSelectors = joinSelectors(agent.model);
				return {
					name: agent.name,
					description: agent.description,
					source: agent.source,
					disabled: disabled.has(agent.name),
					configuredSelector:
						overrideSelectors.length > 0
							? overrideSelectors.join(",")
							: agentSelectors.length > 0
								? agentSelectors.join(",")
								: null,
					configuredSource: configuredSource(hasOverride, agentSelectors),
					agentSelectors,
					effectiveSelectors: effectiveSelectors(agent, liveSettings),
				};
			});
		},
		listRuns() {
			const parentSessionKey = getSession?.()?.instanceKey;
			if (!parentSessionKey) return [];
			const refs = AgentRegistry.global()
				.list()
				.filter(ref => ref.kind === "sub" && ref.parentSessionKey === parentSessionKey);
			refs.sort((a, b) => a.id.localeCompare(b.id));
			return refs.map(ref => {
				// `ref.session.model` is the session's configuration; only a model that actually
				// served a request (`servingModel`) or a transcript summary is observed.
				const serving = ref.session?.servingModel;
				const liveModel = serving?.selector;
				const model = liveModel ?? ref.history?.resolvedModel ?? null;
				return {
					id: ref.id,
					agent: ref.history?.agent ?? ref.displayName,
					status: ref.status,
					phase: ref.status === "running" ? "running" : "completed",
					model,
					modelSource: liveModel ? "live" : ref.history?.resolvedModel ? "history" : "none",
					modelIsFallback: serving ? serving.isFallback : (ref.history?.resolvedModelIsFallback ?? false),
					modelRole: ref.history?.modelRole,
					parentId: ref.parentId,
				};
			});
		},
		listModels() {
			const seen = new Set<string>();
			const models: CgsAvailableModel[] = [];
			for (const model of availableChatModels()) {
				const selector = formatModelStringWithRouting(model);
				if (seen.has(selector)) continue;
				seen.add(selector);
				models.push({ selector, provider: model.provider, id: model.id, name: model.name });
			}
			return models;
		},
		perSpawnSelectors() {
			if (getSession?.()?.isDesktopAutoManaged?.()) return null;
			if (!settings || !perCallModelEnabled(settings, "task")) return null;
			const advertisement = getPerCallModelAdvertisement(settings, options.getModel(), modelRegistry);
			const roles = advertisement.roles.map(role => ({ role: role.role, selectors: [...role.patterns] }));
			return {
				roles,
				allowlist: [...advertisement.allowlist],
				selectors: [...new Set(roles.flatMap(role => role.selectors))],
				parentModelWithheld: advertisement.parentModelWithheld,
			};
		},
		async checkSpawnModel(agentName, selector) {
			if (getSession?.()?.isDesktopAutoManaged?.()) {
				return {
					approved: false,
					selector: selector.trim(),
					reason: "Per-call model overrides are unavailable while a Desktop Auto managed layout is active.",
				};
			}
			if (isInstantModel(options.getModel())) {
				return { approved: false, selector: selector.trim(), reason: INSTANT_SUBAGENT_DISABLED };
			}
			const liveSettings = requireSettings();
			const agent = await findRole(agentName.trim());
			const normalized = selector.trim();
			// structured-subagent pulls in the executor and SDK; keep it off the CLI startup path.
			const { invalidModelSelectorReason } = await import("../task/structured-subagent");
			const invalid = invalidModelSelectorReason(normalized, "The selector", {
				settings: liveSettings,
				invocationKind: "task",
			});
			if (invalid) return { approved: false, selector: normalized, reason: invalid };
			const model = resolveModelOverride([normalized], { getAvailable: availableChatModels }, liveSettings, {
				exactOnly: true,
			}).model;
			if (!model) {
				return {
					approved: false,
					selector: normalized,
					reason: `No available chat model matches "${normalized}". Use one exact provider/model-id selector, optionally followed by a supported :level.`,
				};
			}
			const grants: PerCallModelGrants = {
				settings: liveSettings,
				agentName: agent.name,
				agentModel: agent.model,
				agentSource: agent.source,
				parentModelPattern: activeModelPattern(),
				matchPreferences: structuredClone(getModelMatchPreferences(liveSettings.grantAuthority())),
			};
			try {
				assertPerCallModelApproved(model, grants, modelRegistry);
			} catch (error) {
				if (error instanceof PerCallModelError) {
					return {
						approved: false,
						selector: normalized,
						model: formatModelStringWithRouting(model),
						reason: error.message,
					};
				}
				throw error;
			}
			return { approved: true, selector: normalized, model: formatModelStringWithRouting(model) };
		},
		async setRoleModel(input) {
			if (getSession?.()?.isDesktopAutoManaged?.()) {
				throw new Error("Subagent roles cannot be edited while a Desktop Auto managed layout is active.");
			}
			if (isInstantModel(options.getModel())) throw new Error(INSTANT_SUBAGENT_DISABLED);
			const liveSettings = requireSettings();
			if (input.scope !== "session" && input.scope !== "default") {
				throw new Error('`scope` must be "session" or "default".');
			}
			const agent = await findRole(input.agent.trim());
			const selector = input.selector?.trim() || undefined;
			if (selector !== undefined) {
				if (isInstantSubagentSelector(selector)) throw new Error(INSTANT_SUBAGENT_MODEL_ERROR);
				if (selector.startsWith("@") || /[*?[\]{}]/.test(selector) || /\s/.test(selector)) {
					throw new Error(
						`"${selector}" is not an exact model selector. Use one available provider/model-id, optionally followed by :level.`,
					);
				}
				const resolved = resolveModelOverride([selector], { getAvailable: availableChatModels }, liveSettings, {
					exactOnly: true,
				}).model;
				if (!resolved) {
					throw new Error(
						`"${selector}" is not an available exact chat model selector. Use one of this session's available provider/model-id values.`,
					);
				}
			}
			writeAgentModelOverride(liveSettings, agent.name, selector, input.scope);
			const overrides = cfgTaskAgentModelOverrides.get(liveSettings);
			const hasOverride = Object.hasOwn(overrides, agent.name);
			return {
				agent: agent.name,
				scope: input.scope,
				selector: selector ?? null,
				configuredSource: configuredSource(hasOverride, joinSelectors(agent.model)),
				effectiveSelectors: effectiveSelectors(agent, liveSettings),
			};
		},
	};
}
