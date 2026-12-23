import * as path from "node:path";
import type { Model } from "@oh-my-pi/pi-catalog/types";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { discoverAuthStorage, loadCliExtensionProviders } from "@oh-my-pi/pi-coding-agent/sdk";

/** One manifest per script invocation. Never load extensions from the project being analyzed. */
export interface ChorusModels extends Disposable {
	resolve(spec: string): Promise<{ model: Model; apiKey: string; spec: string }>;
}

export async function openChorusModels(): Promise<ChorusModels> {
	const cwd = process.cwd();
	const settings = await Settings.init({ cwd });
	const storage = await discoverAuthStorage();
	try {
		const registry = new ModelRegistry(storage);
		await loadCliExtensionProviders(registry, settings, cwd, {
			disableExtensionDiscovery: true,
			additionalExtensionPaths: [path.resolve(import.meta.dir, "../plugin/omp-extension/index.ts")],
		});
		return {
			async resolve(spec: string) {
				const selector = spec.startsWith("@") ? settings.getGlobalModelRole(spec.slice(1)) : spec;
				const model = selector && registry.findChorusModel(selector);
				if (!model) throw new Error(`No Chorus model for ${spec}. Sign in with coda login or specify a manifest model.`);
				const apiKey = await registry.getApiKey(model);
				if (!apiKey) throw new Error("Sign in with coda login.");
				return { model, apiKey, spec: `${model.provider}/${model.id}` };
			},
			[Symbol.dispose]() {
				storage.close();
			},
		};
	} catch (error) {
		storage.close();
		throw error;
	}
}
