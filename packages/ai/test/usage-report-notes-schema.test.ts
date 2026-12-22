import { describe, expect, it } from "bun:test";
import { type } from "@oh-my-pi/omptype";
import { usageReportSchema } from "@oh-my-pi/pi-ai";

const PROVIDER_NOTE = "Usage data can be delayed by up to five minutes.";

function reportWithNotes() {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [
			{
				id: "anthropic:5h",
				label: "5 Hour",
				scope: { provider: "anthropic", windowId: "5h" },
				window: { id: "5h", label: "5 Hour", durationMs: 5 * 3_600_000 },
				amount: { usedFraction: 0.25, remainingFraction: 0.75, unit: "percent" },
				status: "ok",
			},
		],
		notes: [PROVIDER_NOTE],
		metadata: { planType: "Pro" },
	};
}

describe("usage report notes wire schema", () => {
	it("usageReportSchema accepts report-level notes and preserves them", () => {
		const validated = usageReportSchema(reportWithNotes());
		expect(validated).not.toBeInstanceOf(type.errors);
		expect(validated).toHaveProperty("notes", [PROVIDER_NOTE]);
	});

	it("preserves the credits unit on usage limits", () => {
		const report = {
			provider: "zai",
			fetchedAt: Date.now(),
			limits: [
				{
					id: "zai:credits:5h",
					label: "ZAI 5 Hours Credit Quota",
					scope: { provider: "zai", windowId: "5h", shared: true },
					window: { id: "5h", label: "5 Hours", durationMs: 5 * 3_600_000 },
					amount: { used: 1438, limit: 12000, usedFraction: 0.11, unit: "credits" },
					status: "ok",
				},
			],
			metadata: { planType: "pro" },
		};

		const local = usageReportSchema(report);
		expect(local).not.toBeInstanceOf(type.errors);
		expect(local).toMatchObject({ limits: [{ amount: { unit: "credits" } }] });
	});
});
