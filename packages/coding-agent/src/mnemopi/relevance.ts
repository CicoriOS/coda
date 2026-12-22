import { type Judge, type ChoiceQuestion, judgeQuestions, renderQuestion } from "@oh-my-pi/pi-ai";
import { stripRetentionProtocolMarkers } from "../hindsight/content";
import questionFile from "../prompts/judge/memory-relevance.json" with { type: "json" };

const QUESTION = judgeQuestions(questionFile).relevance;

export interface RelevanceFilterOptions {
	/** The caller's cancellation: once it fires the judgment throws. */
	signal?: AbortSignal;
	/** Bound on the whole judgment. */
	timeoutMs: number;
}

/**
 * Asks the judge which `candidates` are relevant to `task` and returns those it answered `relevant`;
 * `irrelevant`, `uncertain` and unanswered candidates are dropped. The judge reads each candidate as given.
 * A failed or timed-out batch throws.
 */
export async function filterRelevantMemories<T extends { content: string }>(
	task: string,
	candidates: readonly T[],
	judge: Judge,
	{ signal, timeoutMs }: RelevanceFilterOptions,
): Promise<T[]> {
	signal?.throwIfAborted();
	if (!task.trim() || candidates.length === 0) return [];
	const state: Record<string, string> = { task };
	const questions: Record<string, ChoiceQuestion> = {};
	for (const [index, candidate] of candidates.entries()) {
		const key = `candidate_${index}`;
		state[key] = stripRetentionProtocolMarkers(candidate.content) || candidate.content;
		questions[key] = renderQuestion(QUESTION, { candidate: key });
	}
	const timeout = AbortSignal.timeout(timeoutMs);
	const request = { signal: signal ? AbortSignal.any([signal, timeout]) : timeout };
	const { answers } = await judge.judge({ state, questions }, request);
	signal?.throwIfAborted();
	return candidates.filter((_, index) => {
		const answer = answers[`candidate_${index}`];
		return answer?.type === "choice" && answer.choice === "relevant";
	});
}
