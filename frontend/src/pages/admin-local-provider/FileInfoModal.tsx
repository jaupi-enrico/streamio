/**
 * Everything the server knows about one converted file — what was in the
 * upload, which audio and subtitle tracks viewers get — and where an admin
 * attaches or removes subtitle tracks.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useRef, useState, type JSX } from "react";
import { api } from "../../lib/auth";
import { useT } from "../../lib/i18n";
import { BASE } from "./chunked-upload";
import { channelLabel, formatBytes, formatDuration, type FileDetail } from "./admin-types";

/** Common languages for a sidecar file; the server normalizes whatever is sent. */
const LANGUAGE_CODES = ["en", "it", "es", "fr", "de", "pt", "ja", "ko", "zh", "ru", "ar", "und"];

/** A language's name in the viewer's own language ("Italian" / "italiano"). */
function languageName(code: string, locale: string, otherLabel: string): string {
  if (code === "und") return otherLabel;
  try {
    return new Intl.DisplayNames([locale], { type: "language" }).of(code) ?? code;
  } catch {
    return code;
  }
}

interface Props {
  fileId: string | null;
  onClose: () => void;
  onMessage: (text: string, kind?: "success" | "error") => void;
}

export function FileInfoModal({ fileId, onClose, onMessage }: Props): JSX.Element {
  const { t, locale } = useT();
  const queryClient = useQueryClient();
  const picker = useRef<HTMLInputElement | null>(null);
  const [lang, setLang] = useState("en");
  const [label, setLabel] = useState("");
  const [busy, setBusy] = useState(false);

  const file = useQuery<FileDetail>({
    queryKey: ["local-file", fileId],
    enabled: Boolean(fileId),
    retry: false,
    queryFn: () => api<FileDetail>(`${BASE}/files/${fileId}`),
  });
  const refresh = (): Promise<void> => queryClient.invalidateQueries({ queryKey: ["local-file", fileId] });

  async function upload(f: File): Promise<void> {
    setBusy(true);
    try {
      const qs = new URLSearchParams({ filename: f.name, lang, label: label.trim() });
      // Sent as raw bytes: the server decides the text encoding, because an
      // older subtitle file is often Latin-1 and reading it as UTF-8 here would
      // bake the damage in before the server ever sees it.
      await api(`${BASE}/files/${fileId}/subtitles?${qs}`, {
        method: "POST",
        headers: { "Content-Type": "application/octet-stream" },
        body: f,
      });
      setLabel("");
      onMessage(t("lib.info.subAdded"));
      await refresh();
    } catch (err) {
      onMessage(err instanceof Error ? err.message : String(err), "error");
    } finally {
      setBusy(false);
      if (picker.current) picker.current.value = "";
    }
  }

  async function remove(id: string, name: string): Promise<void> {
    if (!confirm(t("lib.info.confirmRemove", { name }))) return;
    try {
      await api(`${BASE}/files/${fileId}/subtitles/${id}`, { method: "DELETE" });
      onMessage(t("lib.info.subRemoved"));
      await refresh();
    } catch (err) {
      onMessage(err instanceof Error ? err.message : String(err), "error");
    }
  }

  const d = file.data;
  const info = d?.media_info ?? null;
  const ready = d?.status === "ready";
  const size = d?.size_bytes != null ? Number(d.size_bytes) : null;

  return (
    <div
      className={`modal-backdrop${fileId ? " open" : ""}`}
      id="fileInfoModal"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="modal modal-lg" role="dialog" aria-label={t("lib.info.title")}>
        {!fileId ? null : file.isError ? (
          <div className="empty"><p>{file.error.message}</p></div>
        ) : !d ? (
          <div className="empty"><div className="spinner" style={{ margin: "0 auto" }} /></div>
        ) : (
          <>
            <div className="detail-title">{t("lib.info.title")}</div>
            <div className="detail-meta">{d.original_filename}</div>

            <div className="info-grid">
              <div><span>{t("lib.info.size")}</span><b>{formatBytes(size)}</b></div>
              <div><span>{t("lib.info.length")}</span><b>{formatDuration(d.duration_seconds) || "—"}</b></div>
              <div><span>{t("lib.info.container")}</span><b>{info?.container ?? "—"}</b></div>
              <div><span>{t("lib.info.bitrate")}</span><b>{info?.bitrateKbps ? `${(info.bitrateKbps / 1000).toFixed(1)} Mb/s` : "—"}</b></div>
            </div>

            {!info ? (
              <div className="hint-row">
                {t("lib.info.legacy")}
              </div>
            ) : (
              <>
                <div className="info-section">{t("lib.info.video")}</div>
                {info.video ? (
                  <div className="track-row">
                    {info.video.width}×{info.video.height} · {info.video.codec.toUpperCase()}
                    {info.video.fps ? ` · ${info.video.fps} fps` : ""}
                    {info.video.bitrateKbps ? ` · ${(info.video.bitrateKbps / 1000).toFixed(1)} Mb/s` : ""}
                  </div>
                ) : (
                  <div className="track-row muted">{t("lib.info.noVideo")}</div>
                )}

                <div className="info-section">{t("lib.info.audioTracks", { count: info.audio.length })}</div>
                {info.audio.length ? (
                  info.audio.map((a, i) => (
                    <div className="track-row" key={i}>
                      <b>{a.label}</b>
                      <span className="muted">
                        {" "}· {a.codec.toUpperCase()}
                        {a.channels ? ` · ${channelLabel(a.channels)}` : ""}
                        {a.default ? ` · ${t("lib.info.default")}` : ""}
                      </span>
                    </div>
                  ))
                ) : (
                  <div className="track-row muted">{t("lib.info.noAudio")}</div>
                )}
              </>
            )}

            <div className="info-section">{t("lib.info.subtitles", { count: d.subtitles.length })}</div>
            {d.subtitles.length ? (
              d.subtitles.map((s) => (
                <div className="track-row sub-row" key={s.id}>
                  <span>
                    <b>{s.label}</b>
                    <span className="muted"> · {s.lang} · {s.source === "embedded" ? t("lib.info.fromFile") : t("lib.info.uploaded")}</span>
                  </span>
                  <button className="btn btn-ghost btn-sm" onClick={() => void remove(s.id, s.label)}>
                    {t("common.remove")}
                  </button>
                </div>
              ))
            ) : (
              <div className="track-row muted">{t("lib.info.noSubtitles")}</div>
            )}
            {info && info.subtitles.some((s) => !s.text) ? (
              <div className="hint-row">
                {t("lib.info.bitmapNote", { count: info.subtitles.filter((s) => !s.text).length })}
              </div>
            ) : null}

            <div className="sub-upload">
              <div className="info-section">{t("lib.info.addSubtitles")}</div>
              <div className="sub-upload-row">
                <select className="field-input" aria-label={t("lib.info.language")} value={lang} onChange={(e) => setLang(e.target.value)}>
                  {LANGUAGE_CODES.map((code) => (
                    <option key={code} value={code}>{languageName(code, locale, t("lib.info.otherLang"))}</option>
                  ))}
                </select>
                <input
                  className="field-input"
                  placeholder={t("lib.info.labelOptional")}
                  aria-label={t("lib.info.label")}
                  maxLength={60}
                  value={label}
                  onChange={(e) => setLabel(e.target.value)}
                />
                <input
                  ref={picker}
                  type="file"
                  accept=".srt,.vtt,.ass,.ssa"
                  hidden
                  onChange={(e) => {
                    const f = e.target.files?.[0];
                    if (f) void upload(f);
                  }}
                />
                <button className="btn btn-secondary btn-sm" disabled={!ready || busy} onClick={() => picker.current?.click()}>
                  {busy ? t("lib.info.uploading") : t("lib.info.chooseFile")}
                </button>
              </div>
              <div className="field-hint">{t("lib.info.subHint")}</div>
            </div>
          </>
        )}
        <div className="modal-actions">
          <button className="btn btn-primary" onClick={onClose}>{t("common.done")}</button>
        </div>
      </div>
    </div>
  );
}
