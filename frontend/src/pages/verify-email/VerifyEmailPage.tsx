/**
 * Email verification — a port of public/verify-email.html + scripts/
 * verify-email.js. Auto-verifies a `?token=` and otherwise shows the
 * paste-a-code / resend panel. That fallback is the common path, not an edge
 * case: the emailed link can point at a hostname that no longer exists.
 */
import { useEffect, useRef, useState, type FormEvent, type JSX } from "react";
import { AppLink } from "../../components/layout/AppLink";
import { Spinner } from "../../components/ui/Spinner";
import { apiUrl } from "../../lib/base";
import { useT } from "../../lib/i18n";
import { AuthShell, StatusBadge, normalizeCode, useRedirectToLogin } from "../auth-pages/AuthShell";

type Panel = "verifying" | "success" | "manual";
type Notice = { kind: "error" | "success"; text: string } | null;

/** One verification per token: StrictMode would otherwise POST it twice in dev. */
let verifiedUrlToken: string | null = null;

export default function VerifyEmailPage(): JSX.Element {
  const { t } = useT();
  const [urlToken] = useState(() => new URLSearchParams(location.search).get("token"));
  const [panel, setPanel] = useState<Panel>(urlToken ? "verifying" : "manual");
  const [sub, setSub] = useState<"verify.pasteCode" | "verify.expired">("verify.pasteCode");
  const [notice, setNotice] = useState<Notice>(null);
  const [code, setCode] = useState("");
  const [email, setEmail] = useState("");
  const [verifyBusy, setVerifyBusy] = useState(false);
  const [resendBusy, setResendBusy] = useState(false);
  const tokenInput = useRef<HTMLInputElement>(null);
  const redirectNote = useRedirectToLogin(panel === "success");

  async function verify(token: string, fromUrl = false) {
    if (fromUrl) setPanel("verifying");

    let res: Response;
    let data: { error?: string; message?: string };
    try {
      res = await fetch(apiUrl("/api/auth/verify-email"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ token }),
      });
      data = (await res.json()) as typeof data;
    } catch {
      setPanel("manual");
      setNotice({ kind: "error", text: t("auth.offline") });
      return;
    }

    if (res.ok) {
      setPanel("success");
      return;
    }

    setPanel("manual");
    setSub("verify.expired");
    setNotice({ kind: "error", text: data.error ?? data.message ?? t("verify.failed") });
    if (fromUrl) requestAnimationFrame(() => tokenInput.current?.focus());
  }

  useEffect(() => {
    if (urlToken) {
      if (verifiedUrlToken === urlToken) return;
      verifiedUrlToken = urlToken;
      void verify(urlToken, true);
    } else {
      tokenInput.current?.focus();
    }
    // Once per visit, for the token the page was opened with.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function onManual(e: FormEvent) {
    e.preventDefault();
    const token = normalizeCode(code);
    if (!token) {
      setNotice({ kind: "error", text: t("verify.pasteCode") });
      return;
    }
    setVerifyBusy(true);
    try {
      await verify(token);
    } finally {
      setVerifyBusy(false);
    }
  }

  async function onResend(e: FormEvent) {
    e.preventDefault();
    setResendBusy(true);
    try {
      const res = await fetch(apiUrl("/api/auth/verify-email/resend"), {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ email: email.trim() }),
      });
      const data = (await res.json()) as { error?: string; message?: string };
      if (res.ok) setNotice({ kind: "success", text: data.message ?? t("verify.resent") });
      else setNotice({ kind: "error", text: data.error ?? t("verify.resendFailed") });
    } catch {
      setNotice({ kind: "error", text: t("auth.offline") });
    } finally {
      setResendBusy(false);
    }
  }

  return (
    <AuthShell title={t("verify.tabTitle")}>
      <div className={`panel${panel === "verifying" ? " active" : ""}`} id="panelVerifying">
        <h1 className="auth-heading">{t("verify.verifyingHeading")}</h1>
        <div className="verifying">
          <Spinner />
          <p>{t("verify.checkingLink")}</p>
        </div>
      </div>

      <div className={`panel panel-centered${panel === "success" ? " active" : ""}`} id="panelSuccess">
        <StatusBadge />
        <h1 className="auth-heading">{t("verify.verified")}</h1>
        <p className="auth-sub">{t("verify.verifiedSub")}</p>
        <AppLink className="btn-submit" to="/login">
          {t("auth.goToSignIn")}
        </AppLink>
        <p className="redirect-note" id="redirectNote">
          {redirectNote}
        </p>
      </div>

      <div className={`panel${panel === "manual" ? " active" : ""}`} id="panelManual">
        <h1 className="auth-heading">{t("verify.heading")}</h1>
        <p className="auth-sub" id="manualSub">
          {t(sub)}
        </p>

        <div className={`error-msg${notice?.kind === "error" ? " show" : ""}`} id="manualError">
          {notice?.kind === "error" ? notice.text : ""}
        </div>
        <div className={`success-msg${notice?.kind === "success" ? " show" : ""}`} id="manualSuccess">
          {notice?.kind === "success" ? notice.text : ""}
        </div>

        <form id="manualForm" onSubmit={onManual}>
          <div className="field">
            <label className="field-label" htmlFor="token">
              {t("verify.codeLabel")}
            </label>
            <input
              ref={tokenInput}
              className="field-input code-input"
              id="token"
              type="text"
              placeholder={t("verify.codePlaceholder")}
              required
              autoComplete="off"
              spellCheck={false}
              autoCapitalize="off"
              value={code}
              onChange={(e) => setCode(e.target.value)}
            />
          </div>
          <button className="btn-submit" type="submit" id="manualSubmit" disabled={verifyBusy}>
            {verifyBusy ? <Spinner /> : t("verify.submit")}
          </button>
        </form>

        <div className="divider">{t("verify.noEmail")}</div>

        <form id="resendForm" onSubmit={onResend}>
          <div className="field">
            <label className="field-label" htmlFor="email">
              {t("verify.emailLabel")}
            </label>
            <input
              className="field-input"
              id="email"
              type="email"
              placeholder="your@email.com"
              required
              autoComplete="email"
              value={email}
              onChange={(e) => setEmail(e.target.value)}
            />
          </div>
          <button className="btn-ghost" type="submit" id="resendSubmit" disabled={resendBusy}>
            {resendBusy ? <Spinner /> : t("verify.resend")}
          </button>
        </form>

        <div className="auth-footer">
          <AppLink to="/login">{t("auth.backToSignIn")}</AppLink>
        </div>
      </div>
    </AuthShell>
  );
}
