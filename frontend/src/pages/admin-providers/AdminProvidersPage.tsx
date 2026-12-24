/**
 * Admin: enable/disable sources and clear their cached responses — a port of
 * public/admin-providers.html + scripts/admin-providers.js. Styled by the
 * account page's stylesheet, so it shares that scope.
 */
import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useState, type JSX } from "react";
import { IconAlert, IconRadio } from "../../components/icons/icons";
import { AppLink } from "../../components/layout/AppLink";
import { TopNav } from "../../components/layout/TopNav";
import { useStatusToast } from "../../components/ui/Toast";
import { useAdminAccess } from "../../hooks/useAdminAccess";
import { BackupIssues, type IssueFilter } from "./BackupIssues";
import { usePageScope } from "../../hooks/usePageScope";
import { api } from "../../lib/auth";
import { pageHref } from "../../lib/pages";
import { useT } from "../../lib/i18n";
import { getLanguageLabel, groupFamilies } from "../../lib/provider-names";
import type { ProviderInfo } from "../../lib/types";
import "../account/account.css";
import "../account/providers-admin.css";

type AdminProvider = ProviderInfo & { disabled?: boolean; backup?: string | null };

interface CaptureState {
  running: boolean;
  total: number;
  done: number;
  captured: number;
  failed: number;
}

interface BackupStatus {
  matched: number;
  unmatched: number;
  weak: number;
  manual: number;
  snapshots: number;
  missing: number;
  capture: CaptureState | null;
}

function Empty({ icon, title, children }: { icon: JSX.Element; title: string; children: React.ReactNode }): JSX.Element {
  return (
    <div className="empty">
      <div className="empty-icon">{icon}</div>
      <h3>{title}</h3>
      <p>{children}</p>
    </div>
  );
}

/** Backup-provider picker for one source, with how its library is faring on the backup. */
function BackupControl({
  provider,
  candidates,
  onChange,
  onMessage,
}: {
  provider: AdminProvider;
  candidates: AdminProvider[];
  onChange: (slug: string, backup: string | null) => void;
  onMessage: (text: string, kind?: "success" | "error") => void;
}): JSX.Element {
  const { t } = useT();
  const [issues, setIssues] = useState<IssueFilter | null>(null);
  const status = useQuery<BackupStatus>({
    queryKey: ["admin-provider-backup", provider.name, provider.backup ?? null],
    queryFn: () => api<BackupStatus>(`/api/settings/providers/${provider.name}/backup/status`),
    retry: false,
    // Follow a running capture until it finishes.
    refetchInterval: (q) => (q.state.data?.capture?.running ? 2000 : false),
  });
  const queryClient = useQueryClient();
  async function capture() {
    await api(`/api/settings/providers/${provider.name}/capture-titles`, { method: "POST" });
    await queryClient.invalidateQueries({ queryKey: ["admin-provider-backup", provider.name] });
  }
  const cap = status.data?.capture ?? null;
  // Same 18+ classification only — the server enforces it too; this keeps the list honest.
  const options = candidates.filter(
    (c) => c.name !== provider.name && Boolean(c.adult) === Boolean(provider.adult) && (!c.disabled || c.name === provider.backup),
  );
  const d = status.data;
  const pct = cap?.running && cap.total ? Math.round((cap.done / cap.total) * 100) : 0;
  return (
    <div className="pv-backup">
      <div className="pv-backup-row">
        <label htmlFor={`backup-${provider.name}`}>{t("adminProviders.backup")}</label>
        <select
          id={`backup-${provider.name}`}
          data-backup-slug={provider.name}
          value={provider.backup ?? ""}
          onChange={(e) => onChange(provider.name, e.target.value || null)}
        >
          <option value="">{t("adminProviders.backupNone")}</option>
          {options.map((o) => (
            <option key={o.name} value={o.name}>
              {o.name}
            </option>
          ))}
        </select>
      </div>
      {!provider.backup || !d ? <div className="pv-help">{t("adminProviders.backupHelp")}</div> : null}
      {provider.backup && d ? (
        <>
          <div className="pv-stats">
            <span className="pv-stat"><b>{d.matched}</b> {t("adminProviders.stat.matched")}</span>
            <button className={`pv-stat${d.unmatched ? " warn" : ""}`} onClick={() => setIssues("unmatched")}><b>{d.unmatched}</b> {t("adminProviders.stat.notFound")}</button>
            <button className={`pv-stat${d.weak ? " warn" : ""}`} onClick={() => setIssues("weak")}><b>{d.weak}</b> {t("adminProviders.stat.weak")}</button>
            <button className="pv-stat" onClick={() => setIssues("manual")}><b>{d.manual}</b> {t("adminProviders.stat.manual")}</button>
            <span className="pv-stat"><b>{d.snapshots}</b> {t("adminProviders.stat.remembered")}</span>
          </div>
          <div className="pv-capture">
            <button className="btn btn-secondary btn-sm" data-issues-slug={provider.name} onClick={() => setIssues(d.unmatched ? "unmatched" : d.weak ? "weak" : "unresolved")}>
              {t("adminProviders.issues.open")}
            </button>
          </div>
          {issues && provider.backup ? (
            <BackupIssues slug={provider.name} backup={provider.backup} initialFilter={issues} onClose={() => setIssues(null)} onMessage={onMessage} />
          ) : null}
          <div className="pv-help">
            {cap?.running
              ? t("adminProviders.captureRunning", { done: cap.done, total: cap.total, failed: cap.failed })
              : d.missing > 0
                ? t("adminProviders.captureMissing", { count: d.missing })
                : cap
                  ? t("adminProviders.captureDone", { captured: cap.captured, total: cap.total, failed: cap.failed })
                  : t("adminProviders.captureNone")}
          </div>
          {cap?.running ? (
            <div className="pv-bar"><i style={{ width: `${pct}%` }} /></div>
          ) : null}
          <div className="pv-capture">
            <button className="btn btn-secondary btn-sm" data-capture-slug={provider.name} disabled={cap?.running} onClick={() => void capture()}>
              {t("adminProviders.captureNow")}
            </button>
            <span className="pv-help">{t("adminProviders.captureHelp")}</span>
          </div>
        </>
      ) : null}
    </div>
  );
}

