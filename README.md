# @mcp-z/mcp-drive

MCP server for Google Drive integration with file operations, folder navigation, search capabilities, and sharing management

Requires Node.js >=20. The examples use `npx`, included with npm, to run this server and [@mcp-z/cli](https://github.com/mcp-z/cli).

## Common uses

- Search files and folders
- Browse folder contents and paths
- Move, create, and trash Drive items
- Upload files from a local path or URL

## Transports

MCP supports stdio and HTTP.

Both the 2025 and 2026-07-28 protocol revisions are served, over either transport, from the same
server. Your client negotiates whichever it speaks. A 2025 client keeps working with no change,
and support for it is not being dropped. The 2026-07-28 revision is stateless, so a client speaking
it sends no `initialize` handshake and carries no session id.

**Stdio**
```json
{
  "mcpServers": {
    "drive": {
      "command": "npx",
      "args": ["-y", "@mcp-z/mcp-drive"]
    }
  }
}
```

**HTTP**
```json
{
  "mcpServers": {
    "drive": {
      "type": "http",
      "url": "http://localhost:9001/mcp",
      "start": {
        "command": "npx",
        "args": ["-y", "@mcp-z/mcp-drive", "--port=9001"]
      }
    }
  }
}
```

`start` is an extension used by `npx @mcp-z/cli up` to launch HTTP servers for you.

## Create a Google Cloud app

1. Go to [Google Cloud Console](https://console.cloud.google.com/).
2. Create or select a project.
3. Enable the Google Drive API.
4. Create OAuth 2.0 credentials (Desktop app).
5. Copy the Client ID and Client Secret.
6. Select your MCP transport (stdio for local and http for remote) and platform
- For stdio, choose "APIs & Services", + Create client, "Desktop app" type
- For http, choose "APIs & Services", + Create client, "Web application" type, add your URL (default is http://localhost:3000/oauth/callback based on the --port or PORT)
- For local hosting, add "http://127.0.0.1" for [Ephemeral redirect URL](https://en.wikipedia.org/wiki/Ephemeral_port)
7. Enable OAuth2 [scopes](https://console.cloud.google.com/auth/scopes): openid https://www.googleapis.com/auth/userinfo.profile https://www.googleapis.com/auth/userinfo.email https://www.googleapis.com/auth/drive
8. Add [test emails](https://console.cloud.google.com/auth/audience)

## OAuth modes

Configure via environment variables or the `env` block in `.mcp.json`. The configuration reference below lists every option.

### Configuration file

Keep the client secret out of your shell and out of `.mcp.json` by putting it in a private file the server reads at startup, `~/.config/mcp-z/mcp-drive/.env`:

```bash
mkdir -p ~/.config/mcp-z/mcp-drive && chmod 700 ~/.config/mcp-z/mcp-drive
printf 'GOOGLE_CLIENT_ID=your-client-id\nGOOGLE_CLIENT_SECRET=your-client-secret\n' > ~/.config/mcp-z/mcp-drive/.env
chmod 600 ~/.config/mcp-z/mcp-drive/.env
```

The server uses the first of `.mcp-z/mcp-drive/.env` beside the nearest `.mcp.json` (else `~/.mcp-z/mcp-drive/.env`) and `~/.config/mcp-z/mcp-drive/.env` that exists. Anything set in the environment or in the `.mcp.json` `env` block overrides the file. On macOS and Linux the server refuses a file that other users can read.

### Loopback OAuth (default)

Environment variables:

```bash
GOOGLE_CLIENT_ID=your-client-id
GOOGLE_CLIENT_SECRET=your-client-secret
```

Example (stdio) - Create .mcp.json:
```json
{
  "mcpServers": {
    "drive": {
      "command": "npx",
      "args": ["-y", "@mcp-z/mcp-drive"],
      "env": {
        "GOOGLE_CLIENT_ID": "your-client-id"
      }
    }
  }
}
```

Example (http) - Create .mcp.json:
```json
{
  "mcpServers": {
    "drive": {
      "type": "http",
      "url": "http://localhost:3000/mcp",
      "start": {
        "command": "npx",
        "args": ["-y", "@mcp-z/mcp-drive", "--port=3000"],
        "env": {
          "GOOGLE_CLIENT_ID": "your-client-id"
        }
      }
    }
  }
}
```

Local (default): omit REDIRECT_URI → ephemeral loopback, no sign-in is asked for on localhost. Cloud: use `--auth=dcr` (see [DCR](#dcr-self-hosted)). Over HTTP without `--auth=dcr`, the server refuses to start when `--base-url` or `REDIRECT_URI` names a host that is not loopback (localhost, 127.0.0.0/8, ::1).

A server without sign-in gives every caller that can reach it the saved Google account. A proxy or tunnel in front of such a server makes its callers the saved account too, so put `--auth=dcr` on any server a proxy or tunnel can reach.

Note: the `start` block is a helper in `npx @mcp-z/cli up` for starting an HTTP server from your `.mcp.json`. See [@mcp-z/cli](https://github.com/mcp-z/cli) for details.

### Service account

Environment variables:

```bash
AUTH_MODE=service-account
GOOGLE_SERVICE_ACCOUNT_KEY_FILE=/path/to/service-account.json
```

Example:
```json
{
  "mcpServers": {
    "drive": {
      "command": "npx",
      "args": ["-y", "@mcp-z/mcp-drive", "--auth=service-account"],
      "env": {
        "GOOGLE_SERVICE_ACCOUNT_KEY_FILE": "/path/to/service-account.json"
      }
    }
  }
}
```

### DCR (self-hosted)

HTTP only. Requires a public base URL.

```json
{
  "mcpServers": {
    "drive-dcr": {
      "command": "npx",
      "args": [
        "-y",
        "@mcp-z/mcp-drive",
        "--auth=dcr",
        "--port=3456",
        "--base-url=https://oauth.example.com"
      ],
      "env": {
        "GOOGLE_CLIENT_ID": "your-client-id",
        "GOOGLE_CLIENT_SECRET": "your-client-secret"
      }
    }
  }
}
```

Running a server with `--auth=dcr` on the internet is not advised yet: a coming release strengthens its sign-in.

`--auth=dcr` turns on sign-in and accepts Client ID Metadata Documents, which MCP 2026-07-28 recommends, as well as DCR, which it deprecates.

In `--auth=dcr` mode, every request to `/mcp` needs a bearer token issued by the server's own `/oauth/register` and `/oauth/authorize` flow; a request without a valid one gets 401 with a `WWW-Authenticate` challenge that points clients to it.

In `--auth=dcr` mode, `/oauth/register` accepts anonymous registrations with no limit, and stored registrations do not expire. If you expose the server to the internet, limit that endpoint in your reverse proxy.

## How to use

```bash
# Start the configured server and list its tools
npx -y @mcp-z/cli inspect --servers drive --tools

# Call a tool after authorizing Google Drive
npx -y @mcp-z/cli call-tool drive files-search '{"query":"name contains \\\"report\\\""}'
```

## Tools

1. file-move
2. file-move-to-trash
3. file-upload (see [What file-upload accepts](#what-file-upload-accepts))
4. files-search
5. folder-contents
6. folder-create
7. folder-path
8. folder-search

### What file-upload accepts

| Server runs over | `file://` path | `http(s)://` link |
| --- | --- | --- |
| stdio | opens (percent-encoded characters such as `%20` are decoded) | any host |
| HTTP | refused | public addresses only (at most 5 redirects) |

Over HTTP a caller is not the machine's owner, so the server never reads its own files or reaches its private network: `file://` is refused without touching the disk, and a link that names, resolves to, or redirects to a private, loopback, link-local or metadata address is refused. To upload a local file, run the server over stdio or give an http(s) link to a public address.

## Resources

1. file

## Prompts

1. organize-files
2. query-syntax

## Configuration reference

See [`server.json`](https://github.com/mcp-z/mcp-drive/blob/master/server.json) for all supported environment variables, CLI arguments, and defaults.

## Storage backends

OAuth tokens (`TOKEN_STORE_URI`) and DCR registrations (`DCR_STORE_URI`) are stored through [keyv-registry](https://www.npmjs.com/package/keyv-registry), which picks an adapter from the URI protocol.

The default is a JSON file under `~/.mcp-z/` (`file+shared://`), written under a lock so several mcp-z servers and the cli can share `.mcp-z/tokens.json` without undoing each other's sign-ins; upgrade them together, because an older one still rewrites the whole file. `file://` (keyv-file) and `memory://` also work with no extra setup.

Any other backend needs its adapter installed alongside this server. Adapters are resolved with `require()`, so a globally installed server finds a globally installed adapter:

```bash
npm install -g @mcp-z/mcp-drive @keyv/redis

TOKEN_STORE_URI=redis://localhost:6379 mcp-drive
```

A protocol whose adapter is missing fails at startup naming the package to install. This release uses keyv 6, so adapters you install should be keyv 6 releases (`@keyv/redis` 6). Sign-ins saved by earlier versions are moved to the new format on first start.

## Documentation

[API Docs](https://mcp-z.github.io/mcp-drive)
