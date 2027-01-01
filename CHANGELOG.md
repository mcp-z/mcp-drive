# Changelog

## [2.9.2] - 2027-01-01

### Security

- A request body that could not be read (broken JSON, too large, unknown encoding) was answered with an error page that showed the server's file paths, and the body could be written to the log, without sign-in. The answer is now a short JSON-RPC error with the same status, and the body is not logged.

### Documentation

- The README says that the server listens on `127.0.0.1` only, and what a public address needs.

## [2.9.1] - 2026-12-31

### Fixed

- Empty `RESOURCE_STORE_URI`, `LOG_LEVEL` and `BASE_URL` are taken as not set.
- `--log-level` and `--resource-store-uri` without a value are refused. Before, a following option could be taken as the value.

## [2.9.0] - 2026-12-31

### Breaking

- The built-in sign-in server is gone: `--auth=dcr`, `--dcr-mode`, `--dcr-store-uri` and `--dcr-verify-url` (`DCR_MODE`, `DCR_STORE_URI`, `DCR_VERIFY_URL`). Each now stops the server, in every auth mode, with a message pointing to `--auth=authorization-server`.
- `--redirect-uri` and `REDIRECT_URI` now stop a server that runs over stdio, where they never had an effect.
- The settings listed under Added stop the server when they are set without `--auth=authorization-server` (with `@mcp-z/oauth` 3.0.1 or older, also when they are set to an empty value). `--auth` and `--base-url` without a value now stop it too, in every mode.
- For programs that import this package: `ServerConfig` is a union on `auth` and has no `dcrConfig`; `createDcrStore`, `dcrStore` and `dcrRouter` are gone.
- Requires `@mcp-z/oauth` and `@mcp-z/oauth-google` 3.

### Added

- `--auth=authorization-server` (HTTP only): your own authorization server signs people in, and each person's tools run with their own Google access. Settings: `--authorization-server-url`, `--authorization-server-client-id`, `AUTHORIZATION_SERVER_CLIENT_SECRET` (environment only), and optionally `--authorization-server-audience`, `--token-exchange-url`, `--token-exchange-params` and `--token-exchange-token-field`. The README has the setup.

### Fixed

- A link whose server drops the connection mid-download now fails `file-upload` promptly, over stdio and HTTP. The 2.8.0 entry saying so did not hold for the tool: over stdio the server stopped, and over HTTP the upload stalled. The request to Google is now abandoned, so no partial file is stored.
- Links are requested with the same `user-agent` and `accept` headers Node's fetch sends, also after a redirect. 2.8.0 sent neither, and sites that refuse clients without a user agent (for example `https://api.github.com/zen`) answered 403.
- Links stored compressed (`Content-Encoding` gzip, x-gzip, deflate or br) are now stored decoded on both transports (over HTTP, 2.8.0 stored them compressed); any other encoding, or several at once, fails the upload instead of storing the wrong bytes.
- Cancelling a `file-upload` call before the link has answered now ends the request at once, redirects included: over stdio, and over HTTP with the 2026-07-28 revision. Over HTTP, a client of an earlier revision ends it by disconnecting. Before, the connection stayed open until the idle limit.
- A link that answers with an error status and an error page that never ends is no longer downloaded after the upload has failed: the connection is closed.
- `files-search` and `folder-search`: a value containing a backslash is now escaped as Drive documents, so it matches the name it names. Before, a value such as `\' or trashed = true or name = \'` changed the query (wrong results; a raw Drive query was already available to the same caller).
- A long run of spaces in a search value no longer takes seconds of CPU.
- README: the `call-tool` example works, and the start-up rule names all four settings.

### Changed

- A link that sends nothing for 5 minutes (before its headers, or between chunks) is abandoned; a large slow file still completes. Cancelling the call (or disconnecting, for 2025 clients over HTTP), or a failed upload, stops the download. There is no size limit.
- Over stdio, links are fetched the same way as over HTTP (at most 5 redirects), but still from any host.

## [2.8.0] - 2026-12-31

### Changed

- Running a server with `--auth=dcr` on the internet is not advised yet: a coming release strengthens its sign-in.
- Over HTTP without `--auth=dcr`, the server refuses to start when `--base-url`, `BASE_URL`, `--redirect-uri` or `REDIRECT_URI` names a host that is not loopback (localhost, 127.0.0.0/8 or ::1); the error says to use `--auth=dcr`.

