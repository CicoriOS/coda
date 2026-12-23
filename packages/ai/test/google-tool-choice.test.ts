import { describe, expect, it } from "bun:test";
import { mapGoogleToolChoice } from "@oh-my-pi/pi-ai/stream";
import type { ToolChoice } from "@oh-my-pi/pi-ai/types";

describe("mapGoogleToolChoice (F7)", () => {
	it("maps 'required' to 'any'", () => {
		expect(mapGoogleToolChoice("required" as unknown as ToolChoice)).toBe("any");
	});

	it("converts {type: 'tool', name} to a named-tool ANY allow-list", () => {
		const out = mapGoogleToolChoice({ type: "tool", name: "search" });
		expect(out).toEqual({ mode: "ANY", allowedFunctionNames: ["search"] });
	});

	it("converts {type: 'function', name} to a named-tool ANY allow-list", () => {
		const out = mapGoogleToolChoice({ type: "function", name: "search" });
		expect(out).toEqual({ mode: "ANY", allowedFunctionNames: ["search"] });
	});

	it("converts {type: 'function', function: {name}} (OpenAI shape) to a named-tool ANY allow-list", () => {
		const out = mapGoogleToolChoice({ type: "function", function: { name: "search" } });
		expect(out).toEqual({ mode: "ANY", allowedFunctionNames: ["search"] });
	});

	it("returns undefined when no choice given", () => {
		expect(mapGoogleToolChoice(undefined)).toBeUndefined();
	});
});
