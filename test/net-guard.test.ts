import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import type { LookupAddress } from "node:dns";
import { Agent } from "undici";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
  AuditError,
  fetchText,
  MAX_REDIRECTS,
  UNREACHABLE_REASON,
} from "../src/http.js";
import {
  BlockedAddressError,
  createGuardedLookup,
  fetchForAgent,
  findBlocked,
  findDnsFailure,
  guardedDispatcher,
  guardedFetch,
  isBlockedAddress,
  isBlockedHost,
  isLoopbackAddress,
} from "../src/net-guard.js";
import { auditError, stubFetch } from "./helpers.js";

/** The context that blocks private networks. Calls without a context can reach every address. */
const ON = { blockPrivateNetworks: true } as const;
const OFF = { blockPrivateNetworks: false } as const;

afterEach(() => {
  vi.unstubAllGlobals();
});

function redirect(location: string, status = 302): Response {
  return new Response(null, { status, headers: { location } });
}

describe("isBlockedAddress (IPv4)", () => {
  const blocked = [
    "0.0.0.0",
    "0.255.255.255",
    "10.0.0.0",
    "10.255.255.255",
    "100.64.0.0",
    "100.127.255.255",
    "127.0.0.1",
    "127.255.255.254",
    "169.254.0.1",
    "169.254.169.254",
    "172.16.0.0",
    "172.31.255.255",
    "192.0.0.1",
    "192.0.2.10",
    "192.168.0.1",
    "192.168.255.255",
    "198.18.0.0",
    "198.19.255.255",
    "198.51.100.7",
    "203.0.113.9",
    "224.0.0.1",
    "239.255.255.255",
    "240.0.0.1",
    "255.255.255.255",
  ];
  const allowed = [
    "1.1.1.1",
    "8.8.8.8",
    "9.255.255.255",
    "11.0.0.0",
    "100.63.255.255",
    "100.128.0.0",
    "126.255.255.255",
    "128.0.0.0",
    "169.253.255.255",
    "169.255.0.0",
    "172.15.255.255",
    "172.32.0.0",
    "192.0.1.0",
    "192.167.255.255",
    "192.169.0.0",
    "198.17.255.255",
    "198.20.0.0",
    "223.255.255.255",
    "93.184.216.34",
  ];
  it.each(blocked)("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));
  it.each(allowed)("permits %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));
});

describe("isBlockedAddress (IPv6)", () => {
  const blocked = [
    "::",
    "::1",
    "0:0:0:0:0:0:0:1",
    "::7f00:1",
    "fc00::1",
    "fd12:3456:789a::1",
    "fe80::1",
    "fe80::1%eth0",
    "febf:ffff::1",
    "fec0::1",
    "ff02::1",
    "ff05::1:3",
    "2001:db8::1",
    "100::1",
    "64:ff9b:1::1",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "::ffff:10.0.0.1",
    "::ffff:169.254.169.254",
    "0:0:0:0:0:ffff:192.168.1.1",
    "::ffff:0:10.0.0.1",
    "64:ff9b::10.0.0.1",
    "64:ff9b::a9fe:a9fe",
    "64:ff9b::127.0.0.1",
    "2002:a00:1::1",
    "2001:0:4136:e378:8000:63bf:80ff:fffe",
  ];
  const allowed = [
    "2606:4700:4700::1111",
    "2001:4860:4860::8888",
    "fbff:ffff::1",
    "fe7f::1",
    "fc00::".replace("fc", "fb"),
    "::ffff:8.8.8.8",
    "::ffff:172.15.255.255",
    "64:ff9b::808:808",
    "2002:808:808::1",
    "2001:0:4136:e378:8000:63bf:f7f7:f7f7",
  ];
  it.each(blocked)("blocks %s", (ip) => expect(isBlockedAddress(ip)).toBe(true));
  it.each(allowed)("permits %s", (ip) => expect(isBlockedAddress(ip)).toBe(false));

  it("gives false for a text that is not an IP address", () => {
    for (const text of ["", "localhost", "example.com", "1.2.3", "::ffff:1.2.3.4.5", "[::1]"]) {
      expect(isBlockedAddress(text)).toBe(false);
    }
  });
});

describe("isBlockedHost", () => {
  it("checks IP literals in URL hostname form", () => {
    expect(isBlockedHost("[::1]")).toBe(true);
    expect(isBlockedHost("[::ffff:7f00:1]")).toBe(true);
    expect(isBlockedHost("127.0.0.1")).toBe(true);
    expect(isBlockedHost(new URL("http://0x7f.1/").hostname)).toBe(true);
    expect(isBlockedHost(new URL("http://2130706433/").hostname)).toBe(true);
    expect(isBlockedHost("[2606:4700:4700::1111]")).toBe(false);
  });

  it("gives false for a DNS name because the guarded lookup checks it", () => {
    expect(isBlockedHost("localhost")).toBe(false);
    expect(isBlockedHost("example.com")).toBe(false);
  });
});

describe("isLoopbackAddress", () => {
  const loopback = [
    "127.0.0.1",
    "127.1.2.3",
    "127.255.255.254",
    "::1",
    "[::1]",
    "0:0:0:0:0:0:0:1",
    "0000:0000:0000:0000:0000:0000:0000:0001",
    "::ffff:127.0.0.1",
    "::ffff:7f00:1",
    "[::ffff:127.0.0.1]",
  ];
  const other = ["0.0.0.0", "128.0.0.1", "10.0.0.1", "::", "::2", "::ffff:10.0.0.1", "fe80::1", "localhost", "", "127.1"];
  it.each(loopback)("gives true for %s", (ip) => expect(isLoopbackAddress(ip)).toBe(true));
  it.each(other)("gives false for %s", (ip) => expect(isLoopbackAddress(ip)).toBe(false));
});

describe("createGuardedLookup", () => {
  function fakeResolve(addresses: LookupAddress[] | Error) {
    return vi.fn((_host: string, _opts: unknown, cb: (err: NodeJS.ErrnoException | null, a: LookupAddress[]) => void) => {
      if (addresses instanceof Error) cb(addresses, []);
      else cb(null, addresses);
    });
  }

  function run(lookup: ReturnType<typeof createGuardedLookup>, all: boolean) {
    return new Promise<{ err: Error | null; address: unknown; family?: number }>((resolve) => {
      lookup("internal.example", { all }, (err, address, family) => resolve({ err, address, family }));
    });
  }

  it("rejects a host when one resolved address is private", async () => {
    const resolve = fakeResolve([
      { address: "93.184.216.34", family: 4 },
      { address: "10.0.0.5", family: 4 },
    ]);
    const { err } = await run(createGuardedLookup(resolve), false);
    expect(err).toBeInstanceOf(BlockedAddressError);
    expect(err?.message).toContain("internal.example");
    expect(err?.message).not.toContain("10.0.0.5");
    expect(resolve.mock.calls[0]?.[1]).toMatchObject({ all: true });
  });

  it("rejects an IPv4-mapped loopback address from DNS", async () => {
    const { err } = await run(createGuardedLookup(fakeResolve([{ address: "::ffff:127.0.0.1", family: 6 }])), true);
    expect(err).toBeInstanceOf(BlockedAddressError);
  });

  it("gives the first address of a public host when `all` is false", async () => {
    const out = await run(createGuardedLookup(fakeResolve([{ address: "93.184.216.34", family: 4 }])), false);
    expect(out).toEqual({ err: null, address: "93.184.216.34", family: 4 });
  });

  it("gives all addresses of a public host when `all` is true", async () => {
    const list = [
      { address: "93.184.216.34", family: 4 },
      { address: "2606:2800:220:1:248:1893:25c8:1946", family: 6 },
    ];
    const out = await run(createGuardedLookup(fakeResolve(list)), true);
    expect(out.err).toBeNull();
    expect(out.address).toEqual(list);
  });

  it("passes a DNS error through without a change", async () => {
    const dnsErr: NodeJS.ErrnoException = new Error("getaddrinfo ENOTFOUND internal.example");
    dnsErr.code = "ENOTFOUND";
    const { err } = await run(createGuardedLookup(fakeResolve(dnsErr)), false);
    expect(err).toBe(dnsErr);
  });

  it("finds the blocked error in the cause chain of a fetch error", () => {
    const blocked = new BlockedAddressError("internal.example");
    expect(findBlocked(new TypeError("fetch failed", { cause: blocked }))).toBe(blocked);
    expect(findBlocked(new TypeError("fetch failed", { cause: new Error("x") }))).toBeNull();
  });

  it("finds a DNS failure code in the cause chain of a fetch error", () => {
    expect(findDnsFailure(new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } }))).toBe("ENOTFOUND");
    expect(findDnsFailure(new TypeError("fetch failed", { cause: { code: "EAI_AGAIN" } }))).toBe("EAI_AGAIN");
    expect(findDnsFailure(new TypeError("fetch failed", { cause: { code: "ECONNREFUSED" } }))).toBeNull();
  });
});