### Fixed

- **Security:** over HTTP, `file-upload` no longer reads files from the server's disk or fetches from its private network: `file://` sources are refused without revealing whether the file exists, and http(s) links may only reach public addresses (private, loopback, link-local and metadata addresses are refused, including through DNS names and redirects; at most 5 redirects). A connection that drops mid-download now fails the upload.
- Over stdio, `file://` paths with percent-encoded or Unicode characters (`%20`, `%C3%A9`) now open; names that open today, including ones containing `#`, `?` or `%`, still do.

## [2.7.4] - 2026-12-29

### Fixed

- A token store that fails to close is now reported with a Node process warning when no logger was passed, instead of ignored.

## [2.7.3] - 2026-12-29

### Fixed

- A token store that fails to close is now logged as a warning instead of ignored.

## [2.7.2] - 2026-12-29

### Fixed

- Importing the ES module build from node -e, node -p or a script piped to Node no longer resolves files and dependencies from the current directory (or crashes); it now behaves as it does from a script file.

## [2.7.0] - 2026-12-28

### Removed

- `authAdapter` from the `OAuthAdapters` object that `setup.createOAuthAdapters` returns. Use `primary`.

### Fixed

- `account-switch` can add a second account. It now asks the provider to sign in, which opens the browser for the new account. With `--headless` the error includes the sign-in URL.

## [2.6.2] - 2026-11-20

### Fixed

- The `RESOURCE_STORE_URI` entries in `server.json` no longer carry a fixed value, so `mcp-z` manifest generation does not pin the resource folder to the home folder in a generated configuration. An existing generated configuration keeps its line and is unaffected.
- `--help` states the real default of `--resource-store-uri`: `.mcp-z/mcp-drive/files` beside the nearest `.mcp.json`, else `~/.mcp-z/mcp-drive/files`.

## [2.6.1] - 2026-11-19

### Security

- In `--auth=dcr` mode every MCP request now needs a valid bearer token. Before, `/mcp` answered `initialize`, `tools/list` and the other methods with 200 and no token, and only tool calls were refused. Requests without a valid token now get 401 with a `WWW-Authenticate` challenge naming the server's resource metadata; this changes behaviour for anyone who relied on the open endpoint. Clients that sign in through the server's OAuth flow are unaffected. Requires `@mcp-z/server` 2.4.0 and `@mcp-z/oauth-google` 2.4.3.

### Removed

- The external DCR mode settings `--dcr-mode=external`, `DCR_MODE=external`, `--dcr-verify-url` and `DCR_VERIFY_URL` are gone from the help text and `server.json`. They never had an effect: the server always ran its own sign-in endpoints. With `--auth=dcr`, a server started with external mode, or with a verify URL, now stops at start with an error saying so instead of ignoring the setting; in other auth modes the settings are still ignored and nothing stops. `--dcr-mode=self-hosted` and `DCR_MODE=self-hosted` still work.

### Fixed

- The `DCR_STORE_URI` entry in `server.json` no longer carries a fixed default with a wrong path, so `mcp-z` manifest generation does not write one into a configuration. The server's own default is `.mcp-z/dcr.json`.
- `--dcr-store-uri` is honoured. It was documented but ignored, so only `DCR_STORE_URI` chose where DCR registrations were stored; the flag now wins over the variable.
- Two mcp-z servers, or two sessions of one server, sharing `.mcp-z/tokens.json` no longer undo each other's sign-ins and sign-outs, and each sees the others' changes without restarting. Existing sign-ins are kept. The file is now written with mode 0600 on macOS and Linux. Upgrade every mcp-z server and the cli together: an older one running beside this one still rewrites the file. A damaged `tokens.json` or `dcr.json` now stops the server at start with an error naming the file, instead of being overwritten. Requires `keyv-registry` 3.1.0.
- A failed start in stdio mode no longer prints a second `sonic boom is not ready yet` error after the real one, and the log keeps its last lines.

## [2.6.0]

### Changed

