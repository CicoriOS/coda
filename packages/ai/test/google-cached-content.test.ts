import { describe, expect, it } from "bun:test";
import { mapGoogleUsage } from "@oh-my-pi/pi-ai/providers/google-shared";

describe("mapGoogleUsage", () => {
	it("never reports negative input when promptTokenCount is missing or below the cache count", () => {
		// Antigravity usage seen in the wild: no promptTokenCount and a cache
		// count larger than the prompt implied by the total.
		const usage = mapGoogleUsage({
			cachedContentTokenCount: 303_104,
			candidatesTokenCount: 35,
			thoughtsTokenCount: 12,
			totalTokenCount: 297_578,
		});
		expect(usage.input).toBe(0);
		expect(usage.cacheRead).toBe(297_531);
		expect(usage.output).toBe(47);

		const partial = mapGoogleUsage({
			cachedContentTokenCount: 80_000,
			candidatesTokenCount: 10,
			totalTokenCount: 100_010,
		});
		expect(partial.input).toBe(20_000);
		expect(partial.cacheRead).toBe(80_000);
	});
});
