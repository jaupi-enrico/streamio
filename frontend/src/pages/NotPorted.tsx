import type { JSX } from "react";
import { useLocation } from "react-router";
import { usePageScope } from "../hooks/usePageScope";
import "./not-ported/not-ported.css";
import { useT } from "../lib/i18n";

/** A path this app doesn't serve (a stale link, or a typo). */
export function NotPorted(): JSX.Element {
  const location = useLocation();
  const { t } = useT();
  usePageScope("not-ported", t("notFound.tabTitle"));

  return (
    <main className="np-main">
      <h1>{t("notFound.title")}</h1>
      <p>
        {t("notFound.body", { path: location.pathname })}
      </p>
      <p>
        <a href="/">{t("notFound.home")}</a>
      </p>
    </main>
  );
}
