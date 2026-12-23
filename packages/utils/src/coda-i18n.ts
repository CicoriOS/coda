import { formatDuration } from "./format";
import { type CatalogLocale, createI18n, resolveLocale } from "@cicorios/i18n";
import en from "@cicorios/i18n/messages/en/coda.json" with { type: "json" };
import enCommon from "@cicorios/i18n/messages/en/common.json" with { type: "json" };
import zh from "@cicorios/i18n/messages/zh-Hans/coda.json" with { type: "json" };
import zhCommon from "@cicorios/i18n/messages/zh-Hans/common.json" with { type: "json" };

export const CHORUS = "Cicori Chorus";
export type CodaMessage = keyof typeof zh | keyof typeof zhCommon;
export type LocalePreference = CatalogLocale | "system";

const messages = { en: { ...enCommon, ...en }, "zh-Hans": { ...zhCommon, ...zh } };
const strict = process.env.NODE_ENV === "test";
const catalogs = {
	en: createI18n({ locale: "en", messages, strict }),
	"zh-Hans": createI18n({ locale: "zh-Hans", messages, strict }),
};

export function systemLocale(env: NodeJS.ProcessEnv, fallback: string): CatalogLocale {
	return resolveLocale("system", env.LC_ALL || env.LC_MESSAGES || env.LANG || fallback, "en");
}

// The CLI and its separately bundled extension share the preference, not a copy of the settings store.
const localeKey = Symbol.for("cicori.locale");
const detected = strict ? "en" : systemLocale(process.env, Intl.DateTimeFormat().resolvedOptions().locale);
export function codaLocale(): CatalogLocale {
	return Reflect.get(globalThis, localeKey) ?? detected;
}

export function setCodaLocale(preference: LocalePreference): void {
	const next = resolveLocale(preference, detected, "en");
	if (next === codaLocale()) return;
	Reflect.set(globalThis, localeKey, next);
	Reflect.get(globalThis, Symbol.for("cicori.refreshLocale"))?.();
}

export type Translate = (key: CodaMessage, params?: Record<string, string | number>) => string;

export function translator(locale: CatalogLocale): Translate {
	return catalogs[locale].t;
}

export const t: Translate = (key, params) => translator(codaLocale())(key, params);

/** Resolve an optional catalog entry for a schema id; extension metadata stays verbatim. */
export function catalogText(key: string, fallback: string): string {
	const catalog = catalogs[codaLocale()];
	return catalog.has(key) ? catalog.t(key) : fallback;
}

/** Keep the shared rounding rules and localize units only on display surfaces. */
export function formatUiDuration(ms: number): string {
	const compact = formatDuration(ms);
	if (codaLocale() === "en") return compact;
	return compact.replace(/ms|[smhd]/g, unit => t(`coda.duration.${unit}` as CodaMessage));
}
