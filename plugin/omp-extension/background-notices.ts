import { CHORUS, t } from "../../packages/utils/src/coda-i18n";
import { diagnosticFields, type DiagnosticSink } from "../../packages/connect/src/diagnostics.ts";

type Issue = "account-sync" | "live-registration";
type Ui = { notify(message: string, level: "warning"): void };

type Notice = Issue | "expired";

export function createBackgroundNotices(warn: DiagnosticSink) {
  let ui: Ui | undefined;
  let closed = false;
  const issues = new Map<Issue, Notice>();

  function show(notice: Notice): void {
    const message = notice === "expired" ? t("coda.auth.expired", { brand: CHORUS })
      : notice === "account-sync" ? t("coda.auth.syncFailed", { brand: "Cicori Coda" })
      : t("coda.conduit.registration", { brand: "Cicori Conduit" });
    try {
      ui?.notify(message, "warning");
    } catch (error) {
      warn("Cicori Coda: TUI notification failed", diagnosticFields(error));
    }
  }

  return {
    log(event: string, error: unknown) {
      warn(`Cicori Coda: ${event}`, diagnosticFields(error));
    },
    attach(localUi: Ui) {
      const first = !ui;
      ui = localUi;
      closed = false;
      if (first) for (const message of issues.values()) show(message);
    },
    detach() {
      closed = true;
      ui = undefined;
      issues.clear();
    },
    report(issue: Issue, error: unknown) {
      const fields = diagnosticFields(error);
      warn(`Cicori Coda: ${issue}`, fields);
      if (closed) return;
      const message = issue === "account-sync" && (fields.kind === "credentials_revoked" || fields.status === 401)
        ? "expired" : issue;
      if (issues.get(issue) === message) return;
      issues.set(issue, message);
      show(message);
    },
    recover(issue: Issue) {
      issues.delete(issue);
    },
  };
}
