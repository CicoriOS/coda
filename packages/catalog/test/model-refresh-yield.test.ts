import { describe, expect, it } from "bun:test";
import { buildModel } from "@oh-my-pi/pi-catalog/build";
import { bypassCascadeMemoForTesting } from "@oh-my-pi/pi-catalog/compat/cascade";
import { hasModelScopedEffortLadder, resolveModelPolicy } from "@oh-my-pi/pi-catalog/compat/resolve";
import { getBundledModels } from "@oh-my-pi/pi-catalog/models";
import type { Api, ModelSpec } from "@oh-my-pi/pi-catalog/types";

/** Everything policy resolution yields for one spec, or the error it throws. */
function resolvePolicyOutputs(spec: ModelSpec<Api>) {
	try {
		return {
			model: buildModel(spec),
			policy: resolveModelPolicy(spec),
			scopedEfforts: hasModelScopedEffortLadder(spec),
		};
	} catch (error) {
		return { error: error instanceof Error ? error.message : String(error) };
	}
}

describe("model policy resolution memo", () => {
	it("resolves 2,000 models of one provider identically with and without the rule-ranking memo", () => {
		const bundled = getBundledModels("openrouter");
		expect(bundled.length).toBeGreaterThan(0);
		// Bundled ids hit exact model selectors; suffixed copies share their
		// identity but fall through to glob and identity-scoped rules.
		const specs = Array.from({ length: 2_000 }, (_, index): ModelSpec<Api> => {
			const source = bundled[index % bundled.length];
			const round = Math.floor(index / bundled.length);
			return {
				id: round === 0 ? source.id : `${source.id}-memo-${round}`,
				name: source.name,
				api: source.api,
				provider: source.provider,
				baseUrl: source.baseUrl,
				reasoning: index % 3 === 0 ? !source.reasoning : source.reasoning,
				input: source.input,
				cost: {
					input: source.cost.input,
					output: source.cost.output,
					cacheRead: source.cost.cacheRead,
					cacheWrite: source.cost.cacheWrite,
				},
				contextWindow: source.contextWindow,
				maxTokens: source.maxTokens,
			};
		});
		const resolveAll = () => specs.map(spec => resolvePolicyOutputs(spec));

		const memoized = resolveAll();
		const reference = bypassCascadeMemoForTesting(resolveAll);

		expect(memoized.filter(output => "model" in output).length).toBeGreaterThan(0);
		expect(memoized).toStrictEqual(reference);
	});
});
