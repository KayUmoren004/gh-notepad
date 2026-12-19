/**
 * How names sort and counts read, the same everywhere: in the sidebar, the
 * Trash, tags, notices and commit messages. Pure, used on the device and on
 * the server. The app's text is English, so numbers are grouped the English
 * way (`1,000`) whatever the device's locale.
 *
 * - `compareNatural`: names in natural order, ignoring case and accents, with
 *   digits by value (`Note 2` before `Note 10`).
 * - `formatNumber`: `1,234`.
 * - `formatCount`: a number and its noun, `1 note` / `1,000 notes`.
 */

const collator = new Intl.Collator(undefined, { numeric: true, sensitivity: "base" });
const numbers = new Intl.NumberFormat("en");
const plurals = new Intl.PluralRules("en");

export function compareNatural(a: string, b: string): number {
  return collator.compare(a, b);
}

export function formatNumber(n: number): string {
  return numbers.format(n);
}

/** `count` with `one`, or `other` (default: `one` + "s") when English takes the plural. */
export function formatCount(count: number, one: string, other = `${one}s`): string {
  return `${formatNumber(count)} ${plurals.select(count) === "one" ? one : other}`;
}
