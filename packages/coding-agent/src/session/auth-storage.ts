import { AuthStorage } from "@oh-my-pi/pi-ai";
import { getAgentDbPath, getAgentDir } from "@oh-my-pi/pi-utils";
import { resolveConfigValue } from "../config/resolve-config-value";

export type {
	ApiKeyCredential,
	AuthCredential,
	AuthCredentialEntry,
	AuthCredentialStore,
	AuthStorageData,
	AuthStorageOptions,
	CredentialOrigin,
	CredentialOriginKind,
	OAuthAccountIdentity,
	OAuthAccountSummary,
	OAuthCredential,
	StoredAuthCredential,
} from "@oh-my-pi/pi-ai";
export { AuthStorage, REMOTE_REFRESH_SENTINEL, SqliteAuthCredentialStore } from "@oh-my-pi/pi-ai";

/** Load the local credential snapshot before handing storage to synchronous readers. */
export async function discoverAuthStorage(agentDir = getAgentDir()): Promise<AuthStorage> {
	const dbPath = getAgentDbPath(agentDir);
	const storage = await AuthStorage.create(dbPath, { configValueResolver: resolveConfigValue, sourceLabel: dbPath });
	try {
		await storage.credentials.reload();
		return storage;
	} catch (error) {
		storage.close();
		throw error;
	}
}
