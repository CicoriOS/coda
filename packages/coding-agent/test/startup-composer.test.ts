import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as path from "node:path";
import { parseArgs } from "@oh-my-pi/pi-coding-agent/cli/args";
import { KeybindingsManager } from "@oh-my-pi/pi-coding-agent/config/keybindings/keybindings";
import { ModelRegistry } from "@oh-my-pi/pi-coding-agent/config/model-registry";
import { resetSettingsForTest, Settings } from "@oh-my-pi/pi-coding-agent/config/settings";
import * as pluginHelpers from "@oh-my-pi/pi-coding-agent/discovery/helpers";
import { clearOmpExtensionCliRoots } from "@oh-my-pi/pi-coding-agent/discovery/omp-extension-roots";
import { runRootCommand } from "@oh-my-pi/pi-coding-agent/main";
import { InteractiveMode } from "@oh-my-pi/pi-coding-agent/modes/interactive-mode";
import {
	applyStartupComposerPreferences,
	beginStartupComposer,
	type ComposerLease,
	stopPendingStartupComposer,
	takeStartupComposerLease,
} from "@oh-my-pi/pi-coding-agent/modes/startup-composer";
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AuthStorage } from "@oh-my-pi/pi-coding-agent/session/auth-storage";
import { memoryTerminal } from "@oh-my-pi/pi-tui/testing/memory-terminal";
import { getProjectDir, isInteractiveHost, setInteractiveHost, setProjectDir } from "@oh-my-pi/pi-utils";
import type { StartupPreferences } from "../src/modes/interactive/startup-cache";
import type { StatusPrediction } from "../src/modes/interactive/status-prediction";
import { initTheme } from "../src/ui/theme/service";
import { createModeTerminal, type ModeTerminal } from "./helpers/mode-terminal";
import { createTestSession } from "./utilities";

import {
	cfgAutocompleteMaxVisible,
	cfgComposerShape,
	cfgComposerTokenRate,
	cfgMarketplaceAutoUpdate,
	cfgStartupChangelogMode,
	cfgStartupCheckUpdate,
	cfgStartupQuiet,
	cfgStartupSetupWizard,
	cfgStartupShowSplash,
	cfgTuiResizeScrollback,
	cfgTuiVimMode,
} from "@oh-my-pi/pi-coding-agent/modes/settings";

let savedInteractiveHost: boolean;
beforeEach(() => {
	savedInteractiveHost = isInteractiveHost();
});

// `runRootCommand` registers the CLI's extension roots (`--no-extensions` → explicit-only) process-wide.
afterEach(() => {
	clearOmpExtensionCliRoots();
	setInteractiveHost(savedInteractiveHost);
});

