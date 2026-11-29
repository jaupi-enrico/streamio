/**
 * Collections: admin-curated rows shown on the home page after "Recently
 * added". Every change saves straight away — there's no draft state to lose —
 * and the server drops the cached home response so viewers see it at once.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useState, type JSX } from "react";
import { api } from "../../lib/auth";
import { useT } from "../../lib/i18n";
import { BASE } from "./chunked-upload";

interface CollectionItem {
  title_id: string;
  title: string;
  media_type: string;
}

interface Collection {
  id: string;
  name: string;
  description: string | null;
  items: CollectionItem[];
}

interface Props {
  /** Every title in the library, for the "add" picker. */
  titles: { id: string; title: string; media_type: string }[];
  onMessage: (text: string, kind?: "success" | "error") => void;
}

function move<T>(list: T[], from: number, to: number): T[] {
  if (to < 0 || to >= list.length) return list;
  const next = [...list];
  const [item] = next.splice(from, 1);
  next.splice(to, 0, item!);
  return next;
}

export function CollectionsPanel({ titles, onMessage }: Props): JSX.Element {
  const { t } = useT();
  const queryClient = useQueryClient();
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  const collections = useQuery<Collection[]>({
    queryKey: ["local-collections"],
    retry: false,
    queryFn: () => api<Collection[]>(`${BASE}/collections`),
  });
  const list = collections.data ?? [];

  /** Runs a change, reports a failure, and refreshes either way. */
  async function change(action: () => Promise<unknown>, ok?: string): Promise<void> {
    setBusy(true);
    try {
      await action();
      if (ok) onMessage(ok);
    } catch (err) {
      onMessage(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
      await queryClient.invalidateQueries({ queryKey: ["local-collections"] });
    }
  }

  const saveItems = (c: Collection, ids: string[]) =>
    change(() => api(`${BASE}/collections/${c.id}/items`, { method: "PUT", body: { titleIds: ids } }));

  const saveOrder = (ids: string[]) =>
    change(() => api(`${BASE}/collections-order`, { method: "PUT", body: { ids } }));

  async function create(): Promise<void> {
    const n = name.trim();
    if (!n) return;
    await change(() => api(`${BASE}/collections`, { method: "POST", body: { name: n } }), t("lib.coll.created"));
    setName("");
  }

  async function rename(c: Collection): Promise<void> {
    const next = prompt(t("lib.coll.namePrompt"), c.name)?.trim();
    if (!next || next === c.name) return;
    await change(() => api(`${BASE}/collections/${c.id}`, { method: "PATCH", body: { name: next } }), t("lib.coll.renamed"));
  }

  async function remove(c: Collection): Promise<void> {
    if (!confirm(t("lib.coll.confirmDelete", { name: c.name }))) return;
    await change(() => api(`${BASE}/collections/${c.id}`, { method: "DELETE" }), t("lib.coll.deleted"));
  }

  return (
    <div className="collections">
      <p className="collections-intro">
        {t("lib.coll.intro")}
      </p>

      <div className="filter-bar">
        <input
          className="field-input"
          placeholder={t("lib.coll.newPlaceholder")}
          aria-label={t("lib.coll.newName")}
          maxLength={80}
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === "Enter") void create();
          }}
        />
        <button className="btn btn-secondary btn-sm" disabled={busy || !name.trim()} onClick={() => void create()}>
          {t("lib.coll.create")}
        </button>
      </div>

      {collections.isPending ? (
        <div className="hint-row">{t("common.loading")}</div>
      ) : collections.isError ? (
        <div className="hint-row">{collections.error.message}</div>
      ) : list.length === 0 ? (
        <div className="hint-row">{t("lib.coll.none")}</div>
      ) : (
        list.map((c, ci) => {
          const inside = new Set(c.items.map((i) => i.title_id));
          const addable = titles.filter((t) => !inside.has(t.id));
          return (
            <section className="collection-card" key={c.id}>
              <div className="collection-head">
                <div className="collection-name">
                  {c.name} <span className="muted">· {t("lib.coll.titles", { count: c.items.length })}</span>
                </div>
                <div className="collection-actions">
                  <button className="btn btn-ghost btn-sm" disabled={busy || ci === 0} aria-label={t("lib.coll.moveCollectionUp")} onClick={() => void saveOrder(move(list, ci, ci - 1).map((x) => x.id))}>↑</button>
                  <button className="btn btn-ghost btn-sm" disabled={busy || ci === list.length - 1} aria-label={t("lib.coll.moveCollectionDown")} onClick={() => void saveOrder(move(list, ci, ci + 1).map((x) => x.id))}>↓</button>
                  <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void rename(c)}>{t("common.rename")}</button>
                  <button className="btn btn-danger btn-sm" disabled={busy} onClick={() => void remove(c)}>{t("common.delete")}</button>
                </div>
              </div>

              {c.items.map((item, i) => (
                <div className="track-row sub-row" key={item.title_id}>
                  <span>
                    <b>{item.title}</b>
                    <span className="muted"> · {item.media_type === "movie" ? t("common.movie") : t("common.show")}</span>
                  </span>
                  <span className="collection-actions">
                    <button className="btn btn-ghost btn-sm" disabled={busy || i === 0} aria-label={t("lib.coll.moveItemUp", { title: item.title })} onClick={() => void saveItems(c, move(c.items, i, i - 1).map((x) => x.title_id))}>↑</button>
                    <button className="btn btn-ghost btn-sm" disabled={busy || i === c.items.length - 1} aria-label={t("lib.coll.moveItemDown", { title: item.title })} onClick={() => void saveItems(c, move(c.items, i, i + 1).map((x) => x.title_id))}>↓</button>
                    <button className="btn btn-ghost btn-sm" disabled={busy} onClick={() => void saveItems(c, c.items.filter((x) => x.title_id !== item.title_id).map((x) => x.title_id))}>{t("common.remove")}</button>
                  </span>
                </div>
              ))}

              <select
                className="field-input collection-add"
                aria-label={t("lib.coll.addTo", { name: c.name })}
                value=""
                disabled={busy || addable.length === 0}
                onChange={(e) => {
                  if (e.target.value) void saveItems(c, [...c.items.map((x) => x.title_id), e.target.value]);
                }}
              >
                <option value="">{addable.length ? t("lib.coll.addPlaceholder") : t("lib.coll.allIn")}</option>
                {addable.map((entry) => (
                  <option key={entry.id} value={entry.id}>
                    {t(entry.media_type === "movie" ? "lib.coll.optMovie" : "lib.coll.optShow", { title: entry.title })}
                  </option>
                ))}
              </select>
            </section>
          );
        })
      )}
    </div>
  );
}
