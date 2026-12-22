import { afterEach, describe, expect, it } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";

describe("AuthStorage keys.peek", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	it("does not peek at a sibling when the current login has expired", async () => {
		const storage = await AuthStorage.create(":memory:");
		storages.push(storage);
		const now = Date.now();
		await storage.credentials.set("cursor", [
			{ type: "oauth", access: "expired-a", refresh: "refresh-a", expires: now - 60_000 },
			{ type: "oauth", access: "live-b", refresh: "refresh-b", expires: now + 3_600_000 },
			{ type: "oauth", access: "live-c", refresh: "refresh-c", expires: now + 3_600_000 },
		]);

		expect(await storage.keys.peek("cursor")).toBeUndefined();
		expect(await storage.keys.peek("cursor", { includeExpired: true })).toBe("expired-a");
	});
});
