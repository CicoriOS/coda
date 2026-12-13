import { describe, expect, it, vi } from "bun:test";
import {
	isStandbyAllowedCommandText,
	StandbyController,
	standbyAllowsKey,
	standbyEscAction,
} from "../src/modes/controllers/standby-controller";

function controller(onEscAction: (action: "stop" | "rewind") => void = () => {}) {
	const sent: string[] = [];
	let closed = 0;
	const standby = new StandbyController({
		open: send => {
			send('{"type":"ready"}');
			return { receive() {}, close: () => void closed++ };
		},
		onEscAction,
		escWindowMs: 500,
	});
	return { standby, sent, closed: () => closed, attach: () => standby.attach(line => sent.push(line)) };
}

describe("standby Esc and commands", () => {
	it("maps one, two and three presses to takeover, stop and rewind", () => {
		expect([1, 2, 3, 4].map(standbyEscAction)).toEqual(["takeover", "stop", "rewind", "rewind"]);
	});

	it("allows only read-only forms of whitelisted commands; unknown commands take over", () => {
		expect(isStandbyAllowedCommandText("/usage")).toBe(true);
		expect(isStandbyAllowedCommandText("/usage reset")).toBe(false);
		expect(isStandbyAllowedCommandText("/rename x")).toBe(false);
		expect(isStandbyAllowedCommandText("hello")).toBe(false);
		expect(standbyAllowsKey(action => action === "app.tools.expand")).toBe(true);
		expect(standbyAllowsKey(action => action === "app.model.cycleForward")).toBe(false);
	});

	it("a single Esc takes over after the window and tells the remote", () => {
		vi.useFakeTimers();
		try {
			const actions: string[] = [];
			const { standby, sent, closed, attach } = controller(a => actions.push(a));
			attach();
			expect(standby.escape()).toBe(true);
			vi.advanceTimersByTime(499);
			expect(standby.active).toBe(true);
			vi.advanceTimersByTime(1);
			expect(standby.active).toBe(false);
			expect(sent.at(-1)).toBe('{"type":"taken_over"}');
			expect(closed()).toBe(1);
			expect(actions).toEqual([]);
		} finally {
			vi.useRealTimers();
		}
	});

	it("a double Esc takes over and stops; a third press rewinds at once", () => {
		vi.useFakeTimers();
		try {
			const actions: string[] = [];
			const { standby, attach } = controller(a => actions.push(a));
			attach();
			standby.escape();
			standby.escape();
			vi.advanceTimersByTime(500);
			expect(actions).toEqual(["stop"]);
			attach();
			standby.escape();
			standby.escape();
			standby.escape();
			expect(actions).toEqual(["stop", "rewind"]);
			expect(standby.active).toBe(false);
		} finally {
			vi.useRealTimers();
		}
	});

	it("refuses a second remote and ignores frames after takeover", () => {
		const received: unknown[] = [];
		const standby = new StandbyController({
			open: () => ({ receive: frame => received.push(frame), close() {} }),
			onEscAction() {},
		});
		const handle = standby.attach(() => {});
		expect(() => standby.attach(() => {})).toThrow("already controls");
		handle.receive({ n: 1 });
		standby.takeOver();
		handle.receive({ n: 2 });
		expect(received).toEqual([{ n: 1 }]);
	});
});
