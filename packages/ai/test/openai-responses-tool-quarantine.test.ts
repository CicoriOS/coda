import { describe, expect, test } from "bun:test";
import { findStrictToolSchemaViolation } from "@oh-my-pi/pi-ai/utils/schema";
describe("findStrictToolSchemaViolation (#2652)", () => {
	test("flags a non-null enum on a null-typed node (nullable-enum shape)", () => {
		expect(findStrictToolSchemaViolation({ enum: ["A", "B"], type: "null" })).toBe("#/enum");
	});

	test("flags an enum on an array-typed node (enum-on-array shape)", () => {
		expect(findStrictToolSchemaViolation({ enum: [0, 1, 2], items: { type: "integer" }, type: "array" })).toBe(
			"#/enum",
		);
	});

	test("flags a const incompatible with its type (anyOf/const shape) with its path", () => {
		const schema = { anyOf: [{ const: 5, type: "string" }, { type: "null" }] };
		expect(findStrictToolSchemaViolation(schema)).toBe("#/anyOf/0/const");
	});

	test("reports the nested path to the offending node", () => {
		const schema = {
			type: "object",
			properties: { tag: { enum: ["x"], type: "null" } },
			required: ["tag"],
		};
		expect(findStrictToolSchemaViolation(schema)).toBe("#/properties/tag/enum");
	});

	test("accepts valid enum/const/type combinations, including nullable unions", () => {
		expect(findStrictToolSchemaViolation({ enum: ["a", "b"], type: "string" })).toBeNull();
		expect(findStrictToolSchemaViolation({ enum: ["a", null], type: ["string", "null"] })).toBeNull();
		expect(findStrictToolSchemaViolation({ const: 5, type: "integer" })).toBeNull();
		// An enum belongs on the array's items, which is valid.
		expect(findStrictToolSchemaViolation({ type: "array", items: { enum: [1, 2], type: "integer" } })).toBeNull();
		// enum without a declared type cannot contradict anything.
		expect(findStrictToolSchemaViolation({ enum: ["x"] })).toBeNull();
	});

	test("accepts a root anyOf of typed object branches even for xAI", () => {
		expect(
			findStrictToolSchemaViolation(
				{
					anyOf: [
						{ type: "object", properties: { a: { type: "string" } } },
						{ type: "object", properties: { b: { type: "number" } } },
					],
				},
				"#",
				{ rejectRootObjectUnion: true },
			),
		).toBeNull();
	});
});
