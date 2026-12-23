/**
 * Usage CLI command handler.
 *
 * Handles `omp usage` — fetches provider usage reports for every
 * authenticated account and prints a detailed per-account breakdown
 * (limits, windows, reset times, plan metadata). Accounts whose
 * credentials produced no usage report are listed too, so the output
 * always covers the full credential pool.
 */
import {
	type AuthStorage,
	type DisabledCredentialSummary,
	resolveUsedFraction,
	type UsageHistoryEntry,
	type UsageLimit,
	type UsageReport,
	type UsageUnit,
	usageSubscriptionPlan,
} from "@oh-my-pi/pi-ai";
import { formatProviderName, selectorLabel } from "../modes/view-model/chrome/format";
import { cgsCurrencyPrefix } from "../cgs-currency";
import { peakBuckets, sparkline } from "@oh-my-pi/pi-tui/term/painters/chart";
import { t as tr, tp as trp } from "@oh-my-pi/pi-utils/coda-i18n";
import { truncate, visibleWidth } from "@oh-my-pi/pi-tui/text/width";
import { formatDuration, formatNumber, getProjectDir, sanitizeText } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import { collapseSharedUsageReports } from "../session/usage-display";
import { formatCodexUsageReportLabel } from "../slash-commands/helpers/active-oauth-account";
import {
	accountIdentityLabel,
	collectStoredAccounts,
	collectUnreportedAccounts,
	selectReportableAccounts,
	type UsageAccountIdentity,
} from "../slash-commands/helpers/usage-accounts";

const BAR_WIDTH = 28;

export interface UsageCommandArgs {
	action?: string;
	json?: boolean;
	provider?: string;
	redact?: boolean;
	/** Show recorded usage-limit history instead of a live snapshot. */
	history?: boolean;
	/** History window in days. */
	days?: number;
	/** CLI `-e <path>` extension paths to load before fetching live reports. */
	extensions?: string[];
	/** Skip extension discovery; only load explicit `extensions`. */
	noExtensions?: boolean;
}

/**
 * Minimal-reveal masks for identity strings (`--redact`).
 *
 * Every mask shows a two-character anchor. When two identities share the
 * anchor, the mask additionally reveals the shortest "middle-out"
 * differentiator — the shortest substring (closest to the string's middle on
 * ties) that no colliding identity contains — as `an*`, `ca*9*`, `ca*nb*`.
 * Prefix growth is deliberately avoided: it leaks the start of the local
 * part (`can.boluk@*`) when a couple of mid-string characters suffice.
 * Duplicate strings (same account on two providers) share a mask.
 */
export function buildRedactionMap(values: Iterable<string>): Map<string, string> {
	const unique = [...new Set(values)];
	const map = new Map<string, string>();
	const byAnchor = new Map<string, string[]>();
	for (const value of unique) {
		const anchor = value.slice(0, 2);
		const list = byAnchor.get(anchor) ?? [];
		list.push(value);
		byAnchor.set(anchor, list);
	}
	for (const value of unique) {
		const anchor = value.slice(0, 2);
		const peers = (byAnchor.get(anchor) ?? []).filter(other => other !== value);
		if (peers.length === 0) {
			map.set(value, `${anchor}*`);
			continue;
		}
		const infix = findDistinguishingInfix(value, peers);
		map.set(value, infix === undefined ? `${anchor}*` : `${anchor}*${infix}*`);
	}
	// Residual collisions (a value whose every substring also occurs in a
	// peer gets the bare anchor mask) fall back to prefix extension.
	const byMask = new Map<string, string[]>();
	for (const value of unique) {
		const mask = map.get(value)!;
		const list = byMask.get(mask) ?? [];
		list.push(value);
		byMask.set(mask, list);
	}
	for (const collided of byMask.values()) {
		if (collided.length < 2) continue;
		for (const value of collided) {
			let length = Math.min(2, value.length);
			while (
				length < value.length &&
				collided.some(other => other !== value && other.startsWith(value.slice(0, length)))
			) {
				length++;
			}
			map.set(value, `${value.slice(0, length)}*`);
		}
	}
	return map;
}

/**
 * Shortest substring of `value` (past the revealed two-char anchor) that no
 * peer contains. Among equal-length candidates, picks the one centered
 * closest to the middle of the string. Returns undefined when every
 * substring also occurs in a peer (e.g. `value` is contained in a peer —
 * that peer's own differentiator keeps the masks distinct).
 */
function findDistinguishingInfix(value: string, peers: string[]): string | undefined {
	const start = Math.min(2, value.length);
	const center = value.length / 2;
	for (let length = 1; length <= value.length - start; length++) {
		let best: { infix: string; distance: number } | undefined;
		for (let pos = start; pos + length <= value.length; pos++) {
			const candidate = value.slice(pos, pos + length);
			if (peers.some(peer => peer.includes(candidate))) continue;
			const distance = Math.abs(pos + length / 2 - center);
			if (!best || distance < best.distance) best = { infix: candidate, distance };
		}
		if (best) return best.infix;
	}
	return undefined;
}

