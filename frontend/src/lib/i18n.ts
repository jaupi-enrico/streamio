/**
 * Translations: key lookup, `{param}` interpolation and plurals, with English
 * as the source of truth and the fallback.
 *
 * Deliberately not a library. The need is small — look a string up, fill in a
 * few values, pick a plural form — and `Intl.PluralRules` already knows every
 * language's plural rules. What a library would add (ICU message syntax,
 * namespaces, backends) is machinery this app doesn't use.
 *
 * Conventions:
 *  - Keys are flat and dotted, grouped by where they appear: `nav.home`,
 *    `login.signIn`, `watch.menu.speed`.
 *  - A plural is a family of keys sharing a stem: `home.items_one`,
 *    `home.items_other`. `t("home.items", { count })` picks the right one for
 *    the active language; a missing form falls back to `_other`.
 *  - `en.json` is bundled (it is what every other language falls back to);
 *    the others load on demand, so a viewer pays for one language.
 *  - A key missing from the active language falls back to English, then to the
 *    key itself — a gap shows as English, never as a blank.
 *
 * A language is chosen by the `language` preference ("en" by default, which is
 * what the site spoke before there was a choice; "auto" follows the browser).
 */
import { useSyncExternalStore } from "react";
import en from "../locales/en.json";

export type Locale = "en" | "it" | "es" | "fr";

export const LOCALES: { code: Locale; name: string }[] = [
  { code: "en", name: "English" },
  { code: "it", name: "Italiano" },
  { code: "es", name: "Español" },
  { code: "fr", name: "Français" },
];

export type Catalog = Record<string, string>;
export type Params = Record<string, string | number>;

const LOADERS: Record<Exclude<Locale, "en">, () => Promise<{ default: Catalog }>> = {
  it: () => import("../locales/it.json"),
  es: () => import("../locales/es.json"),
  fr: () => import("../locales/fr.json"),
};

const STORAGE_KEY = "streamio.locale";

let locale: Locale = "en";
let catalog: Catalog = en as Catalog;
let plurals = new Intl.PluralRules("en");
const listeners = new Set<() => void>();
const loaded = new Map<Locale, Catalog>([["en", en as Catalog]]);

export function isLocale(v: unknown): v is Locale {
  return v === "en" || v === "it" || v === "es" || v === "fr";
}

/**
 * The language a `language` preference value means. "auto" takes the first of
 * the browser's languages that the site has; anything unrecognised is English.
 */
export function resolveLocale(pref: unknown, browserLanguages: readonly string[] = navigator.languages ?? []): Locale {
  if (isLocale(pref)) return pref;
  if (pref !== "auto") return "en";
  for (const tag of browserLanguages) {
    const base = tag.toLowerCase().split("-")[0];
    if (isLocale(base)) return base;
  }
  return "en";
}

export function getLocale(): Locale {
  return locale;
}

/** BCP-47 tag for `Intl` — the active language, so dates and numbers agree with the text. */
export function intlTag(): string {
  return locale;
}

function emit(): void {
  for (const l of listeners) l();
}

/**
 * Switches language, loading its catalog first. Never throws: a catalog that
 * can't be fetched (offline) leaves the current language in place.
 */
export async function setLocale(next: Locale): Promise<void> {
  if (next === locale) return;
  let cat = loaded.get(next);
  if (!cat) {
    try {
      cat = (await LOADERS[next as Exclude<Locale, "en">]()).default;
      loaded.set(next, cat);
    } catch {
      return;
    }
  }
  locale = next;
  catalog = cat;
  plurals = new Intl.PluralRules(next);
  try {
    document.documentElement.lang = next;
    localStorage.setItem(STORAGE_KEY, next);
  } catch {
    /* storage blocked: the choice just doesn't persist */
  }
  emit();
}

/** The language last used on this device, if any — so the first paint after a
 *  reload already speaks it, before preferences have been fetched. */
export function storedLocale(): Locale | null {
  try {
    const v = localStorage.getItem(STORAGE_KEY);
    return isLocale(v) ? v : null;
  } catch {
    return null;
  }
}

function fill(template: string, params?: Params): string {
  if (!params) return template;
  return template.replace(/\{(\w+)\}/g, (whole, name: string) => (name in params ? String(params[name]) : whole));
}

function lookup(key: string): string | undefined {
  return catalog[key] ?? (en as Catalog)[key];
}

export function t(key: string, params?: Params): string {
  let template: string | undefined;
  if (params && typeof params.count === "number") {
    const form = plurals.select(params.count);
    template = lookup(`${key}_${form}`) ?? lookup(`${key}_other`) ?? lookup(key);
  } else {
    template = lookup(key);
  }
  return template === undefined ? key : fill(template, params);
}

/** `t(key)` when the key exists, else `fallback` — for data tables that carry
 *  their own English text (the preference definitions) and are translated by key. */
export function tOr(key: string, fallback: string, params?: Params): string {
  return hasKey(key) ? t(key, params) : fallback;
}

/** True when `key` (or one of its plural forms) exists in English. */
export function hasKey(key: string): boolean {
  return key in (en as Catalog) || `${key}_other` in (en as Catalog);
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

/**
 * `t` for components. Subscribing is what re-renders them when the language
 * changes; plain `t` (for controllers and module-level code) just reads the
 * current one.
 */
export function useT(): { t: typeof t; locale: Locale } {
  const current = useSyncExternalStore(subscribe, getLocale, getLocale);
  return { t, locale: current };
}

export function formatNumber(n: number, options?: Intl.NumberFormatOptions): string {
  return new Intl.NumberFormat(intlTag(), options).format(n);
}

export function formatDate(d: Date | string | number, options?: Intl.DateTimeFormatOptions): string {
  const date = d instanceof Date ? d : new Date(d);
  if (Number.isNaN(date.getTime())) return "";
  return date.toLocaleDateString(intlTag(), options ?? { year: "numeric", month: "short", day: "numeric" });
}

export function formatDateTime(d: Date | string | number): string {
  const date = d instanceof Date ? d : new Date(d);
  return Number.isNaN(date.getTime()) ? "" : date.toLocaleString(intlTag());
}

/** Test hook: forget every loaded language and go back to English. */
export function resetI18nForTests(): void {
  locale = "en";
  catalog = en as Catalog;
  plurals = new Intl.PluralRules("en");
  loaded.clear();
  loaded.set("en", en as Catalog);
}
