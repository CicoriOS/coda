export const INSTANT_SUBAGENT_DISABLED = "Subagents are unavailable in Instant sessions.";
export const INSTANT_SUBAGENT_MODEL_ERROR = "Instant cannot run subagents. Choose a different subagent model.";

export function isInstantModel(model: { capabilities?: { instant?: boolean } } | undefined): boolean {
	return model?.capabilities?.instant === true;
}

export function isInstantSubagentSelector(selector: string): boolean {
	const value = selector.trim().split(":", 1)[0]?.toLowerCase();
	return value === "cgs-instant" || value === "cgs-openai/cgs-instant";
}

export function assertSubagentModel(model: Parameters<typeof isInstantModel>[0]): void {
	if (isInstantModel(model)) throw new Error(INSTANT_SUBAGENT_MODEL_ERROR);
}

export function isSubagentToolName(name: string): boolean {
	return name === "task" || name === "agent_hub" || name === "set_agent_model" ||
		name === "vibe_spawn" || name === "vibe_send" || name === "vibe_wait" ||
		name === "vibe_kill" || name === "vibe_list";
}