/** Every identity string the output could surface — input for {@link buildRedactionMap}. */
function collectIdentityStrings(
	reports: UsageReport[],
	accounts: UsageAccountIdentity[],
	disabled: DisabledCredentialSummary[] = [],
): string[] {
	const values: string[] = [];
	const add = (value: unknown): void => {
		if (typeof value === "string" && value) values.push(value);
	};
	for (const report of reports) {
		const meta = report.metadata ?? {};
		add(meta.email);
		add(meta.accountId);
		add(meta.projectId);
		add(meta.orgId);
		add(meta.orgName);
		for (const limit of report.limits) {
			add(limit.scope.accountId);
			add(limit.scope.projectId);
			add(limit.scope.orgId);
		}
	}
	for (const account of accounts) {
		add(account.email);
		add(account.accountId);
		add(account.projectId);
		add(account.orgId);
		add(account.orgName);
		add(account.enterpriseUrl);
	}
	for (const summary of disabled) {
		add(summary.email);
		add(summary.accountId);
		add(summary.orgId);
		add(summary.orgName);
	}
	return values;
}

type LimitStatus = NonNullable<UsageLimit["status"]>;

function resolveStatus(limit: UsageLimit): LimitStatus {
	if (limit.status && limit.status !== "unknown") return limit.status;
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) return "unknown";
	if (fraction >= 1) return "exhausted";
	if (fraction >= 0.8) return "warning";
	return "ok";
}

const STATUS_COLOR: Record<LimitStatus, (text: string) => string> = {
	exhausted: chalk.red,
	warning: chalk.yellow,
	ok: chalk.green,
	unknown: chalk.dim,
};

/** Worst-of aggregation: exhausted > warning > ok > unknown. */
function aggregateStatus(limits: UsageLimit[]): LimitStatus {
	const statuses = limits.map(resolveStatus);
	if (statuses.includes("exhausted")) return "exhausted";
	if (statuses.includes("warning")) return "warning";
	if (statuses.includes("ok")) return "ok";
	return "unknown";
}

function formatUnitValue(value: number, unit: UsageUnit): string {
	if (unit === "usd") return `$${value.toFixed(2)}`;
	if (unit === "currency") return `${cgsCurrencyPrefix()}${value.toFixed(2)}`;
	// Metered balances (e.g. Codex spend-cap credits) arrive as fractional floats.
	return formatNumber(value, 2);
}

function accountCountLabel(count: number): string {
	return trp("coda.usage.accounts", count, { count });
}

const UNIT_SUFFIX: Record<UsageUnit, string> = {
	get tokens() { return tr("coda.usage.tokens"); },
	get requests() { return tr("coda.usage.requestsUnit"); },
	get credits() { return tr("coda.usage.credits"); },
	get minutes() { return tr("coda.usage.minutes"); },
	get bytes() { return tr("coda.usage.bytes"); },
	percent: "",
	usd: "",
	currency: "",
	unknown: "",
};

function describeAmount(limit: UsageLimit): string {
	const amount = limit.amount;
	const parts: string[] = [];
	const absoluteUnit = amount.unit !== "percent" && amount.unit !== "unknown";
	const fraction = resolveUsedFraction(limit);
	if (absoluteUnit && amount.used !== undefined && amount.limit !== undefined) {
		parts.push(
			`${formatUnitValue(amount.used, amount.unit)} / ${formatUnitValue(amount.limit, amount.unit)}${UNIT_SUFFIX[amount.unit]}`,
		);
	} else if (absoluteUnit && amount.remaining !== undefined) {
		parts.push(tr("coda.usage.left", { amount: `${formatUnitValue(amount.remaining, amount.unit)}${UNIT_SUFFIX[amount.unit]}` }));
	} else if (
		absoluteUnit &&
		amount.used !== undefined &&
		Number.isFinite(amount.used) &&
		amount.limit === undefined &&
		amount.remaining === undefined &&
		fraction === undefined
	) {
		parts.push(tr("coda.usage.used", { amount: `${formatUnitValue(amount.used, amount.unit)}${UNIT_SUFFIX[amount.unit]}` }));
	}
	if (fraction !== undefined) {
		parts.push(tr("coda.usage.used", { amount: `${(fraction * 100).toFixed(1)}%` }));
	} else if (amount.remainingFraction !== undefined) {
		parts.push(tr("coda.usage.left", { amount: `${(amount.remainingFraction * 100).toFixed(1)}%` }));
	}
	if (parts.length === 0) parts.push(tr("coda.usage.empty"));
	return parts.join(" · ");
}

function renderBar(limit: UsageLimit): string {
	const fraction = resolveUsedFraction(limit);
	if (fraction === undefined) return chalk.dim("·".repeat(BAR_WIDTH));
	const clamped = Math.min(Math.max(fraction, 0), 1);
	const filled = Math.round(clamped * BAR_WIDTH);
	const color = STATUS_COLOR[resolveStatus(limit)];
	return color("█".repeat(filled)) + chalk.dim("░".repeat(BAR_WIDTH - filled));
}

/** Append the window label when the limit label doesn't already carry it. */
function limitTitle(limit: UsageLimit): string {
	let label = limit.label;
	const tier = limit.scope.tier;
	if (tier && !label.toLowerCase().includes(tier.toLowerCase())) label = `${label} (${tier})`;
	const windowLabel = limit.window?.label ?? limit.scope.windowId;
	if (!windowLabel) return label;
	if (windowLabel.toLowerCase() === "quota window") return label;
	if (label.toLowerCase().includes(windowLabel.toLowerCase())) return label;
	return `${label} (${windowLabel})`;
}

