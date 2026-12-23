import * as readline from "node:readline/promises";
import { getOAuthProvider } from "@oh-my-pi/pi-ai";
import { CHORUS, t } from "@oh-my-pi/pi-utils/coda-i18n";
import { getAgentDbPath, getProjectDir } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import { openPath } from "../utils/open";

export async function runLoginCommand(): Promise<void> {
	const cwd = getProjectDir();
	const settings = await Settings.init({ cwd });
	const authStorage = await discoverAuthStorage();
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	try {
		const modelRegistry = new ModelRegistry(authStorage);
		await loadCliExtensionProviders(modelRegistry, settings, cwd);
		const info = getOAuthProvider("cgs");
		if (!info) {
			process.stderr.write(chalk.red(t("coda.auth.unavailable", { brand: CHORUS }) + "\n"));
			process.exitCode = 1;
			return;
		}
		const identity = await authStorage.oauth.login(info.id, {
			onAuth({ url, instructions }) {
				process.stdout.write(`${url}\n`);
				if (instructions) process.stdout.write(`${instructions}\n`);
				openPath(url);
			},
			onProgress: message => process.stdout.write(`${message}\n`),
			onPrompt: prompt => rl.question(prompt.message),
		});
		if (!identity) {
			process.stdout.write(chalk.yellow(t("coda.auth.empty") + "\n"));
			return;
		}
		const who = identity.email ?? identity.accountId;
		const message = who
			? t("coda.auth.signedInAs", { brand: CHORUS, account: who })
			: t("coda.auth.signedIn", { brand: CHORUS });
		process.stdout.write(chalk.green(`\n${message}\n`));
		const destination = getAgentDbPath();
		process.stdout.write(chalk.dim(t("coda.auth.saved", { path: destination }) + "\n"));
	} catch {
		process.stderr.write(chalk.red(t("coda.auth.failed") + "\n"));
		process.exitCode = 1;
	} finally {
		rl.close();
		authStorage.close();
	}
}
