import type { Provider } from "../types";
import type { CredentialRankingStrategy } from "../usage";

/** Resolves the usage-based ranking strategy for a provider. */
export type RankingStrategyResolver = (provider: Provider) => CredentialRankingStrategy | undefined;
