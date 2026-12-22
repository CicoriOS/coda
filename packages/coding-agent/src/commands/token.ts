/**
 * Get the API key or OAuth token for a provider.
 */

import chalk from "@oh-my-pi/pi-utils/chalk";
import { Args, Command, Flags } from "@oh-my-pi/pi-utils/cli";
import { getActiveProfile } from "@oh-my-pi/pi-utils/dirs";
import { tokenHelp as commandHelp } from "../cli/command-help";
import { isAuthenticated, ModelRegistry } from "../config/model-registry";
import { refreshStoredManagedMcpOAuthCredential } from "../mcp/oauth-credentials";
import { isManagedMCPOAuthCredentialId, mcpOAuthCredentialProfile } from "../mcp/oauth-flow";
import { discoverAuthStorage } from "../sdk";
import type { AuthStorage } from "../session/auth-storage";

async function resolveManagedMcpOAuthToken(
	authStorage: AuthStorage,
	provider: string,
	forceRefresh: boolean,
): Promise<string | undefined> {
	const row = authStorage.credentials.list(provider).find(entry => entry.credential.type === "oauth");
	if (row?.credential.type !== "oauth") return undefined;
	const before = row.credential;
	const result = await refreshStoredManagedMcpOAuthCredential(authStorage, provider, {
		forceRefresh,
		recoverServerUrlFromCredentialId: true,
	});
	const credential = result.credential;
	if (!credential || Date.now() >= credential.expires) return undefined;
	if (
		forceRefresh &&
		!result.refreshed &&
		credential.access === before.access &&
		credential.refresh === before.refresh &&
		credential.expires === before.expires
	) {
		return undefined;
	}
	return credential.access;
}

export default class Token extends Command {
	static description = commandHelp.description;
	static args = {
		provider: Args.string({
			description: "Provider or managed MCP credential ID",
			required: true,
		}),
	};

	static flags = {
		raw: Flags.boolean({
			description: "Output the raw credential value without parsing nested JSON structures",
			default: false,
		}),
		"force-refresh": Flags.boolean({
			description: "Force refresh the OAuth token even if it has not expired",
			default: false,
		}),
	};

	async run(): Promise<void> {
		const { args, flags } = await this.parse(Token);
		const providerName = args.provider ?? "";
		const managedMcpOAuth = isManagedMCPOAuthCredentialId(args.provider);
		const provider = managedMcpOAuth ? providerName : providerName.toLowerCase();
		if (managedMcpOAuth) {
			const scopedProfile = mcpOAuthCredentialProfile(provider);
			if (scopedProfile !== undefined && scopedProfile !== (getActiveProfile() ?? "default")) {
				process.stderr.write(
					`${chalk.red(`Managed MCP credential "${providerName}" belongs to profile "${scopedProfile}", not the active profile.`)}\n`,
				);
				process.exitCode = 1;
				return;
			}
		}

		const authStorage = await discoverAuthStorage();
		try {
			let apiKey: string | undefined;
			if (managedMcpOAuth) {
				apiKey = await resolveManagedMcpOAuthToken(authStorage, provider, flags["force-refresh"]);
			} else {
				apiKey = await new ModelRegistry(authStorage).getApiKeyForProvider(provider, undefined, {
					forceRefresh: flags["force-refresh"],
				});
			}

			if (!isAuthenticated(apiKey)) {
				const msg = `No active credential found for provider "${providerName}".`;
				process.stderr.write(`${chalk.red(msg)}\n`);
				process.exitCode = 1;
				return;
			}

			if (!flags.raw) {
				try {
					const parsed = JSON.parse(apiKey);
					if (parsed && typeof parsed === "object" && typeof parsed.token === "string") {
						process.stdout.write(`${parsed.token}\n`);
						return;
					}
				} catch {
					// Not a JSON string, print as-is
				}
			}

			process.stdout.write(`${apiKey}\n`);
		} finally {
			authStorage.close();
		}
	}
}
