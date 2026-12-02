/**
 * The signals of a local business: a shop, a restaurant or a practice that customers visit.
 * The `schema.localbusiness` recommendation uses them on a home page, a contact page or an about page.
 *
 * The test is conservative. One weak signal is not sufficient. These combinations are sufficient:
 * - Organization markup with an address, and opening hours (in the markup or in the text).
 * - A Google Maps embed, and a phone link, a street address or opening hours.
 * - A phone link, a street address and opening hours.
 * - A business word in the title or the site name (for example "Bakery"), and a phone link, a street address or opening hours.
 *
 * Each regex has an anchor or a bounded repeat, so the time is linear in the length of the text.
 */
import { visibleText } from "./html/content.js";
import type { Doc } from "./html/dom.js";
import { meta, pageTitle } from "./html/head.js";
import { elementsNamed, selectInDocument } from "./html/select.js";

export interface LocalBusinessSignals {
  /** JSON-LD Organization markup with an address. */
  orgAddress: boolean;
  /** JSON-LD Organization markup with openingHours or openingHoursSpecification. */
  orgHours: boolean;
}

/** The facts that the test found. The report does not show them. Tests read them. */
export interface LocalBusinessFacts {
  tel: boolean;
  street: boolean;
  hours: boolean;
  map: boolean;
  noun: boolean;
}

/** The maximum number of characters of visible text that the test reads. */
export const MAX_LOCAL_TEXT = 200_000;
/** The maximum number of iframes that the map test reads. */
const MAX_IFRAMES = 50;

/** A US or UK street address, for example "600 Guerrero St." or "12 High Street". */
const STREET =
  /\b\d{1,5}[ \t]+(?:[A-Za-z][A-Za-z'-]{0,30}[ \t]+){1,3}(?:street|st|avenue|ave|boulevard|blvd|road|rd|drive|dr|lane|ln|way|place|pl|square|sq|court|ct|highway|hwy|parkway|pkwy)\b/i;

/** Words of opening hours, or a day range such as "Mon - Fri" or "Monday–Saturday". */
const HOURS =
  /\b(?:opening hours|opening times|open daily|open every day|hours of operation|business hours|store hours|our hours)\b|\b(?:mon|tue|wed|thu|fri|sat|sun)[a-z]{0,6}\.?[ \t]*[-–][ \t]*(?:mon|tue|wed|thu|fri|sat|sun)[a-z]{0,6}\b/i;

/** Business words that name a place that customers visit. */
const BUSINESS_NOUN =
  /\b(?:bakery|boulangerie|patisserie|restaurant|cafe|café|coffee shop|coffeehouse|bistro|brasserie|trattoria|pizzeria|pub|brewery|winery|deli|delicatessen|butcher|florist|hair salon|beauty salon|nail salon|barbershop|barber shop|dentist|dental clinic|clinic|pharmacy|optician|hotel|guesthouse|bed and breakfast|hostel|gym|fitness studio|yoga studio|auto repair|plumber|electrician|locksmith|veterinary|bookshop|bookstore)\b/i;

/** The host and the path of a Google Maps embed. */
function isMapEmbed(src: string): boolean {
  let u: URL;
  try {
    u = new URL(src.trim(), "https://invalid.invalid/");
  } catch {
    return false;
  }
  const host = u.hostname.toLowerCase();
  if (host.startsWith("maps.google.")) return true;
  return /^(?:www\.)?google\.[a-z.]{2,6}$/.test(host) && u.pathname.startsWith("/maps");
}

/** The facts of the page that the test reads. */
export function localBusinessFacts($: Doc): LocalBusinessFacts {
  const text = visibleText($).slice(0, MAX_LOCAL_TEXT);
  const tel = elementsNamed($, "a").some((a) => (a.attribs?.["href"] ?? "").trim().toLowerCase().startsWith("tel:"));
  const map = selectInDocument($, (n) => n.name === "iframe", MAX_IFRAMES).some((el) =>
    isMapEmbed(el.attribs?.["src"] || el.attribs?.["data-src"] || ""),
  );
  const names = [pageTitle($) ?? "", meta($, "og:site_name") ?? "", meta($, "application-name") ?? ""].join(" ");
  return { tel, street: STREET.test(text), hours: HOURS.test(text), map, noun: BUSINESS_NOUN.test(names) };
}

/** True when the page is the page of a local business (see the module comment). */
export function looksLikeLocalBusiness($: Doc, s: LocalBusinessSignals): boolean {
  const f = localBusinessFacts($);
  const contact = f.tel || f.street || f.hours;
  return (
    (s.orgAddress && (s.orgHours || f.hours)) ||
    (f.map && contact) ||
    (f.tel && f.street && f.hours) ||
    (f.noun && contact)
  );
}