function reportAccountLabel(report: UsageReport, index: number): string {
	const meta = report.metadata ?? {};
	for (const key of ["email", "accountId", "projectId"] as const) {
		const value = meta[key];
		if (typeof value === "string" && value) return value;
	}
	for (const limit of report.limits) {
		const scoped = limit.scope.accountId ?? limit.scope.projectId;
		if (scoped) return scoped;
	}
	return tr("coda.usage.account", { index: index + 1 });
}

/** Bold identity plus the dim same-email qualifier and plan the main view shows. */
function formatQualifiedIdentity(
	report: UsageReport,
	peers: readonly UsageReport[],
	label: string,
	redaction?: Map<string, string>,
): string {
	const identity = sanitizeText((redaction?.get(label) ?? label).replace(/[\r\n\t]+/g, " "));
	const rendered = formatCodexUsageReportLabel(report, peers, label, redaction, true, "inline");
	return `${chalk.bold(identity)}${chalk.dim(rendered.slice(identity.length))}`;
}

/** Account identity as the breakdown shows it: bold label, then the dim organization and plan. */
function formatReportIdentity(
	report: UsageReport,
	peers: readonly UsageReport[],
	index: number,
	redaction?: Map<string, string>,
): string {
	const label = reportAccountLabel(report, index);
	if (report.provider === "openai-codex") return formatQualifiedIdentity(report, peers, label, redaction);
	let identity = chalk.bold(redaction?.get(label) ?? label);
	const metaOrgName = report.metadata?.orgName;
	const metaOrgId = report.metadata?.orgId;
	const org = typeof metaOrgName === "string" && metaOrgName ? metaOrgName : metaOrgId;
	if (typeof org === "string" && org && org !== label) identity += chalk.dim(` · ${redaction?.get(org) ?? org}`);
	const plan = usageSubscriptionPlan(report) ?? report.metadata?.planType;
	if (typeof plan === "string" && plan.trim()) identity += chalk.dim(` · ${tr("coda.usage.plan", { plan: plan.trim() })}`);
	return identity;
}

function formatAccountHeader(
	report: UsageReport,
	peers: readonly UsageReport[],
	index: number,
	nowMs: number,
	redaction?: Map<string, string>,
): string {
	const status = aggregateStatus(report.limits);
	let header = `${STATUS_COLOR[status]("●")} ${formatReportIdentity(report, peers, index, redaction)}`;
	if (report.fetchedAt && nowMs - report.fetchedAt > 90_000) {
		header += chalk.dim(` · ${tr("coda.usage.fetched", { duration: formatDuration(nowMs - report.fetchedAt) })}`);
	}
	return header;
}

function formatLimitLine(limit: UsageLimit, labelWidth: number, nowMs: number): string[] {
	const status = resolveStatus(limit);
	const title = limitTitle(limit);
	const padded = truncate(title, labelWidth, "", true);
	const details: string[] = [describeAmount(limit)];
	const resetsAt = limit.window?.resetsAt;
	if (resetsAt !== undefined && resetsAt > nowMs) {
		details.push(tr("coda.usage.reset", { label: limit.window?.resetLabel ?? tr("coda.usage.resets"), duration: formatDuration(resetsAt - nowMs) }));
	}
	const lines = [
		`      ${STATUS_COLOR[status]("●")} ${padded}  ${renderBar(limit)}  ${chalk.dim(details.join(" · "))}`,
	];
	if (limit.notes && limit.notes.length > 0) {
		lines.push(`        ${chalk.dim(limit.notes.join(" · "))}`);
	}
	return lines;
}

interface ProviderLimitTemplate {
	key: string;
	title: string;
}

/**
 * One row per meter (label and window), not per limit id: Codex ids name a slot, and an
 * account without a 5-hour window reports its 7-day one as `primary`. Most providers put the
 * subscription plan in the tier (see {@link meterForLimit}), so the tier joins the key only for
 * meters a single report repeats per tier (e.g. Antigravity's `Usage (<tier>)` rows).
 */
function meterKey(limit: UsageLimit): string {
	return `${limit.label}|${limit.window?.id ?? limit.scope.windowId ?? ""}`;
}

function createLimitRowKey(reports: UsageReport[]): (limit: UsageLimit) => string {
	const tiered = new Set<string>();
	for (const report of reports) {
		const seen = new Set<string>();
		for (const limit of report.limits) {
			const key = meterKey(limit);
			if (seen.has(key)) tiered.add(key);
			seen.add(key);
		}
	}
	return limit => {
		const key = meterKey(limit);
		return tiered.has(key) ? `${key}|${limit.scope.tier ?? ""}` : key;
	};
}

function collectProviderLimitTemplates(
	reports: UsageReport[],
	rowKey: (limit: UsageLimit) => string,
): ProviderLimitTemplate[] {
	const templates: ProviderLimitTemplate[] = [];
	for (const report of reports) {
		// A row first seen in a later report goes right after its predecessor in that report,
		// so each account keeps its own row order.
		let insertAt = 0;
		for (const limit of report.limits) {
			const key = rowKey(limit);
			const existing = templates.findIndex(template => template.key === key);
			if (existing >= 0) {
				insertAt = existing + 1;
				continue;
			}
			templates.splice(insertAt, 0, { key, title: limitTitle(limit) });
			insertAt++;
		}
	}
	return templates;
}

function formatMissingLimitLine(template: ProviderLimitTemplate, labelWidth: number): string {
	const padded = truncate(template.title, labelWidth, "", true);
	return `      ${chalk.dim("○")} ${padded}  ${chalk.dim("·".repeat(BAR_WIDTH))}  ${chalk.dim(tr("coda.usage.missing"))}`;
}

