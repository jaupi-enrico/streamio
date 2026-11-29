/**
 * The conversion queue: what the encoder is working on and what waits behind
 * it, with cancel and "move to top". Hidden while the queue is idle, so an
 * empty library page isn't carrying a permanent empty box.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import type { JSX } from "react";
import { api } from "../../lib/auth";
import { useT } from "../../lib/i18n";
import { BASE } from "./chunked-upload";
import { stageLabel, formatBytes, formatDuration, type QueueEntry, type QueueResponse } from "./admin-types";

interface Props {
  enabled: boolean;
  onMessage: (text: string, kind?: "success" | "error") => void;
  /** Called after any change so the grid/table statuses catch up. */
  onChanged: () => void;
}

function describe(e: QueueEntry): string {
  return [formatDuration(e.durationSeconds), e.sizeBytes != null ? formatBytes(e.sizeBytes) : ""].filter(Boolean).join(" · ");
}

export function QueuePanel({ enabled, onMessage, onChanged }: Props): JSX.Element | null {
  const { t } = useT();
  const queryClient = useQueryClient();
  const queue = useQuery<QueueResponse>({
    queryKey: ["local-queue"],
    enabled,
    retry: false,
    // Quick while something is running (it carries a live percentage), lazy
    // when idle — a new upload re-enables the fast poll through invalidation.
    refetchInterval: (q) => (q.state.data?.running || q.state.data?.queued.length ? 2_000 : 10_000),
    queryFn: () => api<QueueResponse>(`${BASE}/queue`),
  });

  const data = queue.data;
  if (!data || (!data.running && data.queued.length === 0)) return null;

  async function act(fileId: string, action: "cancel" | "prioritize", name: string): Promise<void> {
    try {
      await api(`${BASE}/queue/${fileId}/${action}`, { method: "POST" });
      onMessage(action === "cancel" ? t("lib.queue.cancelled", { name }) : t("lib.queue.next", { name }));
    } catch (err) {
      onMessage(err instanceof Error ? err.message : String(err), "error");
    } finally {
      void queryClient.invalidateQueries({ queryKey: ["local-queue"] });
      void queryClient.invalidateQueries({ queryKey: ["local-stats"] });
      onChanged();
    }
  }

  const run = data.running;
  return (
    <section className="queue-panel" aria-label={t("lib.queue.title")}>
      <div className="queue-head">
        <span className="queue-title">{t("lib.queue.title")}</span>
        <span className="queue-count">{t("lib.queue.files", { count: (run ? 1 : 0) + data.queued.length })}</span>
      </div>

      {run ? (
        <div className="queue-row running">
          <div className="queue-main">
            <div className="queue-name">{run.name}</div>
            <div className="queue-sub">
              {stageLabel(run.stage)}
              {run.percent != null && run.stage === "encoding" ? ` · ${run.percent}%` : ""}
              {describe(run) ? ` · ${describe(run)}` : ""}
            </div>
            <div className={`progress ${run.percent == null || run.stage !== "encoding" ? "indeterminate" : ""}`}>
              <div className="progress-fill" style={{ width: run.stage === "encoding" && run.percent != null ? `${run.percent}%` : "" }} />
            </div>
          </div>
          <button className="btn btn-ghost btn-sm" onClick={() => void act(run.fileId, "cancel", run.name)}>
            {t("lib.queue.cancel")}
          </button>
        </div>
      ) : null}

      {data.queued.map((q, i) => (
        <div className="queue-row" key={q.fileId}>
          <span className="queue-pos">{i + 1}</span>
          <div className="queue-main">
            <div className="queue-name">{q.name}</div>
            {describe(q) ? <div className="queue-sub">{describe(q)}</div> : null}
          </div>
          {i > 0 ? (
            <button className="btn btn-ghost btn-sm" onClick={() => void act(q.fileId, "prioritize", q.name)}>
              {t("lib.queue.moveTop")}
            </button>
          ) : null}
          <button className="btn btn-ghost btn-sm" onClick={() => void act(q.fileId, "cancel", q.name)}>
            {t("common.remove")}
          </button>
        </div>
      ))}
    </section>
  );
}