describe("fetchText with the policy off", () => {
  it("keeps the single follow request and sends no dispatcher", async () => {
    const fn = stubFetch(() => new Response("<html></html>", { headers: { "content-type": "text/html" } }));
    const r = await fetchText("http://127.0.0.1:3000/");
    expect(r.status).toBe(200);
    expect(r.finalUrl).toBe("http://127.0.0.1:3000/");
    expect(fn).toHaveBeenCalledTimes(1);
    const init = fn.mock.calls[0]?.[1] as RequestInit & { dispatcher?: unknown };
    expect(init.redirect).toBe("follow");
    expect(init.dispatcher).toBeUndefined();
  });

  it("keeps the ENOTFOUND reason for a DNS failure", async () => {
    stubFetch(() => {
      throw new TypeError("fetch failed", { cause: { code: "ENOTFOUND" } });
    });
    const err = await auditError(fetchText("https://no-such-host.invalid/"));
    expect(err.code).toBe("NETWORK_ERROR");
    expect(err.details).toMatchObject({ reason: "ENOTFOUND" });
  });
});

describe("fetchText has no global network policy", () => {
  it("uses the context of each call, also for two calls at the same time", async () => {
    const fn = stubFetch(() => new Response("<html>local</html>", { headers: { "content-type": "text/html" } }));
    const target = "http://127.0.0.1:3000/";
    const [blocked, allowed, plain] = await Promise.allSettled([
      fetchText(target, ON),
      fetchText(target, OFF),
      fetchText(target),
    ]);
    expect(blocked.status).toBe("rejected");
    expect((blocked as PromiseRejectedResult).reason).toBeInstanceOf(AuditError);
    expect(((blocked as PromiseRejectedResult).reason as AuditError).code).toBe("BLOCKED_ADDRESS");
    expect(allowed.status).toBe("fulfilled");
    expect(plain.status).toBe("fulfilled");
    expect(fn).toHaveBeenCalledTimes(2);
  });

  it("ignores the removed environment variable", async () => {
    vi.stubEnv("EO_AUDIT_BLOCK_PRIVATE_NETWORKS", "1");
    try {
      stubFetch(() => new Response("ok"));
      const r = await fetchText("http://127.0.0.1:3000/");
      expect(r.status).toBe(200);
    } finally {
      vi.unstubAllEnvs();
    }
  });
});