/** Per-window capacity stat: how much account quota is burned and left. */
export interface ProviderWindowStat {
	/** Compact window label, e.g. "5h", "7d". */
	window: string;
	durationMs?: number;
	/** Meter identity when a provider keeps independent meters in one window. */
	meter?: string;
	/** Accounts reporting a limit in this window. */
	accounts: number;
	/** Sum of each account's binding used fraction - accounts' worth of quota burned. */
	usedAccounts: number;
	/** Accounts' worth of quota still available across reporting accounts. */
	remainingAccounts: number;
}

/**
 * Meter identity for a limit that holds its own quota pool inside a window. A model-scoped
 * allowance is a separate pool from the umbrella window it caps - `claude.ts` marks the Fable
 * weekly cap `tier` without `shared` precisely so it cannot gate Opus or Sonnet requests - and
 * reporting it separately keeps a spent scoped cap visible next to the umbrella remainder.
 * Only Anthropic and Codex use `tier` for such a pool; other providers (Copilot, Devin, Muse Code)
 * put the subscription plan there, which must not split one window per plan. Codex meters that
 * carry no tier fall back to the limit-id slug.
 */
function meterForLimit(report: UsageReport, limit: UsageLimit): string | undefined {
	if (report.provider !== "anthropic" && report.provider !== "openai-codex") return undefined;
	const tier = limit.scope.tier?.trim().toLowerCase();
	if (tier) return tier;
	if (report.provider !== "openai-codex") return undefined;
	const slug = limit.id.toLowerCase().split(":")[1];
	return slug && slug !== "primary" && slug !== "secondary" ? slug : "chat";
}

/**
 * Aggregate one provider's reports into per-window quota capacity stats.
 *
 * Limits are bucketed by window duration (5h, 7d, ...). Within a bucket each
 * account contributes its single highest used fraction. Limits that hold their
 * own pool inside a window keep their own bucket: a model-scoped tier cap, and
 * Codex chat versus Spark, which can share a window duration.
 */
export function computeProviderWindowStats(reports: UsageReport[]): ProviderWindowStat[] {
	const buckets = new Map<string, { window: string; durationMs?: number; meter?: string; fractions: number[] }>();
	for (const report of reports) {
		const accountMax = new Map<string, number>();
		for (const limit of report.limits) {
			const fraction = resolveUsedFraction(limit);
			if (fraction === undefined) continue;
			const durationMs = limit.window?.durationMs;
			const windowKey =
				durationMs !== undefined ? `d:${durationMs}` : (limit.scope.windowId ?? limit.window?.label ?? limit.label);
			const meter = meterForLimit(report, limit);
			const key = meter === undefined ? windowKey : `m:${meter}\0${windowKey}`;
			const previous = accountMax.get(key);
			if (previous === undefined || fraction > previous) accountMax.set(key, fraction);
			if (!buckets.has(key)) {
				const window =
					durationMs !== undefined
						? formatDuration(durationMs)
						: (limit.window?.label ?? limit.scope.windowId ?? limit.label);
				buckets.set(key, { window, durationMs, meter, fractions: [] });
			}
		}
		for (const [key, fraction] of accountMax) buckets.get(key)!.fractions.push(fraction);
	}
	return [...buckets.values()]
		.sort((a, b) => {
			const duration = (a.durationMs ?? Number.POSITIVE_INFINITY) - (b.durationMs ?? Number.POSITIVE_INFINITY);
			return duration !== 0 ? duration : (a.meter ?? "").localeCompare(b.meter ?? "");
		})
		.map(bucket => {
			const usedAccounts = bucket.fractions.reduce((sum, fraction) => sum + fraction, 0);
			return {
				window: bucket.window,
				durationMs: bucket.durationMs,
				...(bucket.meter === undefined ? {} : { meter: bucket.meter }),
				accounts: bucket.fractions.length,
				usedAccounts,
				remainingAccounts: Math.max(0, bucket.fractions.length - usedAccounts),
			};
		});
}

/**
 * Tombstones worth a row in `omp usage`: OAuth credentials torn down
 * automatically (refresh failure, upstream invalidation). Rows the user
 * replaced or deleted deliberately are lifecycle noise, not lost capacity.
 */
function isActionableDisable(summary: DisabledCredentialSummary, activeAccounts: UsageAccountIdentity[] = []): boolean {
	if (summary.type !== "oauth") return false;
	if (/^(replaced by|deleted by user)/i.test(summary.cause)) return false;

	// Do not display tombstone if there is an active account for the same provider
	// matching the same identity (email, accountId, or org).
	const summaryEmail = summary.email?.toLowerCase();
	const summaryAccountId = summary.accountId?.toLowerCase();
	const summaryOrgId = summary.orgId?.toLowerCase();

	const matchesActive = activeAccounts.some(account => {
		if (account.provider !== summary.provider) return false;

		const accountEmail = account.email?.toLowerCase();
		const accountAccountId = account.accountId?.toLowerCase();
		const accountOrgId = account.orgId?.toLowerCase();

		// If email or accountId match, it's the same identity
		if (summaryEmail && accountEmail && summaryEmail === accountEmail) return true;
		if (summaryAccountId && accountAccountId && summaryAccountId === accountAccountId) return true;

		// Fallback: if orgId matches and neither email nor accountId contradicts
		if (summaryOrgId && accountOrgId && summaryOrgId === accountOrgId) return true;

		return false;
	});

	return !matchesActive;
}

