/**
 * The redirect of the root URL of a site (`/`). The site audit follows the redirects of the root one hop at a time,
 * so it can report each status code. It also examines if the http root goes to https.
 *
 * Two setups are correct for a root that sends users to a language folder:
 * - a locale-adaptive root: a temporary redirect (302) that depends on the language of the user. The pages have
 *   hreflang links with `x-default`, so search engines find all languages.
 * - one default language: a permanent redirect (301 or 308) to the folder of that language.
 */
import { USER_AGENT, type FetchContext } from "../http.js";
import { guardedDispatcher, guardedFetch, isBlockedHost } from "../net-guard.js";
import { localeOf } from "./locales.js";

/** The maximum number of redirects that the check follows. */
export const MAX_ROOT_HOPS = 6;
/** The time limit of the check (all hops together) in ms. */
export const ROOT_TIMEOUT_MS = 8_000;
/** A chain with more redirects than this value gets a warning. */
export const MAX_GOOD_HOPS = 2;

const REDIRECTS: ReadonlySet<number> = new Set([301, 302, 303, 307, 308]);
const TEMPORARY: ReadonlySet<number> = new Set([302, 303, 307]);

export interface RootHop {
  url: string;
  status: number;
}

/** The redirects of the root, before the verdict. */
export interface RootChain {
  /** The requests in order: the root first, the final URL last. */
  chain: RootHop[];
  /**
   * The URL where the chain stops. When `reached` is false, the audit did not get a correct page from this URL.
   * For example, the request failed, the redirect had no correct Location, or the server sent an error status.
   */
  finalUrl: string;
  /** True when the final URL answered with a status that is not an error and not a redirect. */
  reached: boolean;
  /** Set when a redirect target did not answer correctly. The text tells the cause. */
  incomplete?: string;
  /** True when a redirect goes to a URL of the chain again. */
  loop: boolean;
  /** True when the chain has more than `MAX_ROOT_HOPS` redirects. */
  tooLong: boolean;
  /**
   * The redirect of http://host/ for an https site. "ok": the first hop goes to https. "missing": it does not.
   * "unknown": the http request failed (for example the server does not accept connections on port 80). `null` for an http site.
   */
  https: "ok" | "missing" | "unknown" | null;
}

export interface RootRedirect extends Omit<RootChain, "loop" | "tooLong" | "https" | "incomplete"> {
  verdict: "ok" | "warn";
  /** The findings in one or more sentences. */
  note: string;
  /** See `RootChain.https`. */
  https: RootChain["https"];
}

/** One request without redirects. It gives the status and the Location header, or null when the request failed. */
async function requestOnce(url: URL, ctx: FetchContext, signal: AbortSignal): Promise<{ status: number; location: string | null } | null> {
  if (ctx.blockPrivateNetworks === true && isBlockedHost(url.hostname)) return null;
  const init: RequestInit = { redirect: "manual", signal, headers: { "user-agent": USER_AGENT, accept: "text/html,*/*;q=0.5" } };
  if (ctx.blockPrivateNetworks === true) {
    // The undici package and the fetch of Node use different type declarations for the same class.
    (init as { dispatcher?: unknown }).dispatcher = guardedDispatcher();
  }
  try {
    const res = await (ctx.blockPrivateNetworks === true ? guardedFetch : fetch)(url, init);
    await res.body?.cancel().catch(() => {});
    return { status: res.status, location: res.headers.get("location") };
  } catch {
    // A blocked address, a DNS failure, a timeout and a network error all end the chain.
    return null;
  }
}

/**
 * Follow the redirects of `origin` + `/`, one hop at a time. The network policy of `ctx` applies to each hop.
 * Gives null when the first request fails.
 */
