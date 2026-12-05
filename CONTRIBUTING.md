# Contributing

eo-audit-mcp is an early prototype. Issues and pull requests are welcome.

## Before you start

- For a bug, open an issue with the URL, the tool that you used and the output that you think is wrong. If possible, add what the raw HTML contains (for example the result of `curl -A "Mozilla/5.0" <url>`).
- For a new check or a change to the score, open an issue first. The score model is small on purpose (see [Design notes](docs/DESIGN.md)), so discuss the reason and the weight before you write code.

## Set up

You need Node.js 22.19.0 or later.

```bash
npm ci               # also builds dist/
npm test             # all tests, no network
npm run typecheck
npm run coverage
```

Try a change on a real page:

```bash
npm run build
node examples/client.mjs https://example.com/          # Markdown report of geo_score
node examples/client.mjs https://example.com/ --json   # structured result
node examples/client.mjs https://example.com/ --tool check_page
```

## Rules for code

- **Checks.** Each check id is in the registry in `src/checks.ts`, with its category, impact and role in the score. The check table in `docs/TOOLS.md` must agree with the registry, and a test makes sure that it does. When you add or change a check, update both.
- **Fix text.** A check that can fail must have a fix. The type of `check()` makes this a compile error.
- **Untrusted input.** The server reads HTML and text files from any site. Every regular expression and every walk over the document must be linear in the size of the input. Add a growth test (`growthRatio` and `LINEAR` in `test/helpers.ts`) for new parsing code.
- **Network.** All requests go through `src/http.ts`. Do not add other ways to fetch a URL, because the network policy (see [Security](docs/SECURITY.md)) applies there.
- **Tests.** Tests are in `test/` and do not use the network. Use fixtures in `test/fixtures/` or a stubbed `fetch`. Write your own placeholder text for fixtures. Do not copy text from real sites.
- **Imports.** Import a name from the module that defines it. The project has no modules that only export names again.

## Pull requests

1. Make one change for each pull request.
2. Run `npm test` and `npm run typecheck`. Both must pass.
3. Update the docs in `docs/` when you change a check, a field or a message.
4. Describe what changed and why. Give an example URL or a fixture when the change affects the result for a real page.

By contributing, you agree that your contribution is licensed under the [MIT License](LICENSE).
