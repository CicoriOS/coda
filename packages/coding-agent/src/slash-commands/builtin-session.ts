import { clearSubmittedText } from "./helpers/draft";
import { CATALOG_LOCALES, CHORUS, codaLocale, isCatalogLocale, isMainland, t } from "@oh-my-pi/pi-utils/coda-i18n";
import { cfgCodaLocale } from "../modes/settings";
import { journalJudgmentUsage, resolveJudge } from "../judgment";
import type { AgentSession } from "../session/agent-session";
import {
	getChangelogPath,
	parseChangelog,
	parseChangelogView,
	renderChangelogEntries,
	selectChangelogEntries,
} from "../utils/changelog";
import { jobDisplayLabel } from "../async/job-label";
import { formatTokenCount } from "./builtin-modes";
import { buildContextReportText } from "./helpers/context-report";
import { formatCoarseDuration } from "../modes/view-model/chrome/format";
import { shortenEmbeddedPaths } from "../utils/render-utils";
import { truncateToWidth } from "../utils/text-width";
import { buildJobTree, jobTreeGuide, jobTreeIndent } from "../modes/view-model/overlays/job-tree";
import { errorMessage, sanitizeText } from "@oh-my-pi/pi-utils";
import { handleMcpAcp } from "./helpers/mcp";
import { markdownFenceFor } from "../utils/markdown-fence";
import { openLocalFileInEditor } from "../modes/local-file-editor";
import { commandConsumed, parseSubcommand, usage } from "./helpers/parse";
import {
	launchStatsDashboard,
	parseStatsDashboardArgs,
	type StatsDashboardArgs,
	type StatsDashboardLaunchResult,
} from "./helpers/stats-dashboard";
import { handleTodoAcp } from "./helpers/todo";
import { buildUsageReportText } from "./helpers/usage-report";
import type { SlashCommandRuntime, SlashCommandSpec } from "./types";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { StatsNotice } from "../ui/overlays/panels/stats-notice";

/**
 * `/jobs kill <id>|all`: cancel one running background job this session owns,
 * or every running one. Routes through the same owner-scoped
 * `AgentSession.cancelAsyncJob` the jobs sheet's `x`-to-cancel and
 * `proc://<id>/kill` use, so it can only touch jobs `/jobs` lists.
 */
async function handleJobsKillCommand(
	arg: string,
	session: AgentSession,
	output: SlashCommandRuntime["output"],
): Promise<void> {
	const target = arg.trim();
	if (!target) {
		await output("Usage: /jobs kill <id>|all");
		return;
	}
	const snapshot = session.getAsyncJobSnapshot({ recentLimit: 0 });
	if (!snapshot) {
		await output("Async background jobs are unavailable in this session.");
		return;
	}
	if (target === "all") {
		let cancelled = 0;
		for (const job of snapshot.running) {
			if (session.cancelAsyncJob(job.id)) cancelled += 1;
		}
		await output(
			cancelled === 0
				? "No running background jobs to cancel."
				: `Cancelled ${cancelled} background job${cancelled === 1 ? "" : "s"}.`,
		);
		return;
	}
	const safeTarget = truncateToWidth(sanitizeText(target).replace(/\s+/g, " ").trim(), 60);
	if (!snapshot.running.some(job => job.id === target)) {
		await output(`No running background job with id "${safeTarget}".`);
		return;
	}
	await output(
		session.cancelAsyncJob(target)
			? `Cancelled background job ${safeTarget}.`
			: `Could not cancel background job ${safeTarget}.`,
	);
}

/**
 * Start (or reuse) the stats dashboard for this session. The Frustration page
 * judges through this session's settings and registry; its cost lands on this
 * session's ledger.
 */
function launchSessionStatsDashboard(
	args: StatsDashboardArgs,
	owner: Pick<SlashCommandRuntime, "settings" | "session" | "sessionManager">,
): Promise<StatsDashboardLaunchResult> {
	const judge = resolveJudge({
		settings: owner.settings,
		registry: owner.session.modelRegistry,
		sessionModel: owner.session.model,
		sessionId: owner.session.sessionId,
		purpose: "stats_frustration",
		onUsage: journalJudgmentUsage(owner.sessionManager),
		telemetry: owner.session.agent.telemetry,
	});
	return launchStatsDashboard(args, async () => judge);
}

