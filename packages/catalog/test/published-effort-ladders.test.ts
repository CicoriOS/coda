import { expect, test } from "bun:test";
import { hasModelScopedEffortLadder } from "@oh-my-pi/pi-catalog/compat/resolve";
import type { ModelSpec } from "@oh-my-pi/pi-catalog/types";

const MOONSHOT_BASE_URL = "https://api.moonshot.ai/v1";

/** No rule declares this id's tiers: its ladder is the neutral wire default. */
const UNREVIEWED_ID = "nebula-9b-thinking";
/** A rule-owned identity: reviewed KDL declares this model's tiers. */
const REVIEWED_ID = "kimi-k3";

test("the neutral default and a rule-owned ladder are distinguishable", () => {
	const spec = {
		id: UNREVIEWED_ID,
		name: UNREVIEWED_ID,
		api: "openai-completions",
		provider: "moonshot",
		baseUrl: MOONSHOT_BASE_URL,
		reasoning: true,
		input: ["text"],
		cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 131_072,
		maxTokens: 32_768,
	} satisfies ModelSpec<"openai-completions">;

	expect(hasModelScopedEffortLadder(spec)).toBe(false);
	expect(hasModelScopedEffortLadder({ ...spec, id: REVIEWED_ID })).toBe(true);
});
