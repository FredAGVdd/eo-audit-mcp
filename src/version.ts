/**
 * The version of the server, from package.json. This is the only place that reads it.
 *
 * The path is relative to this module. It works from `src/` (tests) and from `dist/` (the built
 * package), because both folders are one level below package.json.
 */
import { createRequire } from "node:module";

const pkg = createRequire(import.meta.url)("../package.json") as { version?: unknown };

if (typeof pkg.version !== "string" || pkg.version === "") {
  throw new Error("package.json has no version.");
}

export const VERSION: string = pkg.version;
