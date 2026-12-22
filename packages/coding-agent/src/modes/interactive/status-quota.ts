/**
 * The `usage` segment's quota: the active account's subscription windows
 * (5-hour, daily, 7-day, monthly) from the session's usage reports.
 *
 * Limits are filtered to the active provider, account and model; among the
 * remaining model/tier scopes, exact-model groups outrank provider-wide ones
 * and untiered groups outrank tiered ones.
 */
import type { UsageLimit, UsageReport } from "@oh-my-pi/pi-ai";
import type { StatusQuota } from "../../ui/status/facts";
import type { StatusAccountIdentity, StatusLineHost } from "../view-model/status-line/host";

/**
 * Providers whose subscription quota is a single monthly bucket. Providers that
 * merely report a monthly side-counter (GitHub Copilot premium requests) stay out.
 */
const MONTHLY_SUBSCRIPTION_PROVIDERS: Readonly<Record<string, true>> = {
	"alibaba-token-plan": true,
	cursor: true,
	"opencode-go": true,
};

type WindowClass = "5h" | "daily" | "7d" | "monthly";

interface WindowCandidate {
	readonly id?: string;
	readonly windowClass: WindowClass;
	readonly fraction: number;
	readonly resetsAt?: number;
}

interface ScopeGroup {
	readonly priority: number;
	readonly tier?: string;
	readonly candidates: WindowCandidate[];
}

/** Lowercased trimmed string, or undefined for blanks and non-strings. */
export function normalizeScopeValue(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim().toLowerCase() : undefined;
}

function windowClassOf(
	windowId: unknown,
	durationMs: number | undefined,
	monthlyProvider: boolean,
): WindowClass | undefined {
	if (windowId === "5h" || windowId === "7d") return windowId;
	if (windowId === "daily" || windowId === "24h" || windowId === "1d") return "daily";
	if (durationMs !== undefined) {
		if (Math.abs(durationMs - 5 * 3_600_000) <= 60_000) return "5h";
		if (Math.abs(durationMs - 86_400_000) <= 60_000) return "daily";
		if (Math.abs(durationMs - 7 * 86_400_000) <= 60_000) return "7d";
	}
	if (monthlyProvider && (windowId === "monthly" || windowId === "30d")) return "monthly";
	return undefined;
}

/** Cursor's monthly rails: the personal dashboard ones win over legacy per-model fractions. */
function cursorMonthlyPriority(limitId: string | undefined): number {
	if (limitId === "cursor:usd:individual-auto") return 0;
	if (limitId === "cursor:usd:individual-plan" || limitId === "cursor:usd:individual-overall") return 1;
	if (limitId?.startsWith("cursor:usd:individual-")) return 2;
	return 3;
}

function isUsageReport(value: unknown): value is UsageReport {
	return (
		!!value && typeof value === "object" && "provider" in value && "limits" in value && Array.isArray(value.limits)
	);
}

/** The quota the `usage` segment shows, or undefined when the reports carry none for the active account. */
export function quotaFromReports(
	reports: unknown,
	context: { readonly provider?: string; readonly modelId?: string; readonly identity?: StatusAccountIdentity },
	host: Pick<StatusLineHost, "limitMatchesActiveAccount">,
	now: number,
): StatusQuota | undefined {
	if (!Array.isArray(reports)) return undefined;
	const activeModelId = normalizeScopeValue(context.modelId);
	const monthlyProvider = context.provider !== undefined && MONTHLY_SUBSCRIPTION_PROVIDERS[context.provider] === true;
	const groups = new Map<string, ScopeGroup>();
	for (const report of reports) {
		if (!isUsageReport(report)) continue;
		if (context.provider && report.provider !== context.provider) continue;
		const limits: readonly UsageLimit[] = report.limits;
		for (const limit of limits) {
			if (!limit?.scope || !limit.amount) continue;
			if (context.identity && !host.limitMatchesActiveAccount(report, limit, context.identity)) continue;
			const fraction = limit.amount.usedFraction;
			if (typeof fraction !== "number") continue;
			const durationMs = typeof limit.window?.durationMs === "number" ? limit.window.durationMs : undefined;
			const windowClass = windowClassOf(limit.scope.windowId, durationMs, monthlyProvider);
			if (!windowClass) continue;
			const modelId = normalizeScopeValue(limit.scope.modelId);
			if (modelId && modelId !== activeModelId) continue;
			const rawTier = limit.scope.tier;
			const planType = report.metadata?.planType;
			// Scoped tiers win; plan-wide tiers label otherwise-untiered windows.
			const tier =
				(typeof rawTier === "string" && rawTier.trim() ? rawTier.trim() : undefined) ??
				(typeof planType === "string" && planType.trim() ? planType.trim() : undefined);
			const normalizedTier = normalizeScopeValue(tier);
			const key = `${modelId ?? ""}\0${normalizedTier ?? ""}`;
			const priority = modelId ? (normalizedTier ? 1 : 0) : normalizedTier ? 3 : 2;
			const resetsAt = typeof limit.window?.resetsAt === "number" ? limit.window.resetsAt : undefined;
			const candidate: WindowCandidate = { id: limit.id, windowClass, fraction, resetsAt };
			const group = groups.get(key);
			if (group) group.candidates.push(candidate);
			else groups.set(key, { priority, tier, candidates: [candidate] });
		}
	}

	let selected: ScopeGroup | undefined;
	for (const group of groups.values()) if (!selected || group.priority < selected.priority) selected = group;

	if (!selected) return undefined;

	const minutes = (at: number | undefined) =>
		at === undefined ? undefined : Math.max(0, Math.round((at - now) / 60_000));
	const hours = (at: number | undefined) =>
		at === undefined ? undefined : Math.max(0, Math.round((at - now) / 3_600_000));
	let fiveHour: StatusQuota["fiveHour"];
	let daily: StatusQuota["daily"];
	let sevenDay: StatusQuota["sevenDay"];
	let monthly: StatusQuota["monthly"];
	let monthlyPriority = Number.POSITIVE_INFINITY;
	for (const candidate of selected.candidates) {
		const percent = candidate.fraction * 100;
		if (candidate.windowClass === "5h" && !fiveHour)
			fiveHour = withReset(percent, "resetMinutes", minutes(candidate.resetsAt));
		else if (candidate.windowClass === "daily" && !daily)
			daily = withReset(percent, "resetMinutes", minutes(candidate.resetsAt));
		else if (candidate.windowClass === "7d" && !sevenDay)
			sevenDay = withReset(percent, "resetHours", hours(candidate.resetsAt));
		else if (candidate.windowClass === "monthly") {
			const priority = cursorMonthlyPriority(candidate.id);
			if (priority < monthlyPriority) {
				monthly = withReset(percent, "resetHours", hours(candidate.resetsAt));
				monthlyPriority = priority;
			}
		}
	}
	if (!fiveHour && !daily && !sevenDay && !monthly) return undefined;
	return {
		...(selected.tier ? { tier: selected.tier } : {}),
		...(fiveHour ? { fiveHour } : {}),
		...(daily ? { daily } : {}),
		...(sevenDay ? { sevenDay } : {}),
		...(monthly ? { monthly } : {}),
	};
}

function withReset<K extends "resetMinutes" | "resetHours">(
	percent: number,
	key: K,
	value: number | undefined,
): { percent: number } & Partial<Record<K, number>> {
	return (value === undefined ? { percent } : { percent, [key]: value }) as { percent: number } & Partial<
		Record<K, number>
	>;
}
