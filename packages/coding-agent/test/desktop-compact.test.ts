import { expect, test } from "bun:test";
import { compactDecision, desktopPolicy } from "../src/session/desktop-compact";
import type { SessionEntry } from "../src/session/session-entries";
const policy = { mode: "soft" as const, threshold_percent: 80, tool_use_threshold: 2, idle_seconds: 1800 };
const message = (id: string, role = "assistant") => ({ type: "message", id, timestamp: new Date(0).toISOString(), message: { role, stopReason: "stop" } }) as SessionEntry;
const cut = { type: "compaction" } as SessionEntry;
const branch = [message("a", "toolResult"), message("b", "toolResult")];
test("single threshold, even for short contexts", () => {
	expect(compactDecision(policy, "settled", 7500, 10000, [message("c")], 0)).toBeUndefined();
	expect(compactDecision(policy, "settled", 8000, 10000, [message("c")], 0)?.reason).toBe("context");
	expect(compactDecision(policy, "settled", 8000, 10000, [message("c"), cut], 0)).toBeUndefined();
});
test("parallel batch count resets at successful compaction only", () => {
	expect(compactDecision(policy, "tools", 15999, 100000, branch, 0)).toBeUndefined();
	expect(compactDecision(policy, "tools", 16000, 100000, branch, 0)).toEqual({ anchor: "b", reason: "tools" });
	expect(compactDecision(policy, "tools", 16000, 100000, [...branch, cut, message("c", "toolResult")], 0)).toBeUndefined();
});
test("idle is an open-time check independent of context threshold", () => {
	expect(compactDecision(policy, "idle", 90000, 100000, branch, 1799000)).toBeUndefined();
	expect(compactDecision(policy, "idle", 16000, 100000, branch, 1800000)?.reason).toBe("idle");
});
test("a custom model never inherits a CGS namesake", () => {
	const model = { provider: "cgs-codex", id: "gpt", contextWindow: 1000000 };
	expect(desktopPolicy(model, {})).toBeUndefined();
	expect(desktopPolicy({ ...model, provider: "other" }, { gpt: policy })?.threshold_percent).toBe(40);
});
