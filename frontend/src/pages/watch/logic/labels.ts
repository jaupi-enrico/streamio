/**
 * Translating labels that live in pure data tables (the shortcuts list, the
 * stats rows). Those modules stay English and testable; the player chrome
 * looks each label up by a slug of its English text, and shows the English
 * text itself for anything without a translation.
 */
import { t, tOr } from "../../../lib/i18n";

/** "Skip intro / recap / credits" → "skip_intro_recap_credits". */
export function slug(text: string): string {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

/** A shortcut's description. "Back/Forward N seconds" carry their number, so
 *  they are plurals rather than one key per step size. */
export function shortcutLabel(label: string): string {
  const m = label.match(/^(Back|Forward) (\d+) seconds?$/);
  if (m) return t(`watch.shortcut.${m[1]!.toLowerCase()}`, { count: Number(m[2]) });
  return tOr(`watch.shortcut.${slug(label)}`, label);
}

export function shortcutGroupLabel(group: string): string {
  return tOr(`watch.shortcutGroup.${slug(group)}`, group);
}

export function statsLabel(label: string): string {
  return tOr(`watch.stats.${slug(label)}`, label);
}

/** Stats values are numbers and tracks, plus a few fixed phrases; those are
 *  translated, including the "(auto)"/"(manual)" suffix on the quality row. */
export function statsValue(value: string): string {
  const suffix = value.match(/^(.*) \((auto|manual)\)$/);
  if (suffix) return `${suffix[1]} (${tOr(`watch.stats.value.${suffix[2]}`, suffix[2]!)})`;
  return tOr(`watch.stats.value.${slug(value)}`, value);
}
