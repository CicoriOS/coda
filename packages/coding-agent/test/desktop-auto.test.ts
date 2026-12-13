import { afterEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs";
import * as os from "node:os";
import * as path from "node:path";
import { ThinkingLevel } from "@oh-my-pi/pi-agent-core";
import type { Model, SimpleStreamOptions } from "@oh-my-pi/pi-ai";
import { getBundledModel } from "@oh-my-pi/pi-catalog/models";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import { createCgsAgentToolsHost } from "@oh-my-pi/pi-coding-agent/extensibility/cgs-agent-tools-host";
import { attachRpcMode } from "@oh-my-pi/pi-coding-agent/modes/rpc/rpc-mode";
import { createAgentSession } from "@oh-my-pi/pi-coding-agent/sdk";
import type { AgentSession } from "@oh-my-pi/pi-coding-agent/session/agent-session";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import {
	DESKTOP_AUTO_HOST_SYMBOL,
	type DesktopAutoConfig,
	type DesktopAutoHost,
} from "@oh-my-pi/pi-coding-agent/session/desktop-auto";
import { SessionManager } from "@oh-my-pi/pi-coding-agent/session/session-manager";
import { createSettingsAwareStreamFn } from "@oh-my-pi/pi-coding-agent/session/settings-stream-fn";
import { resetRegisteredArtifactDirsForTests } from "@oh-my-pi/pi-coding-agent/internal-urls/registry-helpers";
import * as discoveryModule from "@oh-my-pi/pi-coding-agent/task/discovery";
import * as executorModule from "@oh-my-pi/pi-coding-agent/task/executor";
import { resolveEffectiveSubagentPolicy, runStructuredSubagent } from "@oh-my-pi/pi-coding-agent/task/structured-subagent";
import type { AgentDefinition } from "@oh-my-pi/pi-coding-agent/task/types";
import type { ToolSession } from "@oh-my-pi/pi-coding-agent/tools";
import { removeSyncWithRetries } from "@oh-my-pi/pi-utils";

const tempDirs: string[] = [];

function makeTempDir(): string {
	const dir = fs.mkdtempSync(path.join(os.tmpdir(), "omp-desktop-auto-"));
	tempDirs.push(dir);
	return dir;
}

function makeChatModel(
	provider: string,
	id: string,
	options: { instant?: boolean; reasoning?: boolean } = {},
): Model {
	const base = getBundledModel("openai", "gpt-4o-mini");
	if (!base) throw new Error("Missing bundled gpt-4o-mini fixture");
	const reasoning = options.reasoning ?? !options.instant;
	return {
		...base,
		id,
		name: id,
		api: "openai-completions",
		provider,
		baseUrl: "http://127.0.0.1:9/v1",
		reasoning,
		thinking: reasoning
			? {
					efforts: ["minimal", "low", "medium", "high"],
					defaultLevel: "medium",
					mode: "effort",
				}
			: undefined,
		cost: { input: 1, output: 2, cacheRead: 0, cacheWrite: 0 },
		contextWindow: 128_000,
		maxTokens: 4096,
		capabilities: options.instant ? { instant: true } : undefined,
	} as Model;
}

function makeConfig(): DesktopAutoConfig {
	return {
		layouts: {
			eco: {
				orchestrator: { model: "cgs-openai/eco-main", thinking: "low" },
				agents: [
					{ name: "task", model: "cgs-openai/eco-task", thinking: "minimal" },
					{ name: "scout", model: "cgs-openai/eco-scout", thinking: "low" },
				],
			},
			daily: {
				orchestrator: { model: "cgs-openai/daily-main", thinking: "medium" },
				agents: [{ name: "task", model: "cgs-openai/daily-task", thinking: "low" }],
			},
			pro: {
				orchestrator: { model: "cgs-openai/pro-main", thinking: "high" },
				agents: [{ name: "task", model: "cgs-openai/pro-task", thinking: "medium" }],
			},
			mad_dog: {
				orchestrator: { model: "cgs-openai/mad-main", thinking: "high" },
				agents: [{ name: "task", model: "cgs-openai/mad-task", thinking: "high" }],
			},
		},
	};
}

async function createTestSession(options: {
	includeInstant?: boolean;
	initialModel?: Model;
	settings?: Settings;
	extraModels?: Model[];
} = {}): Promise<{
	session: AgentSession;
	modelRegistry: ModelRegistry;
	authStorage: AuthStorage;
	models: Record<string, Model>;
}> {
	const dir = makeTempDir();
	const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
	authStorage.keys.setRuntime("cgs-openai", "test-key");
	authStorage.keys.setRuntime("cgs-claude", "test-key");
	const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
	const paid = makeChatModel("cgs-openai", "manual-main");
	const ecoMain = makeChatModel("cgs-openai", "eco-main");
	const ecoTask = makeChatModel("cgs-openai", "eco-task");
	const ecoScout = makeChatModel("cgs-openai", "eco-scout");
	const dailyMain = makeChatModel("cgs-openai", "daily-main");
	const dailyTask = makeChatModel("cgs-openai", "daily-task");
	const proMain = makeChatModel("cgs-openai", "pro-main");
	const proTask = makeChatModel("cgs-openai", "pro-task");
	const madMain = makeChatModel("cgs-openai", "mad-main");
	const madTask = makeChatModel("cgs-openai", "mad-task");
	const userTask = makeChatModel("cgs-claude", "user-task");
	const instant = makeChatModel("cgs-openai", "cgs-instant", { instant: true, reasoning: false });
	const allModels = [
		paid,
		ecoMain,
		ecoTask,
		ecoScout,
		dailyMain,
		dailyTask,
		proMain,
		proTask,
		madMain,
		madTask,
		userTask,
		...(options.includeInstant !== false ? [instant] : []),
		...(options.extraModels ?? []),
	];
	vi.spyOn(modelRegistry, "getAll").mockReturnValue(allModels);
	vi.spyOn(modelRegistry, "getAvailable").mockReturnValue(allModels);
	vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
		allModels.find(m => m.provider === provider && m.id === id),
	);
	vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);

	const settings =
		options.settings ??
		Settings.isolated({
			modelRoles: { default: "cgs-openai/manual-main", smol: "cgs-claude/user-task" },
			"task.agentModelOverrides": { task: "cgs-claude/user-task", reviewer: "cgs-claude/user-task" },
			"retry.modelFallback": true,
			"retry.fallbackChains": { default: ["cgs-claude/user-task"] },
			"task.perCallModel": "on",
			"tools.approvalMode": "yolo",
		});

	const { session } = await createAgentSession({
		cwd: dir,
		agentDir: dir,
		authStorage,
		modelRegistry,
		sessionManager: SessionManager.inMemory(dir),
		settings,
		model: options.initialModel ?? paid,
		disableExtensionDiscovery: true,
		skills: [],
		contextFiles: [],
		hasUI: false,
	});
	return {
		session,
		modelRegistry,
		authStorage,
		models: {
			paid,
			ecoMain,
			ecoTask,
			ecoScout,
			dailyMain,
			dailyTask,
			proMain,
			proTask,
			madMain,
			madTask,
			userTask,
			instant,
		},
	};
}

