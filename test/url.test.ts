import { describe, expect, it } from "vitest";
import { brandLabel, isApexHost, registrableDomain, sameBrand, sameRegistrableDomain, sameSite, siteGroup, siteKey } from "../src/url.js";

describe("registrableDomain", () => {
  it.each([
    ["www.apple.com", "apple.com"],
    ["support.apple.com", "apple.com"],
    ["docs.python.org", "python.org"],
    ["www.bbc.co.uk", "bbc.co.uk"],
    ["cloud.email.bbc.com", "bbc.com"],
    ["us.posthog.com", "posthog.com"],
    ["alice.github.io", "alice.github.io"],
    ["EXAMPLE.COM", "example.com"],
    ["localhost", "localhost"],
    ["127.0.0.1", "127.0.0.1"],
    ["[::1]", "[::1]"],
  ])("registrableDomain(%j) is %j", (host, domain) => {
    expect(registrableDomain(host)).toBe(domain);
  });

  it("compares the registrable domains of two hosts", () => {
    expect(sameRegistrableDomain("docs.python.org", "www.python.org")).toBe(true);
    expect(sameRegistrableDomain("bbc.co.uk", "bbc.com")).toBe(false);
    expect(sameRegistrableDomain("alice.github.io", "bob.github.io")).toBe(false);
  });

  it("keeps the host rules of sameSite: only www. is the same site", () => {
    expect(siteKey("www.example.com")).toBe("example.com");
    expect(sameSite("https://www.example.com/a", "https://example.com/b")).toBe(true);
    expect(sameSite("https://docs.example.com/a", "https://example.com/b")).toBe(false);
  });
});

describe("sameBrand", () => {
  it.each([
    ["bbc.co.uk", "bbc.com"],
    ["www.bbc.co.uk", "news.bbc.com"],
    ["google.com", "google.co.uk"],
    ["spiegel.de", "spiegel.net"],
    ["amazon.com.au", "amazon.de"],
    ["docs.python.org", "python.org"],
  ])("gives true for %s and %s", (a, b) => {
    expect(sameBrand(a, b)).toBe(true);
  });

  it.each([
    ["cancer.org", "cancer.gov"],
    ["nature.com", "nature.org"],
    ["who.int", "who.com"],
    ["news.com.au", "news.com"],
    ["x.co", "x.com"],
    ["blog.google", "blog.com"],
    ["mysite.vercel.app", "mysite.com"],
    ["alice.github.io", "alice.netlify.app"],
    ["foo.blogspot.com", "foo.com"],
    ["example.com", "example.org"],
    ["www.gov.uk", "www.gov.au"],
    ["harvard.edu", "harvard.com"],
    ["nhs.uk", "nhs.gov.uk"],
  ])("gives false for %s and %s, which can have different owners", (a, b) => {
    expect(sameBrand(a, b)).toBe(false);
  });
});

describe("www. before a public suffix", () => {
  it("removes www. before the suffix search", () => {
    expect(brandLabel("www.gov.uk")).toBe("gov.uk");
    expect(registrableDomain("www.gov.uk")).toBe("gov.uk");
    expect(isApexHost("www.gov.uk")).toBe(true);
    expect(isApexHost("www.google.co.uk")).toBe(true);
    expect(isApexHost("blog.example.com")).toBe(false);
  });
});

describe("siteGroup", () => {
  it("puts all Wikimedia sites in one group", () => {
    const sites = ["wikipedia.org", "wikimedia.org", "wikibooks.org", "wikiversity.org", "wiktionary.org"];
    sites.push("wikiquote.org", "wikisource.org", "wikinews.org", "wikivoyage.org", "wikidata.org");
    expect(new Set(sites.map(siteGroup))).toEqual(new Set(["wikimedia.org"]));
    expect(siteGroup("wikihow.com")).toBe("wikihow.com");
  });
});
