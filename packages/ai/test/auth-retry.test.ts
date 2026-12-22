import { describe, expect, it } from "bun:test";
import type { ApiKeyResolveContext, OAuthAccess, OAuthAccessSource } from "@oh-my-pi/pi-ai";
import {
	isApiKeyResolver,
	isAuthRetryableError,
	refreshReasonFor,
	resolveApiKeyOnce,
	withAuth,
	withOAuthAccess,
} from "@oh-my-pi/pi-ai";
import { MissingApiKeyError, OAuthError, ProviderHttpError } from "@oh-my-pi/pi-ai/error";

function authError(status = 401): Error & { status: number } {
	return Object.assign(new Error(`${status} authentication_error`), { status });
}

function usageLimitError(): Error & { status: number } {
	return Object.assign(new Error("You have hit your ChatGPT usage limit (pro plan). Try again in ~158 min."), {
		status: 429,
	});
}

describe("isApiKeyResolver / resolveApiKeyOnce", () => {
	it("narrows resolver vs static key and resolves the initial value", async () => {
		expect(isApiKeyResolver("static")).toBe(false);
		expect(isApiKeyResolver(undefined)).toBe(false);
		expect(isApiKeyResolver(() => "k")).toBe(true);

		expect(await resolveApiKeyOnce("static")).toBe("static");
		expect(await resolveApiKeyOnce(undefined)).toBeUndefined();

		let seen: ApiKeyResolveContext | undefined;
		const resolved = await resolveApiKeyOnce(ctx => {
			seen = ctx;
			return "minted";
		});
		expect(resolved).toBe("minted");
		// Initial resolve must look like an initial resolve, not a retry.
		expect(seen).toEqual({ error: undefined, signal: undefined });
	});
});

describe("isAuthRetryableError", () => {
	it("retries typed token-refresh requests without treating other OAuth failures as retryable", () => {
		expect(
			isAuthRetryableError(
				new OAuthError("OAuth token expired before request", {
					kind: "token-refresh",
					provider: "google-antigravity",
				}),
			),
		).toBe(true);
		expect(
			isAuthRetryableError(
				new OAuthError("OAuth provider is misconfigured", {
					kind: "configuration",
					provider: "google-antigravity",
				}),
			),
		).toBe(false);
	});

	it("refreshes rejected tokens, not quota or access denials", () => {
		expect(isAuthRetryableError(authError(401))).toBe(true);
		expect(isAuthRetryableError(usageLimitError())).toBe(false);
		expect(
			isAuthRetryableError(new ProviderHttpError("Generic provider failure", 429, { code: "insufficient_quota" })),
		).toBe(false);
		expect(
			isAuthRetryableError(new ProviderHttpError("Generic provider failure", 429, { code: "rate_limit_error" })),
		).toBe(false);
		expect(isAuthRetryableError(Object.assign(new Error("429 too many requests"), { status: 429 }))).toBe(false);
		expect(isAuthRetryableError("Error: 401 unauthorized")).toBe(true);
		expect(isAuthRetryableError("Encountered invalidated oauth token for user, failing request")).toBe(true);
		expect(isAuthRetryableError(authError(403))).toBe(false);
		expect(isAuthRetryableError(authError(500))).toBe(false);
		expect(isAuthRetryableError(new Error("network blip"))).toBe(false);
		expect(isAuthRetryableError(undefined)).toBe(false);
	});
});

