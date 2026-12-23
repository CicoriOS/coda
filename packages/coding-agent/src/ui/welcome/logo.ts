import { type ColorDepth, fgSgr } from "@oh-my-pi/pi-tui/theme/color";
import { currentTheme } from "@oh-my-pi/pi-tui/theme/runtime";
import { mixHex } from "@oh-my-pi/pi-utils/color";

/**
 * Cicori Coda: two facing folds in half-blocks.
 * The lowercase wordmark begins on the second row.
 */
export const LOGO: readonly string[] = [
	"     ▄█▄    ",
	"   ▄██▀██▄  ",
	" ▄██▀   ▀██▄",
	" ▀▀       ▀▀",
	"   ▀█▄ ▄█▀  ",
	"     ▀█▀    ",
];

/** Columns of {@link LOGO}. */
export const LOGO_WIDTH = 12;

/** Lowercase coda, aligned with the two folds. */
export const WORDMARK: readonly string[] = ["            █","▄▀▀ ▄▀▀▄ ▄▀▀█ ▄▀▀▄","▀▄▄ ▀▄▄▀ ▀▄▄█ ▀▄▄█"];

/** Columns of {@link WORDMARK}. */
export const WORDMARK_WIDTH = 18;

// Each gradient is reused across cells and intro frames at a given depth and account color.
const ramps = new Map<string, string[]>();
function gradient(depth: ColorDepth): string[] {
	const accent = currentTheme().hex("accent");
	const key = accent + depth;
	let ramp = ramps.get(key);
	if (!ramp) {
		ramp = Array.from({ length: 101 }, (_, i) => fgSgr(mixHex(accent, "#ffffff", i / 100), depth));
		ramps.set(key, ramp);
	}
	return ramp;
}
/** Half-width of the highlight band along the diagonal. */
const SHINE_HALF_WIDTH = 0.18;

/** A white highlight band: `strength` in [0, 1] at diagonal position `pos`. */
export interface Shine {
	readonly strength: number;
	readonly pos: number;
}

/** Foreground SGR of the gradient at diagonal position `t` in [0, 1], under an optional highlight. */
function gradientSgr(t: number, ramp: readonly string[], shine?: Shine): string {
	const intensity =
		shine && shine.strength > 0 ? Math.max(0, 1 - Math.abs(t - shine.pos) / SHINE_HALF_WIDTH) * shine.strength : 0;
	const tint = 0.35 * Math.abs(2 * t - 1);
	return ramp[Math.round(100 * (tint + (1 - tint) * intensity))]!;
}

/** `art` painted with the gradient running top-left to bottom-right, shifted by `phase` (wrapping at 1). */
export function gradientArt(art: readonly string[], depth: ColorDepth, phase = 0, shine?: Shine): string[] {
	const ramp = gradient(depth);
	const width = Math.max(...art.map(row => row.length));
	const xSpan = Math.max(1, width - 1);
	const ySpan = Math.max(1, art.length - 1);
	const shift = ((phase % 1) + 1) % 1;
	return art.map((row, y) => {
		let out = "";
		for (let x = 0; x < row.length; x++) {
			const ch = row[x]!;
			if (ch === " ") {
				out += ch;
				continue;
			}
			const base = (x / xSpan + y / ySpan) / 2;
			out += `${gradientSgr(shift === 0 ? base : (base + shift) % 1, ramp, shine)}${ch}\x1b[0m`;
		}
		return out;
	});
}

/** Length of the intro animation. */
export const INTRO_MS = 3000;
/** Full gradient turns the intro sweeps through. */
const INTRO_SWEEPS = 2.5;
/** Times the highlight crosses the logo during the intro. */
const INTRO_SHINE_PASSES = 3;

/** The logo at intro progress `progress` in [0, 1): an eased-out sweep and a fading highlight; at 1, the resting logo. */
export function introLogo(progress: number, depth: ColorDepth): string[] {
	if (progress >= 1) return gradientArt(LOGO, depth);
	const eased = 1 - (1 - progress) ** 3;
	const phase = ((((1 - eased) * INTRO_SWEEPS) % 1) + 1) % 1;
	const pos = (((progress * INTRO_SHINE_PASSES) % 1) + 1) % 1;
	return gradientArt(LOGO, depth, phase, { strength: (1 - eased) ** 1.5, pos });
}