export const BUILTIN_SESSION_SLASH_COMMANDS: ReadonlyArray<SlashCommandSpec> = [
	{
		name: "todo",
		icon: "todo",
		get description() { return t("coda.cmd.session.todo"); },
		acpDescription: "Manage todos",
		acpInputHint: "<subcommand>",
		subcommands: [
			{ name: "edit", get description() { return t("coda.ui.slash.openTodosInEDITORMarkdownRoundTrip"); } },
			{ name: "copy", get description() { return t("coda.ui.slash.copyTodosAsMarkdownToClipboard"); } },
			{ name: "expand", get description() { return t("coda.ui.slash.showEveryPhaseAndTaskInThe"); } },
			{ name: "collapse", get description() { return t("coda.ui.slash.restoreTheBoundedHUDPreview"); } },
			{ name: "export", get description() { return t("coda.ui.slash.writeTodosAsMarkdownToAFile"); }, usage: "[<path>]" },
			{ name: "import", get description() { return t("coda.ui.slash.replaceTodosFromAMarkdownFileDefault"); }, usage: "[<path>]" },
			{
				name: "append",
				get description() { return t("coda.cmd.session.append"); },
				usage: "[<phase>] <task...>",
			},
			{ name: "start", get description() { return t("coda.ui.slash.markTaskInProgressFuzzyMatched"); }, usage: "<task>" },
			{ name: "done", get description() { return t("coda.ui.slash.markTaskPhaseAllCompletedFuzzyMatched"); }, usage: "[<task|phase>]" },
			{ name: "drop", get description() { return t("coda.ui.slash.markTaskPhaseAllAbandonedFuzzyMatched"); }, usage: "[<task|phase>]" },
			{ name: "rm", get description() { return t("coda.ui.slash.removeTaskPhaseAllFuzzyMatched"); }, usage: "[<task|phase>]" },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const tasks = runtime.ctx.todoPhases.flatMap(phase => phase.tasks);
			if (tasks.length === 0) return t("coda.cmd.state.todos");
			const pending = tasks.filter(task => task.status === "pending").length;
			const inProgress = tasks.filter(task => task.status === "in_progress").length;
			const completed = tasks.filter(task => task.status === "completed").length;
			return t("coda.cmd.state.todoCount", { open: pending + inProgress, active: inProgress, done: completed });
		},
		handle: handleTodoAcp,
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleTodoCommand(command.args);
			clearSubmittedText(runtime);
		},
	},
	{
		name: "session",
		icon: "session",
		get description() { return t("coda.cmd.session.session"); },
		acpDescription: "Show or configure the current session",
		acpInputHint: "[info|delete]",
		subcommands: [
			{ name: "info", get description() { return t("coda.ui.slash.showSessionInfoAndStats"); } },
			{ name: "delete", get description() { return t("coda.ui.slash.deleteCurrentSessionAndReturnToSelector"); } },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (!verb || (verb === "info" && !rest)) {
				await runtime.output(
					[
						`Session: ${runtime.session.sessionId}`,
						`Title: ${runtime.session.sessionName}`,
						`CWD: ${runtime.cwd}`,
					].join("\n"),
				);
				return commandConsumed();
			}
			if (verb === "delete" && !rest) {
				if (runtime.session.isStreaming) return usage("Cannot delete the session while streaming.", runtime);
				const sessionFile = runtime.sessionManager.getSessionFile();
				if (!sessionFile) return usage("No session file to delete (in-memory session).", runtime);
				// Detach the live agent before deleting its file; the next prompt must
				// belong to a fresh session with a valid header and no old history.
				// `drop` deletes the old file and keeps the successor lazy, so deleting
				// never leaves an empty session behind.
				try {
					if (!(await runtime.session.newSession({ drop: true })))
						return usage("Session deletion cancelled.", runtime);
				} catch (err) {
					return usage(`Failed to start a new session: ${errorMessage(err)}`, runtime);
				}
				try {
					// `drop` only logs a failed delete; retry here to report it (ENOENT is success).
					await runtime.sessionManager.dropSession(sessionFile);
				} catch (err) {
					return usage(
						`Started new session ${runtime.session.sessionId}, but failed to delete ${sessionFile}: ${errorMessage(err)}`,
						runtime,
					);
				}
				await runtime.output(
					`Session deleted: ${sessionFile}. New session: ${runtime.session.sessionId} (${runtime.session.sessionFile}).`,
				);
				return commandConsumed();
			}
			return usage("Usage: /session [info|delete]", runtime);
		},
		handleTui: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (verb === "delete" && !rest) {
				clearSubmittedText(runtime);
				await runtime.ctx.handleSessionDeleteCommand();
				return;
			}
			if (!verb || (verb === "info" && !rest)) {
				await runtime.ctx.handleSessionCommand();
			} else {
				runtime.ctx.showStatus(t("coda.ui.slash.usageSessionInfoDelete"));
			}
			clearSubmittedText(runtime);
		},
	},
	{
		name: "jobs",
		icon: "jobs",
		get description() { return t("coda.cmd.session.jobs"); },
		acpDescription: "Show background jobs",
		acpInputHint: "[full|kill <id>|kill all]",
		subcommands: [
			{ name: "full", get description() { return t("coda.ui.slash.showFullUntruncatedCommandLines"); } },
			{ name: "kill", get description() { return t("coda.ui.slash.cancelARunningBackgroundJob"); }, usage: "<id>|all" },
		],
		allowArgs: true,
		getTuiAutocompleteDescription: runtime => {
			const snapshot = runtime.ctx.session.getAsyncJobSnapshot({ recentLimit: 5 });
			if (!snapshot || (snapshot.running.length === 0 && snapshot.recent.length === 0)) return t("coda.cmd.state.jobs");
			return t("coda.cmd.state.jobCount", { active: snapshot.running.length, recent: snapshot.recent.length });
		},
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (verb === "kill") {
				await handleJobsKillCommand(rest, runtime.session, runtime.output);
				return commandConsumed();
			}
			if (rest || (verb && verb !== "full")) return usage("Usage: /jobs [full|kill <id>|kill all]", runtime);
			const full = verb === "full";
			if (full) runtime.session.requestJobCaptions();
			const tree = runtime.session.getAsyncJobTree();
			if (!tree || (tree.running.length === 0 && tree.recent.length === 0)) {
				await runtime.output(
					"No background jobs running. (Background jobs run async tools — e.g. long-running bash, debug, or task subagents that would otherwise tie up a turn. They appear here while alive and briefly after (until their result is delivered; at most ~5 minutes).)",
				);
				return commandConsumed();
			}
			// One fenced block keeps the tree rails aligned; the fence outgrows any run inside a command.
			const now = Date.now();
			const rows: string[] = [];
			for (const row of buildJobTree([...tree.running, ...tree.recent], tree.agents, tree.rootId)) {
				const guide = jobTreeGuide(row, currentTheme().symbols);
				if (row.kind === "agent") {
					rows.push(`${guide}${row.agent.id}`);
					continue;
				}
				const { job } = row;
				// A spawned subagent's task job takes the agent's id as its id and label: name it once.
				const agent = row.agent && row.agent.id !== job.id ? ` ${row.agent.id}` : "";
				rows.push(
					`${guide}[${job.id}] ${job.type} (${job.status}) — ${formatCoarseDuration((job.endTime ?? now) - job.startTime)}${agent}`,
				);
				// What the job is for leads; full mode follows it with what the command does and the whole command.
				const lines = full ? [job.intent, job.caption, job.command ?? job.label] : [jobDisplayLabel(job)];
				const indent = jobTreeIndent(row, currentTheme().symbols);
				for (const entry of lines) {
					if (!entry) continue;
					const text = shortenEmbeddedPaths(sanitizeText(entry));
					if (text === job.id) continue;
					for (const line of text.split("\n")) rows.push(`${indent}${line}`);
				}
			}
			const body = rows.join("\n");
			const fence = markdownFenceFor(body);
			await runtime.output(
				["Background Jobs", `Running: ${tree.running.length}`, "", `${fence}text`, body, fence].join("\n"),
			);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (verb === "kill") {
				await handleJobsKillCommand(rest, runtime.ctx.session, text => runtime.ctx.showStatus(text));
			} else if (rest || (verb && verb !== "full")) {
				runtime.ctx.showStatus(t("coda.ui.slash.usageJobsFullKillIdKillAll"));
			} else {
				await runtime.ctx.handleJobsCommand({ full: verb === "full" });
			}
			clearSubmittedText(runtime);
		},
	},
	{
		name: "usage",
		icon: "gauge",
		get description() { return t("coda.cmd.session.usage"); },
		acpDescription: "Show token usage",
		acpInputHint: "[show]",
		subcommands: [{ name: "show", get description() { return t("coda.ui.slash.showProviderUsageAndLimits"); } }],
		allowArgs: true,
		handle: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (!verb || (verb === "show" && !rest)) {
				await runtime.output(await buildUsageReportText(runtime));
				return commandConsumed();
			}
			return usage("Usage: /usage [show]", runtime);
		},
		handleTui: async (command, runtime) => {
			const { verb, rest } = parseSubcommand(command.args);
			if (!verb || (verb === "show" && !rest)) {
				await runtime.ctx.handleUsageCommand();
				clearSubmittedText(runtime);
				return;
			}
			runtime.ctx.showStatus(t("coda.ui.slash.usageUsageShow"));
			clearSubmittedText(runtime);
		},
	},
	{
		name: "stats",
		icon: "stats",
		get description() { return t("coda.cmd.session.stats"); },
		inlineHint: "[--port <port>] [--host <host>]",
		allowArgs: true,
		handle: async (command, runtime) => {
			const parsed = parseStatsDashboardArgs(command.args);
			if ("error" in parsed) return usage(parsed.error, runtime);

			await runtime.output("Syncing session files...");
			try {
				const result = await launchSessionStatsDashboard(parsed, runtime);
				await runtime.output(result.message);
			} catch (error) {
				await runtime.output(`Stats dashboard failed: ${errorMessage(error)}`);
				// Mark the failure like `usage()` does, for hosts that report a
				// failed builtin (print mode does not dispatch `/stats`).
				return commandConsumed({ failed: true });
			}
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			const ctx = runtime.ctx;
			ctx.composer.setText("");
			const parsed = parseStatsDashboardArgs(command.args);
			if ("error" in parsed) {
				ctx.showStatus(parsed.error);
				return;
			}
			try {
				const result = await launchSessionStatsDashboard(parsed, ctx);
				ctx.presentCommandOutput(() => StatsNotice({ message: result.message, url: result.url }));
			} catch (error) {
				ctx.showError(t("coda.ui.slash.statsDashboardFailed", { arg0: String(errorMessage(error)) }));
			}
		},
	},
	{
		name: "changelog",
		icon: "news",
		get description() { return t("coda.cmd.session.changelog"); },
		acpDescription: "Show changelog",
		acpInputHint: "[full|last [N]]",
		subcommands: [
			{ name: "full", get description() { return t("coda.ui.slash.showCompleteChangelog"); } },
			{ name: "last", get description() { return t("coda.ui.slash.showTheLastNReleasesDefault1"); }, usage: "[N]" },
		],
		allowArgs: true,
		handle: async (command, runtime) => {
			const view = parseChangelogView(command.args);
			if ("error" in view) return usage(view.error, runtime);
			const changelogPath = getChangelogPath();
			const allEntries = await parseChangelog(changelogPath);
			const entriesToShow = selectChangelogEntries(allEntries, view);
			if (entriesToShow.length === 0) {
				await runtime.output("No changelog entries found.");
				return commandConsumed();
			}
			await runtime.output(renderChangelogEntries(entriesToShow).markdown);
			return commandConsumed();
		},
		handleTui: async (command, runtime) => {
			await runtime.ctx.handleChangelogCommand(command.args);
			clearSubmittedText(runtime);
		},
	},
	{
		name: "hotkeys",
		icon: "keyboard",
		get description() { return t("coda.cmd.session.hotkeys"); },
		handleTui: (_command, runtime) => {
			runtime.ctx.handleHotkeysCommand();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "tools",
		icon: "tools",
		get description() { return t("coda.cmd.session.tools"); },
		acpDescription: "Show available tools",
		getTuiAutocompleteDescription: runtime => {
			const active = runtime.ctx.session.getActiveToolNames().length;
			const all = runtime.ctx.session.getAllToolNames().length;
			return all === 0 ? t("coda.cmd.state.tools") : t("coda.cmd.state.toolCount", { active, all });
		},
		handle: async (_command, runtime) => {
			const active = runtime.session.getActiveToolNames();
			const all = runtime.session.getAllToolNames();
			if (all.length === 0) {
				await runtime.output("No tools are available.");
				return commandConsumed();
			}
			const lines = all.map(name => `${active.includes(name) ? "*" : "-"} ${name}`);
			for (const mounted of runtime.session.getToolCommandEntries()) {
				lines.push(`~ ${mounted.name}`);
			}
			await runtime.output(lines.join("\n"));
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			runtime.ctx.handleToolsCommand();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "context",
		icon: "context",
		get description() { return t("coda.cmd.session.context"); },
		acpDescription: "Show context usage",
		getTuiAutocompleteDescription: runtime => {
			const usage = runtime.ctx.session.getContextUsage();
			if (!usage) return t("coda.cmd.state.context");
			return t("coda.cmd.state.usage", { percent: Math.round(usage.percent), used: formatTokenCount(usage.tokens), total: formatTokenCount(usage.contextWindow) });
		},
		handle: async (_command, runtime) => {
			await runtime.output(buildContextReportText(runtime));
			return commandConsumed();
		},
		handleTui: (_command, runtime) => {
			runtime.ctx.handleContextCommand();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "extensions",
		aliases: ["status"],
		icon: "extension",
		get description() { return t("coda.cmd.session.extensions"); },
		handleTui: (_command, runtime) => {
			runtime.ctx.showExtensionsDashboard();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "agents",
		icon: "agents",
		get description() { return t("coda.cmd.session.agents"); },
		handleTui: (_command, runtime) => {
			runtime.ctx.showAgentsDashboard();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "git",
		icon: "branch",
		get description() { return t("coda.cmd.session.git"); },
		inlineHint: "[revision]",
		allowArgs: true,
		handleTui: (command, runtime) => {
			runtime.ctx.showGitUi(command.args.trim() || undefined);
			clearSubmittedText(runtime);
		},
	},
	{
		name: "local",
		icon: "pencil",
		get description() { return t("coda.cmd.session.local"); },
		inlineHint: "[name]",
		allowArgs: true,
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			await openLocalFileInEditor(runtime.ctx, command.args);
		},
	},
	{
		name: "hub",
		aliases: ["subagents"],
		icon: "agents",
		get description() { return t("coda.cmd.session.hub"); },
		handleTui: (_command, runtime) => {
			runtime.ctx.showAgentHub({ initialSection: "activity" });
			clearSubmittedText(runtime);
		},
	},
	{
		name: "branch",
		aliases: ["rewind"],
		icon: "branch",
		get description() { return t("coda.cmd.session.branch"); },
		handleTui: (_command, runtime) => {
			runtime.ctx.showUserMessageSelector();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "fork",
		icon: "branch",
		get description() { return t("coda.cmd.session.fork"); },
		subcommands: [
			{ name: "pane", get description() { return t("coda.ui.slash.openTheForkInANewTerminal"); } },
			{ name: "window", get description() { return t("coda.ui.slash.openTheForkInANewMultiplexer"); } },
			{ name: "tab", get description() { return t("coda.ui.slash.aliasForWindow"); } },
		],
		subcommandOptional: true,
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const args = command.args.trim();
			let placement: "pane" | "window" | undefined;
			if (args) {
				const [keyword, ...extra] = args.split(/\s+/);
				if (extra.length > 0) {
					clearSubmittedText(runtime);
					runtime.ctx.showError(t("coda.ui.slash.usageForkPaneWindowTab"));
					return;
				}
				switch (keyword?.toLowerCase()) {
					case "pane":
						placement = "pane";
						break;
					case "window":
					case "tab":
						placement = "window";
						break;
					default:
						clearSubmittedText(runtime);
						runtime.ctx.showError(t("coda.ui.slash.usageForkPaneWindowTab"));
						return;
				}
			}
			clearSubmittedText(runtime);
			if (placement) await runtime.ctx.handleForkCommand(placement);
			else await runtime.ctx.handleForkCommand();
		},
	},
	{
		name: "tree",
		icon: "tree",
		get description() { return t("coda.cmd.session.tree"); },
		handleTui: (_command, runtime) => {
			runtime.ctx.showTreeSelector();
			clearSubmittedText(runtime);
		},
	},
	{
		name: "login",
		icon: "signIn",
		get description() { return t("coda.auth.login", { brand: CHORUS }); },
		allowArgs: true,
		getTuiAutocompleteDescription: ({ ctx }) => ctx.oauthManualInput.hasPending()
			? t("coda.auth.pending") : t("coda.auth.login", { brand: CHORUS }),
		handleTui: (command, runtime) => {
			const { ctx } = runtime;
			const args = command.args.trim();
			clearSubmittedText(runtime);
			// A pending MCP flow owns pasted callbacks. Never send one to a provider or the model.
			if (args) {
				if (ctx.oauthManualInput.submit(args)) ctx.showStatus(t("coda.auth.callback"));
				else ctx.showWarning(t("coda.auth.noCallback"));
			} else if (ctx.oauthManualInput.hasPending()) {
				ctx.showWarning(t("coda.auth.pending"));
			} else {
				void ctx.authenticateChorus("login");
			}
		},
	},
	{
		name: "logout",
		icon: "signOut",
		get description() { return t("coda.auth.logout", { brand: CHORUS }); },
		allowArgs: true,
		handleTui: (command, runtime) => {
			clearSubmittedText(runtime);
			if (command.args.trim()) runtime.ctx.showWarning(t("coda.auth.noProvider", { command: "/logout" }));
			else void runtime.ctx.authenticateChorus("logout");
		},
	},
	{
		name: "language",
		get description() { return t("coda.language.description"); },
		inlineHint: ["system", ...CATALOG_LOCALES].join(" | "),
		allowArgs: true,
		handleTui: async (command, runtime) => {
			const { ctx } = runtime;
			const value = command.args.trim();
			clearSubmittedText(runtime);
			if (isMainland()) return;
			if (value !== "system" && !isCatalogLocale(value)) {
				ctx.showStatus(t("coda.language.current", { locale: codaLocale(), options: ["system", ...CATALOG_LOCALES].join(" | ") }));
				return;
			}
			cfgCodaLocale.set(ctx.settings, value);
			await ctx.settings.flush();
			ctx.showStatus(t("coda.language.changed"));
		},
	},
	{
		name: "mcp",
		icon: "mcp",
		get description() { return t("coda.cmd.session.mcp"); },
		acpDescription: "Manage MCP servers",
		inlineHint: "<subcommand>",
		subcommands: [
			{
				name: "add",
				get description() { return t("coda.cmd.session.add"); },
				usage: "<name> [--scope project|user] [--url <url>] [-- <command...>]",
			},
			{ name: "list", get description() { return t("coda.ui.slash.listAllConfiguredMCPServers"); } },
			{ name: "remove", get description() { return t("coda.ui.slash.removeAnMCPServer"); }, usage: "<name> [--scope project|user]" },
			{ name: "test", get description() { return t("coda.ui.slash.testConnectionToAServer"); }, usage: "<name>" },
			{ name: "reauth", get description() { return t("coda.ui.slash.reauthorizeOAuthForAServer"); }, usage: "<name>" },
			{ name: "unauth", get description() { return t("coda.ui.slash.removeOAuthAuthFromAServer"); }, usage: "<name>" },
			{ name: "enable", get description() { return t("coda.ui.slash.enableAnMCPServer"); }, usage: "<name>" },
			{ name: "disable", get description() { return t("coda.ui.slash.disableAnMCPServer"); }, usage: "<name>" },
			{ name: "reconnect", get description() { return t("coda.ui.slash.reconnectToASpecificMCPServer"); }, usage: "<name>" },
			{ name: "reload", get description() { return t("coda.ui.slash.forceReloadMCPRuntimeTools"); } },
			{ name: "resources", get description() { return t("coda.ui.slash.listAvailableResourcesFromConnectedServers"); } },
			{ name: "prompts", get description() { return t("coda.ui.slash.listAvailablePromptsFromConnectedServers"); } },
			{ name: "notifications", get description() { return t("coda.ui.slash.showNotificationCapabilitiesAndSubscriptions"); } },
			{ name: "help", get description() { return t("coda.ui.slash.showHelpMessage"); } },
		],
		allowArgs: true,
		handle: handleMcpAcp,
		handleTui: async (command, runtime) => {
			clearSubmittedText(runtime);
			await runtime.ctx.handleMCPCommand(command.text);
		},
	},
];
