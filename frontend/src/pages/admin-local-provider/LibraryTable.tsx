/**
 * The library as a table: search, type/status filters, sortable columns and
 * bulk delete/retry — the view for a library too big to scan as a poster grid.
 * The grid stays for browsing; both read the same `titles` query.
 */
import { useMemo, useState, type JSX } from "react";
import { IconFilm } from "../../components/icons/icons";
import { formatDate, useT } from "../../lib/i18n";

export interface LibraryRow {
  id: string;
  media_type: "movie" | "tv";
  title: string;
  poster: string | null;
  released: string | null;
  created_at?: string;
  episode_count?: number;
  episode_ready?: number;
  episode_failed?: number;
  duration_seconds: number | null;
}

export interface RowState {
  cls: string;
  label: string;
}

type SortKey = "title" | "type" | "year" | "added" | "status";
type TypeFilter = "all" | "movie" | "tv";
type StatusFilter = "all" | "ready" | "working" | "failed" | "none";

/** Problems first when sorting by status: that is what an admin is looking for. */
const STATUS_ORDER: Record<string, number> = { failed: 0, working: 1, none: 2, ready: 3 };

interface Props<T extends LibraryRow> {
  rows: T[];
  stateOf: (row: T) => RowState;
  onOpen: (id: string) => void;
  onBulkDelete: (ids: string[]) => Promise<void>;
  onBulkRetry: (ids: string[]) => Promise<void>;
}

