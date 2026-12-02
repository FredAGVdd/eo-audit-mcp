import { describe, expect, it } from "vitest";
import { parseIso8601 } from "../src/iso8601.js";
import { SCHEMA_DATE } from "../src/schema-rules.js";

/*
 * The results of the two ISO 8601 parsers before the merge: the page date parser (default options)
 * and the schema.org date parser (`SCHEMA_DATE`). The merged parser must give the same results.
 * Each row is [value, page date in ms or null, schema.org date in ms or null].
 */
const ROWS: Array<[unknown, number | null, number | null]> = [
  ["2026", 1767225600000, null],
  ["2026-05", 1777593600000, null],
  ["2026-05-17", 1778976000000, 1778976000000],
  [" 2026-05-17 ", 1778976000000, 1778976000000],
  ["2026-05-17T09:30", 1779010200000, 1779010200000],
  ["2026-05-17T09:30:15", 1779010215000, 1779010215000],
  ["2026-05-17T09:30:15.5", 1779010215500, 1779010215500],
  ["2026-05-17T09:30:15.123456789Z", 1779010215123, 1779010215123],
  ["2026-05-17T09:30:15.9999Z", 1779010215999, 1779010215999],
  ["2026-05-17T09:30Z", 1779010200000, 1779010200000],
  ["2026-05-17T09:30:15Z", 1779010215000, 1779010215000],
  ["2026-05-17T09:30:15+02:00", 1779003015000, 1779003015000],
  ["2026-05-17T09:30:15+0200", 1779003015000, 1779003015000],
  ["2026-05-17T09:30:15+02", 1779003015000, null],
  ["2026-05-17T09:30:15-05:30", 1779030015000, 1779030015000],
  ["2026-05-17T09:30:15-00:00", 1779010215000, 1779010215000],
  ["2026-05-17T09:30+23:59", 1778923860000, 1778923860000],
  ["2026-05-17T09:30+24:00", null, null],
  ["2026-05-17T09:30+05:60", null, null],
  ["2026-05-17T09:30+2400", null, null],
  ["2026-05-17 09:30", null, 1779010200000],
  ["2026-05-17 09:30:15+02:00", null, 1779003015000],
  ["2026-05-17  09:30", null, null],
  ["2026-05-17T24:00", null, 1779062400000],
  ["2026-05-17T24:00Z", null, 1779062400000],
  ["2026-05-17T24:00:00Z", null, 1779062400000],
  ["2026-05-17T24:00:00.000Z", null, 1779062400000],
  ["2026-05-17T24:00:00.5Z", null, null],
  ["2026-05-17T24:00:01Z", null, null],
  ["2026-05-17T24:30Z", null, null],
  ["2026-05-17T23:60Z", null, null],
  ["2026-05-17T23:59:60Z", null, null],
  ["2026-05-17T23:59:59Z", 1779062399000, 1779062399000],
  ["2026-05-17T09Z", null, null],
  ["2026-05-17t09:30Z", null, null],
  ["2026-05-17T09:30z", null, null],
  ["2026-02-29", null, null],
  ["2024-02-29", 1709164800000, 1709164800000],
  ["2026-02-30", null, null],
  ["2026-04-31", null, null],
  ["2026-00-10", null, null],
  ["2026-13-10", null, null],
  ["2026-01-00", null, null],
  ["2026-01-32", null, null],
  ["2026-1-5", null, null],
  ["26-01-05", null, null],
  ["1989-12-31", null, 631065600000],
  ["1990-01-01", 631152000000, 631152000000],
  ["2100-12-31", 4133894400000, 4133894400000],
  ["2101-01-01", null, 4133980800000],
  ["0000-01-01", null, -62167219200000],
  ["0050-06-15", null, -60575040000000],
  ["1000-01-01T00:00Z", null, -30610224000000],
  ["9999-12-31", null, 253402214400000],
  ["1989", null, null],
  ["2101", null, null],
  ["1990-00", null, null],
  ["2026-13", null, null],
  ["12", null, null],
  ["May 2026", null, null],
  ["2026/05/17", null, null],
  ["20260517", null, null],
  ["", null, null],
  ["   ", null, null],
  ["2026-05-17T09:30:15.123456789+02:00          ", 1779003015123, 1779003015123],
  ["2026-05-17T09:30:15.123456789+02:00x", null, null],
  ["2026-05-17T09:30:15.12345678912+02:00", null, null],
  [null, null, null],
  [undefined, null, null],
  [20260115, null, null],
  [{}, null, null],
];

describe("parseIso8601", () => {
  it.each(ROWS)("reads %j as %s with the default options", (value, page) => {
    expect(parseIso8601(value)).toBe(page);
  });

  it.each(ROWS)("reads %j as %s, %s with the schema.org options", (value, _page, schema) => {
    expect(parseIso8601(value, SCHEMA_DATE)).toBe(schema);
  });

  it("reads a date-time without an offset as UTC with both option sets", () => {
    expect(parseIso8601("2026-01-15T09:00:00")).toBe(Date.UTC(2026, 0, 15, 9));
    expect(parseIso8601("2026-01-15T09:00:00", SCHEMA_DATE)).toBe(Date.UTC(2026, 0, 15, 9));
  });
});
