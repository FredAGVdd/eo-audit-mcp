/**
 * Find the CDN or bot protection service in front of a site from the response headers.
 * The control probe uses the result to explain a block. Many of these services identify real
 * crawlers by IP address. Thus a request that copies the user agent of a crawler can get a
 * different result.
 */

export type EdgeName =
  | "cloudflare"
  | "vercel"
  | "akamai"
  | "fastly"
  | "cloudfront"
  | "datadome"
  | "imperva"
  | "sucuri"
  | "netlify"
  | "azure-front-door";

export interface EdgeInfo {
  name: EdgeName;
  /** A human-readable name for reports. */
  label: string;
  /** True when the service has a bot protection that identifies known crawlers by IP address or reverse DNS. */
  verifiesBots: boolean;
}

const EDGES: Readonly<Record<EdgeName, EdgeInfo>> = {
  cloudflare: { name: "cloudflare", label: "Cloudflare", verifiesBots: true },
  vercel: { name: "vercel", label: "Vercel", verifiesBots: true },
  akamai: { name: "akamai", label: "Akamai", verifiesBots: true },
  fastly: { name: "fastly", label: "Fastly", verifiesBots: true },
  cloudfront: { name: "cloudfront", label: "Amazon CloudFront", verifiesBots: true },
  datadome: { name: "datadome", label: "DataDome", verifiesBots: true },
  imperva: { name: "imperva", label: "Imperva", verifiesBots: true },
  sucuri: { name: "sucuri", label: "Sucuri", verifiesBots: true },
  netlify: { name: "netlify", label: "Netlify", verifiesBots: false },
  "azure-front-door": { name: "azure-front-door", label: "Azure Front Door", verifiesBots: true },
};

/** The minimum interface of `Headers` that the detector uses. Tests can give a plain object. */
export interface HeaderReader {
  get(name: string): string | null;
}

/**
 * Find the edge service from the response headers. A dedicated bot protection header (DataDome,
 * Imperva) has priority over a CDN header, because that service makes the block decision.
 * Returns null when no known header is present.
 */
export function detectEdge(headers: HeaderReader): EdgeName | null {
  const has = (name: string) => headers.get(name) !== null;
  const server = (headers.get("server") ?? "").toLowerCase();
  const via = (headers.get("via") ?? "").toLowerCase();

  if (has("x-datadome") || has("x-datadome-cid") || (headers.get("set-cookie") ?? "").toLowerCase().includes("datadome=")) {
    return "datadome";
  }
  if (has("x-iinfo") || (headers.get("x-cdn") ?? "").toLowerCase().includes("incapsula")) return "imperva";
  if (has("x-sucuri-id") || server.includes("sucuri")) return "sucuri";
  if (has("cf-ray") || server === "cloudflare") return "cloudflare";
  if (has("x-vercel-id") || server === "vercel") return "vercel";
  if (server.includes("akamaighost") || has("x-akamai-transformed") || has("akamai-grn")) return "akamai";
  if (has("x-amz-cf-id") || via.includes("cloudfront")) return "cloudfront";
  if (has("x-fastly-request-id") || /^cache-[a-z0-9-]+/.test(headers.get("x-served-by") ?? "")) return "fastly";
  if (has("x-nf-request-id") || server === "netlify") return "netlify";
  if (has("x-azure-ref")) return "azure-front-door";
  return null;
}

export function edgeInfo(name: EdgeName): EdgeInfo {
  return EDGES[name];
}
