/**
 * Admin: who may create an account here, and the invite codes that let people
 * in when it's invite-only. Existing accounts are never affected by the mode.
 */
import { useCallback, useEffect, useState, type JSX } from "react";
import { api } from "../../lib/auth";
import { appPageHref } from "../../lib/base";
import { formatDate, useT } from "../../lib/i18n";

type Toast = (msg: string, type?: "success" | "error") => void;
type Mode = "open" | "invite" | "closed";

interface Invite {
  id: string;
  code: string;
  note: string | null;
  created_at: string;
  expires_at: string | null;
  max_uses: number;
  uses: number;
  status: "active" | "revoked" | "expired" | "used-up";
}

const MODES: Mode[] = ["open", "invite", "closed"];

const STATUS_CLASS: Record<Invite["status"], string> = {
  active: "ready",
  "used-up": "none",
  expired: "none",
  revoked: "failed",
};

/** The link someone opens to sign up with this code already filled in. */
function inviteLink(code: string): string {
  return `${window.location.origin}${appPageHref(`/login?invite=${encodeURIComponent(code)}`)}`;
}

export function RegistrationCard({ toast }: { toast: Toast }): JSX.Element {
  const { t } = useT();
  const [mode, setMode] = useState<Mode | null>(null);
  const [invites, setInvites] = useState<Invite[]>([]);
  const [maxUses, setMaxUses] = useState("1");
  const [days, setDays] = useState("7");
  const [note, setNote] = useState("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(async (): Promise<void> => {
    try {
      const [m, list] = await Promise.all([
        api<{ mode: Mode }>("/api/settings/registration"),
        api<Invite[]>("/api/settings/invites"),
      ]);
      setMode(m.mode);
      setInvites(list);
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }, [toast]);

  useEffect(() => {
    void load();
  }, [load]);

  async function changeMode(next: Mode): Promise<void> {
    const before = mode;
    setMode(next);
    try {
      await api("/api/settings/registration", { method: "PUT", body: { mode: next } });
      toast(t("admin.signups.saved"));
    } catch (err) {
      setMode(before);
      toast((err as Error).message, "error");
    }
  }

  async function create(): Promise<void> {
    setBusy(true);
    try {
      const invite = await api<Invite>("/api/settings/invites", {
        method: "POST",
        body: {
          maxUses: Number(maxUses) || 1,
          expiresInDays: days.trim() === "" ? null : Number(days),
          note: note.trim() || undefined,
        },
      });
      setNote("");
      await copy(inviteLink(invite.code), t("admin.invites.created"));
      await load();
    } catch (err) {
      toast((err as Error).message, "error");
    } finally {
      setBusy(false);
    }
  }

  async function revoke(i: Invite): Promise<void> {
    if (!confirm(t("admin.invites.confirmRevoke", { code: i.code }))) return;
    try {
      await api(`/api/settings/invites/${i.id}`, { method: "DELETE" });
      toast(t("admin.invites.revoked"));
      await load();
    } catch (err) {
      toast((err as Error).message, "error");
    }
  }

  async function copy(text: string, ok: string): Promise<void> {
    try {
      await navigator.clipboard.writeText(text);
      toast(ok);
    } catch {
      // Clipboard access can be refused (insecure origin, permissions); the
      // code is on screen either way.
      toast(t("admin.invites.copyFailed", { text }), "error");
    }
  }

  const help = mode ? t(`admin.signups.${mode}Help`) : null;

  return (
    <div className="card" id="registrationCard">
      <div className="card-title">{t("admin.signups.title")}</div>
      <div className="form-grid full">
        <div className="field">
          <label className="field-label" htmlFor="registrationMode">{t("admin.signups.whoCan")}</label>
          <select
            className="field-input"
            id="registrationMode"
            value={mode ?? ""}
            disabled={mode === null}
            onChange={(e) => void changeMode(e.target.value as Mode)}
          >
            {mode === null ? <option value="">{t("common.loading")}</option> : null}
            {MODES.map((m) => (
              <option key={m} value={m}>{t(`admin.signups.${m}`)}</option>
            ))}
          </select>
          {help ? <span className="field-hint">{help}</span> : null}
        </div>
      </div>

      <div className="invite-head">{t("admin.invites.title")}</div>
      <div className="filter-bar">
        <input
          className="field-input"
          type="number"
          min="1"
          max="1000"
          aria-label={t("admin.invites.uses")}
          title={t("admin.invites.usesHint")}
          placeholder={t("admin.invites.uses")}
          value={maxUses}
          onChange={(e) => setMaxUses(e.target.value)}
        />
        <input
          className="field-input"
          type="number"
          min="1"
          max="3650"
          aria-label={t("admin.invites.days")}
          title={t("admin.invites.daysHint")}
          placeholder={t("admin.invites.days")}
          value={days}
          onChange={(e) => setDays(e.target.value)}
        />
        <input
          className="field-input"
          aria-label={t("admin.invites.note")}
          placeholder={t("admin.invites.notePlaceholder")}
          maxLength={120}
          value={note}
          onChange={(e) => setNote(e.target.value)}
        />
        <button className="btn btn-secondary btn-sm" disabled={busy} onClick={() => void create()}>
          {t("admin.invites.new")}
        </button>
      </div>

      {invites.length === 0 ? (
        <div className="field-hint">{t("admin.invites.none")}</div>
      ) : (
        <div className="invite-list">
          {invites.map((i) => {
            return (
              <div className="invite-row" key={i.id}>
                <code className="invite-code">{i.code}</code>
                <span className={`invite-pill ${STATUS_CLASS[i.status]}`}>{t(`admin.invites.status.${i.status}`)}</span>
                <span className="invite-meta">
                  {t("admin.invites.used", { uses: i.uses, max: i.max_uses })}
                  {i.expires_at ? ` · ${t("admin.invites.expires", { date: formatDate(i.expires_at) })}` : ` · ${t("admin.invites.noExpiry")}`}
                  {i.note ? ` · ${i.note}` : ""}
                </span>
                <span className="invite-actions">
                  {i.status === "active" ? (
                    <button className="btn btn-ghost btn-sm" onClick={() => void copy(inviteLink(i.code), t("admin.invites.linkCopied"))}>
                      {t("admin.invites.copyLink")}
                    </button>
                  ) : null}
                  {i.status === "active" ? (
                    <button className="btn btn-ghost btn-sm" onClick={() => void revoke(i)}>
                      {t("admin.invites.revoke")}
                    </button>
                  ) : null}
                </span>
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
