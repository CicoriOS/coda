import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type AuthCredential,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import { removeWithRetries } from "../../utils/src/temp";

const EMAIL = "shared@example.com";
const TEAM_WS = "ws-team-2222";

function codexCredential(args: {
	suffix: string;
	accountId?: string;
	/** Workspace qualifier; omitted for legacy rows written before workspace capture. */
	orgId?: string;
	orgName?: string;
	email?: string;
}): AuthCredential {
	return {
		type: "oauth",
		access: `access-${args.suffix}`,
		refresh: `refresh-${args.suffix}`,
		expires: Date.now() + 3_600_000,
		accountId: args.accountId,
		email: args.email ?? EMAIL,
		orgId: args.orgId,
		orgName: args.orgName,
	};
}

function readIdentityRows(dbPath: string): Array<{ identity_key: string | null; disabled_cause: string | null }> {
	const db = new Database(dbPath, { readonly: true });
	try {
		// `query()` statements are finalized by `close()`; a leaked `prepare()`
		// statement keeps the file open on Windows and breaks temp-dir cleanup.
		return db
			.query(
				"SELECT identity_key, disabled_cause FROM auth_credentials WHERE provider = 'openai-codex' ORDER BY id ASC",
			)
			.all() as Array<{ identity_key: string | null; disabled_cause: string | null }>;
	} finally {
		db.close();
	}
}

describe("openai-codex workspace-scoped credential identity", () => {
	let tempDir = "";
	let dbPath = "";
	let store: SqliteAuthCredentialStore | null = null;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-codex-ws-identity-"));
		dbPath = path.join(tempDir, "agent.db");
		store = await SqliteAuthCredentialStore.open(dbPath);
	});

	afterEach(async () => {
		store?.close();
		store = null;
		if (tempDir) await removeWithRetries(tempDir);
	});

	it("upgrades a legacy email-keyed row on the first workspace-scoped login with the same email", async () => {
		if (!store) throw new Error("test setup failed");

		await store.upsertAuthCredential("openai-codex", codexCredential({ suffix: "legacy" }));
		expect(readIdentityRows(dbPath)).toEqual([{ identity_key: `email:${EMAIL}`, disabled_cause: null }]);

		await store.upsertAuthCredential(
			"openai-codex",
			codexCredential({ suffix: "team", accountId: TEAM_WS, orgId: TEAM_WS, orgName: "team" }),
		);
		expect(readIdentityRows(dbPath)).toEqual([
			{ identity_key: `email:${EMAIL}|org:${TEAM_WS}`, disabled_cause: null },
		]);
	});

	it("purges a disabled legacy email-keyed row on the first workspace-scoped login with the same email", async () => {
		if (!store) throw new Error("test setup failed");

		// Pre-org login → bare email key, then upstream invalidates the refresh
		// token and the row is auto-disabled (a tombstone).
		await store.upsertAuthCredential("openai-codex", codexCredential({ suffix: "legacy" }));
		const legacyId = store.listAuthCredentials("openai-codex")[0].id;
		await store.deleteAuthCredential(legacyId, "oauth refresh failed: OAuthError: 401 refresh_token_invalidated");

		// Same human logs in again, now workspace-scoped: the org-scoped login
		// claims and hard-deletes the pre-org tombstone instead of stranding it.
		await store.upsertAuthCredential(
			"openai-codex",
			codexCredential({ suffix: "team", accountId: TEAM_WS, orgId: TEAM_WS, orgName: "team" }),
		);
		expect(readIdentityRows(dbPath)).toEqual([
			{ identity_key: `email:${EMAIL}|org:${TEAM_WS}`, disabled_cause: null },
		]);
		expect(await store.listDisabledCredentials("openai-codex")).toHaveLength(0);
	});

	it("keeps a disabled row of a different member of the same workspace after a workspace-scoped login", async () => {
		if (!store) throw new Error("test setup failed");

		// Alice's org-scoped row is disabled (tombstone). Bob, a different member
		// of the SAME workspace, logs in. The shared-workspace guard must keep
		// Alice's tombstone — it is not Bob's subscription.
		await store.upsertAuthCredential(
			"openai-codex",
			codexCredential({ suffix: "alice", accountId: TEAM_WS, orgId: TEAM_WS, email: "alice@example.com" }),
		);
		const aliceId = store.listAuthCredentials("openai-codex")[0].id;
		await store.deleteAuthCredential(aliceId, "oauth refresh failed: OAuthError: 401 refresh_token_invalidated");

		await store.upsertAuthCredential(
			"openai-codex",
			codexCredential({ suffix: "bob", accountId: TEAM_WS, orgId: TEAM_WS, email: "bob@example.com" }),
		);
		expect(await store.listDisabledCredentials("openai-codex")).toHaveLength(1);
	});
});