/** Human-sized disable cause: the upstream `error_description` when embedded, else the first clause. */
function shortDisableCause(cause: string): string {
	const description = cause.match(/\\?"error_description\\?"\s*:\s*\\?"([^"\\]+)/)?.[1];
	if (description) return description;
	const stripped = cause.replace(/^oauth refresh failed:\s*/i, "");
	const clause = stripped.split(/[;\n]/, 1)[0] ?? stripped;
	return clause.length > 80 ? `${clause.slice(0, 77)}…` : clause;
}

/** Label for a disabled tombstone, masking each identity part under `--redact`. */
function disabledIdentityLabel(summary: DisabledCredentialSummary, redaction?: Map<string, string>): string {
	const base = summary.email ?? summary.accountId ?? tr("coda.usage.oauth");
	const masked = redaction?.get(base) ?? base;
	const org = summary.orgName ?? summary.orgId;
	if (!org || org === base) return masked;
	return `${masked} · ${redaction?.get(org) ?? org}`;
}

/**
 * Render the full text breakdown: per provider, per account, every limit
 * with a bar, amounts, and reset times; unattributed credentials trail
 * each provider section as "no usage data" rows.
 */
export function formatUsageBreakdown(
	reports: UsageReport[],
	accounts: UsageAccountIdentity[],
	nowMs: number,
	redaction?: Map<string, string>,
	disabled: DisabledCredentialSummary[] = [],
): string {
	const displayReports = collapseSharedUsageReports(reports);
	const reportsByProvider = new Map<string, UsageReport[]>();
	for (const report of displayReports) {
		const list = reportsByProvider.get(report.provider) ?? [];
		list.push(report);
		reportsByProvider.set(report.provider, list);
	}
	const unreported = collectUnreportedAccounts(displayReports, accounts);
	const unreportedByProvider = new Map<string, UsageAccountIdentity[]>();
	for (const account of unreported) {
		const list = unreportedByProvider.get(account.provider) ?? [];
		list.push(account);
		unreportedByProvider.set(account.provider, list);
	}
	const disabledByProvider = new Map<string, DisabledCredentialSummary[]>();
	for (const summary of disabled) {
		if (!isActionableDisable(summary, accounts)) continue;
		const list = disabledByProvider.get(summary.provider) ?? [];
		list.push(summary);
		disabledByProvider.set(summary.provider, list);
	}

	const providers = [
		...new Set([...reportsByProvider.keys(), ...unreportedByProvider.keys(), ...disabledByProvider.keys()]),
	].sort((a, b) => a.localeCompare(b));

	const lines: string[] = [];
	const latestFetchedAt = Math.max(0, ...displayReports.map(report => report.fetchedAt ?? 0));
	const headerSuffix = latestFetchedAt ? chalk.dim(` · ${tr("coda.usage.fetched", { duration: formatDuration(nowMs - latestFetchedAt) })}`) : "";
	lines.push(`${chalk.bold(tr("coda.usage.title"))}${headerSuffix}`);

	for (const provider of providers) {
		const providerReports = reportsByProvider.get(provider) ?? [];
		const providerUnreported = unreportedByProvider.get(provider) ?? [];
		const accountCount = providerReports.length + providerUnreported.length;
		lines.push("");
		lines.push(
			`${chalk.bold.cyan(formatProviderName(provider))} ${chalk.dim(`— ${accountCountLabel(accountCount)}`)}`,
		);
		// Provider-wide disclaimers render once per provider, not per limit.
		const providerNotes = [...new Set(providerReports.flatMap(report => report.notes ?? []))];
		for (const note of providerNotes)
			lines.push(`  ${chalk.dim(sanitizeText(note.replace(/[\r\n]+/g, " ").replace(/\t/g, "  ")))}`);

		const limitRowKey = createLimitRowKey(providerReports);
		const providerLimitTemplates = collectProviderLimitTemplates(providerReports, limitRowKey);
		// Rows sharing a key can carry different titles (plan tiers), so measure every rendered title.
		const labelWidth = Math.max(
			0,
			...providerLimitTemplates.map(template => visibleWidth(template.title)),
			...providerReports.flatMap(report => report.limits.map(limit => visibleWidth(limitTitle(limit)))),
		);

		providerReports.forEach((report, index) => {
			lines.push(`  ${formatAccountHeader(report, providerReports, index, nowMs, redaction)}`);
			if (report.limits.length === 0) {
				lines.push(`      ${chalk.dim(tr("coda.usage.noLimits"))}`);
				return;
			}
			const limitsByKey = Map.groupBy(report.limits, limitRowKey);
			for (const template of providerLimitTemplates) {
				const limits = limitsByKey.get(template.key);
				if (!limits) {
					lines.push(formatMissingLimitLine(template, labelWidth));
					continue;
				}
				for (const limit of limits) lines.push(...formatLimitLine(limit, labelWidth, nowMs));
			}
		});

		for (const account of providerUnreported) {
			const label = accountIdentityLabel(account, redaction);
			lines.push(`  ${chalk.dim("○")} ${chalk.dim(`${label} — ${tr("coda.usage.noUsage")}`)}`);
		}

		for (const summary of disabledByProvider.get(provider) ?? []) {
			const label = disabledIdentityLabel(summary, redaction);
			const ago = summary.disabledAtMs !== undefined ? tr("coda.usage.ago", { duration: formatDuration(nowMs - summary.disabledAtMs) }) : "";
			lines.push(
				`  ${chalk.red(`✗ ${label} — ${tr("coda.usage.disabled", { ago, reason: sanitizeText(shortDisableCause(summary.cause)) })}`)} ${chalk.dim(tr("coda.usage.restore"))}`,
			);
		}

		const stats = computeProviderWindowStats(providerReports);
		if (stats.length > 0) {
			const parts = stats.map(stat => {
				const meterLabel = stat.meter ? ` (${stat.meter.charAt(0).toUpperCase()}${stat.meter.slice(1)})` : "";
				return `${stat.window}${meterLabel} → ${tr("coda.usage.capacityUsed", { used: stat.usedAccounts.toFixed(2), accounts: accountCountLabel(stat.accounts), remaining: stat.remainingAccounts.toFixed(2) })}`;
			});
			lines.push(`  ${chalk.dim(tr("coda.usage.capacity", { summary: parts.join(" · ") }))}`);
		}
	}

	return lines.join("\n");
}

