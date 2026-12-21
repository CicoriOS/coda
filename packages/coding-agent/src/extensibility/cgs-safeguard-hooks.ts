/** Private CGS safeguard hooks registered by the CGS extension (ADR 0059, patch P20). */

export const CGS_EXECUTION_ENV_HOOK = Symbol.for("cgscli.executionEnv");
export const CGS_TOOL_TIMEOUT_PAUSE_HOOK = Symbol.for("cgscli.withToolTimeoutPause");
export const CGS_SAFEGUARD_LANGUAGE_KEY = Symbol.for("cgscli.safeguardLanguage");
export const CICORI_SLOT_ENV_NAMES = [
	"CICORI_SLOT_1",
	"CICORI_SLOT_2",
	"CICORI_SLOT_3",
	"CICORI_SLOT_4",
	"CICORI_SLOT_5",
	"CICORI_SLOT_6",
	"CICORI_SLOT_7",
	"CICORI_SLOT_8",
	"CICORI_SLOT_9",
	"CICORI_SLOT_10",
] as const;

const SLOT_ALLOWLIST: Record<string, true> = Object.fromEntries(CICORI_SLOT_ENV_NAMES.map(name => [name, true]));

/** Active CICORI_SLOT_1..10 string entries provided by the extension; ignores non-slot keys (PATH, LD_PRELOAD, etc.). */
export function readCgsExecutionSlotEnv(): Record<string, string> {
	const hook = Reflect.get(globalThis, CGS_EXECUTION_ENV_HOOK);
	if (typeof hook !== "function") return {};
	let raw: unknown;
	try {
		raw = hook();
	} catch {
		return {};
	}
	if (!raw || typeof raw !== "object" || Array.isArray(raw)) return {};
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(raw)) {
		if (Object.hasOwn(SLOT_ALLOWLIST, key) && typeof value === "string") {
			out[key] = value;
		}
	}
	return out;
}

/**
 * Full CICORI_SLOT_1..10 patch (`string` for active slots, `null` for cleared slots) when the hook is registered;
 * empty object when no CGS extension registered the hook (leaving stock omp environments untouched).
 */
export function readCgsExecutionSlotPatch(): Record<string, string | null> {
	const hook = Reflect.get(globalThis, CGS_EXECUTION_ENV_HOOK);
	if (typeof hook !== "function") return {};
	const active = readCgsExecutionSlotEnv();
	const patch: Record<string, string | null> = {};
	for (const key of CICORI_SLOT_ENV_NAMES) {
		patch[key] = Object.hasOwn(active, key) ? active[key]! : null;
	}
	return patch;
}

export function isCgsSlotEnvName(key: string): boolean {
	return Object.hasOwn(SLOT_ALLOWLIST, key);
}

export function readCgsSafeguardLanguage(): string | null {
	const value = Reflect.get(globalThis, CGS_SAFEGUARD_LANGUAGE_KEY);
	return typeof value === "string" && value.trim() ? value : null;
}

export function setCgsSafeguardLanguage(language: string | null): void {
	if (language === null || language.trim().toLowerCase() === "english") {
		Reflect.deleteProperty(globalThis, CGS_SAFEGUARD_LANGUAGE_KEY);
		return;
	}
	Reflect.set(globalThis, CGS_SAFEGUARD_LANGUAGE_KEY, language.trim());
}
