/**
 * "＋ Playlist" on a title's page: a small menu of the viewer's playlists with a
 * checkbox each, plus a field to start a new one with this title already in it.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState, type JSX } from "react";
import { createPortal } from "react-dom";
import { api } from "../../lib/auth";
import { useT } from "../../lib/i18n";

interface Summary {
  id: string;
  name: string;
}

interface Props {
  provider: string;
  showId: string;
  className?: string;
  onMessage?: (text: string, kind?: "success" | "error") => void;
}

export function AddToPlaylist({ provider, showId, className, onMessage }: Props): JSX.Element {
  const { t } = useT();
  const queryClient = useQueryClient();
  const root = useRef<HTMLDivElement | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);
  const [open, setOpen] = useState(false);
  // The hero this button sits in clips its overflow, so the menu is drawn on
  // <body> and placed from the button's own position.
  const [pos, setPos] = useState<{ top: number; left: number } | null>(null);
  const [name, setName] = useState("");
  const [busy, setBusy] = useState(false);

  const playlists = useQuery<Summary[]>({
    queryKey: ["playlists"],
    enabled: open,
    retry: false,
    queryFn: () => api<Summary[]>("/api/playlists"),
  });
  const containing = useQuery<{ playlists: string[] }>({
    queryKey: ["playlists-containing", provider, showId],
    enabled: open,
    retry: false,
    queryFn: () =>
      api(`/api/playlists/containing?provider=${encodeURIComponent(provider)}&show_id=${encodeURIComponent(showId)}`),
  });
  const held = new Set(containing.data?.playlists ?? []);

  function toggleOpen(): void {
    if (!open && root.current) {
      const r = root.current.getBoundingClientRect();
      // Keep the 260px-ish menu on screen when the button is near the right edge.
      setPos({ top: r.bottom + 8, left: Math.max(8, Math.min(r.left, window.innerWidth - 336)) });
    }
    setOpen((o) => !o);
  }

  // Close on an outside click, Escape, or anything that would leave the menu
  // stranded away from its button.
  useEffect(() => {
    if (!open) return;
    const onDown = (e: MouseEvent): void => {
      const t = e.target as Node;
      if (root.current?.contains(t) || menuRef.current?.contains(t)) return;
      setOpen(false);
    };
    const close = (): void => setOpen(false);
    window.addEventListener("resize", close);
    window.addEventListener("scroll", close, true);
    const onKey = (e: KeyboardEvent): void => {
      if (e.key === "Escape") setOpen(false);
    };
    document.addEventListener("mousedown", onDown);
    document.addEventListener("keydown", onKey);
    return () => {
      document.removeEventListener("mousedown", onDown);
      document.removeEventListener("keydown", onKey);
      window.removeEventListener("resize", close);
      window.removeEventListener("scroll", close, true);
    };
  }, [open]);

  async function refresh(): Promise<void> {
    await Promise.all([
      queryClient.invalidateQueries({ queryKey: ["playlists"] }),
      queryClient.invalidateQueries({ queryKey: ["playlists-containing", provider, showId] }),
      queryClient.invalidateQueries({ queryKey: ["playlist"] }),
    ]);
  }

  async function toggle(p: Summary): Promise<void> {
    setBusy(true);
    try {
      if (held.has(p.id)) {
        await api(`/api/playlists/${p.id}/items/${encodeURIComponent(provider)}/${encodeURIComponent(showId)}`, { method: "DELETE" });
        onMessage?.(t("playlist.removedFrom", { name: p.name }));
      } else {
        await api(`/api/playlists/${p.id}/items`, { method: "POST", body: { provider, show_id: showId } });
        onMessage?.(t("playlist.addedTo", { name: p.name }));
      }
    } catch (err) {
      onMessage?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  async function createAndAdd(): Promise<void> {
    const n = name.trim();
    if (!n) return;
    setBusy(true);
    try {
      const made = await api<Summary>("/api/playlists", { method: "POST", body: { name: n } });
      await api(`/api/playlists/${made.id}/items`, { method: "POST", body: { provider, show_id: showId } });
      setName("");
      onMessage?.(t("playlist.addedTo", { name: made.name }));
    } catch (err) {
      onMessage?.(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
      await refresh();
    }
  }

  return (
    <div className="add-to-playlist" ref={root}>
      <button className={className} aria-haspopup="true" aria-expanded={open} onClick={toggleOpen}>
        {t("playlist.add")}
      </button>
      {open && pos
        ? createPortal(
        <div className="atp-menu" role="menu" aria-label={t("playlist.menuLabel")} ref={menuRef} style={{ top: pos.top, left: pos.left }}>
          {playlists.isPending ? (
            <div className="atp-note">{t("common.loading")}</div>
          ) : playlists.isError ? (
            <div className="atp-note">{playlists.error.message}</div>
          ) : (
            <>
              {playlists.data.length === 0 ? <div className="atp-note">{t("playlist.none")}</div> : null}
              {playlists.data.map((p) => (
                <label className="atp-row" key={p.id}>
                  <input type="checkbox" checked={held.has(p.id)} disabled={busy || containing.isPending} onChange={() => void toggle(p)} />
                  <span>{p.name}</span>
                </label>
              ))}
              <div className="atp-new">
                <input
                  placeholder={t("playlist.newPlaceholder")}
                  aria-label={t("playlist.newName")}
                  maxLength={80}
                  value={name}
                  onChange={(e) => setName(e.target.value)}
                  onKeyDown={(e) => {
                    if (e.key === "Enter") void createAndAdd();
                  }}
                />
                <button disabled={busy || !name.trim()} onClick={() => void createAndAdd()}>
                  {t("common.add")}
                </button>
              </div>
            </>
          )}
        </div>,
        document.body,
      )
        : null}
    </div>
  );
}
