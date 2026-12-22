import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import { stripVTControlCharacters } from "node:util";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import type { SessionStatusLine } from "@oh-my-pi/pi-coding-agent/modes/interactive/status-line";
import type { StatusLineSettings } from "@oh-my-pi/pi-coding-agent/modes/view-model/status-line/types";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { disposeStatusLines, lineText, statusLine, statusSession } from "./helpers/session-status-line";

async function flushMicrotasks(): Promise<void> {
	for (let i = 0; i < 6; i++) await Promise.resolve();
}

/** The status line waits this long after a paint before it fetches usage (startup paints first). */
const FETCH_DELAY_MS = 1_500;

/** The interactive status line over `session`, driven the way its host drives it. */
class StatusLineComponent {
	readonly line: SessionStatusLine;

	constructor(session: AgentSession) {
		this.line = statusLine(session);
	}

	/** A session event and the repaint after it: reading the facts starts a due usage fetch. */
	refreshUsageInBackground(): void {
		this.line.refresh();
		this.line.facts();
	}

	getTopBorder(width: number): { content: string } {
		return { content: lineText(this.line, width) };
	}

	updateSettings(settings: Partial<StatusLineSettings>): void {
		this.line.previewSettings(settings);
	}

	dispose(): void {
		this.line.dispose();
	}
}

function makeSession(
	fetchUsageReports: (signal?: AbortSignal) => Promise<unknown>,
	getSessionId: () => string = () => "conversation-1",
): AgentSession {
	const model = {
		id: "model",
		provider: "anthropic",
		contextWindow: 200_000,
		input: ["text"],
	};
	return statusSession({
		fetchUsageReports,
		state: { messages: [], model },
		model,
		sessionManager: { getSessionName: () => "test", getSessionId },
	}) as unknown as AgentSession;
}

function usageReport(percent: number): unknown[] {
	return [
		{
			provider: "anthropic",
			fetchedAt: Date.now(),
			limits: [
				{
					id: "anthropic:5h",
					label: "Claude 5 Hour",
					scope: { provider: "anthropic", windowId: "5h" },
					window: { id: "5h", label: "5h", resetsAt: Date.now() + 60_000 },
					amount: { unit: "percent", usedFraction: percent / 100 },
				},
			],
		},
	];
}

async function refreshUsage(component: StatusLineComponent, advanceMs = 0): Promise<void> {
	if (advanceMs > 0) vi.advanceTimersByTime(advanceMs);
	component.refreshUsageInBackground();
	vi.advanceTimersByTime(FETCH_DELAY_MS);
	await flushMicrotasks();
}

function plain(text: string): string {
	return stripVTControlCharacters(text);
}

describe("status line usage refresh", () => {
	beforeEach(async () => {
		resetSettingsForTest();
		await Settings.init({ inMemory: true });
		vi.useFakeTimers();
	});

	afterEach(() => {
		disposeStatusLines();
		vi.useRealTimers();
		resetSettingsForTest();
	});

	it("does not invoke usage fetching synchronously on the render path", async () => {
		let calls = 0;
		const component = new StatusLineComponent(
			makeSession(async () => {
				calls++;
				return [];
			}),
		);

		component.refreshUsageInBackground();
		expect(calls).toBe(0);

		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();

		expect(calls).toBe(1);
	});

	it("does not queue a usage refresh from the final render after disposal", async () => {
		let calls = 0;
		const component = new StatusLineComponent(
			makeSession(async () => {
				calls++;
				return [];
			}),
		);
		component.dispose();
		component.getTopBorder(120);
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();
		expect(calls).toBe(0);
	});

	it("passes a startup timeout signal to the background usage fetch", async () => {
		let signal: AbortSignal | undefined;
		const component = new StatusLineComponent(
			makeSession(async nextSignal => {
				signal = nextSignal;
				return [];
			}),
		);

		component.refreshUsageInBackground();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();

		expect(signal).toBeInstanceOf(AbortSignal);
	});

	it("backs off after the startup timeout when usage fetching hangs", async () => {
		let calls = 0;
		const component = new StatusLineComponent(
			makeSession(() => {
				calls++;
				return Promise.withResolvers<unknown>().promise;
			}),
		);

		component.refreshUsageInBackground();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();
		expect(calls).toBe(1);

		component.refreshUsageInBackground();
		expect(calls).toBe(1);

		vi.advanceTimersByTime(2_000);
		await flushMicrotasks();

		component.refreshUsageInBackground();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();

		expect(calls).toBe(1);
	});

	it("applies late usage reports that resolve after the startup timeout", async () => {
		const late = Promise.withResolvers<unknown>();
		const component = new StatusLineComponent(makeSession(() => late.promise));
		component.updateSettings({
			preset: "custom",
			leftSegments: ["usage"],
			rightSegments: [],
			separator: "powerline-thin",
		});

		component.refreshUsageInBackground();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();
		vi.advanceTimersByTime(2_000);
		await flushMicrotasks();

		expect(plain(component.getTopBorder(80).content)).not.toContain("5h");

		late.resolve(usageReport(42));
		await flushMicrotasks();

		expect(plain(component.getTopBorder(80).content)).toContain("5h 42%");
	});

	it("re-fetches usage immediately when the session rotates to another org under the same email", async () => {
		let calls = 0;
		let orgId = "org-team";
		const base = makeSession(async () => {
			calls++;
			return usageReport(10);
		}) as unknown as Record<string, unknown>;
		// Same provider + email + account throughout — only the org rotates.
		base.state = {
			messages: [],
			model: {
				id: "model",
				contextWindow: 200_000,
				provider: "anthropic",
				input: ["text"],
			},
		};
		base.modelRegistry = {
			isUsingSubscription: () => false,
			authStorage: {
				oauth: {
					identity: () => ({
						email: "shared@example.com",
						accountId: "account-shared",
						orgId,
					}),
				},
			},
		};
		const component = new StatusLineComponent(base as unknown as AgentSession);

		component.refreshUsageInBackground();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();
		expect(calls).toBe(1);

		// Same org within the cache TTL: served from cache, no refetch.
		component.refreshUsageInBackground();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();
		expect(calls).toBe(1);

		// Org rotation under the same email/account must invalidate the cache.
		orgId = "org-max";
		component.refreshUsageInBackground();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();
		expect(calls).toBe(2);
	});

	it("discards a timed-out report after a newer refresh applies", async () => {
		const stale = Promise.withResolvers<unknown>();
		let calls = 0;
		const component = new StatusLineComponent(
			makeSession(async () => {
				calls++;
				return calls === 1 ? stale.promise : usageReport(17);
			}),
		);
		component.updateSettings({ preset: "custom", leftSegments: ["usage"], rightSegments: [], separator: "powerline-thin" });

		component.refreshUsageInBackground();
		vi.advanceTimersByTime(FETCH_DELAY_MS);
		await flushMicrotasks();
		vi.advanceTimersByTime(2_000);
		await flushMicrotasks();
		await refreshUsage(component, 5 * 60_000);
		expect(calls).toBe(2);

		stale.resolve(usageReport(42));
		await flushMicrotasks();
		expect(plain(component.getTopBorder(80).content)).toContain("5h 17%");
		component.dispose();
	});
});
