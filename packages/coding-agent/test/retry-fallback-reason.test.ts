import { expect, test, vi } from "bun:test";
import { describeUsageFallback } from "@oh-my-pi/pi-coding-agent/session/retry-fallback-reason";

test("reports a future reset and omits expired or invalid deadlines", () => {
	const now = 1_900_000_000_000;
	const clock = vi.spyOn(Date, "now").mockReturnValue(now);
	try {
		const reason = describeUsageFallback(
			{
				state: "depleted",
				resetsAt: now + 60_000,
			},
			30,
		);
		expect(reason).toMatch(/reset in 1m\b/);
		for (const resetsAt of [now - 60_000, Infinity, NaN]) {
			expect(describeUsageFallback({ state: "depleted", resetsAt }, 30)).not.toMatch(/reset in/);
		}
	} finally {
		clock.mockRestore();
	}
});
