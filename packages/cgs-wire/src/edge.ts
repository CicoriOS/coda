/** ADR 0097. Only copy validated evidence, never peer text, into diagnostics or IPC. */
export interface EdgeEvidence {
  edge_code: number;
  origin?: "not_sent" | "unknown" | "granted" | "responded";
}

/** These outcomes end the logical invocation, not just the current route or model. */
export function isInferenceTerminal(code: unknown) {
  return code === "sensitive_word_blocked" || code === "sensitive_word_unavailable" ||
    code === "chorus_backpressure" || code === "empty_upstream_response" ||
    code === "gateway_replay_gap" || code === "gateway_stream_unknown" ||
    code === "gateway_upload_unknown" || code === "gateway_boot_changed" ||
    code === "gateway_seq_mismatch" || code === "upstream_execution_unknown";
}

export function edgeEvidence(value: unknown): EdgeEvidence | undefined {
  if (!value || typeof value !== "object" || !("edge_code" in value)) return;
  const { edge_code } = value;
  if (typeof edge_code !== "number" || !Number.isInteger(edge_code) || edge_code < 5000 || edge_code > 5100) return;
  const origin = "origin" in value ? value.origin : undefined;
  return origin === "not_sent" || origin === "unknown" || origin === "granted" || origin === "responded"
    ? { edge_code, origin } : { edge_code };
}
