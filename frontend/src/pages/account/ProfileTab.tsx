/** Profile settings: display name, avatar, password and the danger zone. */
import { useEffect, useState, type JSX } from "react";
import { api } from "../../lib/auth";
import { t, useT } from "../../lib/i18n";
import type { AccountUser } from "./types";

type Toast = (msg: string, type?: "success" | "error") => void;

interface Props {
  user: AccountUser;
  onUserChanged: (u: AccountUser) => void;
  toast: Toast;
  onDeleteAccount: () => void;
}

export function ProfileTab({ user, onUserChanged, toast, onDeleteAccount }: Props): JSX.Element {
  useT();
  const [displayName, setDisplayName] = useState(user.display_name || "");
  const [avatarUrl, setAvatarUrl] = useState(user.avatar_url || "");
  const [saving, setSaving] = useState(false);
  const [newPw, setNewPw] = useState("");
  const [confirmPw, setConfirmPw] = useState("");
  const [currentPw, setCurrentPw] = useState("");

  // The form is pre-filled from the account, and re-filled when a save
  // returns a changed one.
  useEffect(() => {
    setDisplayName(user.display_name || "");
    setAvatarUrl(user.avatar_url || "");
  }, [user]);

  async function save(): Promise<void> {
    setSaving(true);
    try {
      const updated = await api<AccountUser>("/api/account/me", {
        method: "PATCH",
        body: {
          display_name: displayName.trim() || undefined,
          avatar_url: avatarUrl.trim() || undefined,
        },
      });
      onUserChanged(updated);
      toast(t("profile.saved"));
    } catch (e) {
      toast((e as Error).message, "error");
    } finally {
      setSaving(false);
    }
  }

  function changePassword(): void {
    if (!newPw || !confirmPw) return toast(t("profile.err.fill"), "error");
    if (newPw !== confirmPw) return toast(t("profile.err.mismatch"), "error");
    if (newPw.length < 8) return toast(t("profile.err.short"), "error");
    // Password change would go via a dedicated endpoint not in this scope
    toast(t("profile.err.notWired"), "error");
  }

  return (
    <>
      <div className="section-head">
        <div>
          <div className="section-title">{t("profile.title")}</div>
          <div className="section-sub">{t("profile.sub")}</div>
        </div>
      </div>

      <div className="card">
        <div className="card-title">{t("profile.displayInfo")}</div>
        <div className="form-grid">
          <div className="field">
            <label className="field-label">{t("profile.displayName")}</label>
            <input
              className="field-input"
              type="text"
              id="displayName"
              placeholder={t("profile.displayNamePh")}
              value={displayName}
              onChange={(e) => setDisplayName(e.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label">{t("profile.email")}</label>
            <input
              className="field-input"
              type="email"
              id="emailField"
              placeholder="your@email.com"
              disabled
              style={{ opacity: 0.5, cursor: "not-allowed" }}
              value={user.email}
              readOnly
            />
            <span className="field-hint">{t("profile.emailHint")}</span>
          </div>
          <div className="field" style={{ gridColumn: "1/-1" }}>
            <label className="field-label">{t("profile.avatarUrl")}</label>
            <input
              className="field-input"
              type="url"
              id="avatarUrl"
              placeholder="https://example.com/avatar.jpg"
              value={avatarUrl}
              onChange={(e) => setAvatarUrl(e.target.value)}
            />
            <span className="field-hint">{t("profile.avatarHint")}</span>
          </div>
        </div>
        <div className="form-actions">
          <button className="btn btn-primary" id="saveProfileBtn" disabled={saving} onClick={() => void save()}>
            {saving ? t("profile.saving") : t("profile.save")}
          </button>
          <button
            className="btn btn-ghost"
            id="cancelProfileBtn"
            onClick={() => {
              setDisplayName(user.display_name || "");
              setAvatarUrl(user.avatar_url || "");
            }}
          >
            {t("profile.discard")}
          </button>
        </div>
      </div>

      <div className="card">
        <div className="card-title">{t("profile.security")}</div>
        <div className="form-grid">
          <div className="field">
            <label className="field-label">{t("profile.currentPw")}</label>
            <input
              className="field-input"
              type="password"
              id="currentPw"
              placeholder="••••••••"
              value={currentPw}
              onChange={(e) => setCurrentPw(e.target.value)}
            />
          </div>
          <div style={{ display: "none" }} id="pwSpacer" />
          <div className="field">
            <label className="field-label">{t("profile.newPw")}</label>
            <input
              className="field-input"
              type="password"
              id="newPw"
              placeholder={t("profile.minChars")}
              value={newPw}
              onChange={(e) => setNewPw(e.target.value)}
            />
          </div>
          <div className="field">
            <label className="field-label">{t("profile.confirmPw")}</label>
            <input
              className="field-input"
              type="password"
              id="confirmPw"
              placeholder={t("profile.repeatPw")}
              value={confirmPw}
              onChange={(e) => setConfirmPw(e.target.value)}
            />
          </div>
        </div>
        <div className="form-actions">
          <button className="btn btn-primary" id="changePwBtn" onClick={changePassword}>
            {t("profile.updatePw")}
          </button>
        </div>
      </div>

      <div className="danger-card">
        <div className="danger-title">{t("profile.danger")}</div>
        <div className="danger-desc">{t("profile.dangerDesc")}</div>
        <button className="btn btn-danger" id="deleteAccountBtn" onClick={onDeleteAccount}>
          {t("profile.deleteAccount")}
        </button>
      </div>
    </>
  );
}
