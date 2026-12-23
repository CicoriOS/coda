import { formatDuration } from "./format";
import { createI18n, resolveLocale } from "@cicorios/i18n";
import en from "@cicorios/i18n/messages/en/coda.json" with { type: "json" };
import enCommon from "@cicorios/i18n/messages/en/common.json" with { type: "json" };
import zh from "@cicorios/i18n/messages/zh-Hans/coda.json" with { type: "json" };
import zhCommon from "@cicorios/i18n/messages/zh-Hans/common.json" with { type: "json" };

import locale0 from "@cicorios/i18n/messages/yue-Hant/coda.json" with { type: "json" };
import common0 from "@cicorios/i18n/messages/yue-Hant/common.json" with { type: "json" };
import locale1 from "@cicorios/i18n/messages/zh-Hant/coda.json" with { type: "json" };
import common1 from "@cicorios/i18n/messages/zh-Hant/common.json" with { type: "json" };
import locale2 from "@cicorios/i18n/messages/ru/coda.json" with { type: "json" };
import common2 from "@cicorios/i18n/messages/ru/common.json" with { type: "json" };
import locale3 from "@cicorios/i18n/messages/uk/coda.json" with { type: "json" };
import common3 from "@cicorios/i18n/messages/uk/common.json" with { type: "json" };
import locale4 from "@cicorios/i18n/messages/uz-Latn/coda.json" with { type: "json" };
import common4 from "@cicorios/i18n/messages/uz-Latn/common.json" with { type: "json" };
import locale5 from "@cicorios/i18n/messages/kk-Cyrl/coda.json" with { type: "json" };
import common5 from "@cicorios/i18n/messages/kk-Cyrl/common.json" with { type: "json" };
import locale6 from "@cicorios/i18n/messages/tr/coda.json" with { type: "json" };
import common6 from "@cicorios/i18n/messages/tr/common.json" with { type: "json" };

/** Coda stays on the base locales; RTL (Arabic) is enabled per product only. */
export const CATALOG_LOCALES = ["zh-Hans", "en", "yue-Hant", "zh-Hant", "ru", "uk", "uz-Latn", "kk-Cyrl", "tr"] as const;
export type CatalogLocale = (typeof CATALOG_LOCALES)[number];
export function isCatalogLocale(value: string): value is CatalogLocale {
	return (CATALOG_LOCALES as readonly string[]).includes(value);
}
export const languageNames: Record<CatalogLocale, string> = {
	"zh-Hans": "简体中文",
	"en": "English",
	"yue-Hant": "繁体中文（粤）",
	"zh-Hant": "繁體中文",
	"ru": "Русский",
	"uk": "Українська",
	"uz-Latn": "Oʻzbekcha",
	"kk-Cyrl": "Қазақша",
	"tr": "Türkçe",
};
export const CHORUS = "Cicori Chorus";
export type CodaMessage = keyof typeof zh | keyof typeof zhCommon;
export type LocalePreference = CatalogLocale | "system";

const messages = {
	en: { ...enCommon, ...en },
	"zh-Hans": { ...zhCommon, ...zh },
	"yue-Hant": { ...common0, ...locale0 },
	"zh-Hant": { ...common1, ...locale1 },
	"ru": { ...common2, ...locale2 },
	"uk": { ...common3, ...locale3 },
	"uz-Latn": { ...common4, ...locale4 },
	"kk-Cyrl": { ...common5, ...locale5 },
	"tr": { ...common6, ...locale6 },
};
const strict = process.env.NODE_ENV === "test";
const catalogs = Object.fromEntries(CATALOG_LOCALES.map(locale => [locale, createI18n({ locale, messages, strict })]));
// Translate only static templates, never values supplied by users.
const internationalChinese = createI18n({
	locale: "zh-Hans", strict,
	messages: { "zh-Hans": Object.fromEntries(Object.entries(messages["zh-Hans"]).map(([key, value]) =>
		[key, value.replaceAll("词元", "Token")])) },
});
export function isMainland(): boolean {
	return Reflect.get(globalThis, Symbol.for("cicori.mainland")) === true;
}

export function systemLocale(env: NodeJS.ProcessEnv, fallback: string): CatalogLocale {
	const base = isCatalogLocale(fallback) ? fallback : "zh-Hans";
	const matched = resolveLocale("system", env.LC_ALL || env.LC_MESSAGES || env.LANG || fallback, base);
	return isCatalogLocale(matched) ? matched : base;
}

// The CLI and its separately bundled extension share the preference, not a copy of the settings store.
const localeKey = Symbol.for("cicori.locale");
const detected = strict ? "en" : systemLocale(process.env, process.platform === "win32" || process.platform === "darwin" ? Intl.DateTimeFormat().resolvedOptions().locale : "");
export function codaLocale(): CatalogLocale {
	return isMainland() ? "zh-Hans" : Reflect.get(globalThis, localeKey) ?? detected;
}

export function setCodaLocale(preference: LocalePreference): void {
	const next = isCatalogLocale(preference) ? preference : detected;
	if (next === Reflect.get(globalThis, localeKey)) return;
	Reflect.set(globalThis, localeKey, next);
	Reflect.get(globalThis, Symbol.for("cicori.refreshLocale"))?.();
}

export type Translate = (key: CodaMessage, params?: Record<string, string | number>) => string;
export type TranslatePlural = (key: CodaMessage, count: number, params?: Record<string, string | number>) => string;

export function translator(locale: CatalogLocale): Translate {
	if (isMainland()) return catalogs["zh-Hans"]!.t;
	return locale === "zh-Hans" ? internationalChinese.t : catalogs[locale]!.t;
}

export function pluralTranslator(locale: CatalogLocale): TranslatePlural {
	if (isMainland()) return catalogs["zh-Hans"]!.tp;
	return locale === "zh-Hans" ? internationalChinese.tp : catalogs[locale]!.tp;
}

export const t: Translate = (key, params) => translator(codaLocale())(key, params);
export const tp: TranslatePlural = (key, count, params) => pluralTranslator(codaLocale())(key, count, params);

/** Resolve an optional catalog entry for a schema id; extension metadata stays verbatim. */
export function catalogText(key: string, fallback: string): string {
	const locale = codaLocale();
	return catalogs[locale]!.has(key) ? translator(locale)(key as CodaMessage) : fallback;
}

/** Keep the shared rounding rules and localize units only on display surfaces. */
export function formatUiDuration(ms: number): string {
	const compact = formatDuration(ms);
	if (codaLocale() === "en") return compact;
	return compact.replace(/ms|[smhd]/g, unit => t(`coda.duration.${unit}` as CodaMessage));
}
