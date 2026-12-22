import type { Api, Model, ModelSpec } from "./types";

/** Recover a sparse spec for reapplying wire policy without baking in derived fields. */
export function toModelSpec<TApi extends Api>(model: Model<TApi>): ModelSpec<TApi> {
	const {
		compat: _compat,
		compatConfig,
		supportsComputerUse: _derivedComputerUse,
		supportsComputerUseConfig,
		...rest
	} = model;
	// Unverified thinking is derived output too: references must not carry it to
	// another host as reasoning capability.
	return {
		...rest,
		...(model.thinking?.unverified ? { reasoning: undefined, thinking: undefined } : {}),
		...(supportsComputerUseConfig !== undefined ? { supportsComputerUse: supportsComputerUseConfig } : {}),
		compat: compatConfig,
	};
}