export function LibraryTable<T extends LibraryRow>({ rows, stateOf, onOpen, onBulkDelete, onBulkRetry }: Props<T>): JSX.Element {
  const { t } = useT();
  const [query, setQuery] = useState("");
  const [type, setType] = useState<TypeFilter>("all");
  const [status, setStatus] = useState<StatusFilter>("all");
  const [sort, setSort] = useState<{ key: SortKey; dir: 1 | -1 }>({ key: "added", dir: -1 });
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [busy, setBusy] = useState(false);

  const visible = useMemo(() => {
    const q = query.trim().toLowerCase();
    const filtered = rows.filter((r) => {
      if (type !== "all" && r.media_type !== type) return false;
      if (status !== "all" && stateOf(r).cls !== status) return false;
      return !q || r.title.toLowerCase().includes(q);
    });
    const cmp = (a: T, b: T): number => {
      switch (sort.key) {
        case "title":
          return a.title.localeCompare(b.title);
        case "type":
          return a.media_type.localeCompare(b.media_type) || a.title.localeCompare(b.title);
        case "year":
          return String(a.released ?? "").localeCompare(String(b.released ?? ""));
        case "status":
          return (STATUS_ORDER[stateOf(a).cls] ?? 9) - (STATUS_ORDER[stateOf(b).cls] ?? 9);
        default:
          return String(a.created_at ?? "").localeCompare(String(b.created_at ?? ""));
      }
    };
    return [...filtered].sort((a, b) => cmp(a, b) * sort.dir);
  }, [rows, query, type, status, sort, stateOf]);

  // A selection can outlive its rows (a delete, a refetch): only count what is still here.
  const rowIds = useMemo(() => new Set(rows.map((r) => r.id)), [rows]);
  const chosen = [...selected].filter((id) => rowIds.has(id));
  const allVisibleSelected = visible.length > 0 && visible.every((r) => selected.has(r.id));

  function toggle(id: string): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  }

  function toggleAll(): void {
    setSelected((prev) => {
      const next = new Set(prev);
      if (allVisibleSelected) visible.forEach((r) => next.delete(r.id));
      else visible.forEach((r) => next.add(r.id));
      return next;
    });
  }

  function sortBy(key: SortKey): void {
    setSort((s) => (s.key === key ? { key, dir: (s.dir * -1) as 1 | -1 } : { key, dir: key === "added" ? -1 : 1 }));
  }

  async function run(action: (ids: string[]) => Promise<void>): Promise<void> {
    setBusy(true);
    try {
      await action(chosen);
      setSelected(new Set());
    } finally {
      setBusy(false);
    }
  }

  const head = (key: SortKey, label: string): JSX.Element => (
    <th aria-sort={sort.key === key ? (sort.dir === 1 ? "ascending" : "descending") : "none"}>
      <button type="button" className="th-sort" onClick={() => sortBy(key)}>
        {label}
        {sort.key === key ? <span aria-hidden="true">{sort.dir === 1 ? " ▲" : " ▼"}</span> : null}
      </button>
    </th>
  );

  return (
    <div className="lib-table-wrap">
      <div className="filter-bar lib-filters">
        <input
          className="field-input"
          type="search"
          placeholder={t("lib.table.search")}
          aria-label={t("lib.table.searchLabel")}
          value={query}
          onChange={(e) => setQuery(e.target.value)}
        />
        <select className="field-input" aria-label={t("lib.table.type")} value={type} onChange={(e) => setType(e.target.value as TypeFilter)}>
          <option value="all">{t("lib.table.allTypes")}</option>
          <option value="movie">{t("lib.table.movies")}</option>
          <option value="tv">{t("lib.table.shows")}</option>
        </select>
        <select className="field-input" aria-label={t("lib.table.status")} value={status} onChange={(e) => setStatus(e.target.value as StatusFilter)}>
          <option value="all">{t("lib.table.anyStatus")}</option>
          <option value="ready">{t("lib.table.ready")}</option>
          <option value="working">{t("lib.table.processing")}</option>
          <option value="failed">{t("lib.table.failed")}</option>
          <option value="none">{t("lib.table.noFile")}</option>
        </select>
      </div>

      {chosen.length ? (
        <div className="bulk-bar" role="region" aria-label={t("lib.table.bulkActions")}>
          <span>{t("lib.table.selected", { count: chosen.length })}</span>
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void run(onBulkRetry)}>
            {t("lib.table.retryFailed")}
          </button>
          <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => void run(onBulkDelete)}>
            {t("common.delete")}
          </button>
          <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => setSelected(new Set())}>
            {t("lib.table.clear")}
          </button>
        </div>
      ) : null}

      <div className="lib-table-scroll">
        <table className="lib-table">
          <thead>
            <tr>
              <th className="col-check">
                <input type="checkbox" aria-label={t("lib.table.selectAll")} checked={allVisibleSelected} onChange={toggleAll} />
              </th>
              {head("title", t("lib.table.title"))}
              {head("type", t("lib.table.type"))}
              {head("year", t("lib.table.year"))}
              {head("status", t("lib.table.status"))}
              {head("added", t("lib.table.added"))}
            </tr>
          </thead>
          <tbody>
            {visible.map((r) => {
              const state = stateOf(r);
              return (
                <tr key={r.id} className={selected.has(r.id) ? "selected" : ""}>
                  <td className="col-check">
                    <input type="checkbox" aria-label={r.title} checked={selected.has(r.id)} onChange={() => toggle(r.id)} />
                  </td>
                  <td>
                    <button type="button" className="row-open" onClick={() => onOpen(r.id)}>
                      <span className="row-poster">
                        {r.poster ? <img src={r.poster} alt="" loading="lazy" /> : <IconFilm />}
                      </span>
                      <span className="row-title">{r.title}</span>
                    </button>
                  </td>
                  <td>{r.media_type === "movie" ? t("common.movie") : t("common.show")}</td>
                  <td>{String(r.released ?? "").slice(0, 4) || "—"}</td>
                  <td>
                    <span className={`pill ${state.cls}`}>{state.label}</span>
                  </td>
                  <td className="col-added">{r.created_at ? formatDate(r.created_at) : "—"}</td>
                </tr>
              );
            })}
          </tbody>
        </table>
        {visible.length === 0 ? <div className="hint-row">{t("lib.table.noMatch")}</div> : null}
      </div>
    </div>
  );
}
