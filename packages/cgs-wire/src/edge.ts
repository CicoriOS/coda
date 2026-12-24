/** ADR 0097. Only copy validated evidence, never peer text, into diagnostics or IPC. */
export interface EdgeEvidence {
  edge_code: number;
  origin?: "not_sent" | "unknown" | "granted" | "responded";
}

export function edgeEvidence(value: unknown): EdgeEvidence | undefined {
  if (!value || typeof value !== "object" || !("edge_code" in value)) return;
  const { edge_code } = value;
  if (typeof edge_code !== "number" || !Number.isInteger(edge_code) || edge_code < 5000 || edge_code > 5100) return;
  const origin = "origin" in value ? value.origin : undefined;
  return origin === "not_sent" || origin === "unknown" || origin === "granted" || origin === "responded"
    ? { edge_code, origin } : { edge_code };
}
