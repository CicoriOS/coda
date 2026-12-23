import { expect, it } from "bun:test";
import { codaLocale, setCodaLocale, systemLocale, t } from "@oh-my-pi/pi-utils/coda-i18n";
import { lookupBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";

it("resolves the first available system locale and never guesses Chinese from an unrelated tag", () => {
	expect(systemLocale({ LC_ALL: "en_US", LC_MESSAGES: "zh_CN" }, "zh")).toBe("en");
	expect(systemLocale({ LC_ALL: "", LC_MESSAGES: "zh_CN.UTF-8", LANG: "C" }, "en")).toBe("zh-Hans");
	expect(systemLocale({ LANG: "zh-TW" }, "en")).toBe("zh-Hans");
	expect(systemLocale({}, "zh-Hans")).toBe("zh-Hans");
	expect(systemLocale({}, "")).toBe("en");
});

it("changes existing command descriptions and keeps a device code verbatim across languages", () => {
	const original = codaLocale();
	const login = lookupBuiltinSlashCommand("login")!;
	try {
		setCodaLocale("en");
		const before = login.description;
		setCodaLocale("zh-Hans");
		expect(login.description).not.toBe(before);
		expect(login.description).toContain("Cicori Chorus");
		expect(t("coda.auth.device", { code: "Q1-A7" })).toContain("Q1-A7");
	} finally {
		setCodaLocale(original);
	}
});
