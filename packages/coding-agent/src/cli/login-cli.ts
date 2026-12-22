import * as readline from "node:readline/promises";
import { getOAuthProvider } from "@oh-my-pi/pi-ai";
import { getProjectDir } from "@oh-my-pi/pi-utils";
import chalk from "@oh-my-pi/pi-utils/chalk";
import { ModelRegistry } from "../config/model-registry";
import { Settings } from "../config/settings";
import { discoverAuthStorage, loadCliExtensionProviders } from "../sdk";
import { credentialStoreLabel } from "../session/auth-broker-config";
import { openPath } from "../utils/open";

export async function runLoginCommand(): Promise<void> {
	const cwd = getProjectDir();
	const settings = await Settings.init({ cwd });
	const authStorage = await discoverAuthStorage(undefined, { settings });
	const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
	try {
		const modelRegistry = new ModelRegistry(authStorage);
		await loadCliExtensionProviders(modelRegistry, settings, cwd, { discoverModels: false });
		const info = getOAuthProvider("cgs");
		if (!info) throw new Error("Cicori Chorus login is unavailable");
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
			process.stdout.write(chalk.yellow(`No credentials were stored for ${info.name}.\n`));
			return;
		}
		const who = identity.email ?? identity.accountId;
		process.stdout.write(chalk.green(`\nLogged in to ${info.name}${who ? ` as ${who}` : ""}\n`));
		const destination = await credentialStoreLabel(info.storeCredentialsAs ?? info.id);
		process.stdout.write(chalk.dim(`Credentials saved to ${destination}\n`));
	} catch (error) {
		process.stderr.write(chalk.red(`Login failed: ${error instanceof Error ? error.message : String(error)}\n`));
		process.exitCode = 1;
	} finally {
		rl.close();
		authStorage.close();
	}
}
