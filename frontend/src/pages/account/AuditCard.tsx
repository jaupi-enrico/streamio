/**
 * Admin: the audit log — who changed what on this server, newest first.
 * Read-only; entries are written by the server and pruned by age.
 */
import { useCallback, useEffect, useState, type JSX } from "react";
import { api } from "../../lib/auth";
import { formatDateTime, tOr, useT } from "../../lib/i18n";

type Toast = (msg: string, type?: "success" | "error") => void;

interface Entry {
  id: string;
  at: string;
  actor_email: string | null;
  action: string;
  target_type: string | null;
  target_id: string | null;
  ip: string | null;
  meta: Record<string, unknown> | null;
}

interface Page {
  entries: Entry[];
  nextBefore: string | null;
}

const AREAS: { value: string; key: string }[] = [
  { value: "", key: "admin.audit.everything" },
  { value: "settings.", key: "admin.audit.settings" },
  { value: "library.", key: "admin.audit.library" },
  { value: "user.", key: "admin.audit.accounts" },
];

/** "settings.put /hosting-points/:id" → "Update · hosting points". The raw
 *  action is kept as the tooltip for anyone who wants it exact. */
function describe(action: string): string {
  const [area = "", rest = ""] = action.split(".", 2) as [string, string?];
  const [verb = "", route = ""] = (action.slice(area.length + 1) || rest).split(" ");
  const noun = route.replace(/^\//, "").replace(/\/:\w+/g, "").replace(/[-/]/g, " ").trim();
  const v = tOr(`admin.audit.verb.${verb}`, verb);
  return noun ? `${v} · ${noun}` : v;
}

function summary(e: Entry): string {
  const parts: string[] = [];
  const body = (e.meta?.body ?? null) as Record<string, unknown> | null;
  if (body) {
    for (const [k, v] of Object.entries(body)) {
      if (typeof v === "string" || typeof v === "number" || typeof v === "boolean") parts.push(`${k}: ${String(v).slice(0, 60)}`);
      if (parts.length === 3) break;
    }
  }
  if (e.target_id) parts.unshift(`#${e.target_id.slice(0, 8)}`);
  return parts.join(" · ");
}

export function AuditCard({ toast }: { toast: Toast }): JSX.Element {
  const { t } = useT();
  const [area, setArea] = useState("");
  const [entries, setEntries] = useState<Entry[]>([]);
  const [next, setNext] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);

  const load = useCallback(
    async (before?: string): Promise<void> => {
      setLoading(true);
      try {
        const qs = new URLSearchParams({ limit: "25" });
        if (area) qs.set("action", area);
        if (before) qs.set("before", before);
        const page = await api<Page>(`/api/settings/audit?${qs}`);
        setEntries((prev) => (before ? [...prev, ...page.entries] : page.entries));
        setNext(page.nextBefore);
      } catch (err) {
        toast((err as Error).message, "error");
      } finally {
        setLoading(false);
      }
    },
    [area, toast],
  );

  useEffect(() => {
    void load();
  }, [load]);

  return (
    <div className="card" id="auditCard">
      <div className="card-title">{t("admin.audit.title")}</div>
      <div className="filter-bar">
        <select className="field-input" aria-label={t("admin.audit.show")} value={area} onChange={(e) => setArea(e.target.value)}>
          {AREAS.map((a) => (
            <option key={a.value} value={a.value}>{t(a.key)}</option>
          ))}
        </select>
        <button className="btn btn-ghost btn-sm" disabled={loading} onClick={() => void load()}>
          {t("common.refresh")}
        </button>
      </div>

      {entries.length === 0 ? (
        <div className="field-hint">{loading ? t("common.loading") : t("admin.audit.empty")}</div>
      ) : (
        <div className="audit-scroll">
          <table className="audit-table">
            <thead>
              <tr><th>{t("admin.audit.when")}</th><th>{t("admin.audit.who")}</th><th>{t("admin.audit.what")}</th><th>{t("admin.audit.details")}</th></tr>
            </thead>
            <tbody>
              {entries.map((e) => (
                <tr key={e.id}>
                  <td className="audit-when">{formatDateTime(e.at)}</td>
                  <td>{e.actor_email ?? "—"}</td>
                  <td title={e.action}>{describe(e.action)}</td>
                  <td className="audit-detail">{summary(e)}</td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      )}
      {next ? (
        <div className="form-actions">
          <button className="btn btn-ghost btn-sm" disabled={loading} onClick={() => void load(next)}>
            {loading ? t("common.loading") : t("admin.audit.older")}
          </button>
        </div>
      ) : null}
    </div>
  );
}
