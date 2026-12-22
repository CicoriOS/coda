import { afterEach, describe, expect, it } from "bun:test";
import { AuthStorage } from "@oh-my-pi/pi-ai/auth-storage";

describe("AuthStorage keys.peek", () => {
	const storages: AuthStorage[] = [];
	afterEach(() => {
		for (const storage of storages) storage.close();
		storages.length = 0;
	});

	it("does not return an expired access token", async () => {
		const storage = await AuthStorage.create(":memory:");
		storages.push(storage);
		const now = Date.now();
		await storage.credentials.set("cursor", { type: "oauth", access: "expired-a", refresh: "refresh-a", expires: now - 60_000 });

		expect(await storage.keys.peek("cursor")).toBeUndefined();
	});
});