describe("startup prepaint frame", () => {
	let settings: Settings;
	let config: StartupPreferences;
	let term: ModeTerminal;
	let exit: ReturnType<typeof vi.fn>;

	beforeEach(async () => {
		resetSettingsForTest();
		initTheme();
		settings = await Settings.init({ inMemory: true });
		config = {
			quiet: cfgStartupQuiet.get(settings),
			composerShape: cfgComposerShape.get(settings),
			resizeScrollback: cfgTuiResizeScrollback.get(settings),
			autocompleteMaxVisible: cfgAutocompleteMaxVisible.get(settings),
			vim: cfgTuiVimMode.get(settings),
		};
	});

	afterEach(async () => {
		stopPendingStartupComposer();
		vi.restoreAllMocks();
		term?.dispose();
		resetSettingsForTest();
	});

	/** Start the prepaint frame on an in-memory terminal (`columns`×`rows`) and take its lease. */
	async function prepaint(
		options: {
			columns?: number;
			rows?: number;
			version?: string;
			preferences?: Partial<StartupPreferences>;
			status?: StatusPrediction;
			/** Answer the TSP hello: the frame renders natively, as under Tern. */
			tern?: boolean;
		} = {},
	): Promise<ComposerLease> {
		term = createModeTerminal({ columns: options.columns ?? 100, rows: options.rows ?? 32 });
		exit = vi.fn();
		beginStartupComposer({
			driver: options.tern ? { ...term.memory.options, env: { PI_TUI_NATIVE: "1" } } : term.memory.options,
			version: options.version ?? "test",
			cache: false,
			exit,
			preferences: { ...config, ...options.preferences },
			...(options.status ? { status: options.status } : {}),
		});
		const lease = takeStartupComposerLease();
		if (!lease) throw new Error("no prepaint lease");
		if (options.tern) term.feed('\x1b_tsp;r;{"r":"hello","v":1,"term":"tern","kinds":[]}\x1b\\');
		await lease.ready;
		await term.settle();
		return lease;
	}

	/** The interactive mode adopting `lease`'s started frame. */
	function adopt(lease: ComposerLease, session: ConstructorParameters<typeof InteractiveMode>[0], version = "test") {
		const mode = new InteractiveMode(session, version, undefined, undefined, undefined, undefined, lease.frame);
		lease.adopt();
		return mode;
	}

	const screen = (): string => term.screen().join("\n");

	it("keeps one live composer and terminal across handoff, holding Enter until the mode takes over", async () => {
		const lease = await prepaint();
		const host = lease.frame.shell.host;
		expect(host).toBeDefined();
		term.type("alpha");
		term.press("enter");
		await term.waitFor(() => lease.frame.composer.text() === "alpha");
		await term.settle();
		// Nothing submits before the interactive mode wires the pipeline.
		expect(lease.frame.composer.text()).toBe("alpha");

		const testSession = await createTestSession({ inMemory: true });
		const mode = adopt(lease, testSession.session);
		try {
			term.type(" beta");
			await term.waitFor(() => mode.composer.text() === "alpha beta");
			expect(mode.composer).toBe(lease.frame.composer);
			expect(mode.shell.host).toBe(host);
		} finally {
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it("adopts the live draft with final theme, keybindings, and submit behavior", async () => {
		const lease = await prepaint();
		term.type("alpha ");
		term.paste("one\ntwo");
		term.type(" omega");
		term.press("left");
		await term.waitFor(() => lease.frame.composer.text().endsWith(" omega"));
		await term.settle();

		const expectedDraft = lease.frame.composer.expandedText();
		const expectedCursor = lease.frame.composer.cursor();
		const testSession = await createTestSession({
			inMemory: true,
			settingsOverrides: { symbolPreset: "ascii" },
		});
		let mode: InteractiveMode | undefined;

		try {
			initTheme({ symbolPreset: "ascii" });
			cfgComposerShape.set(settings, "box");
			vi.spyOn(KeybindingsManager, "create").mockReturnValue(KeybindingsManager.inMemory({ "app.clear": "ctrl+x" }));
			mode = adopt(lease, testSession.session);
			const host = mode.shell.host;
			expect(mode.composer).toBe(lease.frame.composer);
			await mode.init({ suppressWelcomeIntro: true });

			expect(mode.shell.host).toBe(host);
			expect(mode.composer.expandedText()).toBe(expectedDraft);
			expect(mode.composer.cursor()).toBe(expectedCursor);
			// The box shape in the ascii preset.
			await term.waitFor(rows => rows.some(row => row.trimStart().startsWith("+")));
			expect(screen()).not.toContain("╭");

			term.press("ctrl+c");
			await term.settle();
			expect(mode.composer.expandedText()).toBe(expectedDraft);
			term.press("ctrl+x");
			await term.waitFor(() => mode!.composer.text() === "");
			term.type("ready");
			await term.waitFor(() => mode!.composer.text() === "ready");

			const submitted = mode.getUserInput();
			term.press("enter");
			expect(await submitted).toEqual(expect.objectContaining({ text: "ready" }));
			expect(mode.composer.text()).toBe("");
		} finally {
			mode?.stop();
			await mode?.shell.stop();
			await testSession.cleanup();
			initTheme();
		}
	});

	it("keeps submit gated during initialization, then dispatches with steer", async () => {
		const lease = await prepaint();
		const testSession = await createTestSession({ inMemory: true });
		const mode = adopt(lease, testSession.session);
		const enteredInit = Promise.withResolvers<void>();
		const releaseInit = Promise.withResolvers<void>();
		vi.spyOn(mode, "refreshSlashCommandState").mockImplementation(async () => {
			enteredInit.resolve();
			await releaseInit.promise;
		});
		const prompt = vi.spyOn(testSession.session, "prompt").mockResolvedValue(true);

		try {
			const initializing = mode.init({ suppressWelcomeIntro: true });
			await enteredInit.promise;
			term.type("alpha");
			term.press("enter");
			await term.waitFor(() => mode.composer.text() === "alpha");
			await term.settle();

			expect(prompt).not.toHaveBeenCalled();
			expect(mode.composer.text()).toBe("alpha");

			releaseInit.resolve();
			await initializing;
			// Init wired the submit pipeline and lifted the gate: an Enter before
			// the input loop's first getUserInput dispatches directly with steer
			// instead of being silently dropped.
			term.press("enter");
			await term.waitFor(() => prompt.mock.calls.length > 0);
			expect(prompt).toHaveBeenCalledWith("alpha", expect.objectContaining({ streamingBehavior: "steer" }));
			expect(mode.composer.text()).toBe("");
		} finally {
			releaseInit.resolve();
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it("turns kitty enhanced paste on when the interactive mode adopts an already started frame", async () => {
		// The prepaint starts the terminal before InteractiveMode wires the input
		// controller, so enhanced paste (ESC[?5522h) cannot wait for a start event.
		const lease = await prepaint();
		const testSession = await createTestSession({ inMemory: true });
		const mode = adopt(lease, testSession.session);
		const written = () => term.memory.output.join("");

		try {
			expect(written()).not.toContain("\x1b[?5522h");
			await mode.init({ suppressWelcomeIntro: true });
			expect(written().split("\x1b[?5522h")).toHaveLength(2);
		} finally {
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it("accepts input while the initial CLI prompt's first turn is still running", async () => {
		const lease = await prepaint();
		const testSession = await createTestSession({ inMemory: true });
		const mode = adopt(lease, testSession.session);
		const turn = Promise.withResolvers<boolean>();
		const prompt = vi.spyOn(testSession.session, "prompt").mockResolvedValue(true);

		try {
			await mode.init({ suppressWelcomeIntro: true });

			// The `omp "prompt"` launch shape: the CLI message is dispatched after
			// init and its first turn is still in flight when the user types. The
			// input loop has not reached getUserInput yet.
			prompt.mockReturnValueOnce(turn.promise);
			const initialTurn = testSession.session.prompt("count to 25", { streamingBehavior: "steer" });

			term.type("also add tests");
			term.press("enter");
			await term.waitFor(() => prompt.mock.calls.length >= 2);
			expect(prompt).toHaveBeenCalledWith("also add tests", expect.objectContaining({ streamingBehavior: "steer" }));
			expect(mode.composer.text()).toBe("");

			turn.resolve(true);
			await initialTurn;
		} finally {
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it("stops an unadopted prepaint frame on dispose, and leaves an adopted one running", async () => {
		const abandoned = await prepaint();
		abandoned.dispose();
		abandoned.dispose();
		await term.waitFor(() => abandoned.frame.shell.host === undefined);
		term.dispose();

		const adopted = await prepaint();
		adopted.adopt();
		adopted.dispose();
		await term.settle();
		expect(adopted.frame.shell.host).toBeDefined();
		await adopted.frame.shell.stop();
	});

	it("bounds a tall startup draft after adoption in a short terminal", async () => {
		const lease = await prepaint({ columns: 80, rows: 8 });
		lease.frame.composer.setText(Array.from({ length: 18 }, (_, index) => `line-${index}`).join("\n"));
		await term.waitFor(() => lease.frame.composer.text().includes("line-17"));
		const draft = lease.frame.composer.expandedText();
		const testSession = await createTestSession({ inMemory: true });
		const mode = adopt(lease, testSession.session);

		try {
			await mode.init({ suppressWelcomeIntro: true });
			await term.settle();
			expect(mode.composer.expandedText()).toBe(draft);
			expect(draft.split("\n")).toHaveLength(18);
			const visible = term.screen().filter(row => row.includes("line-"));
			expect(visible.length).toBeGreaterThan(0);
			expect(visible.length).toBeLessThanOrEqual(4);
			expect(screen()).not.toContain("Starting OMP");
		} finally {
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it("clears a startup draft on Ctrl+C, then exits on the next before the mode takes over", async () => {
		const lease = await prepaint();
		term.type("draft");
		await term.waitFor(() => lease.frame.composer.text() === "draft");
		term.press("ctrl+c");
		await term.waitFor(() => lease.frame.composer.text() === "");
		term.feed("\x1b[99;5:3u"); // Kitty key-up is not a second Ctrl+C.
		await term.settle();
		expect(exit).not.toHaveBeenCalled();
		term.press("ctrl+c");
		await term.waitFor(() => exit.mock.calls.length > 0);
		expect(exit).toHaveBeenCalledWith(130);
	});

	it("forward-deletes a startup draft before interactive keybindings load, exiting once it is empty", async () => {
		const lease = await prepaint();
		term.type("draft");
		term.press("left"); // so Ctrl+D has a character ahead of the cursor
		term.press("ctrl+d");
		await term.waitFor(() => lease.frame.composer.text() === "draf");
		expect(exit).not.toHaveBeenCalled();

		for (let i = 0; i < 4; i++) term.press("backspace");
		await term.waitFor(() => lease.frame.composer.text() === "");
		term.press("ctrl+d");
		await term.waitFor(() => exit.mock.calls.length > 0);
		expect(exit).toHaveBeenCalledWith(0);
	});

	it("keeps the emergency exit live after adoption until interactive handlers replace it", async () => {
		const lease = await prepaint();
		const testSession = await createTestSession({ inMemory: true });
		const mode = adopt(lease, testSession.session);
		try {
			// InputController.setupKeyHandlers() has not run yet; a stalled startup must
			// still honor Ctrl+D so a raw-mode user can abort.
			term.press("ctrl+d");
			await term.waitFor(() => exit.mock.calls.length > 0);
			expect(exit).toHaveBeenCalledWith(0);
		} finally {
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it("renders the complete interactive welcome scene on the first frame, keeping the composer row as it updates", async () => {
		const lease = await prepaint({ columns: 80, rows: 32, version: "9.9.9", preferences: { quiet: false } });
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.9")));
		expect(screen()).not.toContain("Starting OMP");
		const composerRow = term.screen().findLastIndex(row => row.trim() !== "");
		lease.frame.welcome.version.set("10.0.0-authoritative");
		await term.waitFor(rows => rows.some(row => row.includes("v10.0.0-authoritative")));
		expect(term.screen().findLastIndex(row => row.trim() !== "")).toBe(composerRow);
		await lease.frame.shell.stop();
	});

	it("adopted welcome survives handoff with authoritative data", async () => {
		// The prepaint's speculative version; InteractiveMode's is authoritative.
		const lease = await prepaint({ columns: 80, rows: 32, version: "9.9.8", preferences: { quiet: false } });
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.8")));
		const prepaintComposerRow = term.screen().findLastIndex(row => row.trim() !== "");

		term.type("draft message");
		await term.waitFor(() => lease.frame.composer.text() === "draft message");
		const testSession = await createTestSession({ inMemory: true });
		const mode = adopt(lease, testSession.session, "9.9.9");

		try {
			term.type(" between");
			await term.waitFor(() => mode.composer.text() === "draft message between");
			await mode.init({ suppressWelcomeIntro: true });
			await term.waitFor(rows => rows.some(row => row.includes("v9.9.9")));
			await term.settle();

			expect(mode.composer.expandedText()).toBe("draft message between");
			const output = screen();
			expect(output).not.toContain("v9.9.8");
			expect((output.match(/v9\.9\.9/g) || []).length).toBe(1);
			expect(term.screen().findLastIndex(row => row.trim() !== "")).toBe(prepaintComposerRow);
		} finally {
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it("draws the predicted status bar before the session exists, then the live one", async () => {
		const lease = await prepaint({
			columns: 100,
			status: {
				settings: { preset: "default" },
				facts: {
					model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
					thinkingLevel: "high",
					usingSubscription: false,
					autoCompact: true,
					fastMode: false,
					context: { tokens: 6_000, window: 200_000, percent: 3 },
				},
			},
		});
		await term.waitFor(rows => rows.some(row => row.includes("Prophet 9")));

		const testSession = await createTestSession({ inMemory: true });
		const mode = adopt(lease, testSession.session);
		try {
			await mode.init({ suppressWelcomeIntro: true });
			await term.waitFor(rows => !rows.some(row => row.includes("Prophet 9")));
		} finally {
			mode.stop();
			await mode.shell.stop();
			await testSession.cleanup();
		}
	});

	it("hands a natively drawn predicted bar to the live one with the rate readout on", async () => {
		// Tern mirrors the bar's slots the moment they change: the rate readout reads the viewed
		// session while the mode is still being built.
		cfgComposerTokenRate.set(settings, true);
		const lease = await prepaint({
			tern: true,
			status: {
				settings: { preset: "default" },
				facts: {
					model: { id: "prophet-9", name: "Prophet 9", thinking: true, contextWindow: 200_000 },
					usingSubscription: false,
					autoCompact: true,
					fastMode: false,
					context: { tokens: 6_000, window: 200_000, percent: 3 },
				},
			},
		});
		const testSession = await createTestSession({ inMemory: true });
		try {
			expect(lease.frame.shell.native()).toBe(true);
			const mode = adopt(lease, testSession.session);
			mode.stop();
		} finally {
			await lease.frame.shell.stop();
			await testSession.cleanup();
		}
	});

	it("preferences feed applies quiet mode", async () => {
		// Settings resolve while the prepaint is still the startup owner (before any lease is taken).
		term = createModeTerminal({ columns: 80, rows: 32 });
		beginStartupComposer({
			driver: term.memory.options,
			version: "9.9.9",
			cache: false,
			preferences: { ...config, quiet: false },
		});
		await term.waitFor(rows => rows.some(row => row.includes("v9.9.9")));

		applyStartupComposerPreferences({ ...config, quiet: true, composerShape: "box", theme: {} });
		await term.waitFor(rows => !rows.some(row => row.includes("v9.9.9")));

		term.type("still editable");
		await term.waitFor(rows => rows.some(row => row.includes("still editable")));
	});
});
