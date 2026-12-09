# Releasing

`@apparelhub/mcp-server` follows [Semantic Versioning](https://semver.org/). The **tool surface**
is versioned separately (see `src/version.ts` `TOOL_SURFACE_VERSION`): adding a tool or an
optional field is a minor package bump; a breaking change to an existing tool's name/shape is a
major bump and should be rare — the whole point of the surface is that agents install once and keep
working as the REST API evolves underneath.

## Cutting a release

1. Land all changes on `main` via PR (CI green on Node 20 + 22).
2. Bump `version` in `package.json` **and** `SERVER_VERSION` in `src/version.ts` (a unit test
   asserts they match, so they can't drift).
3. Move the `CHANGELOG.md` `[Unreleased]` items under the new version heading with a date.
4. Merge, then create a **GitHub Release** for the tag `vX.Y.Z`. That triggers
   `.github/workflows/publish.yml`.

## Publishing (npm and the MCP registry)
Publishing the GitHub Release runs `.github/workflows/publish.yml`, which builds, tests and then:
1. **Publishes to npm with trusted publishing (GitHub OIDC).** There is no stored npm token: npm
   trusts this repository and this workflow file (configured on the package's npmjs.com
   *Settings > Trusted Publisher*), and each run gets a short-lived credential. The package is
   published with `--provenance`. Renaming `publish.yml` breaks publishing until the trusted
   publisher entry on npmjs.com is updated to match.
2. **Lists the release in the official MCP registry**, after npm serves the new version (the
   registry validates the published tarball, so the step waits up to five minutes for it). It logs
   in to the registry with GitHub OIDC too.

A re-run is safe: if the version is already on npm, the npm step is skipped and the registry step
still runs.

Verify the release:
```bash
gh run list --repo ApparelHub-AI/apparelhub-mcp --workflow "Publish to npm" --limit 1
npm view @apparelhub/mcp-server version     # the new version
```

## Deploying the hosted server
The hosted remote server is deployed separately, by hand, after the npm release:
```bash
gh workflow run "Deploy hosted MCP server" --repo ApparelHub-AI/apparelhub-mcp --ref main -f environment=dev
gh workflow run "Deploy hosted MCP server" --repo ApparelHub-AI/apparelhub-mcp --ref main -f environment=production
```
Deploy dev first, then production. Each run ends with its own `/healthz` smoke check and fails if
the server does not answer `{"ok":true}`.

## After a release that changes a tool's description or schema
Clients such as claude.ai reset a per-tool "Always allow" choice when that tool's description or
input schema changes. List those tools in the CHANGELOG entry, and re-grant them after the hosted
deploy.
