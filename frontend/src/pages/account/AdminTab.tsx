/**
 * Server settings — the admin-only tab, split into sections (overview, updates, access, sync, power): build info, updates, the app version
 * policy, cross-server sync, hosting points and power.
 *
 * Nothing here is reachable without an admin probe having answered "yes"
 * (useAdminAccess); the server gates every one of these endpoints regardless.
 */
import { useCallback, useEffect, useState, type JSX } from "react";
import { IconAlert, IconCheckCircle, IconGlobe, IconLoader, IconXCircle } from "../../components/icons/icons";
import { api, apiFetch } from "../../lib/auth";
import { pageHref } from "../../lib/pages";
import { formatDateTime, t, useT } from "../../lib/i18n";
import { relativeDate } from "./format";
import { AuditCard } from "./AuditCard";
import { MetricsCard } from "./MetricsCard";
import { Modal } from "./Modal";
import { RegistrationCard } from "./RegistrationCard";
import type {
  ClientVersionSettings,
  HostingPoint,
  PowerStatus,
  UpdateHistoryRow,
  UpdateStatus,
  VersionInfo,
} from "./types";

type Toast = (msg: string, type?: "success" | "error") => void;

const UPDATE_HISTORY_VISIBLE = 3;

type SectionId = "overview" | "releases" | "access" | "sync" | "power";

const SECTIONS: { id: SectionId; label: string; sub: string }[] = [
  { id: "overview", label: "admin.srv.overview", sub: "admin.srv.overviewSub" },
  { id: "releases", label: "admin.srv.updates", sub: "admin.srv.updatesSub" },
  { id: "access", label: "admin.srv.access", sub: "admin.srv.accessSub" },
  { id: "sync", label: "admin.srv.sync", sub: "admin.srv.syncSub" },
  { id: "power", label: "admin.srv.power", sub: "admin.srv.powerSub" },
];

const SECTION_KEY = "streamio.admin.section";

function initialSection(): SectionId {
  try {
    const saved = sessionStorage.getItem(SECTION_KEY);
    if (SECTIONS.some((s) => s.id === saved)) return saved as SectionId;
  } catch {
    /* storage blocked — start on the overview */
  }
  return "overview";
}

export function AdminTab({ toast }: { toast: Toast }): JSX.Element {
  useT();
  const [section, setSection] = useState<SectionId>(initialSection);
  const current = SECTIONS.find((s) => s.id === section) ?? SECTIONS[0]!;

  function open(id: SectionId): void {
    setSection(id);
    try {
      sessionStorage.setItem(SECTION_KEY, id);
    } catch {
      /* per-viewer convenience only */
    }
  }

  return (
    <>
      <div className="section-head">
        <div>
          <div className="section-title">{t("admin.srv.title")}</div>
          <div className="section-sub">{t(current.sub)}</div>
        </div>
      </div>
      <div className="admin-nav" role="tablist" aria-label={t("admin.srv.sectionsLabel")}>
        {SECTIONS.map((s) => (
          <button
            key={s.id}
            role="tab"
            aria-selected={s.id === section}
            className={`admin-nav-btn${s.id === section ? " active" : ""}`}
            onClick={() => open(s.id)}
          >
            {t(s.label)}
          </button>
        ))}
      </div>
      {section === "overview" && (
        <>
          <LibraryCard />
          <MetricsCard />
          <VersionCard />
        </>
      )}
      {section === "releases" && (
        <>
          <UpdatesCard toast={toast} />
          <ClientVersionCard toast={toast} />
        </>
      )}
      {section === "access" && (
        <>
          <RegistrationCard toast={toast} />
          <AuditCard toast={toast} />
        </>
      )}
      {section === "sync" && (
        <>
          <SyncCard toast={toast} />
          <HostingPointsCard toast={toast} />
        </>
      )}
      {section === "power" && <PowerCard toast={toast} />}
    </>
  );
}

// ── Version ──

