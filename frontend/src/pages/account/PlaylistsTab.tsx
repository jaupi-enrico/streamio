/**
 * Account → Playlists: the signed-in user's private, ordered playlists.
 * Rows are {provider, show_id} like the watchlist, resolved to titles through
 * the same shared show cache; an 18+ title the user can't see is left out.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type JSX } from "react";
import { useNavigate } from "react-router";
import { api } from "../../lib/auth";
import { useT } from "../../lib/i18n";
import { cachedShow, hydrateShowCache, isGated } from "./library-store";
import { goToShow } from "./navigate-to-show";

interface Summary {
  id: string;
  name: string;
  description: string | null;
  item_count: number;
}
interface Item {
  provider: string;
  show_id: string;
}
interface Detail {
  playlist: Summary;
  items: Item[];
}

function move<T>(list: T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

export function PlaylistsTab({ toast }: { toast: (text: string, kind?: "success" | "error") => void }): JSX.Element {
  const { t } = useT();
  const queryClient = useQueryClient();
  const navigate = useNavigate();
  const [selected, setSelected] = useState<string | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);
  // Bumped when the show cache fills, so rows re-read their titles.
  const [, setHydrated] = useState(0);

  const lists = useQuery<Summary[]>({
    queryKey: ["playlists"],
    retry: false,
    queryFn: () => api<Summary[]>("/api/playlists"),
  });

  const detail = useQuery<Detail>({
    queryKey: ["playlist", selected],
    enabled: Boolean(selected),
    retry: false,
    queryFn: () => api<Detail>(`/api/playlists/${selected}`),
  });

  useEffect(() => {
    const items = detail.data?.items;
    if (!items?.length) return;
    let live = true;
    void hydrateShowCache(items).then(() => live && setHydrated((n) => n + 1));
    return () => {
      live = false;
    };
  }, [detail.data]);

  const refresh = async (): Promise<void> => {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["playlists"] }),
      queryClient.invalidateQueries({ queryKey: ["playlist", selected] }),
    ]);
  };

  async function run(action: () => Promise<unknown>, ok?: string): Promise<void> {
    setBusy(true);
    try {
      await action();
      if (ok) toast(ok);
    } catch (err) {
      toast(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  async function create(): Promise<void> {
    const n = name.trim();
    if (!n) return;
    await run(async () => {
      const made = await api<Summary>("/api/playlists", { method: "POST", body: { name: n } });
      setSelected(made.id);
      setName("");
    }, t("playlist.created"));
  }

  const current = lists.data?.find((p) => p.id === selected) ?? null;
  const items = (detail.data?.items ?? []).filter((i) => !isGated(i));

  return (
    <>
      <div className="section-head">
        <div>
          <div className="section-title">{t("playlist.title")}</div>
          <div className="section-sub">{t("playlist.sub")}</div>
        </div>
      </div>

      <div className="filter-bar">
        <input
          className="field-input"
          placeholder={t("playlist.newPlaceholder")}
          aria-label={t("playlist.newName")}
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void create();
          }}
        />
        <button className="btn btn-secondary btn-sm" disabled={busy || !name.trim()} onClick={() => void create()}>
          {t("playlist.create")}
        </button>
      </div>

      {lists.isPending ? (
        <div className="empty"><div className="spinner" style={{ margin: "0 auto" }} /></div>
      ) : lists.isError ? (
        <div className="empty"><p>{lists.error.message}</p></div>
      ) : lists.data.length === 0 ? (
        <div className="empty">
          <h3>{t("playlist.emptyTitle")}</h3>
          <p>{t("playlist.emptyHint")}</p>
        </div>
      ) : (
        <div className="playlist-layout">
          <ul className="playlist-list" aria-label={t("playlist.yours")}>
            {lists.data.map((p) => (
              <li key={p.id}>
                <button
                  type="button"
                  className={`playlist-pick${p.id === selected ? " active" : ""}`}
                  aria-pressed={p.id === selected}
                  onClick={() => setSelected(p.id)}
                >
                  <span className="playlist-pick-name">{p.name}</span>
                  <span className="playlist-pick-count">{p.item_count}</span>
                </button>
              </li>
            ))}
          </ul>

          <div className="playlist-detail">
            {!current ? (
              <div className="hint-row">{t("playlist.pick")}</div>
            ) : (
              <>
                <div className="playlist-detail-head">
                  <div>
                    <div className="playlist-title">{current.name}</div>
                    {current.description ? <div className="playlist-desc">{current.description}</div> : null}
                  </div>
                  <div className="playlist-actions">
                    <button
                      className="btn btn-ghost btn-sm"
                      disabled={busy}
                      onClick={() => {
                        const next = prompt(t("playlist.nameLabel"), current.name)?.trim();
                        if (next && next !== current.name)
                          void run(() => api(`/api/playlists/${current.id}`, { method: "PATCH", body: { name: next } }), t("playlist.renamed"));
                      }}
                    >
                      {t("common.rename")}
                    </button>
                    <button
                      className="btn btn-danger btn-sm"
                      disabled={busy}
                      onClick={() => {
                        if (!confirm(t("playlist.confirmDelete", { name: current.name }))) return;
                        void run(async () => {
                          await api(`/api/playlists/${current.id}`, { method: "DELETE" });
                          setSelected(null);
                        }, t("playlist.deleted"));
                      }}
                    >
                      {t("common.delete")}
                    </button>
                  </div>
                </div>

                {detail.isPending ? (
                  <div className="hint-row">{t("common.loading")}</div>
                ) : items.length === 0 ? (
                  <div className="hint-row">{t("playlist.itemsEmpty")}</div>
                ) : (
                  <ol className="playlist-items">
                    {items.map((item, i) => {
                      const show = cachedShow(item);
                      const poster = show?.poster ?? show?.posterUrl ?? null;
                      return (
                        <li className="playlist-item" key={`${item.provider}/${item.show_id}`}>
                          <button type="button" className="playlist-item-open" onClick={() => goToShow(navigate, item.provider, item.show_id)}>
                            <span className="playlist-item-poster">{poster ? <img src={poster} alt="" loading="lazy" /> : null}</span>
                            <span className="playlist-item-title">{show?.title ?? item.show_id}</span>
                          </button>
                          <span className="playlist-actions">
                            <button
                              className="btn btn-ghost btn-sm"
                              disabled={busy || i === 0}
                              aria-label={t("common.moveUp")}
                              onClick={() => void run(() => api(`/api/playlists/${current.id}/order`, { method: "PUT", body: { items: move(items, i, i - 1) } }))}
                            >↑</button>
                            <button
                              className="btn btn-ghost btn-sm"
                              disabled={busy || i === items.length - 1}
                              aria-label={t("common.moveDown")}
                              onClick={() => void run(() => api(`/api/playlists/${current.id}/order`, { method: "PUT", body: { items: move(items, i, i + 1) } }))}
                            >↓</button>
                            <button
                              className="btn btn-ghost btn-sm"
                              disabled={busy}
                              onClick={() => void run(() => api(`/api/playlists/${current.id}/items/${encodeURIComponent(item.provider)}/${encodeURIComponent(item.show_id)}`, { method: "DELETE" }))}
                            >{t("common.remove")}</button>
                          </span>
                        </li>
                      );
                    })}
                  </ol>
                )}
              </>
            )}
          </div>
        </div>
      )}
    </>
  );
}