export async function followRoot(origin: string, ctx: FetchContext = {}): Promise<RootChain | null> {
  const timeout = AbortSignal.timeout(ROOT_TIMEOUT_MS);
  const signal = ctx.signal ? AbortSignal.any([ctx.signal, timeout]) : timeout;
  const root = new URL("/", origin);
  const chain: RootHop[] = [];
  const seen = new Set<string>();
  let hop = root;
  let loop = false;
  let tooLong = false;
  let incomplete: string | undefined;
  // The URL of the last request. When the request failed, it is not in the chain.
  let attempted = root.href;
  for (;;) {
    seen.add(hop.href);
    attempted = hop.href;
    const res = await requestOnce(hop, ctx, signal);
    if (!res) {
      if (chain.length === 0) return null;
      incomplete = "the request failed: a blocked address, a DNS error, a timeout or a network error";
      break;
    }
    chain.push({ url: hop.href, status: res.status });
    if (!REDIRECTS.has(res.status)) {
      if (res.status >= 400 && chain.length > 1) incomplete = `the server answered with status ${res.status}`;
      break;
    }
    if (res.location === null || res.location.trim() === "") {
      incomplete = `the redirect (${res.status}) has no Location header`;
      break;
    }
    let next: URL;
    try {
      next = new URL(res.location, hop);
    } catch {
      incomplete = `the Location header of the redirect (${res.status}) is not a valid URL`;
      break;
    }
    if ((next.protocol !== "http:" && next.protocol !== "https:") || next.username || next.password) {
      attempted = next.href;
      incomplete = "the Location header goes to a URL that is not a plain http or https URL";
      break;
    }
    next.hash = "";
    if (seen.has(next.href)) {
      loop = true;
      break;
    }
    if (chain.length > MAX_ROOT_HOPS) {
      tooLong = true;
      break;
    }
    hop = next;
  }
  const last = chain[chain.length - 1];
  const reached = !loop && !tooLong && incomplete === undefined && last !== undefined && last.url === attempted && last.status < 300;
  return {
    chain,
    finalUrl: incomplete !== undefined ? attempted : (last?.url ?? root.href),
    reached,
    ...(incomplete !== undefined ? { incomplete } : {}),
    loop,
    tooLong,
    https: await httpsRedirect(root, ctx, signal),
  };
}

/** For an https root: does http://host/ redirect to https in its first hop? */
async function httpsRedirect(root: URL, ctx: FetchContext, signal: AbortSignal): Promise<RootChain["https"]> {
  if (root.protocol !== "https:") return null;
  const http = new URL(root.href);
  http.protocol = "http:";
  const res = await requestOnce(http, ctx, signal);
  if (!res) return "unknown";
  if (!REDIRECTS.has(res.status) || res.location === null) return "missing";
  try {
    return new URL(res.location, http).protocol === "https:" ? "ok" : "missing";
  } catch {
    return "missing";
  }
}

/**
 * The verdict for a root chain.
 * @param xDefault The hreflang link with `x-default` of the final page: true when the page has one, false when it has none.
 *   Null when the audit did not read the final page.
 */
export function rootVerdict(c: RootChain, xDefault: boolean | null): RootRedirect {
  const notes: string[] = [];
  let warn = false;
  const redirects = c.chain.filter((h) => REDIRECTS.has(h.status));
  const finalLocale = localeOf(c.finalUrl);
  if (c.loop) {
    warn = true;
    notes.push("The redirects of the root go in a loop. Browsers and crawlers stop and show an error.");
  } else if (c.tooLong) {
    warn = true;
    notes.push(`The root has more than ${MAX_ROOT_HOPS} redirects. Crawlers can stop before the final page.`);
  } else if (c.incomplete !== undefined) {
    warn = true;
    notes.push(`The redirect target did not answer (${c.incomplete}). The chain stops at ${c.finalUrl}, which the audit did not reach.`);
  } else if (redirects.length > MAX_GOOD_HOPS) {
    warn = true;
    notes.push(`The root has a chain of ${redirects.length} redirects. Redirect the root to the final URL in one hop.`);
  }
  const first = c.chain[0];
  if (first && TEMPORARY.has(first.status) && finalLocale !== null) {
    const options =
      "A locale-adaptive root is correct with a temporary redirect when the pages have hreflang links with x-default. " +
      "Another correct setup is a permanent redirect (301 or 308) to the folder of one default language.";
    if (xDefault === true) {
      notes.push(`The root redirects temporarily (${first.status}) to the language folder /${finalLocale}/, and the target page has an x-default hreflang link. ${options}`);
    } else {
      warn = true;
      const seen = xDefault === false ? "The target page has no x-default hreflang link." : "The audit did not see an x-default hreflang link on the target page.";
      notes.push(`The root redirects temporarily (${first.status}) to the language folder /${finalLocale}/. ${seen} ${options}`);
    }
  }
  const last = c.chain[c.chain.length - 1];
  if (c.incomplete === undefined && redirects.length === 0 && last !== undefined && last.status >= 500) {
    warn = true;
    notes.push(`The root answered with status ${last.status}.`);
  }
  if (c.https === "missing") {
    warn = true;
    notes.push("The http root does not redirect to https. Redirect http to https with a permanent redirect (301 or 308).");
  }
  if (!notes.length) {
    notes.push(redirects.length ? `The root redirects to ${c.finalUrl} with no problem.` : "The root does not redirect.");
  }
  return { chain: c.chain, finalUrl: c.finalUrl, reached: c.reached, verdict: warn ? "warn" : "ok", note: notes.join(" "), https: c.https };
}
