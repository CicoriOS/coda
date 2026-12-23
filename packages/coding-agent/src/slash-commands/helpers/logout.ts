import { getOAuthProvider } from "@oh-my-pi/pi-ai/oauth";
import type { AgentSession } from "../../session/agent-session";

/** Sign out only a registered login, never an unrelated stored key (e.g. MCP). */
export async function logoutCredential(
	session: Pick<AgentSession, "modelRegistry" | "sessionId" | "refreshScopedModels">,
	loginProvider: string,
): Promise<{ removed: boolean; remainingSource?: string }> {
	const login = getOAuthProvider(loginProvider);
	if (!login) return { removed: false };
	const provider = login.storeCredentialsAs ?? loginProvider;
	const { credentials, keys } = session.modelRegistry.authStorage;
	await credentials.reload();
	const shared = await login.logout?.();
	if (credentials.has(provider)) await credentials.remove(provider);
	else if (!shared) return { removed: false };
	await session.refreshScopedModels();
	return { removed: true, remainingSource: keys.describe(provider) };
}
