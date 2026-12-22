import { type } from "@oh-my-pi/omptype";

export const STREAM_HISTORY_LIMIT = 2000;
export type StreamRow = string;

export type StreamScreenFrame =
	| { t: "resize"; cols: number; rows: number }
	| { t: "history"; rows: StreamRow[] }
	| { t: "viewport"; rows: StreamRow[] }
	| { t: "patch"; ops: [index: number, row: StreamRow][]; rows: number }
	| { t: "reset" };

/** Materialized screen of one session: bounded scrollback plus the live viewport. */
export interface StreamScreen {
	cols: number;
	rows: number;
	history: StreamRow[];
	viewport: StreamRow[];
}

export function applyScreenFrame(screen: StreamScreen, frame: StreamScreenFrame): void {
	switch (frame.t) {
		case "resize":
			screen.cols = frame.cols;
			screen.rows = frame.rows;
			fitViewport(screen.viewport, frame.rows);
			break;
		case "history": {
			const overflow = screen.history.length + frame.rows.length - STREAM_HISTORY_LIMIT;
			if (overflow >= screen.history.length) {
				screen.history = frame.rows.slice(-STREAM_HISTORY_LIMIT);
			} else {
				if (overflow > 0) screen.history.splice(0, overflow);
				screen.history.push(...frame.rows);
			}
			break;
		}
		case "viewport":
			screen.viewport = frame.rows.slice();
			break;
		case "patch":
			screen.rows = frame.rows;
			fitViewport(screen.viewport, frame.rows);
			for (const [index, row] of frame.ops) {
				if (index >= 0 && index < frame.rows) screen.viewport[index] = row;
			}
			break;
		case "reset":
			screen.history = [];
			screen.viewport = [];
			break;
	}
}

function fitViewport(viewport: StreamRow[], rows: number): void {
	if (viewport.length > rows) viewport.length = rows;
	while (viewport.length < rows) viewport.push("");
}

/** Non-negative integer terminal dimension. */
const Dimension = type("number.integer >= 0");

const SessionFrame = type({ t: "'resize'", cols: Dimension, rows: Dimension })
	.or({ t: "'history' | 'viewport'", rows: "string[]" })
	.or({ t: "'patch'", rows: Dimension, ops: type(["number.integer", "string"]).array() })
	.or({ t: "'reset'" });

export function isSessionFrame(value: unknown): value is StreamScreenFrame {
	return SessionFrame.allows(value);
}

/** Non-negative integer terminal dimension. */
export function isDimension(value: unknown): value is number {
	return Dimension.allows(value);
}
