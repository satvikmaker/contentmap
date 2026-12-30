/**
 * The instant a date stands for, always in UTC.
 *
 * Asked of `Date` itself: a date from TOML is a subclass that prints itself as
 * it was written. `2026-01-02T03:04:05` came out without a zone, so the site
 * read another instant in every time zone it ran in, and `07:32:00` alone was
 * no date at all.
 */
export const isoOf = (date: Date): string => Date.prototype.toISOString.call(date)
