/**
 * Verify that a request with the user agent of a crawler came from the network of the vendor.
 *
 * Two methods, as the vendors document them:
 * - IP lists: the vendor publishes the IP ranges of its crawler as JSON
 *   (`{ prefixes: [{ ipv4Prefix } | { ipv6Prefix }] }`).
 * - Reverse DNS with a forward check (FCrDNS): the PTR name of the IP ends with a domain of the
 *   vendor. That name also resolves back to the same IP.
 *
 * The lists come from the vendors' public URLs. The server gets each list at most one time a day.
 */

import { promises as dns } from "node:dns";
import { BlockList, isIP } from "node:net";
import { fetchText, type FetchContext } from "../http.js";

export interface Verifier {
  /** The URLs of the IP lists of the vendor for this crawler. */
  lists: string[];
  /** The domain suffixes of a valid reverse DNS name, for FCrDNS. */
  rdns?: string[];
}

const GOOGLE_LISTS = "https://developers.google.com/static/crawling/ipranges";
const CLAUDE_LIST = "https://claude.com/crawling/bots.json";

/**
 * The verification method for each crawler token. The tool cannot verify a token without an entry.
 * For these crawlers, the vendor publishes no IP list and no reverse DNS rule (Amazon and Meta in 2026).
 * Anthropic publishes one list for all its crawlers.
 */
export const VERIFIERS: Readonly<Record<string, Verifier>> = {
  GPTBot: { lists: ["https://openai.com/gptbot.json"] },
  "OAI-SearchBot": { lists: ["https://openai.com/searchbot.json"] },
  "ChatGPT-User": { lists: ["https://openai.com/chatgpt-user.json"] },
  PerplexityBot: { lists: ["https://www.perplexity.ai/perplexitybot.json"] },
  "Perplexity-User": { lists: ["https://www.perplexity.ai/perplexity-user.json"] },
  ClaudeBot: { lists: [CLAUDE_LIST] },
  "Claude-SearchBot": { lists: [CLAUDE_LIST] },
  "Claude-User": { lists: [CLAUDE_LIST] },
  Googlebot: {
    lists: [`${GOOGLE_LISTS}/common-crawlers.json`, `${GOOGLE_LISTS}/special-crawlers.json`],
    rdns: ["googlebot.com", "google.com"],
  },
  // Bing updates its list rarely, so the reverse DNS check is also necessary.
  Bingbot: { lists: ["https://www.bing.com/toolbox/bingbot.json"], rdns: ["search.msn.com"] },
  Applebot: { lists: ["https://search.developer.apple.com/applebot.json"], rdns: ["applebot.apple.com"] },
  DuckAssistBot: { lists: ["https://duckduckgo.com/duckassistbot.json"] },
};

/**
 * - `verified`: the IP is in a list of the vendor, or it passed the reverse DNS check.
 * - `spoofed`: the vendor publishes a method, and the IP fails it. Another client used the user agent.
 * - `unverifiable`: the vendor publishes no method for this crawler.
 * - `unknown`: the log has no IP, or the lists and DNS were not available.
 */
export type IpVerdict = "verified" | "spoofed" | "unverifiable" | "unknown";

const LIST_TTL_MS = 24 * 60 * 60 * 1000;
const LIST_MAX_BYTES = 4 * 1024 * 1024;
const DNS_TIMEOUT_MS = 3000;

interface CachedList {
  list: BlockList | null;
  at: number;
}

export interface IpVerifierOptions {
  ctx?: FetchContext;
  /** The maximum number of reverse DNS checks for one verifier. Default 200. */
  maxDnsLookups?: number;
  /** Replace the DNS functions, for tests. */
  dnsImpl?: { reverse(ip: string): Promise<string[]>; lookup(host: string): Promise<string[]> };
  now?: () => number;
  /** Stops the list requests and the DNS checks, for example at the time limit of the report. */
  signal?: AbortSignal;
}

