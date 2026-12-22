import type { Scorer } from "./types";

export const SCORE_FREE_SCORER: Scorer = { scoreFree: true, score: async () => null };
