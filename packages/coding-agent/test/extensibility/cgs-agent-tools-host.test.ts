import { afterEach, describe, expect, it } from "bun:test";
import { createMockModel } from "@oh-my-pi/pi-ai/providers/mock";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createCgsAgentToolsHost } from "@oh-my-pi/pi-coding-agent/extensibility/cgs-agent-tools-host";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
import { cfgTaskAgentModelOverrides } from "@oh-my-pi/pi-coding-agent/task/settings";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";

const target = createMockModel({ id: "target" });
const other = createMockModel({ id: "other" });
const registry = {
	getAvailable: (kind?: string) => (kind === "chat" ? [target, other] : [target, other]),
	getAll: () => [target, other],
};

function role(name: string, model?: string[], source: AgentDefinition["source"] = "user"): AgentDefinition {
	return {
		name,
		description: `${name} role`,
		systemPrompt: `${name} instructions`,
		source,
		...(model ? { model } : {}),
	};
}

function host(settings: Settings, agents: AgentDefinition[], instanceKey: string | null = "live:main") {
	return createCgsAgentToolsHost({
		getSession: () =>
			instanceKey === null
				? undefined
				: { instanceKey, effectiveExtensionRoots: { explicit: [], configured: [], mode: "merge", configuredLevel: "user" } },
		getCwd: () => "/tmp/project",
		settings,
		modelRegistry: registry,
		getModel: () => target,
		loadAgents: async () => agents,
	});
}

function child(id: string, parentId: string, options: Partial<Parameters<AgentRegistry["register"]>[0]> = {}) {
	return AgentRegistry.global().register({
		id,
		displayName: id,
		kind: "sub",
		parentId,
		session: null,
		status: "parked",
		...options,
	});
}

afterEach(() => {
	AgentRegistry.resetGlobalForTests();
});