/** The lists stay in memory for the process, so that many tool calls do not get them again. */
const listCache = new Map<string, CachedList>();

/** Clear the list cache. For tests. */
export function clearIpListCache(): void {
  listCache.clear();
}

/** Parse the JSON of an IP list into a BlockList. Returns null when the JSON has no valid prefix. */
export function parseIpList(body: string): BlockList | null {
  let data: unknown;
  try {
    data = JSON.parse(body);
  } catch {
    return null;
  }
  const prefixes = (data as { prefixes?: unknown })?.prefixes;
  if (!Array.isArray(prefixes)) return null;
  const list = new BlockList();
  let added = 0;
  for (const p of prefixes) {
    const cidr = (p as { ipv4Prefix?: unknown; ipv6Prefix?: unknown })?.ipv4Prefix ?? (p as { ipv6Prefix?: unknown })?.ipv6Prefix;
    if (typeof cidr !== "string") continue;
    const [net, bits] = cidr.trim().split("/");
    const family = net ? isIP(net) : 0;
    const prefix = Number(bits);
    if (!net || family === 0 || !Number.isInteger(prefix) || prefix < 0 || prefix > (family === 4 ? 32 : 128)) continue;
    try {
      list.addSubnet(net, prefix, family === 4 ? "ipv4" : "ipv6");
      added++;
    } catch {
      // A prefix that BlockList refuses is not usable. The other prefixes still apply.
    }
  }
  return added > 0 ? list : null;
}

/** A failed list stays in the cache for this time, so that a vendor outage does not cause a request for each log record. */
const LIST_FAILURE_TTL_MS = 10 * 60 * 1000;

/** DNS error codes that prove that the IP has no usable PTR name. Other errors (timeout, SERVFAIL) prove nothing. */
const DNS_NO_NAME = new Set(["ENOTFOUND", "ENODATA", "NXDOMAIN"]);

/**
 * The result of the reverse DNS check:
 * - `name`: the PTR name that resolves back to the IP;
 * - `none`: the IP has no PTR name, or no PTR name resolves back to it;
 * - `error`: a timeout, a DNS server error or the lookup limit. The check proves nothing.
 */
type ReverseResult = { kind: "name"; name: string } | { kind: "none" } | { kind: "error" };

/**
 * Change an IPv4-mapped IPv6 address (`::ffff:1.2.3.4`) to the IPv4 address. Servers that listen
 * on IPv4 and IPv6 often write IPv4 clients in this form.
 */
export function canonicalIp(ip: string): string {
  const trimmed = ip.trim();
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(trimmed);
  return m?.[1] && isIP(m[1]) === 4 ? m[1] : trimmed;
}