const HISTORY_SPARK_WIDTH = 48;

interface HistorySeries {
	title: string;
	/** Snapshots ascending by recordedAt (listUsageHistory order). */
	entries: UsageHistoryEntry[];
}

interface HistoryAccount {
	label: string;
	provider: string;
	email?: string;
	accountId?: string;
	recordedAt: number;
	series: Map<string, HistorySeries>;
}

/** Mirror of {@link limitTitle} for history rows (no scope/tier available). */
function historySeriesTitle(entry: UsageHistoryEntry): string {
	const label = entry.label;
	const windowLabel = entry.windowLabel;
	if (!windowLabel) return label;
	if (windowLabel.toLowerCase() === "quota window") return label;
	if (label.toLowerCase().includes(windowLabel.toLowerCase())) return label;
	return `${label} (${windowLabel})`;
}

function historyAccount(entry: UsageHistoryEntry): HistoryAccount {
	return {
		label: entry.email ?? entry.accountId ?? entry.accountKey,
		provider: entry.provider,
		email: entry.email,
		accountId: entry.accountId,
		recordedAt: entry.recordedAt,
		series: new Map(),
	};
}

/** Identity stand-in so same-email accounts get the main view's qualifier. */
function historyIdentityReport(account: HistoryAccount): UsageReport {
	return {
		provider: account.provider,
		fetchedAt: account.recordedAt,
		limits: [],
		metadata: { email: account.email, accountId: account.accountId },
	};
}

function historyStatus(fraction: number | undefined, status: UsageHistoryEntry["status"]): LimitStatus {
	if (status && status !== "unknown") return status;
	if (fraction === undefined) return "unknown";
	if (fraction >= 1) return "exhausted";
	if (fraction >= 0.8) return "warning";
	return "ok";
}

/** Peak-per-bucket sparkline over [sinceMs, nowMs]; empty buckets render dim dots. */
function renderHistorySparkline(entries: UsageHistoryEntry[], sinceMs: number, nowMs: number): string {
	const points = entries.flatMap(entry =>
		entry.usedFraction === undefined ? [] : [{ at: entry.recordedAt, value: entry.usedFraction }],
	);
	return sparkline(peakBuckets(points, sinceMs, nowMs, HISTORY_SPARK_WIDTH), {
		min: 0,
		max: 1,
		gap: chalk.dim("·"),
		style: (glyph, _value, fraction) => STATUS_COLOR[historyStatus(fraction, undefined)](glyph),
	});
}

/** Identity strings a history rendering could surface — input for {@link buildRedactionMap}. */
export function collectHistoryIdentityStrings(entries: UsageHistoryEntry[]): string[] {
	const values: string[] = [];
	for (const entry of entries) {
		if (entry.email) values.push(entry.email);
		if (entry.accountId) values.push(entry.accountId);
		values.push(entry.accountKey);
	}
	return values;
}

/**
 * Render recorded usage-limit history: per provider, per account, one
 * peak-per-bucket sparkline per limit window plus latest/peak percentages.
 */