describe("CGS Claude agent tools host", () => {
	it("reports configured source, frontmatter selectors, and effective selectors without guessing a record layer", async () => {
		const agents = [role("reviewer", ["mock/other"], "project"), role("plain"), role("frontmatter", ["mock/other"])];
		const settings = Settings.isolated({ "task.agentModelOverrides": { reviewer: "mock/target" } });
		const api = host(settings, agents);

		const roles = await api.listRoles();
		const reviewer = roles.find(entry => entry.name === "reviewer");
		expect(reviewer).toMatchObject({
			configuredSelector: "mock/target",
			configuredSource: "task.agentModelOverrides",
			agentSelectors: ["mock/other"],
			effectiveSelectors: ["mock/target"],
			source: "project",
		});
		expect(roles.find(entry => entry.name === "plain")).toMatchObject({
			configuredSelector: null,
			configuredSource: "inherited",
			effectiveSelectors: ["mock/target"],
		});
		expect(roles.find(entry => entry.name === "frontmatter")).toMatchObject({
			configuredSelector: "mock/other",
			configuredSource: "agent-frontmatter",
			effectiveSelectors: ["mock/other"],
		});
	});

	it("writes a session-only role model without changing the persisted default, and default writes keep other session picks", async () => {
		const agents = [role("reviewer"), role("plain")];
		const settings = Settings.isolated({ "task.agentModelOverrides": { reviewer: "mock/target" } });
		const api = host(settings, agents);

		await api.setRoleModel({ agent: "plain", selector: "mock/other", scope: "session" });
		expect(cfgTaskAgentModelOverrides.get(settings).plain).toBe("mock/other");
		expect(cfgTaskAgentModelOverrides.get(settings).reviewer).toBe("mock/target");

		await api.setRoleModel({ agent: "reviewer", selector: "mock/target", scope: "default" });
		expect(cfgTaskAgentModelOverrides.get(settings).reviewer).toBe("mock/target");
		expect(cfgTaskAgentModelOverrides.get(settings).plain).toBe("mock/other");
		const roles = await api.listRoles();
		expect(roles.find(entry => entry.name === "reviewer")?.configuredSelector).toBe("mock/target");
		expect(roles.find(entry => entry.name === "plain")?.configuredSelector).toBe("mock/other");

		const cleared = await api.setRoleModel({ agent: "plain", selector: null, scope: "session" });
		expect(cleared.selector).toBeNull();
		expect(cfgTaskAgentModelOverrides.get(settings).plain).toBeUndefined();
		expect(cfgTaskAgentModelOverrides.get(settings).reviewer).toBe("mock/target");
	});

	it("rejects nonexact, unavailable, and unknown-role selectors without writing", async () => {
		const settings = Settings.isolated({ "task.agentModelOverrides": { reviewer: "mock/target" } });
		const api = host(settings, [role("reviewer")]);
		const before = cfgTaskAgentModelOverrides.get(settings);

		for (const selector of ["target", "@task", "mock/*", "mock/missing"]) {
			await expect(api.setRoleModel({ agent: "reviewer", selector, scope: "session" })).rejects.toThrow();
		}
		await expect(api.setRoleModel({ agent: "nobody", selector: "mock/target", scope: "session" })).rejects.toThrow(
			/Known roles/,
		);
		expect(cfgTaskAgentModelOverrides.get(settings)).toEqual(before);
	});

	it("checks per-spawn selectors with the existing task approval policy and allowlist", async () => {
		const settings = Settings.isolated({
			"task.perCallModel": "on",
			modelRoles: { review: "mock/target" },
		});
		const api = host(settings, [role("reviewer")]);

		expect(await api.checkSpawnModel("reviewer", "mock/target")).toMatchObject({ approved: true });
		expect(await api.checkSpawnModel("reviewer", "mock/other")).toMatchObject({ approved: false });
		expect(await api.checkSpawnModel("reviewer", "target")).toMatchObject({ approved: false });
		expect((await api.checkSpawnModel("reviewer", "target")).reason).toContain("invalid");

		const narrowed = Settings.isolated({
			"task.perCallModel": "on",
			modelRoles: { review: "mock/target" },
			"task.perCallModelAllow": ["mock/other"],
		});
		const narrowedApi = host(narrowed, [role("reviewer")]);
		expect(await narrowedApi.checkSpawnModel("reviewer", "mock/target")).toMatchObject({ approved: false });
		expect(narrowedApi.perSpawnSelectors()).toMatchObject({ allowlist: ["mock/other"], selectors: [] });

		const off = Settings.isolated({ "task.perCallModel": "off" });
		expect(host(off, [role("reviewer")]).perSpawnSelectors()).toBeNull();
		expect((await host(off, [role("reviewer")]).checkSpawnModel("reviewer", "mock/target")).approved).toBe(false);
	});

	it("lists only this agent's direct subagents and only observed models", () => {
		AgentRegistry.global().register({
			id: "Main",
			displayName: "Main",
			kind: "main",
			session: { instanceKey: "live:main" } as never,
			status: "running",
		});
		child("child-served", "Main", {
			parentSessionKey: "live:main",
			status: "running",
			session: {
				model: other,
				servingModel: { selector: "mock/target", isFallback: false },
			} as never,
		});
		child("child-configured", "Main", {
			parentSessionKey: "live:main",
			status: "running",
			session: { model: other } as never,
		});
		child("child-completed", "Main", {
			parentSessionKey: "live:main",
			status: "parked",
			history: { agent: "reviewer", resolvedModel: "mock/other", resolvedModelIsFallback: true },
		});
		child("wrong-session", "Main", {
			parentSessionKey: "live:other",
			status: "running",
			session: { servingModel: { selector: "mock/other", isFallback: false } } as never,
		});
		child("unrelated", "Other", {
			parentSessionKey: "live:other",
			status: "running",
			session: { servingModel: { selector: "mock/other", isFallback: false } } as never,
		});

		const runs = host(Settings.isolated({}), [role("reviewer")]).listRuns();
		expect(runs.map(run => run.id)).toEqual(["child-completed", "child-configured", "child-served"]);
		expect(runs.find(run => run.id === "child-served")).toMatchObject({
			model: "mock/target",
			modelSource: "live",
			phase: "running",
		});
		expect(runs.find(run => run.id === "child-completed")).toMatchObject({
			model: "mock/other",
			modelSource: "history",
			phase: "completed",
			modelIsFallback: true,
		});
		// A configured session model that never served a request is not an observed model.
		expect(runs.find(run => run.id === "child-configured")).toMatchObject({
			model: null,
			modelSource: "none",
		});
		expect(runs.some(run => run.id === "unrelated")).toBe(false);
		expect(runs.some(run => run.id === "wrong-session")).toBe(false);
		expect(host(Settings.isolated({}), [], null).listRuns()).toEqual([]);
	});
});