describe("withAuth", () => {
	it("runs a single attempt for a static string key (no retry)", async () => {
		const keys: Array<string | undefined> = [];
		const result = await withAuth("static-key", async key => {
			keys.push(key);
			return `ok:${key}`;
		});
		expect(result).toBe("ok:static-key");
		expect(keys).toEqual(["static-key"]);
	});

	it("throws when a static key is missing", async () => {
		await expect(withAuth(undefined, async () => "never", { missingKeyMessage: "no key for foo" })).rejects.toThrow(
			"no key for foo",
		);
	});

	it("surfaces the second 401 without resolving a third credential", async () => {
		const attempted: string[] = [];
		const denied = authError();
		await expect(withAuth(
			() => String(attempted.length),
			async key => {
				attempted.push(key);
				throw attempted.length === 1 ? authError() : denied;
			},
		)).rejects.toBe(denied);
		expect(attempted).toEqual(["0", "1"]);
	});

	it("does not replay a rejected request on a different stored login", async () => {
		const denied = authError();
		await expect(withAuth(
			ctx => ctx.error ? { apiKey: "other", credentialId: 2 } : { apiKey: "first", credentialId: 1 },
			async key => {
				if (key === "first") throw denied;
				return key;
			},
		)).rejects.toBe(denied);
	});

	it("refreshes the same login first when a 403 says the OAuth token was revoked", async () => {
		const revoked = Object.assign(
			new Error(
				'403 {"type":"error","error":{"type":"permission_error","message":"OAuth token has been revoked. Please obtain a new token or refresh your existing token."}}',
			),
			{ status: 403 },
		);
		const contexts: ApiKeyResolveContext[] = [];
		const result = await withAuth(
			ctx => {
				contexts.push(ctx);
				return ctx.error === undefined ? "revoked-key" : "refreshed-key";
			},
			async key => {
				if (key === "revoked-key") throw revoked;
				return "success";
			},
		);

		expect(result).toBe("success");
		expect(contexts[1]?.previousKey).toBe("revoked-key");
		expect(refreshReasonFor(revoked)).toBe("auth-recovery");
		expect(refreshReasonFor(authError(403))).toBeUndefined();
	});

	it("leaves a 403 concurrency cap to the transient retry layer", async () => {
		const keys: string[] = [];
		const contexts: ApiKeyResolveContext[] = [];
		const pool = ["k0", "k1", "k2", "k3"];
		let resolveIndex = 0;
		const concurrencyCap = Object.assign(new Error("concurrent requests limit reached"), { status: 403 });

		await expect(
			withAuth(
				ctx => {
					contexts.push(ctx);
					return ctx.error === undefined ? pool[0] : pool[++resolveIndex];
				},
				async key => {
					keys.push(key);
					throw concurrencyCap;
				},
			),
		).rejects.toBe(concurrencyCap);

		// The outer transient retry/backoff layer owns concurrency caps. The auth
		// retry layer must not refresh or select a sibling credential.
		expect(keys).toEqual(["k0"]);
		expect(contexts.map(ctx => ctx.error)).toEqual([undefined]);
	});

	it("does not attempt a retry key resolved after abort", async () => {
		const controller = new AbortController();
		const keys: string[] = [];
		const original = authError();

		await expect(
			withAuth(
				ctx => {
					if (ctx.error === undefined) return "k0";
					controller.abort();
					return "k1";
				},
				async key => {
					keys.push(key);
					throw original;
				},
				{ signal: controller.signal },
			),
		).rejects.toBe(original);
		expect(keys).toEqual(["k0"]);
	});

	it("stops retrying when the resolver returns undefined", async () => {
		const keys: string[] = [];
		const original = authError();
		await expect(
			withAuth(
				ctx => (ctx.error === undefined ? "k0" : undefined),
				async key => {
					keys.push(key);
					throw original;
				},
			),
		).rejects.toBe(original);
		expect(keys).toEqual(["k0"]);
	});

	it("does not re-attempt when the re-resolved key is unchanged", async () => {
		const keys: string[] = [];
		const original = authError();
		await expect(
			withAuth(
				() => "same",
				async key => {
					keys.push(key);
					throw original;
				},
			),
		).rejects.toBe(original);
		expect(keys).toEqual(["same"]);
	});

	it("propagates non-auth errors without retrying", async () => {
		const keys: string[] = [];
		const boom = new Error("network blip");
		await expect(
			withAuth(
				ctx => (ctx.error === undefined ? "k0" : "k1"),
				async key => {
					keys.push(key);
					throw boom;
				},
			),
		).rejects.toBe(boom);
		expect(keys).toEqual(["k0"]);
	});

	it("surfaces a thrown credential resolver instead of reporting a missing key", async () => {
		const cause = new Error("fetch failed: ECONNRESET");
		await expect(
			withAuth(
				async () => {
					throw cause;
				},
				async () => "never",
			),
		).rejects.toMatchObject({ name: "ConfigurationError", cause });
	});

	it("keeps a MissingApiKeyError thrown by the resolver", async () => {
		const missing = new MissingApiKeyError("openai");
		await expect(
			withAuth(
				async () => {
					throw missing;
				},
				async () => "never",
			),
		).rejects.toBe(missing);
	});

	it("still reports a missing key when the resolver resolves without a credential", async () => {
		await expect(
			withAuth(
				async () => undefined,
				async () => "never",
			),
		).rejects.toThrow(MissingApiKeyError);
		await expect(
			withAuth(
				async () => "",
				async () => "never",
			),
		).rejects.toThrow(MissingApiKeyError);
	});

	it("keeps the original auth error when the resolver throws during refresh", async () => {
		const keys: string[] = [];
		const original = authError();
		await expect(
			withAuth(
				ctx => {
					if (ctx.error === undefined) return "k0";
					throw new Error("broker unreachable");
				},
				async key => {
					keys.push(key);
					throw original;
				},
			),
		).rejects.toBe(original);
		expect(keys).toEqual(["k0"]);
	});

	it("honors a custom isAuthError classifier", async () => {
		const keys: string[] = [];
		const result = await withAuth(
			ctx => (ctx.error === undefined ? "k0" : "k1"),
			async key => {
				keys.push(key);
				if (key === "k0") throw new Error("CUSTOM_RETRY");
				return "ok";
			},
			{ isAuthError: error => error instanceof Error && error.message === "CUSTOM_RETRY" },
		);
		expect(result).toBe("ok");
		expect(keys).toEqual(["k0", "k1"]);
	});
});

