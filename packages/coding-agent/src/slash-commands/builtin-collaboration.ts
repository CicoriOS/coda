import { modelGroup, modelLabel } from "../modes/view-model/chrome/format";
import { t } from "@oh-my-pi/pi-utils/coda-i18n";
import * as fs from "node:fs/promises";
import { errorMessage } from "@oh-my-pi/pi-utils";
import { formatKeyHint } from "../ui/keys/hints";
import { shortenPath } from "../utils/render-utils";
import { clearSubmittedText } from "./helpers/draft";
import { settings } from "../config/settings";
import type { InteractiveModeContext } from "../modes/types";
import { extractLastCodeBlock, extractLastCommand, extractLastLink } from "../modes/view-model/overlays/copy-targets";
import { applyBrowserModeChange } from "../tools/browser";
import { openPath } from "../utils/open";
import { copyToClipboard } from "../utils/clipboard";
import { refreshStatusLine } from "./builtin-modes";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import { formatDumpArchiveReport } from "../session/session-dump-format";
import type { SlashCommandSpec } from "./types";

import { cfgBrowserEnabled, cfgBrowserHeadless } from "../tools/browser/settings";

export const BUILTIN_COLLABORATION_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "advisor",
		icon: "advisor",
		get description() { return t("coda.cmd.collaboration.advisor"); },
		acpDescription: "Toggle advisor",
		acpInputHint: "[on|off|status|dump [raw]|configure]",
		subcommands: [
			{ name: "on", get description() { return t("coda.ui.slash.enableTheAdvisor"); } },
			{ name: "off", get description() { return t("coda.ui.slash.disableTheAdvisor"); } },
			{ name: "status", get description() { return t("coda.ui.slash.showAdvisorStatus"); } },
			{ name: "dump", get description() { return t("coda.ui.slash.copyTheAdvisorSTranscriptToClipboard"); }, usage: "[raw]" },
			{ name: "configure", get description() { return t("coda.ui.slash.openTheAdvisorConfigurationEditorTUI"); } },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const stats = runtime.ctx.session.getAdvisorStats();
			if (stats.active && stats.advisors.length > 1) return t("coda.cmd.state.advisors", { count: stats.advisors.length });
			if (stats.active && stats.model) return t("coda.cmd.state.advisor", { provider: modelGroup(stats.model), id: modelLabel(stats.model) });
			if (stats.configured) return t("coda.cmd.state.advisorMissing");
			return t("coda.cmd.state.advisorOff");
		},
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (!verb || verb === "toggle") {
				const active = runtime.session.toggleAdvisorEnabled();
				const configured = runtime.session.isAdvisorEnabled();
				if (active) {
					await runtime.output("Advisor enabled.");
				} else if (configured) {
					await runtime.output("Advisor setting enabled, but no model is assigned to the 'advisor' role.");
				} else {
					await runtime.output("Advisor disabled.");
				}
				return commandConsumed();
			}
			if (verb === "on") {
				const active = runtime.session.setAdvisorEnabled(true);
				await runtime.output(
					active ? "Advisor enabled." : "Advisor setting enabled, but no model is assigned to the 'advisor' role.",
				);
				return commandConsumed();
			}
			if (verb === "off") {
				runtime.session.setAdvisorEnabled(false);
				await runtime.output("Advisor disabled.");
				return commandConsumed();
			}
			if (verb === "status") {
				await runtime.output(runtime.session.formatAdvisorStatus());
				return commandConsumed();
			}
			if (verb === "dump") {
				const isRaw = rest.toLowerCase() === "raw";
				const text = runtime.session.formatAdvisorHistoryAsText({ compact: !isRaw });
				await runtime.output(text ?? "Advisor is not active for this session.");
				return commandConsumed();
			}
			if (verb === "configure") {
				await runtime.output(
					"/advisor configure opens an interactive editor and is only available in the interactive TUI.",
				);
				return commandConsumed();
			}
			return usage("Usage: /advisor [on|off|status|dump [raw]|configure]", runtime);
		},
		handleTui: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (!verb || verb === "toggle") {
				const active = runtime.ctx.session.toggleAdvisorEnabled();
				const configured = runtime.ctx.session.isAdvisorEnabled();
				if (active) {
					runtime.ctx.showStatus(t("coda.ui.slash.advisorEnabled"));
				} else if (configured) {
					runtime.ctx.showStatus(t("coda.ui.slash.advisorSettingEnabledButNoModelIs"));
				} else {
					runtime.ctx.showStatus(t("coda.ui.slash.advisorDisabled"));
				}
				refreshStatusLine(runtime.ctx);
				clearSubmittedText(runtime);
				return;
			}
			if (verb === "on") {
				const active = runtime.ctx.session.setAdvisorEnabled(true);
				runtime.ctx.showStatus(
					active ? "Advisor enabled." : "Advisor setting enabled, but no model is assigned to the 'advisor' role.",
				);
				refreshStatusLine(runtime.ctx);
				clearSubmittedText(runtime);
				return;
			}
			if (verb === "off") {
				runtime.ctx.session.setAdvisorEnabled(false);
				runtime.ctx.showStatus(t("coda.ui.slash.advisorDisabled"));
				refreshStatusLine(runtime.ctx);
				clearSubmittedText(runtime);
				return;
			}
			if (verb === "status") {
				await runtime.ctx.handleAdvisorStatusCommand();
				clearSubmittedText(runtime);
				return;
			}
			if (verb === "dump") {
				const isRaw = rest.toLowerCase() === "raw";
				runtime.ctx.handleAdvisorDumpCommand(isRaw);
				clearSubmittedText(runtime);
				return;
			}
			if (verb === "configure") {
				runtime.ctx.showAdvisorConfigure();
				clearSubmittedText(runtime);
				return;
			}
			runtime.ctx.showStatus(t("coda.ui.slash.usageAdvisorOnOffStatusDumpRaw"));
			clearSubmittedText(runtime);
		},
	},
	{
		name: "trace",
		icon: "stats",
		get description() { return t("coda.cmd.collaboration.trace"); },
		handle: async (_command, runtime) => {
			const sessionFile = runtime.session.sessionFile;
			if (!sessionFile) {
				await runtime.output("No session file yet — send a message first.");
				return commandConsumed();
			}
			try {
				// Lazy: the stats dashboard (server + sqlite) loads on demand only,
				// matching src/cli/stats-cli.ts, to keep CLI startup fast.
				const { formatStatsDashboardUrl, startServer } = await import("@oh-my-pi/omp-stats");
				const { hostname, port } = await startServer();
				const url = `${formatStatsDashboardUrl(hostname, port)}/#/traces?s=${encodeURIComponent(sessionFile)}`;
				await runtime.output(url);
				return commandConsumed();
			} catch (err) {
				return usage(`Failed to open trace: ${errorMessage(err)}`, runtime);
			}
		},
		handleTui: async (_command, runtime) => {
			await runtime.ctx.handleTraceCommand();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "dump",
		icon: "clipboard",
		get description() { return t("coda.cmd.collaboration.dump"); },
		acpDescription: "Return full transcript as plain text, with LLM request JSON path",
		acpInputHint: "[all|anon]",
		subcommands: [
			{
				name: "all",
				get description() { return t("coda.cmd.collaboration.all"); },
			},
			{
				name: "anon",
				get description() { return t("coda.cmd.collaboration.anon"); },
			},
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb } = parseSubcommand(command.args);
			if (verb === "all" || verb === "anon") {
				const archive =
					verb === "all"
						? await runtime.session.dumpSessionArchiveToTmpDir()
						: await runtime.session.dumpAnonymizedArchiveToTmpDir();
				if (!archive) {
					await runtime.output("No messages to dump yet.");
					return commandConsumed();
				}
				await runtime.output(formatDumpArchiveReport(archive).join("\n"));
				return commandConsumed();
			}
			if (verb) return usage("Usage: /dump [all|anon]", runtime);
			const text = runtime.session.formatSessionAsText();
			if (!text) {
				await runtime.output("No messages to dump yet.");
				return commandConsumed();
			}
			let sidecarPath: string | undefined;
			try {
				sidecarPath = await runtime.session.dumpLlmRequestToTmpDir();
			} catch {
				// Sidecar is best-effort; the transcript is still output below.
			}
			const lines = [text];
			if (sidecarPath)
				lines.push(
					"",
					`LLM request JSON: ${sidecarPath}`,
					"This file persists on disk and may contain raw context/secrets — treat accordingly.",
				);
			await runtime.output(lines.join("\n"));
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const { verb } = parseSubcommand(command.args);
			if (verb === "all") await runtime.ctx.handleDumpAllCommand();
			else if (verb === "anon") await runtime.ctx.handleDumpAnonCommand();
			else if (verb) runtime.ctx.showStatus(t("coda.ui.slash.usageDumpAllAnon"));
			else await runtime.ctx.handleDumpCommand();
			clearSubmittedText(runtime);
		},
	},
];