function VersionCard(): JSX.Element {
  useT();
  const [info, setInfo] = useState<VersionInfo | null>(null);
  const [failed, setFailed] = useState(false);
  useEffect(() => {
    void (async () => {
      try {
        setInfo(await api<VersionInfo>("/api/version"));
      } catch {
        setFailed(true);
      }
    })();
  }, []);

  return (
    <div className="card">
      <div className="card-title">{t("admin.srv.version")}</div>
      <div className="section-sub" style={{ marginBottom: 12 }}>
        {t("admin.srv.versionSub")}
      </div>
      <div id="versionInfoContent">
        {failed ? (
          <div style={{ color: "var(--muted2)", fontSize: "0.85rem" }}>{t("admin.srv.versionFailed")}</div>
        ) : !info ? (
          <div style={{ color: "var(--muted2)", fontSize: "0.85rem" }}>{t("admin.srv.versionLoading")}</div>
        ) : (
          <div className="pref-grid">
            <div className="pref-row">
              <div className="pref-info">
                <div className="pref-key">Streamio {info.server.version}</div>
                <div className="pref-desc">
                  {t("admin.srv.buildLine", {
                    commit: info.server.commit,
                    builtAt: info.server.builtAt ? formatDateTime(info.server.builtAt) : t("admin.srv.unknown"),
                    api: info.api.version,
                  })}
                </div>
              </div>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}

function LibraryCard(): JSX.Element {
  useT();
  return (
    <div className="card">
      <div className="card-title">{t("admin.srv.libProviders")}</div>
      <div className="section-sub" style={{ marginBottom: 12 }}>
        {t("admin.srv.libProvidersSub")}
      </div>
      <div className="form-actions">
        <a className="btn btn-secondary btn-sm" href={pageHref("/admin/providers")}>
          {t("admin.srv.manageProviders")}
        </a>
        <a className="btn btn-secondary btn-sm" href={pageHref("/admin/local-provider")}>
          {t("admin.srv.myLibrary")}
        </a>
      </div>
    </div>
  );
}

// ── Updates ──

function UpdatesCard({ toast }: { toast: Toast }): JSX.Element {
  useT();
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [failed, setFailed] = useState(false);
  const [enabled, setEnabled] = useState(false);
  const [autoApply, setAutoApply] = useState(false);
  const [repo, setRepo] = useState("");
  const [checking, setChecking] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [installing, setInstalling] = useState(false);
  const [historyToken, setHistoryToken] = useState(0);

  const load = useCallback(async (force = false) => {
    try {
      const s = force
        ? await api<UpdateStatus>("/api/settings/update/check", { method: "POST" })
        : await api<UpdateStatus>("/api/settings/update");
      setStatus(s);
      setEnabled(!!s.enabled);
      setAutoApply(!!s.autoApply);
      setRepo(s.repo || "");
      setFailed(false);
      return s;
    } catch {
      setFailed(true);
      return null;
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function save(): Promise<void> {
    try {
      await api("/api/settings/update", {
        method: "PUT",
        body: { enabled, auto_apply: autoApply, repo: repo.trim() },
      });
      toast(t("admin.srv.upd.saved"));
      void load();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  async function check(): Promise<void> {
    setChecking(true);
    try {
      const s = await load(true);
      toast(s?.updateAvailable ? t("admin.srv.upd.available") : t("admin.srv.upd.upToDate"));
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setChecking(false);
    }
  }

  async function install(): Promise<void> {
    setInstalling(true);
    try {
      await api("/api/settings/update/apply", { method: "POST" });
      toast(t("admin.srv.upd.requested"));
      setConfirming(false);
      void load();
      setHistoryToken((n) => n + 1);
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setInstalling(false);
    }
  }

  async function cancelPending(): Promise<void> {
    try {
      await api("/api/settings/update/cancel", { method: "POST" });
      toast(t("admin.srv.upd.cancelled"));
      void load();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  return (
    <div className="card">
      <div className="card-title">{t("admin.srv.updates")}</div>
      <div className="section-sub" style={{ marginBottom: 12 }}>
        {t("admin.srv.upd.desc")}
      </div>
      <div className="form-grid">
        <div className="field">
          <label className="field-label">{t("admin.srv.status")}</label>
          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
            <input type="checkbox" id="updateEnabledToggle" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            <span id="updateEnabledLabel" style={{ fontSize: "0.9rem" }}>{enabled ? t("admin.srv.enabled") : t("admin.srv.disabled")}</span>
          </label>
        </div>
        <div className="field">
          <label className="field-label">{t("admin.srv.repo")}</label>
          <input
            className="field-input"
            type="text"
            id="updateRepoInput"
            placeholder="streamio-org/streamio-website"
            value={repo}
            onChange={(e) => setRepo(e.target.value)}
          />
        </div>
        <div className="field">
          <label className="field-label">{t("admin.srv.autoInstall")}</label>
          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
            <input type="checkbox" id="updateAutoApplyToggle" checked={autoApply} onChange={(e) => setAutoApply(e.target.checked)} />
            <span id="updateAutoApplyLabel" style={{ fontSize: "0.9rem" }}>
              {autoApply ? t("admin.srv.autoOn") : t("admin.srv.autoOff")}
            </span>
          </label>
        </div>
      </div>
      <div className="form-actions">
        <button className="btn btn-primary" id="saveUpdateSettingsBtn" onClick={() => void save()}>
          {t("admin.srv.save")}
        </button>
      </div>

      <div id="updateStatusBox" style={{ marginTop: 16, padding: 14, borderRadius: 10, background: "var(--card2,rgba(255,255,255,0.03))" }}>
        <div id="updateStatusDesc" style={{ fontSize: "0.9rem" }}>
          {failed ? t("admin.srv.updStatusFailed") : !status ? t("admin.srv.updStatusLoading") : <UpdateStatusText s={status} />}
        </div>
        <div className="form-actions" style={{ marginTop: 12 }}>
          <button className="btn btn-secondary btn-sm" id="checkUpdateBtn" disabled={checking} onClick={() => void check()}>
            {checking ? t("admin.srv.checking") : t("admin.srv.checkUpdates")}
          </button>
          {status && status.enabled && !status.lastCheckError && !status.shouldUpdate && status.updateAvailable && (
            <button className="btn btn-primary btn-sm" id="installUpdateBtn" onClick={() => setConfirming(true)}>
              {t("admin.srv.installUpdate")}
            </button>
          )}
          {status && status.enabled && !status.lastCheckError && status.shouldUpdate && (
            <button className="btn btn-ghost btn-sm" id="cancelUpdateBtn" onClick={() => void cancelPending()}>
              {t("admin.srv.cancelPending")}
            </button>
          )}
        </div>
      </div>

      <div style={{ marginTop: 16 }}>
        <div className="field-label" style={{ marginBottom: 8 }}>
          {t("admin.srv.recentUpdates")}
        </div>
        <UpdateHistory token={historyToken} />
      </div>

      <Modal id="updateModal" open={Boolean(confirming && status?.latest)} onClose={() => setConfirming(false)}>
        {confirming && status?.latest && (
          <>
            <div className="modal-title">{t("admin.srv.installQ")}</div>
            <div className="modal-desc" id="updateModalDesc">
              {t("admin.srv.installDesc", { version: status.latest.version, current: status.currentVersion })}
            </div>
            <div className="modal-desc" style={{ marginTop: 8 }}>
              {t("admin.srv.installNote")}
            </div>
            <div className="modal-actions">
              <button className="btn btn-ghost" id="cancelUpdateModalBtn" onClick={() => setConfirming(false)}>
                {t("common.cancel")}
              </button>
              <button className="btn btn-primary" id="confirmUpdateBtn" disabled={installing} onClick={() => void install()}>
                {installing ? t("admin.srv.requesting") : t("admin.srv.installNow")}
              </button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}

function UpdateStatusText({ s }: { s: UpdateStatus }): JSX.Element {
  useT();
  if (!s.enabled) return <>{t("admin.srv.checkOff", { version: s.currentVersion })}</>;
  if (s.lastCheckError)
    // Most often a private repo with no token, or no published release yet —
    // both look like "nothing available", so say what actually went wrong.
    return (
      <>
        <span style={{ color: "var(--red)" }}>{t("admin.srv.checkFailed", { error: s.lastCheckError })}</span>
        <br />
        {t("admin.srv.running", { version: s.currentVersion })}
      </>
    );
  if (s.shouldUpdate)
    return (
      <>
        {t("admin.srv.pending", {
          version: s.latest?.version ?? "",
          by: s.requestedBy ? t("admin.srv.requestedBy", { name: s.requestedBy }) : "",
        })}
      </>
    );
  if (s.updateAvailable)
    return (
      <>
        {t("admin.srv.isAvailable", { version: s.latest?.version ?? "", current: s.currentVersion })}{" "}
        {s.latest?.url ? (
          <a href={s.latest.url} target="_blank" rel="noopener">
            {t("admin.srv.releaseNotes")}
          </a>
        ) : null}
      </>
    );
  return (
    <>
      {s.latest
        ? t("admin.srv.upToDateLatest", { version: s.currentVersion, latest: s.latest.version })
        : t("admin.srv.upToDate", { version: s.currentVersion })}
    </>
  );
}

function UpdateHistory({ token }: { token: number }): JSX.Element {
  useT();
  const [rows, setRows] = useState<UpdateHistoryRow[] | "error" | null>(null);
  const [showOlder, setShowOlder] = useState(false);

  useEffect(() => {
    void (async () => {
      try {
        setRows(await api<UpdateHistoryRow[]>("/api/settings/update/history"));
      } catch {
        setRows("error");
      }
    })();
  }, [token]);

  if (rows === null)
    return (
      <div id="updateHistoryContent">
        <div style={{ color: "var(--muted2)", fontSize: "0.85rem" }}>{t("common.loading")}</div>
      </div>
    );
  if (rows === "error")
    return (
      <div id="updateHistoryContent">
        <div style={{ color: "var(--muted2)", fontSize: "0.85rem" }}>{t("admin.srv.histFailed")}</div>
      </div>
    );
  if (!rows.length)
    return (
      <div id="updateHistoryContent">
        <div style={{ color: "var(--muted2)", fontSize: "0.85rem" }}>{t("admin.srv.histNone")}</div>
      </div>
    );

  const recent = rows.slice(0, UPDATE_HISTORY_VISIBLE);
  const older = rows.slice(UPDATE_HISTORY_VISIBLE);
  return (
    <div id="updateHistoryContent">
      <div className="pref-grid">{recent.map(historyRow)}</div>
      {older.length > 0 && (
        <>
          <div className="pref-grid" id="updateHistoryOlder" style={{ marginTop: 4 }} hidden={!showOlder}>
            {older.map(historyRow)}
          </div>
          <button
            className="btn btn-ghost btn-sm"
            id="updateHistoryToggle"
            style={{ marginTop: 8 }}
            onClick={() => setShowOlder((v) => !v)}
          >
            {showOlder ? t("admin.srv.showLess") : t("admin.srv.showOlder", { count: older.length })}
          </button>
        </>
      )}
    </div>
  );
}

function historyRow(r: UpdateHistoryRow, i: number): JSX.Element {
  const icon =
    r.status === "ok" ? (
      <span className="update-status-icon ok">
        <IconCheckCircle />
      </span>
    ) : r.status === "error" ? (
      <span className="update-status-icon error">
        <IconXCircle />
      </span>
    ) : r.status === "started" ? (
      <span className="update-status-icon started">
        <IconLoader />
      </span>
    ) : null;
  return (
    <div className="pref-row" key={`${r.started_at}-${i}`}>
      <div className="pref-info">
        <div className="pref-key">
          {icon} {r.from_version} → {r.to_version}
        </div>
        <div className="pref-desc">
          {r.trigger}
          {r.requested_by ? t("admin.srv.histBy", { name: r.requested_by }) : ""} · {relativeDate(r.started_at)}
          {r.status === "error" && r.error ? ` · ${r.error}` : ""}
        </div>
      </div>
    </div>
  );
}

// ── App version policy ──

function ClientVersionCard({ toast }: { toast: Toast }): JSX.Element {
  useT();
  const [latest, setLatest] = useState("");
  const [minSupported, setMinSupported] = useState("");
  const [downloadUrl, setDownloadUrl] = useState("");
  const [notes, setNotes] = useState("");
  const [enforce, setEnforce] = useState(false);
  const [apk, setApk] = useState<ClientVersionSettings | null>(null);
  const [uploading, setUploading] = useState(false);
  const [file, setFile] = useState<File | null>(null);
  const [fileKey, setFileKey] = useState(0);

  useEffect(() => {
    void (async () => {
      try {
        const s = await api<ClientVersionSettings>("/api/settings/client-version");
        setLatest(s.latest || "");
        setMinSupported(s.minSupported || "");
        setDownloadUrl(s.downloadUrl || "");
        setNotes(s.notes || "");
        setEnforce(!!s.enforce);
        setApk(s);
      } catch (err) {
        toast((err as Error).message, "error");
      }
    })();
  }, [toast]);

  async function save(): Promise<void> {
    // Blocking people without telling them where to get the new build is a
    // dead end for the user, so refuse that combination up front.
    if (enforce && !minSupported.trim())
      return toast(t("admin.srv.cv.needMin"), "error");
    if (enforce && !downloadUrl.trim()) return toast(t("admin.srv.cv.needUrl"), "error");
    try {
      await api("/api/settings/client-version", {
        method: "PUT",
        body: {
          latest: latest.trim(),
          min_supported: minSupported.trim(),
          download_url: downloadUrl.trim(),
          notes: notes.trim(),
          enforce,
        },
      });
      toast(t("admin.srv.cv.saved"));
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  async function upload(): Promise<void> {
    if (!file) return toast(t("admin.srv.cv.chooseApk"), "error");
    setUploading(true);
    try {
      const form = new FormData();
      form.append("apk", file);
      const res = await apiFetch("/api/settings/client-version/apk", { method: "POST", body: form });
      const data = (await res.json().catch(() => ({}))) as ClientVersionSettings & { error?: string };
      if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
      setDownloadUrl(data.downloadUrl || "");
      setApk(data);
      setFile(null);
      setFileKey((k) => k + 1);
      toast(t("admin.srv.cv.uploaded"));
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setUploading(false);
    }
  }

  return (
    <div className="card">
      <div className="card-title">{t("admin.srv.cv.title")}</div>
      <div className="section-sub" style={{ marginBottom: 12 }}>
        {t("admin.srv.cv.desc")}
      </div>
      <div className="form-grid">
        <div className="field">
          <label className="field-label">{t("admin.srv.cv.latest")}</label>
          <input className="field-input" type="text" id="clientLatestInput" placeholder="1.0.0" value={latest} onChange={(e) => setLatest(e.target.value)} />
        </div>
        <div className="field">
          <label className="field-label">{t("admin.srv.cv.min")}</label>
          <input
            className="field-input"
            type="text"
            id="clientMinInput"
            placeholder="1.0.0"
            value={minSupported}
            onChange={(e) => setMinSupported(e.target.value)}
          />
        </div>
        <div className="field">
          <label className="field-label">{t("admin.srv.cv.url")}</label>
          <input
            className="field-input"
            type="text"
            id="clientDownloadInput"
            placeholder="https://…"
            value={downloadUrl}
            onChange={(e) => setDownloadUrl(e.target.value)}
          />
        </div>
        <div className="field">
          <label className="field-label">{t("admin.srv.cv.message")}</label>
          <input
            className="field-input"
            type="text"
            id="clientNotesInput"
            placeholder={t("admin.srv.cv.messagePh")}
            value={notes}
            onChange={(e) => setNotes(e.target.value)}
          />
        </div>
      </div>
      <div className="field" style={{ marginTop: 12 }}>
        <label className="field-label">{t("admin.srv.cv.host")}</label>
        <div id="clientApkStatus" style={{ fontSize: "0.82rem", color: "var(--muted2)", marginBottom: 8 }}>
          {apkStatusText(apk)}
        </div>
        <div style={{ display: "flex", gap: 8, alignItems: "center", flexWrap: "wrap" }}>
          <input
            key={fileKey}
            id="clientApkInput"
            type="file"
            accept=".apk"
            style={{ maxWidth: 280 }}
            onChange={(e) => setFile(e.target.files?.[0] ?? null)}
          />
          <button className="btn btn-secondary btn-sm" id="uploadApkBtn" disabled={uploading} onClick={() => void upload()}>
            {uploading ? t("admin.srv.cv.uploading") : t("admin.srv.cv.upload")}
          </button>
        </div>
        <div style={{ fontSize: "0.78rem", color: "var(--muted2)", marginTop: 6 }}>
          {t("admin.srv.cv.uploadNote")}
        </div>
      </div>
      <div className="field" style={{ marginTop: 12 }}>
        <label className="field-label">{t("admin.srv.cv.block")}</label>
        <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
          <input type="checkbox" id="clientEnforceToggle" checked={enforce} onChange={(e) => setEnforce(e.target.checked)} />
          <span id="clientEnforceLabel" style={{ fontSize: "0.9rem" }}>
            {enforce ? t("admin.srv.cv.blockOn") : t("admin.srv.cv.blockOff")}
          </span>
        </label>
      </div>
      {enforce && (
        <div
          id="clientEnforceWarning"
          style={{
            marginTop: 10,
            padding: "10px 12px",
            borderRadius: 8,
            background: "rgba(229,9,20,0.12)",
            color: "var(--red)",
            fontSize: "0.82rem",
          }}
        >
          {t("admin.srv.cv.warning")}
        </div>
      )}
      <div className="form-actions">
        <button className="btn btn-primary" id="saveClientVersionBtn" onClick={() => void save()}>
          {t("admin.srv.save")}
        </button>
      </div>
    </div>
  );
}

/**
 * `apkUploadedAt`/`apkVersion` are informational only — set by a successful
 * upload, never edited directly. The "no longer points at it" note catches an
 * admin editing Download URL back to an external link after uploading: the
 * file stays on disk (nothing deletes it) but the server stops serving it, so
 * this is the only place that fact is visible.
 */
function apkStatusText(s: ClientVersionSettings | null): string {
  if (!s) return t("common.loading");
  if (!s.apkUploadedAt) return t("admin.srv.cv.noApk");
  const hosted = (s.downloadUrl || "").endsWith("/api/version/download");
  return (
    t("admin.srv.cv.hosted", { version: s.apkVersion || "?", when: relativeDate(s.apkUploadedAt) }) +
    (hosted ? "" : t("admin.srv.cv.notPointing"))
  );
}

// ── Sync ──

function SyncCard({ toast }: { toast: Toast }): JSX.Element {
  useT();
  const [enabled, setEnabled] = useState(false);
  const [interval, setIntervalValue] = useState("");

  useEffect(() => {
    void (async () => {
      try {
        const s = await api<{ enabled: boolean; intervalMinutes: number }>("/api/settings/sync");
        setEnabled(!!s.enabled);
        setIntervalValue(String(s.intervalMinutes));
      } catch (err) {
        toast((err as Error).message, "error");
      }
    })();
  }, [toast]);

  async function save(): Promise<void> {
    const minutes = parseInt(interval, 10);
    if (!minutes || minutes < 1) return toast(t("admin.srv.sync.interval"), "error");
    try {
      await api("/api/settings/sync", { method: "PUT", body: { enabled, interval_minutes: minutes } });
      toast(t("admin.srv.sync.saved"));
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  return (
    <div className="card">
      <div className="card-title">{t("admin.srv.sync")}</div>
      <div className="section-sub" style={{ marginBottom: 12 }}>
        {t("admin.srv.sync.desc")}
      </div>
      <div className="form-grid">
        <div className="field">
          <label className="field-label">{t("admin.srv.status")}</label>
          <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
            <input type="checkbox" id="syncEnabledToggle" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
            <span id="syncEnabledLabel" style={{ fontSize: "0.9rem" }}>{enabled ? t("admin.srv.enabled") : t("admin.srv.disabled")}</span>
          </label>
        </div>
        <div className="field">
          <label className="field-label">{t("admin.srv.sync.intervalLabel")}</label>
          <input
            className="field-input"
            id="syncIntervalInput"
            type="number"
            min="1"
            step="1"
            value={interval}
            onChange={(e) => setIntervalValue(e.target.value)}
          />
        </div>
      </div>
      <div className="form-actions">
        <button className="btn btn-primary" id="saveSyncBtn" onClick={() => void save()}>
          {t("admin.srv.save")}
        </button>
      </div>
    </div>
  );
}

// ── Hosting points ──

interface HpDraft {
  id: string | null;
  name: string;
  url: string;
  secret: string;
  enabled: boolean;
}

function HostingPointsCard({ toast }: { toast: Toast }): JSX.Element {
  useT();
  const [points, setPoints] = useState<HostingPoint[] | "error" | null>(null);
  const [draft, setDraft] = useState<HpDraft | null>(null);
  const [revealed, setRevealed] = useState<string | null>(null);

  const load = useCallback(async () => {
    try {
      setPoints(await api<HostingPoint[]>("/api/settings/hosting-points"));
    } catch {
      setPoints("error");
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  async function remove(hp: HostingPoint): Promise<void> {
    if (!confirm(t("admin.srv.hp.confirmRemove", { name: hp.name }))) return;
    try {
      await api(`/api/settings/hosting-points/${hp.id}`, { method: "DELETE" });
      toast(t("admin.srv.hp.removed"));
      void load();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  async function save(): Promise<void> {
    if (!draft) return;
    const name = draft.name.trim();
    const url = draft.url.trim();
    const secret = draft.secret.trim();
    if (!name || !url) return toast(t("admin.srv.hp.required"), "error");
    try {
      if (draft.id) {
        const body: Record<string, unknown> = { name, url, enabled: draft.enabled };
        if (secret) body.shared_secret = secret;
        await api(`/api/settings/hosting-points/${draft.id}`, { method: "PUT", body });
        toast(t("admin.srv.hp.updated"));
        setDraft(null);
        void load();
      } else {
        const body: Record<string, unknown> = { name, url };
        if (secret) body.shared_secret = secret;
        const created = await api<HostingPoint>("/api/settings/hosting-points", { method: "POST", body });
        setDraft(null);
        void load();
        if (created.shared_secret) setRevealed(created.shared_secret);
      }
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  return (
    <div className="card">
      <div className="card-title">{t("admin.srv.hp.title")}</div>
      <div className="section-sub" style={{ marginBottom: 12 }}>
        {t("admin.srv.hp.desc")}
      </div>
      <div id="hostingPointsContent">
        {points === null ? (
          <div className="empty">
            <div className="spinner" style={{ margin: "0 auto 16px" }} />
            <div style={{ color: "var(--muted2)", fontSize: "0.85rem" }}>{t("admin.srv.hp.loading")}</div>
          </div>
        ) : points === "error" ? (
          <div className="empty">
            <div className="empty-icon">
              <IconAlert />
            </div>
            <h3>{t("stats.couldntLoad")}</h3>
            <p>{t("admin.srv.hp.failed")}</p>
          </div>
        ) : !points.length ? (
          <div className="empty">
            <div className="empty-icon">
              <IconGlobe />
            </div>
            <h3>{t("admin.srv.hp.none")}</h3>
            <p>{t("admin.srv.hp.noneHint")}</p>
          </div>
        ) : (
          <div className="pref-grid">
            {points.map((hp) => (
              <div className="pref-row" key={hp.id}>
                <div className="pref-info">
                  <div className="pref-key">{hp.name}</div>
                  <div className="pref-desc">{hp.url}</div>
                  <div className="pref-desc">
                    {hp.enabled ? t("admin.srv.enabled") : t("admin.srv.disabled")} ·{" "}
                    {hp.last_sync_status === "error"
                      ? `${t("admin.srv.hp.syncFailed")}${hp.last_sync_error ? ": " + hp.last_sync_error : ""}`
                      : hp.last_synced_at
                        ? t("admin.srv.hp.lastSynced", { when: relativeDate(hp.last_synced_at) })
                        : t("admin.srv.hp.never")}
                  </div>
                </div>
                <div className="pref-actions">
                  <button
                    className="btn btn-ghost btn-sm btn-icon"
                    title={t("admin.srv.hp.edit")}
                    onClick={() =>
                      setDraft({ id: hp.id, name: hp.name, url: hp.url, secret: "", enabled: hp.enabled })
                    }
                  >
                    ✎
                  </button>
                  <button className="btn btn-danger btn-sm btn-icon" title={t("common.delete")} onClick={() => void remove(hp)}>
                    ✕
                  </button>
                </div>
              </div>
            ))}
          </div>
        )}
      </div>
      <div className="form-actions">
        <button
          className="btn btn-secondary btn-sm"
          id="addHostingPointBtn"
          onClick={() => setDraft({ id: null, name: "", url: "", secret: "", enabled: true })}
        >
          {t("admin.srv.hp.add")}
        </button>
      </div>

      <Modal id="hostingPointModal" open={Boolean(draft)} onClose={() => setDraft(null)}>
        {draft && (
          <>
            <div className="modal-title" id="hpModalTitle">{draft.id ? t("admin.srv.hp.editTitle") : t("admin.srv.hp.addTitle")}</div>
            <div className="modal-desc" id="hpModalDesc">
              {draft.id ? t("admin.srv.hp.editDesc") : t("admin.srv.hp.addDesc")}
            </div>
            <div className="form-grid full" style={{ gap: 12 }}>
              <div className="field">
                <label className="field-label">{t("admin.srv.hp.name")}</label>
                <input
                  className="field-input"
                  type="text"
                  id="hpNameInput"
                  placeholder={t("admin.srv.hp.namePh")}
                  value={draft.name}
                  onChange={(e) => setDraft({ ...draft, name: e.target.value })}
                />
              </div>
              <div className="field">
                <label className="field-label">URL</label>
                <input
                  className="field-input"
                  type="url"
                  id="hpUrlInput"
                  placeholder="https://peer.example.com"
                  value={draft.url}
                  onChange={(e) => setDraft({ ...draft, url: e.target.value })}
                />
              </div>
              <div className="field">
                <label className="field-label">{t("admin.srv.hp.secret")}</label>
                <input
                  className="field-input"
                  type="text"
                  id="hpSecretInput"
                  placeholder={draft.id ? t("admin.srv.hp.secretKeep") : t("admin.srv.hp.secretGen")}
                  value={draft.secret}
                  onChange={(e) => setDraft({ ...draft, secret: e.target.value })}
                />
                <span className="field-hint">{t("admin.srv.hp.secretHint")}</span>
              </div>
              {draft.id && (
                <div className="field" id="hpEnabledField">
                  <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
                    <input
                      type="checkbox"
                      id="hpEnabledInput"
                      checked={draft.enabled}
                      onChange={(e) => setDraft({ ...draft, enabled: e.target.checked })}
                    />
                    <span className="field-label" style={{ margin: 0 }}>
                      {t("admin.srv.enabled")}
                    </span>
                  </label>
                </div>
              )}
            </div>
            <div className="modal-actions">
              <button className="btn btn-ghost" id="cancelHpBtn" onClick={() => setDraft(null)}>
                {t("common.cancel")}
              </button>
              <button className="btn btn-primary" id="saveHpBtn" onClick={() => void save()}>
                {t("admin.srv.save")}
              </button>
            </div>
          </>
        )}
      </Modal>

      <Modal id="hpSecretModal" open={revealed !== null} onClose={() => setRevealed(null)}>
        {revealed !== null && (
          <>
            <div className="modal-title">{t("admin.srv.hp.secretTitle")}</div>
            <div className="modal-desc">{t("admin.srv.hp.secretDesc")}</div>
            <div className="field">
              <input className="field-input" id="hpSecretRevealInput" type="text" readOnly value={revealed} />
            </div>
            <div className="modal-actions">
              <button
                className="btn btn-ghost"
                id="copyHpSecretBtn"
                onClick={async () => {
                  try {
                    await navigator.clipboard.writeText(revealed);
                    toast(t("admin.srv.hp.copied"));
                  } catch {
                    toast(t("admin.srv.hp.copyManual"), "error");
                  }
                }}
              >
                {t("admin.srv.hp.copy")}
              </button>
              <button className="btn btn-primary" id="closeHpSecretBtn" onClick={() => setRevealed(null)}>
                {t("common.done")}
              </button>
            </div>
          </>
        )}
      </Modal>
    </div>
  );
}

// ── Power ──

function PowerCard({ toast }: { toast: Toast }): JSX.Element {
  useT();
  const [enabled, setEnabled] = useState(false);
  const [idleMinutes, setIdleMinutes] = useState("");
  const [minUptime, setMinUptime] = useState("");
  const [status, setStatus] = useState<PowerStatus | "error" | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [confirmText, setConfirmText] = useState("");
  const [requesting, setRequesting] = useState(false);

  const loadStatus = useCallback(async () => {
    try {
      setStatus(await api<PowerStatus>("/api/settings/power/status"));
    } catch {
      setStatus("error");
    }
  }, []);

  useEffect(() => {
    void (async () => {
      try {
        const s = await api<{ enabled: boolean; idleMinutes: number; minUptimeMinutes: number }>("/api/settings/power");
        setEnabled(!!s.enabled);
        setIdleMinutes(String(s.idleMinutes));
        setMinUptime(String(s.minUptimeMinutes));
      } catch (err) {
        toast((err as Error).message, "error");
      }
    })();
    void loadStatus();
  }, [loadStatus, toast]);

  async function save(): Promise<void> {
    const idle = parseInt(idleMinutes, 10);
    const uptime = parseInt(minUptime, 10);
    if (isNaN(idle) || idle < 0) return toast(t("admin.srv.pw.idleErr"), "error");
    if (isNaN(uptime) || uptime < 0) return toast(t("admin.srv.pw.uptimeErr"), "error");
    try {
      await api("/api/settings/power", {
        method: "PUT",
        body: { enabled, idle_minutes: idle, min_uptime_minutes: uptime },
      });
      toast(t("admin.srv.pw.saved"));
      void loadStatus();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  async function shutdown(): Promise<void> {
    setRequesting(true);
    try {
      await api("/api/settings/power/shutdown", { method: "POST" });
      toast(t("admin.srv.pw.requested"));
      setConfirming(false);
      void loadStatus();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setRequesting(false);
    }
  }

  async function cancelShutdown(): Promise<void> {
    try {
      await api("/api/settings/power/shutdown/cancel", { method: "POST" });
      toast(t("admin.srv.pw.cancelled"));
      void loadStatus();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  // A shutdown "request" is just a flag the app sets — the app runs in Docker
  // and can't power off the host itself. A host-side process polls for that
  // flag, on up to a ~30s delay, so the UI reflects "requested" rather than an
  // immediate state change.
  const pending = status !== null && status !== "error" && status.shouldShutdown && status.reason === "manual";

  return (
    <>
      <div className="card">
        <div className="card-title">{t("admin.srv.pw.autoTitle")}</div>
        <div className="section-sub" style={{ marginBottom: 12 }}>
          {t("admin.srv.pw.autoDesc")}
        </div>
        <div className="form-grid">
          <div className="field">
            <label className="field-label">{t("admin.srv.status")}</label>
            <label style={{ display: "flex", alignItems: "center", gap: 8, cursor: "pointer" }}>
              <input type="checkbox" id="powerEnabledToggle" checked={enabled} onChange={(e) => setEnabled(e.target.checked)} />
              <span id="powerEnabledLabel" style={{ fontSize: "0.9rem" }}>{enabled ? t("admin.srv.enabled") : t("admin.srv.disabled")}</span>
            </label>
          </div>
          <div className="field">
            <label className="field-label">{t("admin.srv.pw.idle")}</label>
            <input
              className="field-input"
              type="number"
              min="0"
              step="1"
              id="powerIdleMinutesInput"
              value={idleMinutes}
              onChange={(e) => setIdleMinutes(e.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label">{t("admin.srv.pw.minUptime")}</label>
            <input
              className="field-input"
              type="number"
              min="0"
              step="1"
              id="powerMinUptimeInput"
              value={minUptime}
              onChange={(e) => setMinUptime(e.target.value)}
            />
          </div>
        </div>
        <div className="form-actions">
          <button className="btn btn-primary" id="savePowerSettingsBtn" onClick={() => void save()}>
            {t("admin.srv.save")}
          </button>
        </div>
      </div>

      <div className="danger-card">
        <div className="danger-title">{t("admin.srv.pw.title")}</div>
        <div className="danger-desc" id="powerStatusDesc">{powerStatusText(status)}</div>
        <div className="form-actions">
          {!pending && (
            <button
              className="btn btn-danger"
              id="shutdownServerBtn"
              onClick={() => {
                setConfirmText("");
                setConfirming(true);
              }}
            >
              {t("admin.srv.pw.shutdown")}
            </button>
          )}
          {pending && (
            <button className="btn btn-ghost" id="cancelPendingShutdownBtn" onClick={() => void cancelShutdown()}>
              {t("admin.srv.pw.cancelPending")}
            </button>
          )}
        </div>
      </div>

      <Modal id="shutdownModal" open={confirming} onClose={() => setConfirming(false)}>
        {confirming && (
          <>
            <div className="modal-title" style={{ color: "var(--red)" }}>
              {t("admin.srv.pw.shutdownQ")}
            </div>
            <div className="modal-desc">{t("admin.srv.pw.shutdownDesc", { word: "SHUTDOWN" })}</div>
            <div className="field">
              <input
                className="field-input"
                type="text"
                id="shutdownConfirmInput"
                placeholder={t("admin.srv.pw.typeToConfirm", { word: "SHUTDOWN" })}
                value={confirmText}
                onChange={(e) => setConfirmText(e.target.value)}
              />
            </div>
            <div className="modal-actions">
              <button className="btn btn-ghost" id="cancelShutdownModalBtn" onClick={() => setConfirming(false)}>
                {t("common.cancel")}
              </button>
              <button
                className="btn btn-danger"
                id="confirmShutdownBtn"
                disabled={confirmText !== "SHUTDOWN" || requesting}
                onClick={() => void shutdown()}
              >
                {requesting ? t("admin.srv.requesting") : t("admin.srv.pw.shutdownNow")}
              </button>
            </div>
          </>
        )}
      </Modal>
    </>
  );
}

function powerStatusText(status: PowerStatus | "error" | null): string {
  if (status === null) return t("admin.srv.pw.loading");
  if (status === "error") return t("admin.srv.pw.failed");
  if (status.shouldShutdown && status.reason === "manual") return t("admin.srv.pw.pending");
  return status.enabled
    ? t("admin.srv.pw.autoEnabled", { idle: status.idleMinutes ?? 0, now: Math.floor((status.idleSeconds ?? 0) / 60) })
    : t("admin.srv.pw.manualDesc");
}
