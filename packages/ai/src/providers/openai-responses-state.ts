import type { Model } from "../types";
import type { OpenAIResponsesChainState, OpenAIResponsesOptions } from "./openai-responses";

export const OPENAI_RESPONSES_PROVIDER_SESSION_STATE_PREFIX = "openai-responses:";

/** Server-side retention requires both host support and explicit request consent. */
export function storesResponsesServerSide(
	model: Model<"openai-responses">,
	options: OpenAIResponsesOptions | undefined,
): boolean {
	return model.compat.storeResponses === true && options?.storeResponses === true;
}

/** Forget server-side append baselines while preserving the chain's failure history. */
export function resetOpenAIResponsesChainState(state: OpenAIResponsesChainState): void {
	state.canAppend = false;
	state.lastParams = undefined;
	state.lastResponseId = undefined;
	state.lastResponseItems = undefined;
	state.lastPromptCacheBreakpointPolicy = undefined;
}
