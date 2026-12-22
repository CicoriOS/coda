import { describe, expect, it } from "bun:test";
import { FIREWORKS_FAST_SUFFIX, isFireworksFastModelId, toFireworksBaseModelId } from "../src/fireworks-model-id";

describe("fireworks fast id helpers", () => {
	it("detects the -fast serving-path suffix", () => {
		expect(FIREWORKS_FAST_SUFFIX).toBe("-fast");
		expect(isFireworksFastModelId("kimi-k2.6-fast")).toBe(true);
		expect(isFireworksFastModelId("glm-5.1-fast")).toBe(true);
		expect(isFireworksFastModelId("kimi-k2.6")).toBe(false);
		expect(isFireworksFastModelId("kimi-k2.7-code")).toBe(false);
	});

	it("recovers the base id and is idempotent on non-fast ids", () => {
		expect(toFireworksBaseModelId("kimi-k2.6-fast")).toBe("kimi-k2.6");
		expect(toFireworksBaseModelId("kimi-k2.7-code-fast")).toBe("kimi-k2.7-code");
		expect(toFireworksBaseModelId("glm-5.1-fast")).toBe("glm-5.1");
		expect(toFireworksBaseModelId("kimi-k2.6")).toBe("kimi-k2.6");
	});
});
