import { afterEach, expect, test } from "bun:test";
import { getOAuthProviders, registerOAuthProvider, unregisterOAuthProvider } from "../src/registry/oauth";

afterEach(() => unregisterOAuthProvider("cgs"));

const cgs = { id: "cgs", name: "Cicori Chorus", login: async () => "k" } as never;

test("an extension-registered coda login is listed first; the other entries keep their order", () => {
	const before = getOAuthProviders().map(p => p.id);
	registerOAuthProvider(cgs);
	const after = getOAuthProviders().map(p => p.id);
	expect(after[0]).toBe("cgs");
	expect(after.slice(1)).toEqual(before);
});

test("without a coda login the list is unchanged", () => {
	const ids = getOAuthProviders().map(p => p.id);
	expect(ids).not.toContain("cgs");
});