function attachRpc(session: AgentSession) {
	const frames: Record<string, unknown>[] = [];
	const waiters = new Set<() => void>();
	const rpc = attachRpcMode(
		session,
		line => {
			frames.push(JSON.parse(line) as Record<string, unknown>);
			for (const notify of waiters) notify();
		},
		{
			localUI: {
				select: async () => undefined,
				confirm: async () => false,
				input: async () => undefined,
				notify: () => {},
				setStatus: () => {},
				setWidget: () => {},
				setTitle: () => {},
				setEditorText: () => {},
			} as never,
			setToolUIContext: () => {},
		},
	);
	const waitForFrame = (predicate: (frame: Record<string, unknown>) => boolean): Promise<Record<string, unknown>> => {
		const existing = frames.find(predicate);
		if (existing) return Promise.resolve(existing);
		const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
		const onFrame = () => {
			const match = frames.find(predicate);
			if (!match) return;
			waiters.delete(onFrame);
			resolve(match);
		};
		waiters.add(onFrame);
		return promise;
	};
	const send = async (frame: Record<string, unknown>): Promise<Record<string, unknown>> => {
		const id = typeof frame.id === "string" ? frame.id : undefined;
		if (!id) {
			const priorCount = frames.length;
			const { promise, resolve } = Promise.withResolvers<Record<string, unknown>>();
			const onFrame = () => {
				if (frames.length <= priorCount) return;
				waiters.delete(onFrame);
				resolve(frames[frames.length - 1]!);
			};
			waiters.add(onFrame);
			rpc.receive(frame);
			return promise;
		}
		const responsePromise = waitForFrame(f => f.type === "response" && f.id === id);
		rpc.receive(frame);
		return responsePromise;
	};
	return { rpc, frames, send, waitForFrame };
}

