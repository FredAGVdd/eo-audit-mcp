/**
 * Private-network guard (SSRF protection) for the HTTP layer.
 *
 * The guard has two parts:
 * - `isBlockedAddress` classifies an IP address. It uses `BlockList` from node:net and no regex.
 * - `guardedDispatcher` is an undici `Agent`. Its `connect.lookup` resolves the host and rejects
 *   the connection when `isBlockedAddress` returns true for one of the addresses. The check applies to the
 *   address that the socket connects to, so DNS rebinding cannot change the address after the check.
 *
 * Node does not call `lookup` for an IP-literal host. The caller must check literals with
 * `isBlockedHost` before each request.
 *
 * Send a request with `guardedDispatcher` through `guardedFetch`, not through the global fetch.
 * The global fetch of Node uses the undici copy in Node. That copy cannot use an `Agent` of the
 * undici package (undici 8 and later): the request fails with UND_ERR_INVALID_ARG.
 */
import dns from "node:dns";
import { BlockList, isIP, type LookupFunction } from "node:net";
import { Agent, fetch as undiciFetch } from "undici";

/** The global fetch of Node, before a test or the replay recorder replaces it. */
const NATIVE_FETCH = globalThis.fetch;

/**
 * The fetch function to use for a request with an undici `Agent`.
 * For the native fetch of Node, the function gives the fetch of the undici package.
 * For a replacement (a test stub or the replay recorder), it gives the replacement.
 */
export function fetchForAgent(f: typeof fetch = globalThis.fetch): typeof fetch {
  return f === NATIVE_FETCH ? (undiciFetch as unknown as typeof fetch) : f;
}

/** Send a request that can have `guardedDispatcher` as its dispatcher. */
export function guardedFetch(input: string | URL, init: RequestInit): Promise<Response> {
  return fetchForAgent()(input, init);
}

const V4_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ["0.0.0.0", 8], // "this" network and the unspecified address
  ["10.0.0.0", 8], // RFC 1918
  ["100.64.0.0", 10], // CGNAT (RFC 6598)
  ["127.0.0.0", 8], // loopback
  ["169.254.0.0", 16], // link-local, with the cloud metadata address 169.254.169.254
  ["172.16.0.0", 12], // RFC 1918
  ["192.0.0.0", 24], // IETF protocol assignments
  ["192.0.2.0", 24], // TEST-NET-1
  ["192.168.0.0", 16], // RFC 1918
  ["198.18.0.0", 15], // benchmark networks
  ["198.51.100.0", 24], // TEST-NET-2
  ["203.0.113.0", 24], // TEST-NET-3
  ["224.0.0.0", 4], // multicast
  ["240.0.0.0", 4], // reserved, with the broadcast address 255.255.255.255
];

const V6_BLOCKED: ReadonlyArray<readonly [string, number]> = [
  ["::", 96], // unspecified, loopback and the deprecated IPv4-compatible range
  ["64:ff9b:1::", 48], // local-use NAT64 (RFC 8215)
  ["100::", 64], // discard-only
  ["2001:db8::", 32], // documentation
  ["fc00::", 7], // unique local
  ["fe80::", 10], // link-local
  ["fec0::", 10], // site-local (deprecated)
  ["ff00::", 8], // multicast
];

const blockList = new BlockList();
for (const [net, bits] of V4_BLOCKED) blockList.addSubnet(net, bits, "ipv4");
for (const [net, bits] of V6_BLOCKED) blockList.addSubnet(net, bits, "ipv6");

const loopbackV4 = new BlockList();
loopbackV4.addSubnet("127.0.0.0", 8, "ipv4");

/** The maximum number of sockets for each origin in the shared dispatcher. */
export const MAX_CONNECTIONS_PER_ORIGIN = 8;

/** The error that the guarded lookup gives to the socket. `fetchText` changes it to `AuditError`. */
export class BlockedAddressError extends Error {
  readonly code = "BLOCKED_ADDRESS";
  constructor(public readonly host: string) {
    // Do not put the resolved address in the message. It can show the internal network.
    super(`The network policy blocks the host ${host}.`);
    this.name = "BlockedAddressError";
  }
}

/** True when `address` is an IP address on a private, loopback, link-local or reserved network. */
export function isBlockedAddress(address: string): boolean {
  const ip = stripZone(address);
  const version = isIP(ip);
  if (version === 4) return blockList.check(ip, "ipv4");
  if (version !== 6) return false;
  const g = parseIPv6(ip);
  if (blockList.check(g.map((n) => n.toString(16)).join(":"), "ipv6")) return true;
  const embedded = embeddedIPv4(g);
  return embedded !== null && blockList.check(embedded, "ipv4");
}

/**
 * True when `address` is a loopback IP address: 127.0.0.0/8, ::1 in each IPv6 notation, or an
 * IPv4-mapped loopback address (::ffff:127.0.0.1). The function accepts brackets and a zone id.
 */
export function isLoopbackAddress(address: string): boolean {
  const ip = stripZone(stripBrackets(address));
  const version = isIP(ip);
  if (version === 4) return loopbackV4.check(ip, "ipv4");
  if (version !== 6) return false;
  const g = parseIPv6(ip);
  const zero = (from: number, to: number) => g.slice(from, to).every((n) => n === 0);
  if (zero(0, 7) && g[7] === 1) return true;
  return zero(0, 5) && g[5] === 0xffff && g[6]! >>> 8 === 127;
}

/**
 * True when a URL hostname is an IP literal that `isBlockedAddress` blocks.
 * Returns false for a DNS name. The guarded lookup checks DNS names when the socket connects.
 */
