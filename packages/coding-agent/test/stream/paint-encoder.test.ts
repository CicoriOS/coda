import { describe, expect, it } from "bun:test";
import { StreamPaintEncoder } from "@oh-my-pi/pi-coding-agent/stream/paint-encoder";
import { StreamRedactor } from "@oh-my-pi/pi-coding-agent/stream/redactor";

const SIZE = { columns: 40, rows: 2 };

function paint(viewport: string[], history: string[] = []) {
	return { history, viewport, reset: false, alt: false, cursor: null, columns: SIZE.columns, rows: SIZE.rows };
}

describe("recording frames", () => {
	it("redacts saved history, snapshots and incremental patches", () => {
		const encoder = new StreamPaintEncoder(SIZE, new StreamRedactor([/alpha/g], []));
		encoder.push(paint(["prompt", "alpha beta"], ["old alpha line"]));
		expect(encoder.drain()).toEqual([
			{ t: "history", rows: ["old •••••• line"] },
			{ t: "viewport", rows: ["prompt", "•••••• beta"] },
		]);
		encoder.push(paint(["prompt", "new alpha"]));
		expect(encoder.drain()).toEqual([{ t: "patch", ops: [[1, "new ••••••"]], rows: 2 }]);
	});
});