/** Create a verifier with its own DNS cache and limits. Use one verifier for one report. */
export function createIpVerifier(opts: IpVerifierOptions = {}) {
  const now = opts.now ?? Date.now;
  const maxDns = opts.maxDnsLookups ?? 200;
  const dnsImpl = opts.dnsImpl ?? {
    reverse: (ip: string) => dns.reverse(ip),
    lookup: async (host: string) => (await dns.lookup(host, { all: true })).map((a) => a.address),
  };
  const rdnsCache = new Map<string, ReverseResult>();
  const rdnsPending = new Map<string, Promise<ReverseResult>>();
  let dnsLookups = 0;
  /** The URLs of the lists that the verifier could not get. */
  const unavailable = new Set<string>();
  const pendingLists = new Map<string, Promise<BlockList | null>>();

  function loadList(url: string): Promise<BlockList | null> {
    const cached = listCache.get(url);
    if (cached && now() - cached.at < (cached.list ? LIST_TTL_MS : LIST_FAILURE_TTL_MS)) {
      if (!cached.list) unavailable.add(url);
      return Promise.resolve(cached.list);
    }
    const pending = pendingLists.get(url);
    if (pending) return pending;
    const job = (async () => {
      let list: BlockList | null = null;
      try {
        const res = await fetchText(url, {
          ...opts.ctx,
          ...(opts.signal ? { signal: opts.signal } : {}),
          maxBytes: LIST_MAX_BYTES,
          accept: "application/json",
        });
        if (res.status >= 200 && res.status < 300) list = parseIpList(res.body);
      } catch {
        list = null;
      }
      // A stop by the caller is not a failure of the vendor, so it does not go into the cache.
      if (list || !opts.signal?.aborted) listCache.set(url, { list, at: now() });
      if (!list) unavailable.add(url);
      pendingLists.delete(url);
      return list;
    })();
    pendingLists.set(url, job);
    return job;
  }

  /** The reverse DNS check of an IP. The function never throws. Only a definite result goes into the cache. */
  function reverseName(ip: string): Promise<ReverseResult> {
    const hit = rdnsCache.get(ip);
    if (hit) return Promise.resolve(hit);
    const pending = rdnsPending.get(ip);
    if (pending) return pending;
    if (dnsLookups >= maxDns || opts.signal?.aborted) return Promise.resolve({ kind: "error" });
    dnsLookups++;
    const job = withTimeout(
      (async (): Promise<ReverseResult> => {
        let names: string[];
        try {
          names = await dnsImpl.reverse(ip);
        } catch (err) {
          const code = (err as { code?: unknown })?.code;
          return typeof code === "string" && DNS_NO_NAME.has(code) ? { kind: "none" } : { kind: "error" };
        }
        let errors = 0;
        for (const name of names.slice(0, 3)) {
          try {
            const addrs = await dnsImpl.lookup(name);
            if (addrs.some((a) => sameIp(canonicalIp(a), ip))) return { kind: "name", name: name.toLowerCase().replace(/\.$/, "") };
          } catch {
            errors++;
          }
        }
        return errors > 0 ? { kind: "error" } : { kind: "none" };
      })(),
      DNS_TIMEOUT_MS,
    ).catch((): ReverseResult => ({ kind: "error" }));
    rdnsPending.set(ip, job);
    void job.then((r) => {
      rdnsPending.delete(ip);
      if (r.kind !== "error") rdnsCache.set(ip, r);
    });
    return job;
  }

  async function verify(token: string, rawIp: string): Promise<IpVerdict> {
    const v = VERIFIERS[token];
    if (!v) return "unverifiable";
    const ip = canonicalIp(rawIp);
    if (!ip || isIP(ip) === 0) return "unknown";
    const family = isIP(ip) === 4 ? "ipv4" : "ipv6";
    let anyList = false;
    for (const url of v.lists) {
      const list = await loadList(url);
      if (!list) continue;
      anyList = true;
      if (list.check(ip, family)) return "verified";
    }
    if (v.rdns) {
      const r = await reverseName(ip);
      if (r.kind === "name" && v.rdns.some((s) => r.name === s || r.name.endsWith(`.${s}`))) return "verified";
      // A DNS error or the lookup limit proves nothing. A list without the IP is not enough
      // either, because the vendor documents reverse DNS as the method for this crawler.
      if (r.kind === "error") return "unknown";
      return "spoofed";
    }
    return anyList ? "spoofed" : "unknown";
  }

  return {
    verify,
    /** The number of lists that the verifier could not get. Reports show it, without the URLs. */
    unavailableLists: () => unavailable.size,
  };
}

export type IpVerifier = ReturnType<typeof createIpVerifier>;

function sameIp(a: string, b: string): boolean {
  return a.toLowerCase() === b.toLowerCase();
}

function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  return new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error("timeout")), ms);
    p.then(
      (v) => {
        clearTimeout(t);
        resolve(v);
      },
      (e: unknown) => {
        clearTimeout(t);
        reject(e instanceof Error ? e : new Error(String(e)));
      },
    );
  });
}
