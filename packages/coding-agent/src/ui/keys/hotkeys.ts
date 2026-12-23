/**
 * The `/hotkeys` reference: the composer's fixed editing keys and every app
 * action with the keys the user's bindings give it, as markdown tables
 * (Navigation, Editing, Other). Unbound actions read `Disabled`.
 */
import { t as tr } from "@oh-my-pi/pi-utils/coda-i18n";
import type { Keybinding } from "../../config/keybindings/app-keybindings";
import { canonicalKeyId } from "../../config/keybindings/key-id";
import type { KeybindingsManager } from "../../config/keybindings/keybindings";
import { keyHintPlatform } from "./format";
import { formatKeyHint, formatKeyHints } from "./hints";

/** One piece of a shortcut cell: key alternatives (ids like `ctrl+r`; none: unbound), a typed token (`#<number>`), or prose. */
export type HotkeyPart = { readonly keys: readonly string[] } | { readonly token: string } | { readonly text: string };

/** One shortcut: its cell parts and what it does (backticks mark code). */
export interface HotkeyRow {
	readonly keys: readonly HotkeyPart[];
	readonly action: string;
}

/** A titled group of shortcuts. */
export interface HotkeyGroup {
	readonly title: string;
	readonly rows: readonly HotkeyRow[];
}

function cell(part: HotkeyPart): string {
	if ("text" in part) return part.text;
	if ("token" in part) return `\`${part.token}\``;
	return `\`${part.keys.length > 0 ? formatKeyHints(part.keys) : tr("coda.dialog.disabled")}\``;
}

