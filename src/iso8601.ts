/**
 * The strict ISO 8601 parser of the server. The page date search and the schema.org rules use it,
 * with different options.
 */

/** The first year of a plausible page date. */
export const MIN_YEAR = 1990;
/** The last year of a plausible page date. */
export const MAX_YEAR = 2100;
/** A value longer than this is not a date. */
const MAX_ISO_CHARS = 40;
/** The hours of a zone offset are at most this number. */
const MAX_ZONE_HOURS = 23;

/** The differences between the callers of `parseIso8601`. Each default gives the strict page-date form. */
export interface IsoOptions {
  /** The smallest part that the value must have. "year" permits `YYYY` and `YYYY-MM`. The default is "year". */
  minPrecision?: "year" | "day";
  /** True permits a space in place of the `T` between the date and the time. The default is false. */
  allowSpace?: boolean;
  /** True permits a zone with hours only (`+02`). The default is true. */
  allowHourZone?: boolean;
  /** True permits the end of the day (`24:00`, `24:00:00`, `24:00:00.000`). It is midnight of the next day. The default is false. */
  allowEndOfDay?: boolean;
  /** The first permitted year. The default is `MIN_YEAR`. */
  minYear?: number;
  /** The last permitted year. The default is `MAX_YEAR`. */
  maxYear?: number;
}

/**
 * ISO 8601: `YYYY`, `YYYY-MM`, `YYYY-MM-DD`, optionally followed by `Thh:mm`, `Thh:mm:ss` or
 * `Thh:mm:ss.sss` and a zone (`Z`, `±hh:mm`, `±hhmm` or `±hh`). The separator can also be a space.
 * The options of the caller then reject some of these forms. The pattern has anchors and no nested repeat, so it is linear.
 */
const ISO_8601 =
  /^(\d{4})(?:-(\d{2})(?:-(\d{2})(?:([T ])(\d{2}):(\d{2})(?::(\d{2})(?:\.(\d{1,9}))?)?(Z|[+-]\d{2}(?::?\d{2})?)?)?)?)?$/;

/**
 * Milliseconds since the epoch for a strict ISO 8601 value, or null. A date-time without a zone is UTC.
 * The parser rejects all other forms, for example "12", "May 2026" or "2026-02-30", and all values that are not strings.
 */
export function parseIso8601(value: unknown, opts: IsoOptions = {}): number | null {
  if (typeof value !== "string" || !value) return null;
  const s = value.trim();
  if (s.length > MAX_ISO_CHARS) return null;
  const m = ISO_8601.exec(s);
  if (!m) return null;
  const [, y, mo, d, sep, h = "00", mi = "00", sec = "00", frac = "", zone = "Z"] = m;
  if (d === undefined && opts.minPrecision === "day") return null;
  if (sep === " " && !opts.allowSpace) return null;
  if (zone.length === 3 && opts.allowHourZone === false) return null;
  const hour = Number(h);
  const minute = Number(mi);
  const second = Number(sec);
  const endOfDay = opts.allowEndOfDay === true && hour === 24 && minute === 0 && second === 0 && /^0*$/.test(frac);
  if ((hour > 23 && !endOfDay) || minute > 59 || second > 59) return null;
  const date = utcDate(Number(y), Number(mo ?? "01"), Number(d ?? "01"), opts.minYear ?? MIN_YEAR, opts.maxYear ?? MAX_YEAR);
  if (date === null) return null;
  const offset = zoneOffsetMs(zone);
  if (offset === null) return null;
  const ms = Number(frac.slice(0, 3).padEnd(3, "0"));
  return date + ((hour * 60 + minute) * 60 + second) * 1000 + ms - offset;
}

/** The offset of a zone (`Z`, `+02:00`, `-0530`, `+01`) in milliseconds, or null for an impossible offset (`+24:00`, `+05:60`). */
function zoneOffsetMs(zone: string): number | null {
  if (zone === "Z") return 0;
  const sign = zone.startsWith("-") ? -1 : 1;
  const digits = zone.slice(1).replace(":", "");
  const hours = Number(digits.slice(0, 2));
  const minutes = Number(digits.slice(2, 4) || "0");
  if (hours > MAX_ZONE_HOURS || minutes > 59) return null;
  return sign * (hours * 60 + minutes) * 60_000;
}

/**
 * Midnight UTC of a calendar date, or null for an impossible date (for example 31 February) or a year
 * outside `minYear` to `maxYear`.
 */
export function utcDate(y: number, m: number, d: number, minYear = MIN_YEAR, maxYear = MAX_YEAR): number | null {
  if (y < minYear || y > maxYear || m < 1 || m > 12 || d < 1 || d > 31) return null;
  // `setUTCFullYear` reads the years 0 to 99 as written. `Date.UTC` adds 1900 to them.
  const date = new Date(0);
  date.setUTCFullYear(y, m - 1, d);
  // The Date object accepts 31 February. Compare the calendar date to reject it.
  return date.getUTCMonth() === m - 1 && date.getUTCDate() === d ? date.getTime() : null;
}
