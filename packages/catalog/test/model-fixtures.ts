import { buildModel } from "../src/build";
import type { Api, Model, ModelSpec } from "../src/types";
import specs from "./model-specs.json";

// Test inputs only. Resolve wire policy with the same constructor as a registered model.
const inputs = Map.groupBy(specs as ModelSpec[], spec => spec.provider);
const models = new Map<string, Model>();

export function getFixtureSpec(provider: string, id: string): ModelSpec {
	const spec = inputs.get(provider)?.find(row => row.id === id);
	if (!spec) throw new Error(`Missing model fixture: ${provider}/${id}`);
	return spec;
}

export function getFixtureModel<TApi extends Api = Api>(provider: string, id: string): Model<TApi> {
	const key = `${provider}/${id}`;
	let model = models.get(key);
	if (!model) {
		model = buildModel(getFixtureSpec(provider, id));
		models.set(key, model);
	}
	return model as Model<TApi>;
}

export function getFixtureModels(provider: string): Model[] {
	return inputs.get(provider)?.map(spec => getFixtureModel(provider, spec.id)) ?? [];
}
