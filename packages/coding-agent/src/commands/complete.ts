/**
 * `omp __complete <kind> [-- <prefix>]` — dynamic completion candidates.
 *
 * Hidden helper invoked by the generated shell completion scripts to resolve
 * on-disk sessions. Output is one `value\tdescription` line per candidate
 * (tab-separated); shells that show descriptions parse the tab, bash uses the
 * first field. The import surface is kept deliberately narrow so a TAB press
 * doesn't pay for the full agent boot.
 */
import { Command } from "@oh-my-pi/pi-utils/cli";
import { completeHelp as commandHelp } from "../cli/command-help";
import { SessionManager } from "../session/session-manager";

export default class Complete extends Command {
	static hidden = commandHelp.hidden;
	static strict = false;

	async run(): Promise<void> {
		const argv = this.argv.filter(token => token !== "--");
		const kind = argv[0];
		const prefix = argv.length > 1 ? argv[argv.length - 1] : "";
		if (kind === "sessions") {
			await completeSessions(prefix);
		}
	}
}

/** Strip control chars that would corrupt the tab-separated line protocol. */
function clean(text: string): string {
	return text.replace(/[\t\r\n]+/g, " ").trim();
}

async function completeSessions(prefix: string): Promise<void> {
	const sessions = await SessionManager.list(process.cwd());
	const lines: string[] = [];
	for (const session of sessions) {
		if (prefix && !session.id.startsWith(prefix)) continue;
		const label = clean(session.title ?? session.firstMessage ?? "").slice(0, 72);
		lines.push(`${session.id}\t${label}`);
	}
	if (lines.length > 0) process.stdout.write(`${lines.join("\n")}\n`);
}
