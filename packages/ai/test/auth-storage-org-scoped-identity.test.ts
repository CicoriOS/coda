import { Database } from "bun:sqlite";
import { afterEach, beforeEach, describe, expect, it, vi } from "bun:test";
import * as fs from "node:fs/promises";
import * as os from "node:os";
import * as path from "node:path";
import {
	type OAuthCredential,
	AuthStorage,
	SqliteAuthCredentialStore,
} from "@oh-my-pi/pi-ai/auth-storage";
import type { UsageProvider, UsageReport } from "@oh-my-pi/pi-ai/usage";
import { removeWithRetries } from "../../utils/src/temp";

const testUsage: UsageProvider = { id: "anthropic", fetchUsage: async () => emailOnlyReport() };

const EMAIL = "shared@example.com";
const TEAM_ORG = "org-team-1111";
const MAX_ORG = "org-max-2222";

function orgCredential(args: {
	suffix: string;
	orgId?: string;
	orgName?: string;
	/** Simulate the no-email edge: token response omits it AND bootstrap recovery fails. */
	omitEmail?: boolean;
	/** Simulate full identity-recovery failure: with omitEmail, only the org keys the row. */
	omitAccountId?: boolean;
}): OAuthCredential {
	return {
		type: "oauth",
		access: `access-${args.suffix}`,
		refresh: `refresh-${args.suffix}`,
		expires: Date.now() + 3_600_000,
		accountId: args.omitAccountId ? undefined : "account-shared",
		email: args.omitEmail ? undefined : EMAIL,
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
				"SELECT identity_key, disabled_cause FROM auth_credentials WHERE provider = 'anthropic' ORDER BY id ASC",
			)
			.all() as Array<{ identity_key: string | null; disabled_cause: string | null }>;
	} finally {
		db.close();
	}
}

describe("anthropic org-scoped credential identity", () => {
	let tempDir = "";
	let dbPath = "";
	let store: SqliteAuthCredentialStore | null = null;

	beforeEach(async () => {
		tempDir = await fs.mkdtemp(path.join(os.tmpdir(), "pi-ai-org-identity-"));
		dbPath = path.join(tempDir, "agent.db");
		store = await SqliteAuthCredentialStore.open(dbPath);
	});

	afterEach(async () => {
		store?.close();
		store = null;
		if (tempDir) await removeWithRetries(tempDir);
	});

	it("upgrades a legacy email-keyed row on the first org-scoped login with the same email", async () => {
		if (!store) throw new Error("test setup failed");

		await store.upsertAuthCredential("anthropic", orgCredential({ suffix: "legacy", omitAccountId: true }));
		expect(readIdentityRows(dbPath)).toEqual([{ identity_key: `email:${EMAIL}`, disabled_cause: null }]);

		await store.upsertAuthCredential("anthropic", orgCredential({ suffix: "max", orgId: MAX_ORG }));
		expect(readIdentityRows(dbPath)).toEqual([
			{ identity_key: `email:${EMAIL}|org:${MAX_ORG}`, disabled_cause: null },
		]);
	});

	it("upgrades an org-only row in place when a later same-org login recovers the identity", async () => {
		if (!store) throw new Error("test setup failed");

		// Login recovered neither email nor account: the org alone keys the row.
		await store.upsertAuthCredential(
			"anthropic",
			orgCredential({ suffix: "anon", orgId: TEAM_ORG, omitEmail: true, omitAccountId: true }),
		);
		expect(readIdentityRows(dbPath)).toEqual([{ identity_key: `org:${TEAM_ORG}`, disabled_cause: null }]);

		// Same org, identity recovered: claims the org-only row in place instead
		// of duplicating the subscription.
		await store.upsertAuthCredential("anthropic", orgCredential({ suffix: "named", orgId: TEAM_ORG }));
		expect(readIdentityRows(dbPath)).toEqual([
			{ identity_key: `email:${EMAIL}|org:${TEAM_ORG}`, disabled_cause: null },
		]);
	});

	it("claims a bare legacy account-keyed row by an org-scoped login whose primary base is the email", async () => {
		if (!store) throw new Error("test setup failed");

		// Pre-org row, email never recovered: keyed by the bare account.
		await store.upsertAuthCredential("anthropic", orgCredential({ suffix: "legacy", omitEmail: true }));
		expect(readIdentityRows(dbPath)).toEqual([{ identity_key: "account:account-shared", disabled_cause: null }]);

		// Org-scoped login carrying the same account AND an email: the key is
		// email-based, but the shared account still claims the legacy row.
		await store.upsertAuthCredential("anthropic", orgCredential({ suffix: "upgraded", orgId: TEAM_ORG }));
		expect(readIdentityRows(dbPath)).toEqual([
			{ identity_key: `email:${EMAIL}|org:${TEAM_ORG}`, disabled_cause: null },
		]);
	});

});

function emailOnlyReport(): UsageReport {
	return {
		provider: "anthropic",
		fetchedAt: Date.now(),
		limits: [
			{
				id: "anthropic:5h",
				label: "5 Hour",
				scope: { provider: "anthropic", windowId: "5h" },
				window: { id: "5h", label: "5 Hour" },
				amount: { used: 42, limit: 100, unit: "percent" },
				status: "ok",
			},
		],
		metadata: { email: EMAIL, accountId: "account-shared" },
	};
}

describe("usage report organization identity", () => {
	let storage: AuthStorage | null = null;

	afterEach(() => {
		storage?.close();
		storage = null;
		vi.restoreAllMocks();
	});

	it("attaches the stored org name when the provider response already carries the org id", async () => {
		// Regression: the real Claude usage path stamps orgId from the
		// `anthropic-organization-id` response header, so the orgName fallback
		// must apply independently of the orgId fallback.
		storage = await AuthStorage.create(":memory:", {
			usageProviderResolver: provider => (provider === "anthropic" ? testUsage : undefined),
		});
		await storage.credentials.set("anthropic", {
			...orgCredential({ suffix: "team", orgId: TEAM_ORG }),
			orgName: "Team Workspace",
		});

		vi.spyOn(testUsage, "fetchUsage").mockImplementation(async () => ({
			...emailOnlyReport(),
			metadata: { email: EMAIL, accountId: "account-shared", orgId: TEAM_ORG },
		}));

		const reports = ((await storage.usage.reports()) ?? []).filter(r => r.provider === "anthropic");
		expect(reports).toHaveLength(1);
		expect(reports[0]?.metadata?.orgId).toBe(TEAM_ORG);
		expect(reports[0]?.metadata?.orgName).toBe("Team Workspace");
	});
});