export const BUILTIN_BROWSER_CLIPBOARD_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "browser",
		icon: "globe",
		get description() { return t("coda.cmd.collaboration.browser"); },
		acpInputHint: "[headless|visible]",
		subcommands: [
			{ name: "headless", get description() { return t("coda.ui.slash.switchToHeadlessMode"); } },
			{ name: "visible", get description() { return t("coda.ui.slash.switchToVisibleMode"); } },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			if (!cfgBrowserEnabled.get(runtime.ctx.settings)) return t("coda.cmd.state.browserDisabled");
			return cfgBrowserHeadless.get(runtime.ctx.settings) ? t("coda.cmd.state.headless") : t("coda.cmd.state.visible");
		},
		handle: async (command, runtime) => {
			const arg = command.args.toLowerCase();
			const enabled = cfgBrowserEnabled.get(runtime.settings);
			if (!enabled) return usage("Browser capability is disabled (enable in settings).", runtime);
			const current = cfgBrowserHeadless.get(runtime.settings);
			let next = current;
			if (!arg) next = !current;
			else if (arg === "headless" || arg === "hidden") next = true;
			else if (arg === "visible" || arg === "show" || arg === "headful") next = false;
			else return usage("Usage: /browser [headless|visible]", runtime);
			cfgBrowserHeadless.set(runtime.settings, next);
			try {
				await applyBrowserModeChange(next);
			} catch (err) {
				// Setting was already mutated; surface the failure so the
				// user knows the browser is in an inconsistent state.
				await runtime.output(
					`Browser mode set to ${next ? "headless" : "visible"}, but applying it failed: ${errorMessage(err)}`,
				);
				return commandConsumed();
			}
			await runtime.output(`Browser mode: ${next ? "headless" : "visible"}`);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const arg = command.args.toLowerCase();
			const current = cfgBrowserHeadless.get(settings);
			let next = current;
			if (!cfgBrowserEnabled.get(settings)) {
				runtime.ctx.showWarning(t("coda.ui.slash.browserCapabilityIsDisabledEnableInSettings"));
				clearSubmittedText(runtime);
				return;
			}
			if (!arg) {
				next = !current;
			} else if (arg === "headless" || arg === "hidden") {
				next = true;
			} else if (arg === "visible" || arg === "show" || arg === "headful") {
				next = false;
			} else {
				runtime.ctx.showStatus(t("coda.ui.slash.usageBrowserHeadlessVisible"));
				clearSubmittedText(runtime);
				return;
			}
			cfgBrowserHeadless.set(settings, next);
			try {
				await applyBrowserModeChange(next);
			} catch (error) {
				runtime.ctx.showWarning(t("coda.ui.slash.failedToApplyTheBrowserMode", { arg0: String(errorMessage(error)) }));
				clearSubmittedText(runtime);
				return;
			}
			runtime.ctx.showStatus(t("coda.ui.slash.browserMode", { arg0: String(next ? t("coda.ui.state.headless") : t("coda.ui.state.visible")) }));
			clearSubmittedText(runtime);
		},
	},
	{
		name: "copy",
		icon: "copy",
		get description() { return t("coda.cmd.collaboration.copy"); },
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			if (!arg) {
				runtime.ctx.showCopySelector();
				clearSubmittedText(runtime);
				return;
			}
			if (arg === "code") {
				const block = extractLastCodeBlock(runtime.ctx.viewSession.messages);
				if (!block) {
					runtime.ctx.showStatus(t("coda.ui.slash.noCodeBlockToCopy"));
					clearSubmittedText(runtime);
					return;
				}
				await copyToClipboard(block.code);
				runtime.ctx.showStatus(t("coda.ui.slash.copiedCodeBlockToClipboard"));
				clearSubmittedText(runtime);
				return;
			}
			if (arg === "cmd" || arg === "command") {
				const lastCommand = extractLastCommand(runtime.ctx.viewSession.messages);
				if (!lastCommand) {
					runtime.ctx.showStatus(t("coda.ui.slash.noCommandToCopy"));
					clearSubmittedText(runtime);
					return;
				}
				await copyToClipboard(lastCommand.code);
				runtime.ctx.showStatus(t("coda.ui.notice.copiedToClipboard", { arg0: String(lastCommand.kind === "bash" ? "bash command" : "eval code") }));
				clearSubmittedText(runtime);
				return;
			}
			if (arg === "link" || arg === "url") {
				const link = extractLastLink(runtime.ctx.viewSession.messages);
				if (!link) {
					runtime.ctx.showStatus(t("coda.ui.slash.noLinkToCopy"));
					clearSubmittedText(runtime);
					return;
				}
				await copyToClipboard(link.href);
				runtime.ctx.showStatus(t("coda.ui.slash.copiedLinkToClipboard"));
				clearSubmittedText(runtime);
				return;
			}
			if (arg === "local") {
				// Created first, so the copied path is one to cd into or drop files in.
				const localRoot = runtime.ctx.session.localRoot;
				await fs.mkdir(localRoot, { recursive: true });
				await copyToClipboard(localRoot);
				runtime.ctx.showStatus(t("coda.ui.notice.copiedToClipboard", { arg0: String(shortenPath(localRoot)) }));
				clearSubmittedText(runtime);
				return;
			}
			runtime.ctx.showStatus(t("coda.ui.slash.usageCopyCodeCmdLinkLocal"));
			clearSubmittedText(runtime);
		},
	},
	{
		name: "open",
		icon: "globe",
		get description() { return t("coda.cmd.collaboration.open"); },
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const arg = command.args.trim().toLowerCase();
			if (arg && arg !== "link" && arg !== "url") {
				runtime.ctx.showStatus(
					t("coda.ui.slash.usageOpenLinkPickASpecificLink", { arg0: String(formatKeyHint("right")), arg1: String(formatKeyHint("o")) }),
				);
				clearSubmittedText(runtime);
				return;
			}
			const link = extractLastLink(runtime.ctx.session.messages);
			if (!link) {
				runtime.ctx.showStatus(t("coda.ui.slash.noLinkToOpen"));
				clearSubmittedText(runtime);
				return;
			}
			openPath(link.href);
			runtime.ctx.showStatus(t("coda.ui.slash.opening", { arg0: String(link.href) }));
			clearSubmittedText(runtime);
		},
	},
];
