import type { JSX } from "react";
import { useT } from "../../lib/i18n";
import { AppLink } from "./AppLink";

/** The site footer (home page). */
export function Footer(): JSX.Element {
  const { t } = useT();
  return (
    <footer>
      <div className="footer-top">
        <div>
          <div className="footer-brand">STREAMIO</div>
          <div className="footer-tagline">{t("footer.tagline")}</div>
        </div>
        <div className="footer-links">
          <div className="footer-col">
            <h4>{t("footer.navigate")}</h4>
            <AppLink to="/">{t("nav.home")}</AppLink>
            <AppLink to="/catalog">{t("nav.catalog")}</AppLink>
            <AppLink to="/search">{t("nav.search")}</AppLink>
            <AppLink to="/providers">{t("nav.providers")}</AppLink>
            <AppLink to="/account">{t("nav.account")}</AppLink>
          </div>
        </div>
      </div>
      <div className="footer-bottom">
        <span>{t("footer.rights")}</span>
        <span>{t("footer.builtBy")}</span>
      </div>
    </footer>
  );
}
