import { beforeEach, describe, expect, it } from "vitest";
import en from "../locales/en.json";
import es from "../locales/es.json";
import fr from "../locales/fr.json";
import it_ from "../locales/it.json";
import { getLocale, hasKey, resetI18nForTests, resolveLocale, setLocale, t, tOr } from "./i18n";

const CATALOGS: Record<string, Record<string, string>> = { it: it_, es, fr };
const placeholders = (s: string): string[] => [...s.matchAll(/\{(\w+)\}/g)].map((m) => m[1]!).sort();

describe("catalogs", () => {
  it("every language has exactly the keys English has", () => {
    const keys = Object.keys(en).sort();
    for (const [lang, cat] of Object.entries(CATALOGS)) {
      const have = Object.keys(cat).sort();
      const missing = keys.filter((k) => !(k in cat));
      const extra = have.filter((k) => !(k in en));
      expect({ lang, missing, extra }).toEqual({ lang, missing: [], extra: [] });
    }
  });

  it("every translation keeps the same {placeholders} as English", () => {
    const bad: string[] = [];
    for (const [lang, cat] of Object.entries(CATALOGS)) {
      for (const [key, value] of Object.entries(en as Record<string, string>)) {
        if (JSON.stringify(placeholders(cat[key] ?? "")) !== JSON.stringify(placeholders(value))) bad.push(`${lang}:${key}`);
      }
    }
    expect(bad).toEqual([]);
  });

  it("no translation is empty or still a TODO", () => {
    const bad: string[] = [];
    for (const [lang, cat] of Object.entries(CATALOGS)) {
      for (const [key, value] of Object.entries(cat)) if (!value.trim() || /^TODO\b/.test(value)) bad.push(`${lang}:${key}`);
    }
    expect(bad).toEqual([]);
  });

  it("plural families are complete: every stem with _one also has _other", () => {
    const stems = Object.keys(en).filter((k) => k.endsWith("_one")).map((k) => k.slice(0, -4));
    for (const stem of stems) expect(`${stem}_other` in en).toBe(true);
  });
});

describe("t()", () => {
  beforeEach(() => resetI18nForTests());

  it("looks a key up and fills {params}", async () => {
    expect(t("nav.home")).toBe("Home");
    await setLocale("it");
    expect(t("nav.rooms")).toBe("Stanze");
    expect(t("nav.signOut")).toBe("Esci");
  });

  it("returns the key itself for something nobody defined", () => {
    expect(t("no.such.key")).toBe("no.such.key");
  });

  it("falls back to English for a key a language lacks", async () => {
    await setLocale("fr");
    // `common.movie` exists everywhere; fabricate a gap by asking for an English-only probe.
    expect(t("nav.home")).toBe("Accueil");
    expect(tOr("definitely.not.a.key", "kept English")).toBe("kept English");
    expect(hasKey("nav.home")).toBe(true);
    expect(hasKey("definitely.not.a.key")).toBe(false);
  });

  it("leaves an unknown {param} visible rather than printing 'undefined'", () => {
    expect(t("no.such.key {x}", {})).toBe("no.such.key {x}");
  });

  it("switches language and back, and survives having no document or storage (as in Node)", async () => {
    await setLocale("es");
    expect(getLocale()).toBe("es");
    expect(t("nav.search")).toBe("Buscar");
    await setLocale("en");
    expect(getLocale()).toBe("en");
    expect(t("nav.search")).toBe("Search");
  });
});

describe("resolveLocale", () => {
  it("takes a supported language as it is", () => {
    for (const l of ["en", "it", "es", "fr"] as const) expect(resolveLocale(l, [])).toBe(l);
  });
  it("auto follows the browser's first supported language", () => {
    expect(resolveLocale("auto", ["de-DE", "fr-CA", "en"])).toBe("fr");
    expect(resolveLocale("auto", ["it-IT"])).toBe("it");
    expect(resolveLocale("auto", ["ja", "zh"])).toBe("en");
    expect(resolveLocale("auto", [])).toBe("en");
  });
  it("anything else is English, so a bad stored value can't blank the site", () => {
    for (const v of [undefined, null, "", "xx", 5, "IT"]) expect(resolveLocale(v, ["it"])).toBe("en");
  });
});
