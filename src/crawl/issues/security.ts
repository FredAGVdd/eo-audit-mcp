import { issue, urlsWhere, type Rule } from "./util.js";

export const securityRules: Rule = ({ pages }) => {
  const https = pages.filter((r) => r.security.https);
  return [
    issue("security.http_pages", "error", "Page on HTTP", "These pages load over HTTP, not HTTPS. Browsers mark them as not secure.", "Serve the pages over HTTPS and redirect HTTP to HTTPS.",
      urlsWhere(pages, (r) => !r.security.https)),
    issue("security.mixed_content", "warning", "Mixed content", "These HTTPS pages load some resources over HTTP. Browsers block or flag them.", "Load all resources over HTTPS.",
      urlsWhere(https, (r) => r.security.mixedContent > 0)),
    issue("security.no_hsts", "notice", "HSTS missing", "These HTTPS pages do not send the Strict-Transport-Security header.", "Send the Strict-Transport-Security header.",
      urlsWhere(https, (r) => !r.security.hsts)),
    issue("security.missing_headers", "notice", "Security headers missing", "These HTTPS pages miss one or more of these headers: Content-Security-Policy, X-Frame-Options, X-Content-Type-Options, Referrer-Policy.", "Send the missing security headers.",
      urlsWhere(https, (r) => Object.values(r.security.headers).some((present) => !present))),
  ];
};
