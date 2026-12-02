/**
 * The shared types of the verified crawler access checks.
 *
 * The user agent probe in `crawlers/firewall.ts` can only pretend to be a crawler. The checks in
 * this directory use real data instead:
 * - access logs: the requests that real crawlers sent, verified by IP address;
 * - vendor fetch: a request that the vendor sends from its own network.
 *
 * Privacy: the user configures each source with environment variables on the user's own machine.
 * The server reads secrets only to call the configured service. Reports contain counts, statuses
 * and site paths only. They never contain secrets, IP addresses or other log fields.
 */

/** One request from an access log, after parsing. */
export interface LogRecord {
  /** The time of the request, or null when the log line has no time that the parser can read. */
  time: Date | null;
  /** The client IP address (IPv4 or IPv6), as in the log. */
  ip: string;
  /** The Host header or virtual host, lowercase, without port. Null when the log has no host. */
  host: string | null;
  /** The request path with the query, for example `/blog/post?x=1`. */
  path: string;
  /** The HTTP status that the server sent. */
  status: number;
  userAgent: string;
  /** The number of requests that this record stands for. A grouped source (Cloudflare GraphQL) sets it. Default 1. */
  count?: number;
}

/** The log formats that the parser can read. */
export type LogFormat =
  | "combined" // nginx and Apache "combined" or "common", with an optional virtual host in front
  | "json" // one JSON object on each line: Caddy, Cloudflare Logpush, Vercel log drains, generic
  | "w3c"; // W3C extended log format with a `#Fields:` line: CloudFront, IIS

/** A source of log records. Each source reads its records lazily. */
export interface LogSource {
  /** A short, safe name for reports, for example `file`, `stdin`, `cloudflare` or `vercel`. It never contains a secret. */
  kind: string;
  /** A safe description for reports, for example `3 files` or `zone of example.com`. It never contains a secret. */
  label: string;
  /** Read the records for one host in a time window. The source can return records of other hosts; the caller filters them. */
  records(query: LogQuery): AsyncIterable<LogRecord>;
}

export interface LogQuery {
  /** The host to examine, lowercase, without port. */
  host: string;
  /** Records before this time are not necessary. */
  since: Date;
  signal?: AbortSignal;
}
