import { describe, expect, it } from "bun:test";
import { closeDb, getRecentRequests, initDb, insertMessageStats } from "@oh-my-pi/omp-stats/db";
import {
	getCostTimeSeries,
	getOverallStats,
	getSessionRollups,
	getStatsByModel,
	getStatsByProvider,
} from "@oh-my-pi/omp-stats/rollup";
import type { MessageStats } from "@oh-my-pi/omp-stats/types";
import { installStatsTestIsolation } from "./helpers/temp-agent";

installStatsTestIsolation("@pi-stats-db-");

function createCodexGptStats(entryId: string): MessageStats {
	return {
		sessionFile: "/tmp/session.jsonl",
		entryId,
		folder: "/tmp/project",
		model: "gpt-5.5",
		provider: "openai-codex",
		api: "openai-codex-responses",
		timestamp: Date.now(),
		duration: 1000,
		ttft: 100,
		stopReason: "stop",
		errorMessage: null,
		usage: {
			input: 1000,
			output: 500,
			cacheRead: 200,
			cacheWrite: 0,
			totalTokens: 1700,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		},
		agentType: "main",
	};
}

describe("session-recorded costs", () => {
	it("distinguishes missing charges from explicit zero across rollups and reopen", async () => {
		await initDb();
		const undated = createCodexGptStats("undated-scheduled");
		undated.provider = "deepseek";
		undated.model = "deepseek-v4-flash";
		undated.api = "openai-completions";
		undated.timestamp = 0;
		undated.usage = {
			input: 1_000_000,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_000_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};
		Reflect.deleteProperty(undated.usage, "cost");

		// A dated request whose recorded price is an explicit zero is genuinely
		// free, so it must stay out of the unpriced count.
		const free = createCodexGptStats("dated-explicit-zero");
		free.provider = "deepseek";
		free.model = "deepseek-v4-flash";
		free.api = "openai-completions";
		free.timestamp = Date.parse("2026-09-10T03:00:00Z");
		free.usage = {
			input: 1_000_000,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_000_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		const missing = createCodexGptStats("dated-missing");
		Reflect.deleteProperty(missing.usage, "cost");

		// A recorded zero is a charge, not absent pricing, even on a scheduled
		// card whose timestamp never resolved.
		const recordedZero = createCodexGptStats("undated-recorded-zero");
		recordedZero.provider = "deepseek";
		recordedZero.model = "deepseek-v4-flash";
		recordedZero.api = "openai-completions";
		recordedZero.timestamp = 0;
		recordedZero.usage = {
			input: 1_000_000,
			output: 0,
			cacheRead: 0,
			cacheWrite: 0,
			totalTokens: 1_000_000,
			cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
		};

		const priced = createCodexGptStats("priced");
		priced.model = "claude-sonnet-4-6";
		priced.provider = "anthropic";
		priced.api = "anthropic-messages";
		priced.usage.cost = { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 1.25 };

		insertMessageStats([undated, free, missing, recordedZero, priced]);

		const stored = getRecentRequests(5);
		expect(stored.find(request => request.entryId === "undated-scheduled")?.usage.cost.total).toBe(0);
		expect(stored.find(request => request.entryId === "undated-scheduled")?.costUnpriced).toBe(true);
		expect(stored.find(request => request.entryId === "dated-explicit-zero")?.usage.cost.total).toBe(0);
		expect(stored.find(request => request.entryId === "dated-explicit-zero")?.costUnpriced).toBe(false);
		expect(stored.find(request => request.entryId === "dated-missing")?.costUnpriced).toBe(true);
		expect(stored.find(request => request.entryId === "undated-recorded-zero")?.usage.cost.total).toBe(0);
		expect(stored.find(request => request.entryId === "undated-recorded-zero")?.costUnpriced).toBe(false);
		expect(stored.find(request => request.entryId === "priced")?.usage.cost.total).toBeCloseTo(1.25, 8);

		expect(getOverallStats()).toMatchObject({ unpricedRequests: 2, totalRequests: 5 });
		expect(getOverallStats().totalCost).toBeCloseTo(1.25, 8);
		expect(getStatsByModel().find(model => model.model === "deepseek-v4-flash")).toMatchObject({
			totalCost: 0,
			unpricedRequests: 1,
		});
		expect(getStatsByModel().find(model => model.model === missing.model)).toMatchObject({ totalCost: 0, unpricedRequests: 1 });
		expect(getStatsByProvider().find(provider => provider.provider === "anthropic")).toMatchObject({
			totalCost: 1.25,
			unpricedRequests: 0,
		});
		// The undated rows bucket at the epoch, so ask for the uncut series.
		const series = getCostTimeSeries(null);
		expect(series.reduce((sum, point) => sum + point.unpricedRequests, 0)).toBe(2);
		expect(series.reduce((sum, point) => sum + point.cost, 0)).toBeCloseTo(1.25, 8);
		// The Traces session list reads the same marker through the rollup.
		expect(getSessionRollups()).toMatchObject([{ unpricedRequests: 2, requests: 5 }]);

		closeDb();
		await initDb();
		expect(getOverallStats()).toMatchObject({ unpricedRequests: 2, totalCost: 1.25 });
		expect(getRecentRequests(5).find(request => request.entryId === "undated-scheduled")?.costUnpriced).toBe(true);
		expect(getRecentRequests(5).find(request => request.entryId === "dated-missing")?.costUnpriced).toBe(true);
	});

	it("preserves recorded scheduled charges, including explicit zero, on ingest and reopen", async () => {
		await initDb();
		const requests = [0, 0.75, 1.5].map((total, index) => {
			const stats = createCodexGptStats(`recorded-${index}`);
			stats.provider = "deepseek";
			stats.model = "deepseek-v4-flash";
			stats.api = "openai-completions";
			stats.timestamp = Date.parse("2026-09-10T03:00:00Z") + index;
			stats.usage.cost = { input: 0, output: total, cacheRead: 0, cacheWrite: 0, total };
			return stats;
		});
		insertMessageStats(requests);
		expect(getOverallStats().totalCost).toBeCloseTo(2.25, 8);
		expect(getRecentRequests(3).find(request => request.entryId === "recorded-0")?.usage.cost.total).toBe(0);
		closeDb();
		await initDb();
		expect(getOverallStats().totalCost).toBeCloseTo(2.25, 8);
		expect(getRecentRequests(3).find(request => request.entryId === "recorded-0")?.usage.cost.total).toBe(0);
	});
});