/** The shortcut groups (Navigation, Editing, Other), built from the effective bindings. */
export function hotkeyGroups(keybindings: KeybindingsManager): HotkeyGroup[] {
	const isMac = keyHintPlatform() === "darwin";
	const act = (action: Keybinding): HotkeyPart => ({ keys: keybindings.keysFor(action) });
	const keys = (...ids: string[]): HotkeyPart => ({ keys: ids });
	// The composer tests the chord pressed: an exit key also bound to forward delete deletes while
	// the prompt holds a draft, any other exit key quits. Mixed bindings get one row per behavior.
	const deleteIds = new Set(keybindings.keysFor("tui.editor.deleteCharForward").map(canonicalKeyId));
	const exitKeys = keybindings.keysFor("app.exit");
	const deletingExitKeys = exitKeys.filter(key => deleteIds.has(canonicalKeyId(key)));
	const quittingExitKeys = exitKeys.filter(key => !deleteIds.has(canonicalKeyId(key)));
	const exitRows: HotkeyRow[] = [];
	if (deletingExitKeys.length > 0)
		exitRows.push({
			keys: [{ keys: deletingExitKeys }],
			action: tr("coda.dialog.keys.exitDraft"),
		});
	if (quittingExitKeys.length > 0 || deletingExitKeys.length === 0)
		exitRows.push({ keys: [{ keys: quittingExitKeys }], action: tr("coda.dialog.keys.exit") });
	return [
		{
			title: tr("coda.dialog.keys.navigation"),
			rows: [
				{
					keys: [keys("up", "down", "left", "right")],
					action: tr("coda.dialog.move", { key: formatKeyHint("up") }),
				},
				{ keys: [keys("alt+left", "alt+right")], action: tr("coda.dialog.keys.word") },
				{
					keys: [isMac ? keys("ctrl+a", "home", "super+left") : keys("ctrl+a", "home")],
					action: tr("coda.dialog.keys.start"),
				},
				{ keys: [isMac ? keys("ctrl+e", "end", "super+right") : keys("ctrl+e", "end")], action: tr("coda.dialog.keys.end") },
			],
		},
		{
			title: tr("coda.dialog.keys.editing"),
			rows: [
				{ keys: [keys("enter")], action: tr("coda.dialog.keys.send") },
				{ keys: [keys("shift+enter", "alt+enter")], action: tr("coda.dialog.keys.newline") },
				{ keys: [keys("ctrl+w", "alt+backspace")], action: tr("coda.dialog.keys.deleteWord") },
				{ keys: [keys("ctrl+u")], action: tr("coda.dialog.keys.deleteStart") },
				{ keys: [keys("ctrl+k")], action: tr("coda.dialog.keys.deleteEnd") },
				{ keys: [act("app.clipboard.copyLine")], action: tr("coda.dialog.keys.copyLine") },
				{ keys: [act("app.clipboard.copyPrompt")], action: tr("coda.dialog.keys.copyPrompt") },
			],
		},
		{
			title: tr("coda.dialog.keys.other"),
			rows: [
				{ keys: [keys("tab")], action: tr("coda.dialog.keys.complete") },
				{ keys: [act("app.interrupt")], action: tr("coda.dialog.keys.interrupt") },
				{ keys: [act("app.clear")], action: tr("coda.dialog.keys.clear") },
				...exitRows,
				{ keys: [act("app.suspend")], action: tr("coda.dialog.keys.suspend") },
				{ keys: [act("app.display.reset")], action: tr("coda.dialog.keys.reset") },
				{ keys: [act("app.thinking.cycle")], action: tr("coda.dialog.keys.thinking") },
				{ keys: [act("app.model.cycleForward")], action: tr("coda.dialog.keys.roles") },
				{ keys: [act("app.model.cycleBackward")], action: tr("coda.dialog.keys.reverse") },
				{ keys: [act("app.model.selectTemporary")], action: tr("coda.dialog.keys.temporary") },
				{ keys: [act("app.model.select")], action: tr("coda.dialog.keys.assign") },
				{ keys: [act("app.plan.toggle")], action: tr("coda.dialog.keys.plan") },
				{ keys: [act("app.history.search")], action: tr("coda.dialog.keys.history") },
				{ keys: [act("app.tools.expand")], action: tr("coda.dialog.keys.expand") },
				{ keys: [act("app.tools.toggleVisibility")], action: tr("coda.dialog.keys.visibility") },
				{
					keys: [act("app.links.hint")],
					action: tr("coda.dialog.keys.link"),
				},
				{ keys: [act("app.ask.hide")], action: tr("coda.dialog.keys.hide") },
				{ keys: [act("app.ask.note")], action: tr("coda.dialog.keys.note") },
				{ keys: [act("app.approval.approve")], action: tr("coda.dialog.keys.approve") },
				{ keys: [act("app.thinking.toggle")], action: tr("coda.dialog.keys.reasoning") },
				{ keys: [act("app.editor.external")], action: tr("coda.dialog.keys.editor") },
				{ keys: [act("app.local.open")], action: tr("coda.dialog.keys.local") },
				{ keys: [act("app.retry")], action: tr("coda.dialog.keys.retry") },
				{ keys: [act("app.clipboard.pasteImage")], action: tr("coda.dialog.keys.paste") },
				{
					keys: [
						act("app.agents.hub"),
						{ text: " / " },
						act("app.session.observe"),
						{ text: ` / ${tr("coda.dialog.double")} ` },
						keys("left"),
						{ text: ` (${tr("coda.dialog.empty")})` },
					],
					action: tr("coda.dialog.keys.hub"),
				},
				{ keys: [{ token: "#<number>" }], action: tr("coda.dialog.keys.issue") },
				{
					keys: [{ token: "#" }, { text: " / " }, { token: "#<text>" }],
					action: tr("coda.dialog.keys.prompt"),
				},
				{ keys: [{ token: "/" }], action: tr("coda.dialog.keys.slash") },
				{ keys: [{ token: "!" }], action: tr("coda.dialog.keys.bash") },
				{ keys: [{ token: "!!" }], action: tr("coda.dialog.keys.bashHidden") },
				{ keys: [{ token: "$" }], action: tr("coda.dialog.keys.python") },
				{ keys: [{ token: "$$" }], action: tr("coda.dialog.keys.pythonHidden") },
			],
		},
	];
}

/** The hotkey reference as markdown tables, platform- and binding-aware. */
export function buildHotkeysMarkdown(keybindings: KeybindingsManager): string {
	const lines: string[] = [];
	for (const [index, group] of hotkeyGroups(keybindings).entries()) {
		if (index > 0) lines.push("");
		lines.push(`**${group.title}**`, `| ${tr("coda.dialog.key")} | ${tr("coda.dialog.action")} |`, "|-----|--------|");
		for (const row of group.rows) lines.push(`| ${row.keys.map(cell).join("")} | ${row.action} |`);
	}
	return lines.join("\n");
}
