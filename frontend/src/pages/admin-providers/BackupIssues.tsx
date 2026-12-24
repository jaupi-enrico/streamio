/**
 * Fix the inconsistencies of a backup: titles of a blocked source that found no
 * stand-in, a doubtful one, or none yet. The admin picks the right title on the
 * backup by hand (or says there is none); a pick is final until reset.
 */
import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type JSX } from "react";
import { api } from "../../lib/auth";
import { useT } from "../../lib/i18n";

export type IssueFilter = "unmatched" | "weak" | "unresolved" | "manual";
const FILTERS: IssueFilter[] = ["unmatched", "weak", "unresolved", "manual"];

interface IssueItem {
  showId: string;
  title: string | null;
  kind: "movie" | "tv" | null;
  year: number | null;
  poster: string | null;
  mapped: { backupShowId: string | null; score: number | null; manual: boolean } | null;
}
interface IssuesPage {
  items: IssueItem[];
  total: number;
  page: number;
  pageSize: number;
}
interface Candidate {
  id: string;
  title: string;
  year: number | null;
  kind: "movie" | "tv";
  poster: string | null;
  score: number | null;
}

interface Props {
  slug: string;
  backup: string;
  initialFilter: IssueFilter;
  onClose: () => void;
  onMessage: (text: string, kind?: "success" | "error") => void;
}

function Picker({ slug, item, onDone, onMessage }: {
  slug: string;
  item: IssueItem;
  onDone: () => void;
  onMessage: Props["onMessage"];
}): JSX.Element {
  const { t } = useT();
  const [q, setQ] = useState(item.title ?? "");
  const [term, setTerm] = useState(item.title ?? "");
  const results = useQuery<{ results: Candidate[] }>({
    queryKey: ["admin-backup-search", slug, item.showId, term],
    enabled: term.trim().length > 0,
    retry: false,
    queryFn: () =>
      api(`/api/settings/providers/${slug}/backup/search?${new URLSearchParams({ q: term, showId: item.showId })}`),
  });
  const pin = useMutation({
    mutationFn: (backupShowId: string | null) =>
      api(`/api/settings/providers/${slug}/backup/map`, { method: "PUT", body: { showId: item.showId, backupShowId } }),
    onSuccess: () => {
      onMessage(t("adminProviders.issues.saved"));
      onDone();
    },
    onError: (e: Error) => onMessage(e.message, "error"),
  });
  const list = [...(results.data?.results ?? [])].sort((a, b) => (b.score ?? 0) - (a.score ?? 0));
  return (
    <div className="pv-pick">
      <form
        className="pv-pick-search"
        onSubmit={(e) => {
          e.preventDefault();
          setTerm(q);
        }}
      >
        <input value={q} onChange={(e) => setQ(e.target.value)} placeholder={t("adminProviders.issues.searchPlaceholder")} />
        <button className="btn btn-secondary btn-sm" type="submit">{t("adminProviders.issues.search")}</button>
        <button className="btn btn-ghost btn-sm" type="button" disabled={pin.isPending} onClick={() => pin.mutate(null)}>
          {t("adminProviders.issues.noEquivalent")}
        </button>
      </form>
      {results.isFetching ? <div className="pv-help">{t("adminProviders.issues.searching")}</div> : null}
      {results.isError ? <div className="pv-help">{(results.error as Error).message}</div> : null}
      {!results.isFetching && results.data && !list.length ? (
        <div className="pv-help">{t("adminProviders.issues.noResults")}</div>
      ) : null}
      <ul className="pv-cands">
        {list.map((c) => (
          <li key={c.id}>
            <button className="pv-cand" disabled={pin.isPending} onClick={() => pin.mutate(c.id)}>
              {c.poster ? <img src={c.poster} alt="" loading="lazy" /> : <span className="pv-noimg" />}
              <span className="pv-cand-body">
                <b>{c.title}</b>
                <small>
                  {[c.kind === "tv" ? t("adminProviders.issues.series") : t("adminProviders.issues.movie"), c.year]
                    .filter(Boolean)
                    .join(" · ")}
                </small>
              </span>
              {c.score != null ? <span className="pv-score">{Math.round(c.score * 100)}%</span> : null}
            </button>
          </li>
        ))}
      </ul>
    </div>
  );
}