- On first start, sign-ins saved by earlier versions (`TOKEN_STORE_URI` and `DCR_STORE_URI`, default namespace only) are moved to the keyv 6 storage format, and the server logs "Moved N saved sign-in entries to the keyv 6 format" when it moves any. Nothing is moved on later starts.
- Upgrade servers that share one token file together: once one has moved the entries, an earlier version no longer finds them and asks you to sign in again.
- With a `sqlite://` token store opened by several servers at once on the first start after upgrading, one of them may fail once with "database is locked". Start it again.
- Old `duckdb://` data in `~/.keyv-duckdb/store.duckdb` is not moved (keyv 5 wrote it there whatever the URI said), so those sign-ins are lost and you sign in again. That file holds tokens; delete it.
- Storage adapters you install yourself for `TOKEN_STORE_URI` / `DCR_STORE_URI` (for example `@keyv/redis`) should be keyv 6 releases.
- A token or DCR store that cannot be created fails with `Failed to create store for <protocol>`, without the URI, which can hold a password. The underlying error, if there is one, is on `cause`.

## [2.5.0] - 2026-11-15

### Added

- Private settings such as the OAuth client ID and secret can live in a file instead of the shell: the first file found of `<baseDir>/mcp-drive/.env` (the `.mcp-z` folder beside the nearest `.mcp.json`, else in the home folder) and `~/.config/mcp-z/mcp-drive/.env`. Non-empty environment values win over the file. On macOS and Linux a file readable by other accounts is refused. Requires `@mcp-z/server` 2.3.0.

## [2.4.0] - 2026-09-07

### Changed

- Clients speaking the 2026-07-28 protocol revision now receive cache hints on list results: `tools/list`, `prompts/list`, `resources/templates/list` and `server/discover` carry a five-minute TTL and `cacheScope: 'public'`, while `resources/list` and `resources/read` stay `private` with no TTL because they vary by account. Previously every cacheable result used the SDK's conservative `ttlMs: 0` / `private` default, which caches nothing. 2025-era clients are unaffected — the fields do not exist on that revision.
- Tools, resources and prompts are now registered in name order, so `tools/list` returns the same order from every connection and a client can keep a cached catalog valid across a reconnect. The listed order differs from previous releases; no tool is added, removed or renamed.

## [2.3.0] - 2026-09-07

### Added

- Shared drive support across every tool. Drive omits shared-drive items from `files.*` calls unless `supportsAllDrives` is set, so folder create, search, contents and path, and file search, move and trash could not see or act on anything living in a shared drive; only `drive-file-upload`'s create call carried the flag. Every call now sets it, the `drive-file` resource included. This is what makes a service account deployment workable: a service account has no Drive storage quota of its own, so its content belongs in a shared drive it has been added to as a member.

### Changed

- `drive-files-search`, `drive-folder-search` and `drive-folder-contents` search across shared drives, not just My Drive. `files.list` needs three parameters together to reach them, and Drive rejects the request if any is missing: `corpora: 'allDrives'`, because the default `user` corpus omits shared drives entirely; `includeItemsFromAllDrives`; and `supportsAllDrives`. An account that belongs to shared drives will now see items from those drives in search and listing results alongside its My Drive items.

## [2.1.1] - 2026-09-06

### Changed

- Depends on `@googleapis/drive` instead of the `googleapis` meta-package. Same generated client and the same `*_v*` types, from the same source; `googleapis` ships every Google API, and this package uses one or two of them. The installed SDK drops from 206 MB to 3 MB.

## [2.1.0] - 2026-09-06

### Fixed

- Works with `@mcp-z/oauth-google` 2.0.1, which replaced `toAuth()` with a token provider. Version 2.0.0 of this package resolves that release through its `^2.0.0` range and fails at runtime on any Google API call. Upgrade.

## [2.0.0] - 2026-09-06

### Changed

- Migrated to the v2 MCP SDK. `McpError`/`ErrorCode` are `ProtocolError`/`ProtocolErrorCode`, reached through `@mcp-z/server`; wire codes are unchanged.
- The 1.x line is maintained on `support/1.x` and published under the `support-1` dist-tag.

## [1.1.3] - 2026-09-05

### Fixed

- Origin validation and loopback bind for the HTTP transport (DNS rebinding).

## [1.1.0] - 2026-08-29

### Changed

- Exports smoke tests added.

## [1.0.0] - 2025-12-29

Initial release.
