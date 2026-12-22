import { describe, expect, test } from "bun:test";
import rules from "../src/compat/rules.json";
describe("compat rules conformance", () => {
	test("every cascade class/family reference exists in the taxonomy", () => {
		const classes = new Map(rules.taxonomy.classes.map(cls => [cls.id, new Set(cls.families.map(f => f.id))]));
		const offenders: string[] = [];
		for (const rule of rules.cascade.rules) {
			if (rule.class !== undefined) {
				const families = classes.get(rule.class);
				if (!families) {
					offenders.push(`class ${rule.class} (${rule.source})`);
					continue;
				}
				if (rule.family !== undefined && !families.has(rule.family)) {
					offenders.push(`family ${rule.class}/${rule.family} (${rule.source})`);
				}
			} else if (rule.family !== undefined) {
				// Provider-scoped family selectors must name a family of SOME class.
				const known = rules.taxonomy.classes.some(cls => cls.families.some(f => f.id === rule.family));
				if (!known) offenders.push(`family ${rule.family} (${rule.source})`);
			}
		}
		expect(offenders).toEqual([]);
	});
});