describe("withOAuthAccess", () => {
	type FakeStorage = OAuthAccessSource & {
		calls: Array<{ forceRefresh: boolean | undefined }>;
	};

	function fakeStorage(tokens: { initial?: OAuthAccess; forced?: OAuthAccess }): FakeStorage {
		const storage: FakeStorage = {
			calls: [],
			oauth: {
				async access(_provider, _sessionId, options) {
					storage.calls.push({ forceRefresh: options?.forceRefresh });
					if (options?.forceRefresh) return tokens.forced;
					return tokens.initial;
				},
			},
		};
		return storage;
	}

	const access = (token: string, extra?: Partial<OAuthAccess>): OAuthAccess => ({
		accessToken: token,
		...extra,
	});

	it("returns the first attempt without extra resolves", async () => {
		const storage = fakeStorage({ initial: access("t1") });
		const result = await withOAuthAccess(storage, "prov", async a => `ok:${a.accessToken}`);
		expect(result).toBe("ok:t1");
		expect(storage.calls).toEqual([{ forceRefresh: undefined }]);
	});

	it("uses the seed for the initial attempt and skips the initial resolve", async () => {
		const storage = fakeStorage({ initial: access("t1") });
		const result = await withOAuthAccess(storage, "prov", async a => a.accessToken, {
			seed: access("seeded"),
		});
		expect(result).toBe("seeded");
		expect(storage.calls).toEqual([]);
	});

	it("force-refreshes the same account on 401, carrying identity metadata", async () => {
		const storage = fakeStorage({
			initial: access("stale"),
			forced: access("fresh", { accountId: "acc-2", projectId: "proj-2" }),
		});
		const attempts: OAuthAccess[] = [];
		const result = await withOAuthAccess(storage, "prov", async a => {
			attempts.push(a);
			if (a.accessToken === "stale") throw authError();
			return a.projectId;
		});
		expect(result).toBe("proj-2");
		expect(attempts.map(a => a.accessToken)).toEqual(["stale", "fresh"]);
		expect(storage.calls).toEqual([{ forceRefresh: undefined }, { forceRefresh: true }]);
	});

	it("allows one token-refresh replay without rotating to a sibling", async () => {
		const storage = fakeStorage({
			initial: access("stale", { credentialId: 7 }),
			forced: access("fresh", { credentialId: 7 }),
		});
		const firstError = new OAuthError("First token expired before request", {
			kind: "token-refresh",
			provider: "prov",
		});
		const secondError = new OAuthError("Refreshed token also expired before request", {
			kind: "token-refresh",
			provider: "prov",
		});
		const attempts: string[] = [];
		await expect(
			withOAuthAccess(storage, "prov", async a => {
				attempts.push(a.accessToken);
				throw attempts.length === 1 ? firstError : secondError;
			}),
		).rejects.toBe(secondError);

		expect(attempts).toEqual(["stale", "fresh"]);
		expect(storage.calls).toEqual([{ forceRefresh: undefined }, { forceRefresh: true }]);
	});

	it("honors a token-refresh request after an earlier 401 refresh", async () => {
		const attempts: string[] = [];
		const calls: Array<{ forceRefresh: boolean | undefined }> = [];
		const forced = [access("fresh-but-expired", { credentialId: 7 }), access("renewed", { credentialId: 7 })];
		const storage: OAuthAccessSource = {
			oauth: {
				async access(_provider, _sessionId, options) {
					calls.push({ forceRefresh: options?.forceRefresh });
					if (options?.forceRefresh) return forced.shift();
					return access("stale", { credentialId: 7 });
				},
			},
		};
		const refreshRequest = new OAuthError("Refreshed token expired before request", {
			kind: "token-refresh",
			provider: "prov",
		});

		const result = await withOAuthAccess(storage, "prov", async a => {
			attempts.push(a.accessToken);
			if (a.accessToken === "stale") throw authError();
			if (a.accessToken === "fresh-but-expired") throw refreshRequest;
			return "ok";
		});

		expect(result).toBe("ok");
		expect(attempts).toEqual(["stale", "fresh-but-expired", "renewed"]);
		expect(calls).toEqual([{ forceRefresh: undefined }, { forceRefresh: true }, { forceRefresh: true }]);
	});

	it("never refreshes an exhausted login", async () => {
		const storage = fakeStorage({ initial: access("limited"), forced: access("renewed") });
		const quota = usageLimitError();
		await expect(withOAuthAccess(storage, "prov", async () => { throw quota; })).rejects.toBe(quota);
		expect(storage.calls).toEqual([{ forceRefresh: undefined }]);
	});

	it("propagates non-auth errors immediately and surfaces the last auth error when exhausted", async () => {
		const boom = new Error("syntax error");
		await expect(
			withOAuthAccess(fakeStorage({ initial: access("t1") }), "prov", async () => {
				throw boom;
			}),
		).rejects.toBe(boom);

		const dead = authError();
		await expect(
			withOAuthAccess(fakeStorage({ initial: access("t1") }), "prov", async () => {
				throw dead;
			}),
		).rejects.toBe(dead);
	});

	it("throws the missing-access message when no credential resolves", async () => {
		await expect(
			withOAuthAccess(fakeStorage({}), "prov", async () => "never", {
				missingAccessMessage: "no codex account",
			}),
		).rejects.toThrow("no codex account");
	});
});