describe("fetchText with the policy on", () => {
  it("blocks an IP-literal URL before a request", async () => {
    const fn = stubFetch(() => new Response("secret"));
    for (const target of ["http://127.0.0.1:8080/", "http://[::1]/", "http://169.254.169.254/latest/meta-data/"]) {
      const err = await auditError(fetchText(target, ON));
      expect(err.code).toBe("BLOCKED_ADDRESS");
    }
    expect(fn).not.toHaveBeenCalled();
  });

  it("blocks a redirect hop to the cloud metadata address", async () => {
    const fn = stubFetch((url) =>
      url.hostname === "example.com" ? redirect("http://169.254.169.254/latest/meta-data/") : new Response("secret"),
    );
    const err = await auditError(fetchText("https://example.com/", ON));
    expect(err.code).toBe("BLOCKED_ADDRESS");
    expect(err.message).toContain("169.254.169.254");
    expect(err.details).toMatchObject({ host: "169.254.169.254" });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("sends manual redirect mode and the guarded dispatcher", async () => {
    const fn = stubFetch(() => new Response("ok", { headers: { "content-type": "text/plain" } }));
    await fetchText("https://example.com/", ON);
    const init = fn.mock.calls[0]?.[1] as RequestInit & { dispatcher?: unknown };
    expect(init.redirect).toBe("manual");
    expect(init.dispatcher).toBe(guardedDispatcher());
  });

  it("gives the same error for a blocked DNS name and for a DNS name that does not resolve", async () => {
    const host = "intranet.example.com";
    const causes: unknown[] = [new BlockedAddressError(host), { code: "ENOTFOUND" }, { code: "EAI_AGAIN" }];
    const errors: AuditError[] = [];
    for (const cause of causes) {
      stubFetch(() => {
        throw new TypeError("fetch failed", { cause });
      });
      errors.push(await auditError(fetchText(`https://${host}/`, ON)));
    }
    const [blocked, ...dnsFailures] = errors;
    expect(blocked!.code).toBe("NETWORK_ERROR");
    expect(blocked!.message).toBe(`Could not reach ${host}.`);
    expect(blocked!.details).toMatchObject({ host, reason: UNREACHABLE_REASON });
    for (const err of dnsFailures) {
      expect(err.code).toBe(blocked!.code);
      expect(err.message).toBe(blocked!.message);
      expect(err.toJSON()).toEqual(blocked!.toJSON());
    }
    expect(JSON.stringify(blocked!.toJSON())).not.toMatch(/10\.0\.0\.\d|ENOTFOUND|EAI_AGAIN|BLOCKED/);
  });

  it("rejects a redirect target with credentials and does not echo it", async () => {
    const fn = stubFetch(() => redirect("https://admin:s3cret@example.com/next"));
    const err = await auditError(fetchText("https://example.com/", ON));
    expect(err.code).toBe("INVALID_URL");
    expect(err.message).toBe("A redirect target contains credentials (user:pass@host). The server does not follow it.");
    expect(JSON.stringify(err.toJSON())).not.toContain("s3cret");
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it("follows public redirects and reports the last hop as finalUrl", async () => {
    const fn = stubFetch((url) => {
      if (url.pathname === "/a") return redirect("/b", 301);
      if (url.pathname === "/b") return redirect("https://www.example.com/c", 308);
      return new Response("<html>ok</html>", {
        headers: { "content-type": "text/html", link: '</llms.txt>; rel="alternate"', "x-robots-tag": "noai" },
      });
    });
    const r = await fetchText("https://example.com/a", ON);
    expect(fn).toHaveBeenCalledTimes(3);
    expect(r.url).toBe("https://example.com/a");
    expect(r.finalUrl).toBe("https://www.example.com/c");
    expect(r.body).toBe("<html>ok</html>");
    expect(r.linkHeader).toBe('</llms.txt>; rel="alternate"');
    expect(r.xRobotsTag).toBe("noai");
  });

  it(`stops after ${MAX_REDIRECTS} redirects`, async () => {
    let n = 0;
    const fn = stubFetch(() => redirect(`https://example.com/r${++n}`));
    const err = await auditError(fetchText("https://example.com/", ON));
    expect(err.code).toBe("NETWORK_ERROR");
    expect(err.details).toMatchObject({ reason: "TOO_MANY_REDIRECTS" });
    expect(fn).toHaveBeenCalledTimes(MAX_REDIRECTS + 1);
  });

  it(`follows exactly ${MAX_REDIRECTS} redirects`, async () => {
    let n = 0;
    stubFetch(() => (n < MAX_REDIRECTS ? redirect(`https://example.com/r${++n}`) : new Response("done")));
    const r = await fetchText("https://example.com/", ON);
    expect(r.finalUrl).toBe(`https://example.com/r${MAX_REDIRECTS}`);
    expect(r.body).toBe("done");
  });

  it("rejects a redirect to a scheme that is not http(s)", async () => {
    stubFetch(() => redirect("file:///etc/passwd"));
    const err = await auditError(fetchText("https://example.com/", ON));
    expect(err.code).toBe("NETWORK_ERROR");
    expect(err.details).toMatchObject({ reason: "INVALID_REDIRECT" });
  });

  it("returns a 3xx response without a Location header as it is", async () => {
    stubFetch(() => new Response("not modified", { status: 300 }));
    const r = await fetchText("https://example.com/", ON);
    expect(r.status).toBe(300);
  });

  it("keeps the size limit", async () => {
    stubFetch(() => new Response("x".repeat(100)));
    const err = await auditError(fetchText("https://example.com/", { ...ON, maxBytes: 10 }));
    expect(err.code).toBe("TOO_LARGE");
  });
});

describe("guarded dispatcher on a real socket (loopback only)", () => {
  let server: Server;
  let port = 0;

  beforeEach(async () => {
    server = createServer((_req, res) => res.end("<html>local</html>"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    port = (server.address() as AddressInfo).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
  });

  it("blocks a DNS name that resolves to loopback at connection time", async () => {
    const err = await auditError(fetchText(`http://localhost:${port}/`, ON));
    expect(err.code).toBe("NETWORK_ERROR");
    expect(err.details).toMatchObject({ reason: UNREACHABLE_REASON });
    expect(err.message).not.toContain("127.0.0.1");
  });

  it("connects to the same server with the policy off", async () => {
    const r = await fetchText(`http://127.0.0.1:${port}/`, OFF);
    expect(r.body).toBe("<html>local</html>");
  });

  it("sends a request with an undici Agent through guardedFetch (no UND_ERR_INVALID_ARG)", async () => {
    const agent = new Agent();
    try {
      const res = await guardedFetch(`http://127.0.0.1:${port}/`, { dispatcher: agent as unknown as RequestInit["dispatcher"] });
      expect(await res.text()).toBe("<html>local</html>");
    } finally {
      await agent.close();
    }
  });
});

describe("fetchForAgent", () => {
  it("gives the fetch of the undici package for the native fetch of Node", () => {
    expect(fetchForAgent()).not.toBe(globalThis.fetch);
  });

  it("gives the replacement when a test or the recorder replaced the global fetch", () => {
    const stub = stubFetch(() => new Response("x"));
    expect(fetchForAgent()).toBe(stub);
  });
});
