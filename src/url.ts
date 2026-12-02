/**
 * URL and host helpers that the checkers share. Keep host comparison rules in this one place.
 */
import { isIP } from "node:net";
import { getDomain, getDomainWithoutSuffix, parse } from "tldts";

/** The lowercase host name of a URL, or null if the URL does not parse. */
export function hostOf(url: string): string | null {
  try {
    return new URL(url).hostname.toLowerCase();
  } catch {
    return null;
  }
}

/** The path of a URL, or "/" when the URL does not parse. */
export function safePath(url: string): string {
  try {
    return new URL(url).pathname;
  } catch {
    return "/";
  }
}

/** The path segments of a URL, lower-case and decoded. Null when the URL does not parse. */
export function pathSegments(url: string | null): string[] | null {
  if (!url) return null;
  try {
    return new URL(url).pathname
      .toLowerCase()
      .split("/")
      .filter(Boolean)
      .map(safeDecode);
  } catch {
    return null;
  }
}

function safeDecode(s: string): string {
  try {
    return decodeURIComponent(s);
  } catch {
    return s;
  }
}

/** The host without a leading `www.`. Use it to compare sites, not documents. */
export function siteKey(host: string): string {
  return host.startsWith("www.") ? host.slice(4) : host;
}

/**
 * The registrable domain of a host (the public suffix and one more label), for example
 * `bbc.co.uk` for `www.bbc.co.uk` and `apple.com` for `support.apple.com`. The function uses the
 * Public Suffix List, with the private suffixes: `alice.github.io` and `bob.github.io` are different sites.
 * For an IP address, `localhost` or a host without a known suffix, the result is the host without `www.`.
 */
export function registrableDomain(host: string): string {
  // Without `www.`, so that `www.gov.uk` gives `gov.uk` and not `www.gov.uk`.
  const h = siteKey(host.toLowerCase());
  if (isLocalOrIpHost(h)) return h;
  return getDomain(h, { allowPrivateDomains: true }) ?? h;
}

/**
 * The brand label of a host: the label of the registrable domain before the public suffix, for example
 * `bbc` for `www.bbc.co.uk` and for `bbc.com`. For an IP address, `localhost` or a host without a known
 * suffix, the result is the registrable domain.
 */
export function brandLabel(host: string): string {
  const h = siteKey(host.toLowerCase());
  if (isLocalOrIpHost(h)) return registrableDomain(h);
  return getDomainWithoutSuffix(h, { allowPrivateDomains: true }) || registrableDomain(h);
}

/** The labels of a public suffix that mark a government, an education, a military or a non-profit domain. */
const NON_COMMERCIAL_SUFFIX_LABELS = new Set(["gov", "govt", "gob", "gouv", "edu", "ac", "sch", "k12", "mil", "mod", "org", "int", "nhs", "police", "nic"]);
/** The generic top-level domains that one brand often uses beside its country domains. */
const COMMERCIAL_TLDS = new Set(["com", "net"]);
/** A brand label has at least this number of characters. Shorter labels (`x.co`, `x.com`) belong to many owners. */
const MIN_BRAND_LABEL = 3;
/** Generic words: different owners use them as the label of their domains (`news.com`, `news.com.au`). */
const GENERIC_LABELS = new Set([
  "news",
  "blog",
  "blogs",
  "shop",
  "store",
  "mail",
  "web",
  "online",
  "info",
  "home",
  "app",
  "apps",
  "site",
  "the",
  "free",
  "best",
  "health",
  "travel",
  "money",
  "weather",
  "sport",
  "sports",
  "music",
  "video",
  "games",
  "jobs",
  "data",
  "media",
  "tech",
  "cloud",
  "world",
]);

/**
 * True when the public suffix of the host can carry a commercial brand in many countries.
 * These suffixes can: `com`, `net` and the ICANN country-code suffixes (`uk`, `co.uk`, `com.au`, `de`). A government, education, military or non-profit suffix
 * (`gov`, `edu`, `org`, `int`, `gov.uk`, `ac.uk`), another generic suffix (`google`, `app`) and a private suffix
 * (`vercel.app`, `github.io`) cannot.
 */
function isBrandSuffix(host: string): boolean {
  const p = parse(siteKey(host.toLowerCase()), { allowPrivateDomains: true });
  if (!p.isIcann || p.isPrivate || !p.publicSuffix) return false;
  const labels = p.publicSuffix.split(".");
  if (labels.some((l) => NON_COMMERCIAL_SUFFIX_LABELS.has(l))) return false;
  const top = labels[labels.length - 1] ?? "";
  return COMMERCIAL_TLDS.has(top) || /^[a-z]{2}$/.test(top);
}

