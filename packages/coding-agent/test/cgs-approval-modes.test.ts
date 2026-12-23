import { expect, test } from "bun:test";
import { parseArgs } from "../src/cli/args";
import { Settings } from "../src/config/settings";
import { createSubagentSettings } from "../src/task/executor";
import { resolveApproval, resolveApprovalFromContext } from "../src/tools/approval";
import { cfgToolsApprovalMode } from "../src/tools/settings";

test("tools.approvalMode defaults to asking and exposes the four CGS options", () => {
	const settings = Settings.isolated({});
	expect(cfgToolsApprovalMode.get(settings)).toBe("always-ask");
	expect(resolveApprovalFromContext({ settings }).approvalMode).toBe("always-ask");
	const options = cfgToolsApprovalMode.ui?.options;
	if (!options || options === "runtime") throw new Error("Expected static approval choices");
	expect(options.map(option => option.value)).toEqual([
		"safeguard",
		"write",
		"always-ask",
		"yolo",
	]);
});

test("--approval-mode accepts safeguard, write, always-ask, and yolo", () => {
	for (const mode of ["safeguard", "write", "always-ask", "yolo"] as const) {
		const parsed = parseArgs([`--approval-mode=${mode}`]);
		expect(parsed.approvalMode).toBe(mode);
		expect(parsed.invalidFlagValues).toEqual([]);
	}
	const invalid = parseArgs(["--approval-mode=unknown"]);
	expect(invalid.invalidFlagValues).toHaveLength(1);
	expect(invalid.invalidFlagValues[0]).toContain("safeguard, write, always-ask, yolo");
});

test("resolveApproval allows exec and defers critical overrides to cgs-safeguard in safeguard mode", () => {
	const bashTool = {
		name: "bash",
		approval: () => ({ tier: "exec" as const, override: true, reason: "Critical pattern detected" }),
	};
	expect(resolveApproval(bashTool, { command: "rm -rf /tmp/x" }, "safeguard").policy).toBe("allow");
	expect(resolveApproval(bashTool, { command: "rm -rf /tmp/x" }, "write").policy).toBe("prompt");
	expect(resolveApproval(bashTool, { command: "rm -rf /tmp/x" }, "always-ask").policy).toBe("prompt");
	expect(resolveApproval(bashTool, { command: "rm -rf /tmp/x" }, "yolo").policy).toBe("allow");

	// Explicit deny/prompt user policies still apply in safeguard mode.
	expect(resolveApproval(bashTool, { command: "echo ok" }, "safeguard", { bash: "deny" }).policy).toBe("deny");
	expect(resolveApproval(bashTool, { command: "echo ok" }, "safeguard", { bash: "prompt" }).policy).toBe("prompt");
});

test("subagents preserve safeguard approval mode when parent runs in safeguard mode", () => {
	const safeguardParent = Settings.isolated({ "tools.approvalMode": "safeguard" });
	expect(cfgToolsApprovalMode.get(createSubagentSettings(safeguardParent))).toBe("safeguard");

	const yoloParent = Settings.isolated({ "tools.approvalMode": "yolo" });
	expect(cfgToolsApprovalMode.get(createSubagentSettings(yoloParent))).toBe("yolo");

	const writeParent = Settings.isolated({ "tools.approvalMode": "write" });
	expect(cfgToolsApprovalMode.get(createSubagentSettings(writeParent))).toBe("yolo");
});