export function isBlockedHost(hostname: string): boolean {
  const host = stripBrackets(hostname);
  return isIP(stripZone(host)) !== 0 && isBlockedAddress(host);
}

type Resolver = (
  hostname: string,
  options: dns.LookupAllOptions,
  callback: (err: NodeJS.ErrnoException | null, addresses: dns.LookupAddress[]) => void,
) => void;

/**
 * Make a `lookup` function for `net.connect`. It resolves all addresses of the host and returns
 * `BlockedAddressError` when the policy blocks one of them. Tests can supply a fake `resolve`.
 */
export function createGuardedLookup(resolve: Resolver = dns.lookup as Resolver): LookupFunction {
  return (hostname, options, callback) => {
    resolve(hostname, { ...options, all: true }, (err, addresses) => {
      if (err) return callback(err, "", 0);
      const list = addresses ?? [];
      if (list.length === 0) {
        const notFound: NodeJS.ErrnoException = new Error(`No address for ${hostname}`);
        notFound.code = "ENOTFOUND";
        return callback(notFound, "", 0);
      }
      if (list.some((a) => isBlockedAddress(a.address))) {
        return callback(new BlockedAddressError(hostname), "", 0);
      }
      if (options.all) return callback(null, list);
      const first = list[0]!;
      return callback(null, first.address, first.family);
    });
  };
}

let dispatcher: Agent | undefined;

/** The shared undici dispatcher that checks each connected address. */
export function guardedDispatcher(): Agent {
  dispatcher ??= new Agent({ connections: MAX_CONNECTIONS_PER_ORIGIN, connect: { lookup: createGuardedLookup() } });
  return dispatcher;
}

/** Find a `BlockedAddressError` in the `cause` chain of a fetch error. */
export function findBlocked(err: unknown): BlockedAddressError | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur; depth++) {
    if (cur instanceof BlockedAddressError) return cur;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

/** Find a DNS failure code (for example ENOTFOUND) in the `cause` chain of a fetch error. */
export function findDnsFailure(err: unknown): string | null {
  let cur: unknown = err;
  for (let depth = 0; depth < 5 && cur; depth++) {
    const code = (cur as { code?: unknown }).code;
    if (typeof code === "string" && DNS_FAILURE_CODES.has(code)) return code;
    cur = (cur as { cause?: unknown }).cause;
  }
  return null;
}

const DNS_FAILURE_CODES = new Set(["ENOTFOUND", "EAI_AGAIN", "EAI_NONAME", "EAI_NODATA", "ENODATA"]);

function stripBrackets(host: string): string {
  return host.startsWith("[") && host.endsWith("]") ? host.slice(1, -1) : host;
}

function stripZone(ip: string): string {
  const at = ip.indexOf("%");
  return at < 0 ? ip : ip.slice(0, at);
}

/** Expand a valid IPv6 address (`isIP` returns 6) to eight 16-bit groups. */
function parseIPv6(ip: string): number[] {
  let text = ip;
  const tail: number[] = [];
  const lastColon = text.lastIndexOf(":");
  if (text.indexOf(".", lastColon) >= 0) {
    // A dotted IPv4 part at the end (for example ::ffff:10.0.0.1).
    const o = text.slice(lastColon + 1).split(".").map(Number);
    tail.push(((o[0]! << 8) | o[1]!) >>> 0, ((o[2]! << 8) | o[3]!) >>> 0);
    text = text.slice(0, lastColon + 1) + "0";
    // The "0" is a placeholder group. The loop below removes it.
  }
  const hexGroups = (part: string): number[] => (part === "" ? [] : part.split(":").map((h) => parseInt(h, 16)));
  const gap = text.indexOf("::");
  let groups: number[];
  if (gap < 0) {
    groups = hexGroups(text);
  } else {
    const head = hexGroups(text.slice(0, gap));
    const rest = hexGroups(text.slice(gap + 2));
    const fill = 8 - (tail.length ? 1 : 0) - head.length - rest.length;
    groups = [...head, ...new Array<number>(Math.max(fill, 0)).fill(0), ...rest];
  }
  if (tail.length) groups = [...groups.slice(0, -1), ...tail];
  return groups;
}

/** The IPv4 address in an IPv4-mapped, SIIT, NAT64, 6to4 or Teredo address, else null. */
function embeddedIPv4(g: number[]): string | null {
  const zero = (from: number, to: number) => g.slice(from, to).every((n) => n === 0);
  const v4 = (hi: number, lo: number) => `${hi >>> 8}.${hi & 0xff}.${lo >>> 8}.${lo & 0xff}`;
  // ::ffff:a.b.c.d (mapped) and ::ffff:0:a.b.c.d (SIIT).
  if (zero(0, 5) && g[5] === 0xffff) return v4(g[6]!, g[7]!);
  if (zero(0, 4) && g[4] === 0xffff && g[5] === 0) return v4(g[6]!, g[7]!);
  // 64:ff9b::a.b.c.d (NAT64, RFC 6052).
  if (g[0] === 0x64 && g[1] === 0xff9b && zero(2, 6)) return v4(g[6]!, g[7]!);
  // 2002:aabb:ccdd::/48 (6to4).
  if (g[0] === 0x2002) return v4(g[1]!, g[2]!);
  // 2001:0::/32 (Teredo). The client address is the last 32 bits, inverted.
  if (g[0] === 0x2001 && g[1] === 0) return v4(g[6]! ^ 0xffff, g[7]! ^ 0xffff);
  return null;
}