export function formatUsageHistory(
	entries: UsageHistoryEntry[],
	sinceMs: number,
	nowMs: number,
	redaction?: Map<string, string>,
): string {
	const providers = new Map<string, Map<string, HistoryAccount>>();
	for (const entry of entries) {
		let accounts = providers.get(entry.provider);
		if (!accounts) {
			accounts = new Map();
			providers.set(entry.provider, accounts);
		}
		let account = accounts.get(entry.accountKey);
		if (!account) {
			account = historyAccount(entry);
			accounts.set(entry.accountKey, account);
		}
		let series = account.series.get(entry.limitId);
		if (!series) {
			series = { title: historySeriesTitle(entry), entries: [] };
			account.series.set(entry.limitId, series);
		}
		// Labels can change across snapshots (provider renames); latest wins.
		series.title = historySeriesTitle(entry);
		series.entries.push(entry);
	}

	const lines: string[] = [];
	lines.push(
		`${chalk.bold(tr("coda.usage.history"))}${chalk.dim(` · ${tr("coda.usage.period", { duration: formatDuration(nowMs - sinceMs) })}`)}`,
	);

	for (const provider of [...providers.keys()].sort((a, b) => a.localeCompare(b))) {
		const accounts = providers.get(provider) ?? new Map<string, HistoryAccount>();
		lines.push("");
		lines.push(
			`${chalk.bold.cyan(formatProviderName(provider))} ${chalk.dim(`— ${accountCountLabel(accounts.size)}`)}`,
		);
		const sortedAccounts = [...accounts.values()].sort((a, b) => a.label.localeCompare(b.label));
		const reports = provider === "openai-codex" ? sortedAccounts.map(historyIdentityReport) : undefined;
		for (const [index, account] of sortedAccounts.entries()) {
			const identity = reports
				? formatQualifiedIdentity(reports[index], reports, account.label, redaction)
				: chalk.bold(redaction?.get(account.label) ?? account.label);
			lines.push(`  ${identity}`);
			const labelWidth = [...account.series.values()].reduce((max, series) => Math.max(max, visibleWidth(series.title)), 0);
			const sortedSeries = [...account.series.values()].sort((a, b) => a.title.localeCompare(b.title));
			for (const series of sortedSeries) {
				const fractions = series.entries
					.map(entry => entry.usedFraction)
					.filter((fraction): fraction is number => fraction !== undefined);
				const latestEntry = series.entries[series.entries.length - 1];
				const latestFraction = fractions.length > 0 ? fractions[fractions.length - 1] : undefined;
				const peakFraction = fractions.length > 0 ? Math.max(...fractions) : undefined;
				const status = historyStatus(latestFraction, latestEntry?.status);
				const details: string[] = [];
				if (latestFraction !== undefined) details.push(tr("coda.usage.latest", { value: (latestFraction * 100).toFixed(1) }));
				if (peakFraction !== undefined) details.push(tr("coda.usage.peak", { value: (peakFraction * 100).toFixed(1) }));
				details.push(`${series.entries.length} snapshot${series.entries.length === 1 ? "" : "s"}`);
				lines.push(
					`      ${STATUS_COLOR[status]("●")} ${truncate(series.title, labelWidth, "", true)}  ${renderHistorySparkline(series.entries, sinceMs, nowMs)}  ${chalk.dim(details.join(" · "))}`,
				);
			}
		}
	}

	return lines.join("\n");
}

async function loadUsageSources(
	cmd: UsageCommandArgs,
	settings: Settings,
	authStorage: AuthStorage,
): Promise<ModelRegistry> {
	const modelRegistry = new ModelRegistry(authStorage, { settings });
	// Extensions contribute usage providers via `registerProvider(name, { usage })`;
	// without loading them their accounts land in `accountsWithoutUsage`.
	await loadCliExtensionProviders(modelRegistry, settings, getProjectDir(), {
		additionalExtensionPaths: cmd.extensions,
		disableExtensionDiscovery: cmd.noExtensions,
		includeAmbientHooks: false,
	});
	await authStorage.credentials.revalidate();
	return modelRegistry;
}

/** Name the providers that do hold credentials so a mistyped `--provider` id is easy to correct. */
function formatNoProviderCredentials(provider: string, storedAccounts: UsageAccountIdentity[]): string {
	const stored = [...new Set(storedAccounts.map(account => selectorLabel(account.provider)))].sort();
	const hint =
		stored.length > 0
			? tr("coda.usage.providersAvailable", { names: stored.join(", ") })
			: tr("coda.usage.login");
	return `${tr("coda.usage.noProvider", { name: selectorLabel(provider), hint })}\n`;
}

/** Apply a redaction mask to an optional identity field. */
function maskIdentity(redaction: Map<string, string>, value: string | undefined): string | undefined {
	return value === undefined ? undefined : (redaction.get(value) ?? value);
}

function redactUsageAccountForJson<T extends UsageAccountIdentity>(account: T, redaction: Map<string, string>): T {
	return {
		...account,
		email: maskIdentity(redaction, account.email),
		accountId: maskIdentity(redaction, account.accountId),
		projectId: maskIdentity(redaction, account.projectId),
		enterpriseUrl: maskIdentity(redaction, account.enterpriseUrl),
		orgId: maskIdentity(redaction, account.orgId),
		orgName: maskIdentity(redaction, account.orgName),
	};
}

const IDENTITY_METADATA_KEYS = ["email", "accountId", "projectId", "orgId", "orgName"] as const;

/** Mask identity fields in a raw-stripped report for `--redact --json`. */
function redactReportForJson(
	report: Omit<UsageReport, "raw">,
	redaction: Map<string, string>,
): Omit<UsageReport, "raw"> {
	let metadata = report.metadata;
	if (metadata) {
		metadata = { ...metadata };
		for (const key of IDENTITY_METADATA_KEYS) {
			const value = metadata[key];
			if (typeof value === "string") metadata[key] = redaction.get(value) ?? value;
		}
	}
	const limits = report.limits.map(limit => ({
		...limit,
		scope: {
			...limit.scope,
			accountId: maskIdentity(redaction, limit.scope.accountId),
			projectId: maskIdentity(redaction, limit.scope.projectId),
			orgId: maskIdentity(redaction, limit.scope.orgId),
		},
	}));
	return { ...report, metadata, limits };
}

