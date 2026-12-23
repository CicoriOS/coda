import { expect, it } from "bun:test";
import { CATALOG_LOCALES, codaLocale, setCodaLocale, systemLocale, t } from "@oh-my-pi/pi-utils/coda-i18n";
import { lookupBuiltinSlashCommand } from "../src/slash-commands/builtin-registry";

it("resolves the first available system locale and never guesses Chinese from an unrelated tag", () => {
	expect(systemLocale({ LC_ALL: "en_US", LC_MESSAGES: "zh_CN" }, "zh")).toBe("en");
	expect(systemLocale({ LC_ALL: "", LC_MESSAGES: "zh_CN.UTF-8", LANG: "C" }, "en")).toBe("zh-Hans");
	expect(systemLocale({ LANG: "zh-TW" }, "en")).toBe("zh-Hant");
	expect(systemLocale({ LANG: "ar_SA" }, "en")).toBe("en");
	expect(CATALOG_LOCALES).not.toContain("ar");
	expect(systemLocale({}, "zh-Hans")).toBe("zh-Hans");
	expect(systemLocale({}, "")).toBe("zh-Hans");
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

it("locks mainland language and units without overwriting the international preference", () => {
	const region = Symbol.for("cicori.mainland");
	const previous = Reflect.get(globalThis, region);
	const original = codaLocale();
	try {
		Reflect.set(globalThis, region, false);
		setCodaLocale("zh-Hans");
		expect(t("coda.usage.tokens").trim()).toBe("Token");
		setCodaLocale("ru");
		Reflect.set(globalThis, region, true);
		expect(codaLocale()).toBe("zh-Hans");
		expect(t("coda.usage.tokens").trim()).toBe("词元");
		Reflect.set(globalThis, region, false);
		expect(codaLocale()).toBe("ru");
	} finally {
		setCodaLocale(original);
		if (previous === undefined) Reflect.deleteProperty(globalThis, region);
		else Reflect.set(globalThis, region, previous);
	}
});