export default function AdminProvidersPage(): JSX.Element {
  const { t } = useT();
  usePageScope("account", t("adminProviders.tabTitle"), "italic");
  const access = useAdminAccess();
  const queryClient = useQueryClient();
  const { toast, show } = useStatusToast();

  // A non-admin has no reason to be here at all.
  useEffect(() => {
    if (access.data === "no") window.location.href = pageHref("/account");
  }, [access.data]);

  const providers = useQuery<AdminProvider[]>({
    queryKey: ["admin-providers"],
    enabled: access.data === "yes",
    retry: false,
    queryFn: () => api<AdminProvider[]>("/api/settings/providers"),
  });

  async function toggle(slug: string, disabled: boolean) {
    try {
      await api(`/api/settings/providers/${slug}`, { method: "PUT", body: { disabled } });
      queryClient.setQueryData<AdminProvider[]>(["admin-providers"], (list) =>
        (list ?? []).map((p) => (p.name === slug ? { ...p, disabled } : p)),
      );
      show(t(disabled ? "adminProviders.disabled" : "adminProviders.enabled", { slug }));
    } catch (err) {
      show(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function setBackup(slug: string, backup: string | null) {
    try {
      await api(`/api/settings/providers/${slug}/backup`, { method: "PUT", body: { backup } });
      queryClient.setQueryData<AdminProvider[]>(["admin-providers"], (list) =>
        (list ?? []).map((p) => (p.name === slug ? { ...p, backup } : p)),
      );
      show(backup ? t("adminProviders.backupSet", { slug, backup }) : t("adminProviders.backupCleared", { slug }));
    } catch (err) {
      show(err instanceof Error ? err.message : String(err), "error");
    }
  }

  async function clearCache(slug: string) {
    try {
      const result = await api<{ keysDeleted: number }>(`/api/settings/providers/${slug}/clear-cache`, {
        method: "POST",
      });
      show(t("adminProviders.cleared", { count: result.keysDeleted, slug }));
    } catch (err) {
      show(err instanceof Error ? err.message : String(err), "error");
    }
  }

  let content: JSX.Element;
  if (access.data === "unknown") {
    content = (
      <Empty icon={<IconAlert />} title={t("adminProviders.accessFailed")}>
        {t("adminProviders.accessFailedBody")}
      </Empty>
    );
  } else if (!access.data || access.data === "no" || providers.isPending) {
    content = (
      <div className="empty">
        <div className="spinner" style={{ margin: "0 auto 16px" }} />
        <div style={{ color: "var(--muted2)", fontSize: "0.85rem" }}>{t("adminProviders.loading")}</div>
      </div>
    );
  } else if (providers.isError) {
    content = (
      <Empty icon={<IconAlert />} title={t("adminProviders.couldntLoad")}>
        {providers.error.message || t("adminProviders.loadFailed")}
      </Empty>
    );
  } else if (!providers.data.length) {
    content = (
      <Empty icon={<IconRadio />} title={t("adminProviders.noneTitle")}>
        {t("adminProviders.noneBody")}
      </Empty>
    );
  } else {
    const list = providers.data;
    const families = groupFamilies(list);
    const bySlug = new Map(list.map((p) => [p.name, p]));
    content = (
      <>
        <div className="pv-summary">
          <span className="pv-chip"><b>{list.length - list.filter((p) => p.disabled).length}</b>{t("adminProviders.statusEnabled")}</span>
          <span className="pv-chip"><b>{list.filter((p) => p.disabled).length}</b>{t("adminProviders.statusDisabled")}</span>
        </div>
        {families.map((family) => (
          <section className="pv-family" key={family.id}>
            <div className="pv-family-head">
              <div className="pv-family-name">{family.displayName}</div>
              <div className="pv-family-desc">{family.description}</div>
            </div>
            {family.languages.map((lang) => {
              const self = bySlug.get(lang.slug);
              const disabled = self?.disabled === true;
              return (
                <div className={`pv-variant${disabled ? " is-off" : ""}`} key={lang.slug}>
                  <div className="pv-top">
                    <div className="pv-id">
                      <div className="pv-lang">
                        {lang.label || getLanguageLabel(lang.code)}
                        <span className="pv-pill">{disabled ? t("adminProviders.statusDisabled") : t("adminProviders.statusEnabled")}</span>
                      </div>
                      <div className="pv-slug">{lang.slug}</div>
                    </div>
                    <label className="pv-switch">
                      <input
                        type="checkbox"
                        data-toggle-slug={lang.slug}
                        checked={!disabled}
                        onChange={(e) => void toggle(lang.slug, !e.target.checked)}
                      />
                      <span className="pv-track" />
                      <span data-toggle-label={lang.slug}>
                        {disabled ? t("adminProviders.statusDisabled") : t("adminProviders.statusEnabled")}
                      </span>
                    </label>
                    <button className="btn btn-ghost btn-sm" data-clear-cache={lang.slug} onClick={() => void clearCache(lang.slug)}>
                      {t("adminProviders.clearCache")}
                    </button>
                  </div>
                  {self ? <BackupControl provider={self} candidates={list} onChange={(slug, backup) => void setBackup(slug, backup)} onMessage={show} /> : null}
                </div>
              );
            })}
          </section>
        ))}
      </>
    );
  }

  return (
    <>
      <TopNav signOut />

      <div className="page-body page-body-offset pv-wrap">
        <div className="section-head">
          <div>
            <div className="section-title">{t("adminProviders.title")}</div>
            <div className="section-sub">
              {t("adminProviders.sub")} <AppLink to="/account">{t("adminProviders.backToAccount")}</AppLink>
            </div>
          </div>
          <div style={{ display: "flex", gap: 10, flexShrink: 0 }}>
            <AppLink className="btn btn-secondary btn-sm" to="/admin/local-provider">
              {t("adminProviders.library")}
            </AppLink>
          </div>
        </div>

        <section className="pv-family">
          <div className="pv-library">
            <div>
              <div className="pv-family-name">{t("adminProviders.library")}</div>
              <div className="pv-family-desc">{t("adminProviders.libraryBody")}</div>
            </div>
            <AppLink className="btn btn-secondary btn-sm" to="/admin/local-provider">
              {t("adminProviders.manageLibrary")}
            </AppLink>
          </div>
        </section>

        <div id="providersContent">{content}</div>
      </div>

      {toast}
    </>
  );
}