export async function runUsageCommand(cmd: UsageCommandArgs): Promise<void> {
	const settings = await Settings.loadReadOnly();
	const authStorage = await discoverAuthStorage();
	try {
		if (cmd.action === "invalidate") {
			const provider = cmd.provider?.toLowerCase();
			if (provider) {
				await loadUsageSources(cmd, settings, authStorage);
				const storedAccounts = collectStoredAccounts(authStorage);
				const known =
					authStorage.usage.providerFor(provider) !== undefined ||
					storedAccounts.some(account => account.provider.toLowerCase() === provider);
				if (!known) {
					process.stderr.write(chalk.yellow(formatNoProviderCredentials(provider, storedAccounts)));
					process.exitCode = 1;
					return;
				}
			}
			await authStorage.usage.invalidate(provider);
			if (provider) {
				process.stdout.write(`${tr("coda.usage.cleared", { name: selectorLabel(provider) })}\n`);
			} else {
				process.stdout.write(`${tr("coda.usage.clearedAll")}\n`);
			}
			return;
		}
		if (cmd.history) {
			const days = cmd.days !== undefined && Number.isFinite(cmd.days) && cmd.days > 0 ? cmd.days : 7;
			const nowMs = Date.now();
			const sinceMs = nowMs - days * 86_400_000;
			const provider = cmd.provider?.toLowerCase();
			const entries = authStorage.usage.history({ sinceMs, provider });
			const redaction = cmd.redact ? buildRedactionMap(collectHistoryIdentityStrings(entries)) : undefined;
			if (cmd.json) {
				const masked = redaction
					? entries.map(entry => ({
							...entry,
							accountKey: redaction.get(entry.accountKey) ?? entry.accountKey,
							email: maskIdentity(redaction, entry.email),
							accountId: maskIdentity(redaction, entry.accountId),
						}))
					: entries;
				process.stdout.write(`${JSON.stringify({ generatedAt: nowMs, sinceMs, entries: masked }, null, 2)}\n`);
				return;
			}
			if (entries.length === 0) {
				const scope = cmd.provider ? tr("coda.usage.scope", { name: selectorLabel(cmd.provider) }) : "";
				process.stderr.write(
					chalk.yellow(
						`${tr("coda.usage.noHistory", { scope })}\n`,
					),
				);
				process.exitCode = 1;
				return;
			}
			process.stdout.write(`${formatUsageHistory(entries, sinceMs, nowMs, redaction)}\n`);
			return;
		}
		const modelRegistry = await loadUsageSources(cmd, settings, authStorage);
		const reports =
			(await authStorage.usage.reports({
				baseUrlResolver: provider => modelRegistry.getProviderBaseUrl(provider),
			})) ?? [];
		const storedAccounts = collectStoredAccounts(authStorage);
		let accounts = selectReportableAccounts(
			storedAccounts,
			provider => authStorage.usage.providerFor(provider) !== undefined,
			cmd.provider,
		);
		let disabled: DisabledCredentialSummary[] = [];
		try {
			disabled = await authStorage.credentials.listDisabled();
		} catch {
			// Usage output must not fail because tombstone listing did.
		}
		let filteredReports = reports;
		if (cmd.provider) {
			const wanted = cmd.provider.toLowerCase();
			filteredReports = reports.filter(report => report.provider.toLowerCase() === wanted);
			accounts = accounts.filter(account => account.provider.toLowerCase() === wanted);
			disabled = disabled.filter(summary => summary.provider.toLowerCase() === wanted);
		}
		const nowMs = Date.now();

		const redaction = cmd.redact
			? buildRedactionMap(collectIdentityStrings(filteredReports, accounts, disabled))
			: undefined;

		if (cmd.json) {
			let trimmed = filteredReports.map(({ raw: _raw, ...rest }) => rest);
			let unreportedAccounts = collectUnreportedAccounts(filteredReports, accounts);
			if (redaction) {
				trimmed = trimmed.map(report => redactReportForJson(report, redaction));
				unreportedAccounts = unreportedAccounts.map(account => redactUsageAccountForJson(account, redaction));
			}
			const capacity: Record<string, ProviderWindowStat[]> = {};
			for (const report of filteredReports) {
				if (capacity[report.provider]) continue;
				const stats = computeProviderWindowStats(filteredReports.filter(peer => peer.provider === report.provider));
				if (stats.length > 0) capacity[report.provider] = stats;
			}
			let disabledForJson = disabled.filter(summary => isActionableDisable(summary, accounts));
			if (redaction) {
				disabledForJson = disabledForJson.map(summary => ({
					...summary,
					email: maskIdentity(redaction, summary.email),
					accountId: maskIdentity(redaction, summary.accountId),
					orgId: maskIdentity(redaction, summary.orgId),
					orgName: maskIdentity(redaction, summary.orgName),
				}));
			}
			const payload = {
				generatedAt: nowMs,
				reports: trimmed,
				accountsWithoutUsage: unreportedAccounts,
				disabledCredentials: disabledForJson,
				capacity,
			};
			process.stdout.write(`${JSON.stringify(payload, null, 2)}\n`);
			return;
		}

		if (filteredReports.length === 0 && accounts.length === 0) {
			// An explicit --provider keeps every stored account of that provider, so
			// reaching here with one means none is stored for it. Without one,
			// credentials may exist only for providers without a usage endpoint.
			let message: string;
			if (cmd.provider) {
				message = formatNoProviderCredentials(cmd.provider, storedAccounts);
			} else if (storedAccounts.length > 0) {
				message = `${tr("coda.usage.noEndpoint")}\n`;
			} else {
				message = `${tr("coda.usage.noAuth")}\n`;
			}
			process.stderr.write(chalk.yellow(message));
			process.exitCode = 1;
			return;
		}

		process.stdout.write(`${formatUsageBreakdown(filteredReports, accounts, nowMs, redaction, disabled)}\n`);
	} finally {
		authStorage.close();
	}
}