afterEach(() => {
	Reflect.deleteProperty(globalThis, DESKTOP_AUTO_HOST_SYMBOL);
	vi.restoreAllMocks();
	resetRegisteredArtifactDirsForTests();
	for (const dir of tempDirs.splice(0)) {
		removeSyncWithRetries(dir);
	}
});

describe("Desktop Auto RPC and session policy", () => {
	it("reports unavailable when host is missing and succeeds on set_desktop_auto manual without config", async () => {
		const { session, authStorage } = await createTestSession();
		const { rpc, send } = attachRpc(session);
		try {
			const initial = await send({ id: "1", type: "get_desktop_auto" });
			expect(initial).toMatchObject({ success: true, data: { available: false, mode: "manual" } });

			const ecoFail = await send({ id: "2", type: "set_desktop_auto", mode: "eco" });
			expect(ecoFail).toMatchObject({ success: false, error: "desktop_auto_failed", code: "desktop_auto_failed" });

			// Control loss / plugin disable frame with no id and no config must still succeed
			const noIdManual = await send({ type: "set_desktop_auto", mode: "manual" });
			expect(noIdManual).toMatchObject({
				success: true,
				command: "set_desktop_auto",
				data: { available: false, mode: "manual" },
			});
		} finally {
			rpc.close();
			await session.dispose();
			authStorage.close();
		}
	});

	it("switches tiers, classifies via resolve_desktop_auto, enters Instant, and exits managed on set_model", async () => {
		const config = makeConfig();
		const host: DesktopAutoHost = {
			getConfig: () => config,
			classify: vi.fn(async () => ({ ok: true as const, tier: "daily" as const, source: "model" as const })),
		};
		Reflect.set(globalThis, DESKTOP_AUTO_HOST_SYMBOL, host);

		const { session, authStorage, models } = await createTestSession();
		const { rpc, send } = attachRpc(session);
		try {
			expect(await send({ id: "1", type: "get_desktop_auto" })).toMatchObject({
				success: true,
				data: { available: true, mode: "manual" },
			});

			// Entering auto does not call classify
			expect(await send({ id: "2", type: "set_desktop_auto", mode: "auto" })).toMatchObject({
				success: true,
				data: { available: true, mode: "auto" },
			});
			expect(host.classify).not.toHaveBeenCalled();

			// resolve_desktop_auto classifies and applies the returned tier
			expect(await send({ id: "2b", type: "resolve_desktop_auto", text: "implement tests" })).toMatchObject({
				success: true,
				data: { available: true, mode: "daily" },
			});
			expect(host.classify).toHaveBeenCalledTimes(1);
			expect(session.model?.id).toBe("daily-main");
			expect(session.thinkingLevel).toBe(ThinkingLevel.Medium);

			// Entering eco applies orchestrator model & thinking without touching settings
			expect(await send({ id: "3", type: "set_desktop_auto", mode: "eco" })).toMatchObject({
				success: true,
				data: { available: true, mode: "eco" },
			});
			expect(session.model?.id).toBe("eco-main");
			expect(session.thinkingLevel).toBe(ThinkingLevel.Low);
			expect(session.isDesktopAutoManaged()).toBe(true);
			expect(session.settings.getModelRole("default")).toBe("cgs-openai/manual-main");

			// Manual set_model to the EXACT SAME model id as eco's orchestrator still exits managed
			const setSame = await send({
				id: "4",
				type: "set_model",
				provider: models.ecoMain.provider,
				modelId: models.ecoMain.id,
			});
			expect(setSame.success).toBe(true);
			expect(session.isDesktopAutoManaged()).toBe(false);
			expect(await send({ id: "5", type: "get_desktop_auto" })).toMatchObject({
				success: true,
				data: { available: true, mode: "manual" },
			});

			// Switching to Instant updates mode and model
			expect(await send({ id: "6", type: "set_desktop_auto", mode: "instant" })).toMatchObject({
				success: true,
				data: { available: true, mode: "instant" },
			});
			expect(session.model?.id).toBe("cgs-instant");
			expect(session.isDesktopAutoManaged()).toBe(false);

			// Switching to manual clears overlays without switching main model away from Instant
			expect(await send({ id: "7", type: "set_desktop_auto", mode: "manual" })).toMatchObject({
				success: true,
				data: { available: true, mode: "manual" },
			});
			expect(session.model?.id).toBe("cgs-instant");
		} finally {
			rpc.close();
			await session.dispose();
			authStorage.close();
		}
	});

	it("returns instant_unavailable when Instant is missing and rejects mad_dog classifier output", async () => {
		const config = makeConfig();
		let nextTier: string = "mad_dog";
		const host: DesktopAutoHost = {
			getConfig: () => config,
			classify: async () => ({ ok: true, tier: nextTier as never, source: "model" }),
		};
		Reflect.set(globalThis, DESKTOP_AUTO_HOST_SYMBOL, host);

		const { session, authStorage } = await createTestSession({ includeInstant: false });
		const { rpc, send } = attachRpc(session);
		try {
			expect(await send({ id: "1", type: "set_desktop_auto", mode: "instant" })).toMatchObject({
				success: false,
				error: "instant_unavailable",
				code: "instant_unavailable",
			});
			await send({ id: "2", type: "set_desktop_auto", mode: "auto" });
			expect(await send({ id: "3", type: "resolve_desktop_auto", text: "go wild" })).toMatchObject({
				success: false,
				error: "desktop_auto_failed",
				code: "desktop_auto_failed",
			});
			expect(session.model?.id).toBe("manual-main");

			nextTier = "instant";
			expect(await send({ id: "4", type: "resolve_desktop_auto", text: "hi" })).toMatchObject({
				success: false,
				error: "instant_unavailable",
				code: "instant_unavailable",
			});
			expect(session.model?.id).toBe("manual-main");
		} finally {
			rpc.close();
			await session.dispose();
			authStorage.close();
		}
	});

	it("cancels in-flight resolve_desktop_auto immediately on set_desktop_auto manual (no id) and discards late result", async () => {
		const config = makeConfig();
		const started = Promise.withResolvers<AbortSignal | undefined>();
		const gate = Promise.withResolvers<void>();
		const host: DesktopAutoHost = {
			getConfig: () => config,
			classify: async input => {
				started.resolve(input.signal);
				await gate.promise;
				// Even if classifier returns a paid tier late despite abort, omp must ignore it
				return { ok: true, tier: "pro", source: "model" };
			},
		};
		Reflect.set(globalThis, DESKTOP_AUTO_HOST_SYMBOL, host);

		const { session, authStorage } = await createTestSession();
		const { rpc, send, waitForFrame } = attachRpc(session);
		try {
			await send({ id: "1", type: "set_desktop_auto", mode: "auto" });

			// Fire resolve_desktop_auto (does not block serial queue)
			const r1Promise = waitForFrame(f => f.type === "response" && f.id === "r1");
			rpc.receive({ id: "r1", type: "resolve_desktop_auto", text: "refactor everything" });
			const observedSignal = await started.promise;
			expect(observedSignal).toBeDefined();
			expect(observedSignal?.aborted).toBe(false);

			// Send fire-and-forget cancellation without id (mirrors desktop-plugin-adaptor control loss)
			const aborted = Promise.withResolvers<void>();
			observedSignal?.addEventListener("abort", () => aborted.resolve(), { once: true });
			const cancelAck = await send({ type: "set_desktop_auto", mode: "manual" });
			expect(cancelAck).toMatchObject({
				success: true,
				command: "set_desktop_auto",
				data: { available: true, mode: "manual" },
			});
			await aborted.promise;
			expect(observedSignal?.aborted).toBe(true);
			expect(session.getDesktopAuto()).toMatchObject({ available: true, mode: "manual" });
			expect(session.model?.id).toBe("manual-main");

			// Release late classifier resolution
			gate.resolve();
			const r1 = await r1Promise;
			expect(r1).toMatchObject({ success: false, error: "desktop_auto_failed", code: "desktop_auto_failed" });
			// Must NOT switch to pro or override manual
			expect(session.model?.id).toBe("manual-main");
			expect(session.getDesktopAuto()).toMatchObject({ available: true, mode: "manual" });
		} finally {
			rpc.close();
			await session.dispose();
			authStorage.close();
		}
	});

	it("enforces managed subagent models/thinking, blocks per-call overrides and fallbacks, and restores manual on exit", async () => {
		const config = makeConfig();
		Reflect.set(globalThis, DESKTOP_AUTO_HOST_SYMBOL, {
			getConfig: () => config,
			classify: async () => ({ ok: true as const, tier: "eco" as const, source: "model" as const }),
		});

		const taskAgent: AgentDefinition = {
			name: "task",
			description: "Task",
			systemPrompt: "Work",
			source: "bundled",
			model: ["@task"],
			thinkingLevel: ThinkingLevel.High,
		};
		const reviewerAgent: AgentDefinition = {
			name: "reviewer",
			description: "Reviewer",
			systemPrompt: "Review",
			source: "bundled",
			model: ["@slow"],
		};
		vi.spyOn(discoveryModule, "discoverAgents").mockResolvedValue({
			agents: [taskAgent, reviewerAgent],
			projectAgentsDir: null,
		});

		const { session, authStorage, modelRegistry } = await createTestSession();
		try {
			await session.setDesktopAuto("eco");

			const toolSession: ToolSession = {
				cwd: session.sessionManager.getCwd(),
				hasUI: false,
				settings: session.settings,
				modelRegistry,
				authStorage,
				getSessionFile: () => null,
				getSessionSpawns: () => "*",
				getSessionAgents: () => session.getSessionAgents(),
				getActiveModel: () => session.model,
				getDesktopAutoLayout: () => session.getDesktopAutoLayout(),
			} as unknown as ToolSession;

			// Listed role uses template model + thinking, ignoring user task.agentModelOverrides & caller effort
			const taskPolicy = await resolveEffectiveSubagentPolicy({
				session: toolSession,
				invocationKind: "task",
				assignment: "Implement feature",
				agent: "task",
				effort: "high",
			});
			expect(taskPolicy.modelOverride).toEqual(["cgs-openai/eco-task"]);
			expect(taskPolicy.desktopAutoManaged?.hasExplicitThinking).toBe(true);
			expect(taskPolicy.desktopAutoManaged?.thinkingLevel).toBe(ThinkingLevel.Minimal);
			expect(taskPolicy.effort).toBeUndefined();
			expect(taskPolicy.parentActiveModelPattern).toBeUndefined();

			// Unlisted role falls back to template orchestrator, NOT user task.agentModelOverrides or @slow
			const reviewerPolicy = await resolveEffectiveSubagentPolicy({
				session: toolSession,
				invocationKind: "task",
				assignment: "Review feature",
				agent: "reviewer",
			});
			expect(reviewerPolicy.modelOverride).toEqual(["cgs-openai/eco-main"]);
			expect(reviewerPolicy.desktopAutoManaged?.thinkingLevel).toBe(ThinkingLevel.Low);

			// Per-call model override is rejected while managed
			await expect(
				resolveEffectiveSubagentPolicy({
					session: toolSession,
					invocationKind: "task",
					assignment: "Bypass",
					agent: "task",
					perCallModel: "cgs-claude/user-task",
				}),
			).rejects.toThrow("Per-call model overrides are unavailable while a Desktop Auto managed layout is active.");

			// Verify executor receives disableModelFallback, disableServerSideFallback, and managed thinking
			const runSpy = vi.spyOn(executorModule, "runSubprocess").mockResolvedValue({
				index: 0,
				id: "Task1",
				agent: "task",
				agentSource: "bundled",
				task: "Implement feature",
				exitCode: 0,
				output: "ok",
				stderr: "",
				truncated: false,
				durationMs: 1,
				tokens: 0,
				requests: 1,
			});
			await runStructuredSubagent({
				session: toolSession,
				invocationKind: "task",
				assignment: "Implement feature",
				agent: "task",
				effort: "high",
			});
			expect(runSpy).toHaveBeenCalledTimes(1);
			expect(runSpy.mock.calls[0]?.[0].modelOverride).toEqual(["cgs-openai/eco-task"]);
			expect(runSpy.mock.calls[0]?.[0].desktopAutoManaged?.thinkingLevel).toBe(ThinkingLevel.Minimal);

			// Agent tools host blocks edits and per-spawn overrides while managed
			const agentToolsHost = createCgsAgentToolsHost({
				getSession: () => session,
				getCwd: () => session.sessionManager.getCwd(),
				settings: session.settings,
				modelRegistry,
				getModel: () => session.model,
			});
			expect(agentToolsHost.perSpawnSelectors()).toBeNull();
			await expect(agentToolsHost.checkSpawnModel("task", "cgs-claude/user-task")).resolves.toMatchObject({
				approved: false,
			});
			await expect(
				agentToolsHost.setRoleModel({ agent: "task", scope: "session", selector: "cgs-claude/user-task" }),
			).rejects.toThrow("Subagent roles cannot be edited while a Desktop Auto managed layout is active.");

			// Exit to manual restores ordinary task.agentModelOverrides for new subagents
			await session.setDesktopAuto("manual");
			const manualPolicy = await resolveEffectiveSubagentPolicy({
				session: toolSession,
				invocationKind: "task",
				assignment: "After manual exit",
				agent: "task",
			});
			expect(manualPolicy.modelOverride).toEqual(["cgs-claude/user-task"]);
			expect(manualPolicy.desktopAutoManaged).toBeUndefined();
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("disables server-side fallback dynamically while managed and clears overlays without switching main", async () => {
		const config = makeConfig();
		Reflect.set(globalThis, DESKTOP_AUTO_HOST_SYMBOL, {
			getConfig: () => config,
			classify: async () => ({ ok: true as const, tier: "daily" as const, source: "model" as const }),
		});

		const { session, authStorage, models } = await createTestSession();
		try {
			await session.setDesktopAuto("pro");
			expect(session.model?.id).toBe(models.proMain.id);
			expect(session.thinkingLevel).toBe(ThinkingLevel.High);
			expect(session.isDesktopAutoManaged()).toBe(true);
			expect(session.getSessionAgents()).toEqual([]);
			expect(session.resolveModelMention("cgs-claude/user-task")).toBeUndefined();

			let lastMerged: SimpleStreamOptions | undefined;
			const settings = Settings.isolated({
				"retry.modelFallback": true,
				"retry.fallbackChains": { default: ["cgs-claude/user-task"] },
			});
			const streamFn = createSettingsAwareStreamFn(
				settings,
				(_model, _context, opts) => {
					lastMerged = opts;
					return {} as never;
				},
				{ disableServerSideFallback: () => session.isDesktopAutoManaged() },
			);
			streamFn(models.proMain, { systemPrompt: "", messages: [] }, { fallbacks: ["cgs-claude/user-task"] });
			expect(lastMerged?.disableServerSideFallback).toBe(true);
			expect(lastMerged?.fallbacks).toBeUndefined();

			await session.setDesktopAuto("manual");
			// Main model stays pro-main, but managed overlay and fallback restriction are cleared
			expect(session.model?.id).toBe(models.proMain.id);
			expect(session.isDesktopAutoManaged()).toBe(false);
			expect(session.getDesktopAuto()).toEqual({ available: true, mode: "manual" });

			streamFn(models.proMain, { systemPrompt: "", messages: [] }, { fallbacks: ["cgs-claude/user-task"] });
			expect(lastMerged?.disableServerSideFallback).toBeUndefined();
			expect(lastMerged?.fallbacks).toEqual(["cgs-claude/user-task"]);
		} finally {
			await session.dispose();
			authStorage.close();
		}
	});

	it("reports instant mode for an initial Instant session and exits on set_model", async () => {
		const config = makeConfig();
		Reflect.set(globalThis, DESKTOP_AUTO_HOST_SYMBOL, {
			getConfig: () => config,
			classify: async () => ({ ok: true as const, tier: "eco" as const, source: "model" as const }),
		});

		const instant = makeChatModel("cgs-openai", "cgs-instant", { instant: true, reasoning: false });
		const { session, authStorage, models } = await createTestSession({ initialModel: instant });
		const { rpc, send } = attachRpc(session);
		try {
			expect(await send({ id: "1", type: "get_desktop_auto" })).toMatchObject({
				success: true,
				data: { available: true, mode: "instant" },
			});
			expect(await send({ id: "2", type: "set_model", provider: models.paid.provider, modelId: models.paid.id })).toMatchObject({
				success: true,
			});
			expect(await send({ id: "3", type: "get_desktop_auto" })).toMatchObject({
				success: true,
				data: { available: true, mode: "manual" },
			});
		} finally {
			rpc.close();
			await session.dispose();
			authStorage.close();
		}
	});

	it("fails closed in executor without parent fallback when managed subagent model is unavailable", async () => {
		const dir = makeTempDir();
		const authStorage = await AuthStorage.create(path.join(dir, "auth.db"));
		authStorage.keys.setRuntime("cgs-openai", "test-key");
		const modelRegistry = new ModelRegistry(authStorage, path.join(dir, "models.yml"));
		const ecoMain = makeChatModel("cgs-openai", "eco-main");
		vi.spyOn(modelRegistry, "getAll").mockReturnValue([ecoMain]);
		vi.spyOn(modelRegistry, "getAvailable").mockReturnValue([ecoMain]);
		vi.spyOn(modelRegistry, "find").mockImplementation((provider, id) =>
			provider === ecoMain.provider && id === ecoMain.id ? ecoMain : undefined,
		);
		vi.spyOn(modelRegistry, "hasConfiguredAuth").mockReturnValue(true);

		const taskAgent: AgentDefinition = {
			name: "task",
			description: "Task",
			systemPrompt: "Work",
			source: "bundled",
			model: ["@task"],
		};
		const layout = makeConfig().layouts.eco;
		try {
			const result = await executorModule.runSubprocess({
				cwd: dir,
				agent: taskAgent,
				task: "Run task",
				index: 0,
				id: "TaskFail",
				modelOverride: ["cgs-openai/eco-task"],
				parentActiveModelPattern: "cgs-openai/eco-main",
				desktopAutoManaged: {
					layout,
					thinkingLevel: ThinkingLevel.Minimal,
					hasExplicitThinking: true,
				},
				modelRegistry,
				authStorage,
				settings: Settings.isolated({ "tools.approvalMode": "yolo" }),
			});
			expect(result.exitCode).toBe(1);
			expect(result.error).toContain("Desktop Auto managed role");
		} finally {
			authStorage.close();
		}
	});
});
