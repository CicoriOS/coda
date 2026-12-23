import { describe, expect, it } from "bun:test";
import { ThinkingFenceStripper } from "@oh-my-pi/pi-ai/dialect/thinking-fence-strip";

// Regression for #8719: Gemini thought summaries occasionally emit a bare
// ```thinking / ``````thinking opener line as a between-summary delimiter.
// It must never reach the persisted thinking text or the streamed thinking_delta.

const feed = (stripper: ThinkingFenceStripper, chunks: string[]): string =>
	chunks.map(chunk => stripper.push(chunk)).join("") + stripper.flush();

describe("ThinkingFenceStripper", () => {
	it("drops a standalone reasoning-fence opener line (any backtick run ≥3)", () => {
		expect(feed(new ThinkingFenceStripper(), ["a\n```thinking\nb\n"])).toBe("a\nb\n");
		expect(feed(new ThinkingFenceStripper(), ["a\n``````thinking\nb\n"])).toBe("a\nb\n");
		expect(feed(new ThinkingFenceStripper(), ["```reasoning\nx"])).toBe("x");
	});

	it("strips an opener even when the delimiter is split across deltas", () => {
		expect(feed(new ThinkingFenceStripper(), ["intro\n``", "````thin", "king\nrest"])).toBe("intro\nrest");
	});

	it("drops a trailing opener that never gets its newline (flush path)", () => {
		expect(feed(new ThinkingFenceStripper(), ["done\n``````thinking"])).toBe("done\n");
	});

	it("preserves language-tagged code fences and bare closers inside reasoning", () => {
		const body = "look:\n```rs\nlet x = 1;\n```\ndone\n";
		expect(feed(new ThinkingFenceStripper(), [body])).toBe(body);
	});

	it("keeps inline mentions of the idiom (prose on the fence line)", () => {
		const line = "I should emit a ```thinking block here.\n";
		expect(feed(new ThinkingFenceStripper(), [line])).toBe(line);
	});

	it("keeps indented content that only resembles a fence", () => {
		// 4-space indent is a code line, not a fence; must survive verbatim.
		expect(feed(new ThinkingFenceStripper(), ["    ```thinking\n"])).toBe("    ```thinking\n");
	});
});
