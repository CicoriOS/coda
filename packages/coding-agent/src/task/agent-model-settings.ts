/**
 * Shared writes for `task.agentModelOverrides` (the Agent Hub's per-role
 * model selector).
 *
 * `session` is a runtime override of the whole record: the pick applies to
 * this session only and is never persisted. `default` is the Agent Hub's
 * persistent write: save one entry to the global config, drop the runtime
 * override, and re-apply any *other* session-only picks so a persistent change
 * to one role does not silently discard the rest.
 */
import type { Settings } from "../config/settings";
import { INSTANT_SUBAGENT_MODEL_ERROR, isInstantSubagentSelector } from "./cgs-instant-policy";
import { cfgTaskAgentModelOverrides } from "./settings";

export type AgentModelWriteScope = "session" | "default";

function normalized(value: string | undefined): string | undefined {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
}

/**
 * Write one role's model selector.
 *
 * `value === undefined` (or blank) clears it: for `session` that removes the
 * role's runtime pick while keeping unrelated session picks; for `default` it
 * removes the persisted entry.
 */
export function writeAgentModelOverride(
	settings: Settings,
	name: string,
	value: string | undefined,
	scope: AgentModelWriteScope,
): void {
	const selection = normalized(value);
	if (selection?.split(",").some(isInstantSubagentSelector)) throw new Error(INSTANT_SUBAGENT_MODEL_ERROR);
	if (scope === "session") {
		const active = cfgTaskAgentModelOverrides.get(settings);
		const next: Record<string, string | string[]> = { ...active };
		if (selection === undefined) delete next[name];
		else next[name] = selection;
		if (Object.keys(next).length === 0) {
			cfgTaskAgentModelOverrides.clearOverride(settings);
			return;
		}
		cfgTaskAgentModelOverrides.override(settings, next);
		return;
	}

	// Agent Hub's persistent setters: a saved entry wins over an older runtime
	// override of the same role, while every other role's session pick survives.
	const active = cfgTaskAgentModelOverrides.get(settings);
	cfgTaskAgentModelOverrides.setEntry(settings, name, selection);
	cfgTaskAgentModelOverrides.clearOverride(settings);
	const persisted = cfgTaskAgentModelOverrides.get(settings);
	const sessionPicks = Object.entries(active).filter(
		([agent, pick]) => agent !== name && JSON.stringify(pick) !== JSON.stringify(persisted[agent]),
	);
	if (sessionPicks.length > 0) {
		cfgTaskAgentModelOverrides.override(settings, { ...persisted, ...Object.fromEntries(sessionPicks) });
	}
}
