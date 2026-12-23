import { describe, expect, it } from "bun:test";
import { AnthropicApiError } from "@oh-my-pi/pi-ai/providers/anthropic-client";
import { AnthropicUserProfilesClient, type UserProfile } from "@oh-my-pi/pi-ai/providers/anthropic-user-profiles";

const profile: UserProfile = {
	type: "user_profile",
	id: "uprof_123",
	created_at: "2026-09-04T00:00:00Z",
	updated_at: "2026-09-04T00:00:00Z",
	metadata: { tier: "pro" },
	trust_grants: { inference: { status: "active" } },
	external_user_details: {
		account_status: "active",
		country: "US",
		email_hash: null,
		entity_type: "individual",
		name_hash: null,
		onboarded_at: null,
		reference_id: "customer-123",
	},
};

function json(body: unknown, status = 200): Response {
	return Response.json(body, { status });
}

describe("AnthropicUserProfilesClient", () => {
	it("creates a profile with workspace, beta and API-key auth and parses the response", async () => {
		const requests: Array<{ method: string; url: string; headers: Headers; body: unknown }> = [];
		const upstream = Bun.serve({
			port: 0,
			fetch: async request => {
				requests.push({
					method: request.method,
					url: request.url,
					headers: new Headers(request.headers),
					body: await request.json(),
				});
				return json(profile);
			},
		});
		try {
			const client = new AnthropicUserProfilesClient({ apiKey: "sk-test", baseURL: upstream.url.toString() });
			const result = await client.createUserProfile(
				{ name: "Alice", external_user_details: { reference_id: "customer-123" } },
				{ workspaceId: "wrkspc_test" },
			);
			expect(result).toEqual(profile);
			const request = requests[0]!;
			expect(request.method).toBe("POST");
			expect(new URL(request.url).pathname).toBe("/v1/user_profiles");
			expect(request.headers.get("anthropic-beta")).toBe("user-profiles-2026-09-04");
			expect(request.headers.get("anthropic-version")).toBe("2023-06-01");
			expect(request.headers.get("anthropic-workspace-id")).toBe("wrkspc_test");
			expect(request.headers.get("x-api-key")).toBe("sk-test");
			expect(request.body).toEqual({ name: "Alice", external_user_details: { reference_id: "customer-123" } });
		} finally {
			upstream.stop(true);
		}
	});

	it("follows next_page cursors and supports retrieve, update, and enrollment URL", async () => {
		const requests: Array<{ method: string; path: string; body: unknown }> = [];
		const upstream = Bun.serve({
			port: 0,
			fetch: async request => {
				const url = new URL(request.url);
				requests.push({
					method: request.method,
					path: `${url.pathname}${url.search}`,
					body: request.method === "GET" ? null : await request.text(),
				});
				if (url.pathname.endsWith("/enrollment_url"))
					return json({
						type: "enrollment_url",
						expires_at: "2026-09-05T00:00:00Z",
						url: "https://example.com/enroll",
					});
				if (url.pathname !== "/v1/user_profiles") return json(profile);
				return json({
					data: url.searchParams.has("page") ? [] : [profile],
					next_page: url.searchParams.has("page") ? null : "next cursor",
				});
			},
		});
		try {
			const client = new AnthropicUserProfilesClient({ authToken: "bearer", baseURL: upstream.url.toString() });
			const pages = [];
			for await (const page of client.iterateUserProfilePages({ limit: 3, order: "asc", order_by: "name" }))
				pages.push(page);
			expect(pages).toEqual([
				{ data: [profile], next_page: "next cursor" },
				{ data: [], next_page: null },
			]);
			expect(requests[0]?.path).toBe("/v1/user_profiles?limit=3&order=asc&order_by=name");
			expect(requests[1]?.path).toBe("/v1/user_profiles?limit=3&order=asc&order_by=name&page=next+cursor");
			expect(await client.getUserProfile(profile.id)).toEqual(profile);
			expect(await client.updateUserProfile(profile.id, { metadata: { tier: "" } })).toEqual(profile);
			expect(requests[3]?.body).toBe(JSON.stringify({ metadata: { tier: "" } }));
			expect(await client.createEnrollmentUrl(profile.id)).toEqual({
				type: "enrollment_url",
				expires_at: "2026-09-05T00:00:00Z",
				url: "https://example.com/enroll",
			});
			expect(requests[4]).toEqual({
				method: "POST",
				path: `/v1/user_profiles/${profile.id}/enrollment_url`,
				body: "",
			});
		} finally {
			upstream.stop(true);
		}
	});

	it("maps an API rejection to AnthropicApiError with status", async () => {
		const upstream = Bun.serve({
			port: 0,
			fetch: () => json({ type: "error", error: { type: "not_found_error", message: "Unknown user profile" } }, 404),
		});
		try {
			const client = new AnthropicUserProfilesClient({ apiKey: "sk-test", baseURL: upstream.url.toString() });
			const error = await client.getUserProfile("uprof_missing").catch(error => error);
			expect(error).toBeInstanceOf(AnthropicApiError);
			expect(error.status).toBe(404);
			expect(error.message).toContain("Unknown user profile");
		} finally {
			upstream.stop(true);
		}
	});
});