export function BackupIssues({ slug, backup, initialFilter, onClose, onMessage }: Props): JSX.Element {
  const { t } = useT();
  const queryClient = useQueryClient();
  const [filter, setFilter] = useState<IssueFilter>(initialFilter);
  const [page, setPage] = useState(1);
  const [qInput, setQInput] = useState("");
  const [q, setQ] = useState("");
  const [open, setOpen] = useState<string | null>(null);

  useEffect(() => {
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") onClose();
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [onClose]);

  const issues = useQuery<IssuesPage>({
    queryKey: ["admin-backup-issues", slug, backup, filter, page, q],
    retry: false,
    queryFn: () =>
      api(`/api/settings/providers/${slug}/backup/issues?${new URLSearchParams({ filter, page: String(page), q })}`),
  });

  const refresh = async (): Promise<void> => {
    setOpen(null);
    await queryClient.invalidateQueries({ queryKey: ["admin-backup-issues", slug] });
    await queryClient.invalidateQueries({ queryKey: ["admin-provider-backup", slug] });
  };

  const reset = useMutation({
    mutationFn: (showId: string) =>
      api(`/api/settings/providers/${slug}/backup/map/${encodeURIComponent(showId)}`, { method: "DELETE" }),
    onSuccess: async () => {
      onMessage(t("adminProviders.issues.resetDone"));
      await refresh();
    },
    onError: (e: Error) => onMessage(e.message, "error"),
  });

  const d = issues.data;
  const pages = d ? Math.max(1, Math.ceil(d.total / d.pageSize)) : 1;

  return (
    <div
      className="modal-backdrop open"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal modal-lg pv-issues" role="dialog" aria-label={t("adminProviders.issues.title")}>
        <h3>{t("adminProviders.issues.title")}</h3>
        <div className="pv-help">{t("adminProviders.issues.help", { slug, backup })}</div>

        <div className="pv-tabs" role="tablist">
          {FILTERS.map((f) => (
            <button
              key={f}
              role="tab"
              aria-selected={filter === f}
              className={`pv-tab${filter === f ? " on" : ""}`}
              onClick={() => {
                setFilter(f);
                setPage(1);
                setOpen(null);
              }}
            >
              {t(`adminProviders.issues.filter_${f}`)}
            </button>
          ))}
        </div>
        <form
          className="pv-pick-search"
          onSubmit={(e) => {
            e.preventDefault();
            setQ(qInput.trim());
            setPage(1);
          }}
        >
          <input value={qInput} onChange={(e) => setQInput(e.target.value)} placeholder={t("adminProviders.issues.filterPlaceholder")} />
        </form>

        {issues.isLoading ? (
          <div className="empty"><div className="spinner" style={{ margin: "0 auto" }} /></div>
        ) : issues.isError ? (
          <div className="empty"><p>{(issues.error as Error).message}</p></div>
        ) : !d?.items.length ? (
          <div className="empty"><p>{t("adminProviders.issues.empty")}</p></div>
        ) : (
          <ul className="pv-issue-list">
            {d.items.map((it) => (
              <li key={it.showId} className="pv-issue">
                <div className="pv-issue-row">
                  {it.poster ? <img src={it.poster} alt="" loading="lazy" /> : <span className="pv-noimg" />}
                  <div className="pv-issue-body">
                    <b>{it.title ?? it.showId}</b>
                    <small>
                      {[it.kind === "tv" ? t("adminProviders.issues.series") : it.kind ? t("adminProviders.issues.movie") : null, it.year]
                        .filter(Boolean)
                        .join(" · ") || t("adminProviders.issues.noName")}
                    </small>
                    {it.mapped ? (
                      <small className="pv-mapped">
                        {it.mapped.backupShowId
                          ? t("adminProviders.issues.mappedTo", {
                              id: it.mapped.backupShowId,
                              score: Math.round((it.mapped.score ?? 0) * 100),
                            })
                          : t("adminProviders.issues.mappedNone")}
                        {it.mapped.manual ? ` · ${t("adminProviders.issues.byHand")}` : ""}
                      </small>
                    ) : null}
                  </div>
                  <div className="pv-issue-actions">
                    <button className="btn btn-secondary btn-sm" onClick={() => setOpen(open === it.showId ? null : it.showId)}>
                      {t("adminProviders.issues.choose")}
                    </button>
                    {it.mapped ? (
                      <button className="btn btn-ghost btn-sm" disabled={reset.isPending} onClick={() => reset.mutate(it.showId)}>
                        {t("adminProviders.issues.reset")}
                      </button>
                    ) : null}
                  </div>
                </div>
                {open === it.showId ? (
                  <Picker slug={slug} item={it} onDone={() => void refresh()} onMessage={onMessage} />
                ) : null}
              </li>
            ))}
          </ul>
        )}

        {d && pages > 1 ? (
          <div className="pv-pager">
            <button className="btn btn-ghost btn-sm" disabled={page <= 1} onClick={() => setPage(page - 1)}>‹</button>
            <span className="pv-help">{t("adminProviders.issues.page", { page, pages, total: d.total })}</span>
            <button className="btn btn-ghost btn-sm" disabled={page >= pages} onClick={() => setPage(page + 1)}>›</button>
          </div>
        ) : null}

        <div className="modal-actions">
          <button className="btn btn-secondary" onClick={onClose}>{t("adminProviders.issues.close")}</button>
        </div>
      </div>
    </div>
  );
}