/**
 * True when both hosts are probably sites of the same brand in different countries, for example `bbc.co.uk` and
 * `bbc.com`. The hosts have the same brand label, and each public suffix is `com`, `net` or a country-code suffix
 * (see `isBrandSuffix`). A label with fewer than `MIN_BRAND_LABEL` characters or a generic word does not count.
 * Thus `cancer.org` and `cancer.gov`, `nature.com` and `nature.org`, `x.co` and `x.com`, `news.com` and `news.com.au`
 * and `mysite.vercel.app` and `mysite.com` are different brands. Hosts with the same registrable domain are the same brand.
 */
export function sameBrand(a: string, b: string): boolean {
  if (sameRegistrableDomain(a, b)) return true;
  const label = brandLabel(a);
  if (label !== brandLabel(b) || label.length < MIN_BRAND_LABEL || GENERIC_LABELS.has(label)) return false;
  return isBrandSuffix(a) && isBrandSuffix(b);
}

/** The sites of the Wikimedia Foundation. A citation to one or more of them counts as one source. */
const WIKIMEDIA_SITES = new Set([
  "wikipedia.org",
  "wikimedia.org",
  "wikibooks.org",
  "wikiversity.org",
  "wiktionary.org",
  "wikiquote.org",
  "wikisource.org",
  "wikinews.org",
  "wikivoyage.org",
  "wikidata.org",
]);

/**
 * The key of the site group of a registrable domain: one owner with several sites. All Wikimedia sites
 * (Wikipedia, Wiktionary, Wikidata, …) give `wikimedia.org`. Other domains give themselves.
 */
export function siteGroup(site: string): string {
  return WIKIMEDIA_SITES.has(site) ? "wikimedia.org" : site;
}

/**
 * True when the host is the apex of its site or the `www.` host of it, for example `example.com` and
 * `www.example.com`, but not `blog.example.com`.
 */
export function isApexHost(host: string): boolean {
  const h = host.toLowerCase();
  return siteKey(h) === registrableDomain(h);
}

/** True when both hosts have the same registrable domain, for example `docs.python.org` and `python.org`. */
export function sameRegistrableDomain(a: string, b: string): boolean {
  return registrableDomain(a) === registrableDomain(b);
}

/** True when both URLs are on the same site. `www.example.com` and `example.com` are the same site. */
export function sameSite(a: string, b: string): boolean {
  const ha = hostOf(a);
  const hb = hostOf(b);
  return ha !== null && hb !== null && siteKey(ha) === siteKey(hb);
}

/** True for `localhost`, `*.localhost` and IP-literal hosts (with or without IPv6 brackets). */
export function isLocalOrIpHost(host: string): boolean {
  const h = host.toLowerCase();
  if (h === "localhost" || h.endsWith(".localhost")) return true;
  const bare = h.startsWith("[") && h.endsWith("]") ? h.slice(1, -1) : h;
  return isIP(bare) !== 0;
}

/** The absolute URL of `href` against `baseUrl`, or null when it does not parse. */
export function absolutize(href: string, baseUrl: string): string | null {
  try {
    return new URL(href.trim(), baseUrl).href;
  } catch {
    return null;
  }
}

/** Linear replacement for `.replace(/\/+$/, "")`, which is O(n²) on `"/"×n + "x"` (hrefs come from untrusted input). */
export function trimTrailingSlashes(s: string): string {
  let end = s.length;
  while (end > 0 && s.charCodeAt(end - 1) === 47 /* "/" */) end--;
  return s.slice(0, end);
}

/**
 * The query parameters that track a visit or a redirect. They do not change the document:
 * `utm_*`, `gi` (Medium), `ref`, `source`, `fbclid`, `gclid`, `msclkid`, `mc_cid` and `mc_eid`.
 */
const TRACKING_PARAMS: ReadonlySet<string> = new Set(["gi", "ref", "source", "fbclid", "gclid", "msclkid", "mc_cid", "mc_eid"]);

/** True for a tracking parameter (see `TRACKING_PARAMS`). */
export function isTrackingParam(name: string): boolean {
  const n = name.toLowerCase();
  return n.startsWith("utm_") || TRACKING_PARAMS.has(n);
}

/**
 * True when both URLs identify the same document. The two URLs have the same exact host, the same path
 * without trailing slashes and the same query. The comparison ignores tracking parameters (see `isTrackingParam`).
 * A canonical URL on www.example.com does NOT identify the same document as example.com.
 */
export function sameDocument(a: string, b: string): boolean {
  const norm = (u: string) => {
    try {
      const x = new URL(u);
      // Both URLs get the same serialization of the query, also when the function removes no parameter.
      const query = new URLSearchParams([...x.searchParams].filter(([name]) => !isTrackingParam(name))).toString();
      return `${x.host}${trimTrailingSlashes(x.pathname)}${query ? `?${query}` : ""}`;
    } catch {
      return u;
    }
  };
  return norm(a) === norm(b);
}
