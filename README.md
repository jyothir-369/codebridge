# CodeBridge

**CodeBridge** is a self-built, zero-dependency bridging channel that connects web-based AI tools (Claude, ChatGPT, Grok, Perplexity) directly to your local VS Code workspace through official MCP custom connectors and secure WebSockets. It enables AI assistants to read your code, search symbols, understand project architecture, and persist long-term memory across sessions — all while running entirely on free-tier infrastructure and keeping your code and secrets strictly on your local machine.

---

## Architecture

```
+------------------+         HTTPS / MCP          +---------------------------+       WebSocket        +-------------------------+
|  Web AI Tools    | <------------------------> |  Cloudflare Worker Relay  | <--------------------> |  VS Code Extension      |
| (Claude/ChatGPT) |   (OAuth 2.0 & Bearer Auth)|  (Durable Object / 8787)  |   (Hashed Device Key)  |  (Workspace / Tools)    |
+------------------+                            +---------------------------+                        +-------------------------+
```

**How data flows:**

1. A web AI tool (e.g. Claude) sends an MCP `tools/call` request over HTTPS to the relay's `/mcp` endpoint, authenticated with an OAuth 2.0 Bearer token.
2. The relay (a Cloudflare Worker backed by a Durable Object, or a local Node.js server) forwards the call as a `call` frame over the WebSocket to your laptop.
3. The VS Code extension executes the tool against your local workspace (reading files, searching code, querying git, etc.) and sends back a `result` frame.
4. The relay returns the result to the AI tool as an MCP response.

Your code never leaves your machine — only the tool results (with secrets automatically redacted) travel back through the relay.

---

## Features

- **Model Context Protocol (MCP)**: Implements the official MCP tools: `echo`, `list_projects`, `read_files`, `search_code`, `git_history`, `diagnostics`, `repo_map`, `find_symbol`, `resume_context`, `remember`, `recall`, `progress_report`, `save_plan`.
- **Secure WebSocket Channel**: Built-in RFC 6455 WebSocket server and client with automatic exponential backoff reconnect, ping/pong heartbeats, and offline reply handling.
- **Enterprise-Grade Security**: Path traversal protection, symlink escape prevention, `.env` file refusal, real-time regex redaction of AWS keys, tokens, and private keys, and append-only audit logging (`.codebridge/audit.jsonl`).
- **Persistent Memory & Change Tracking**: Append-only JSONL memory store with stale detection (file hash checking), automatic session-end snapshots, and diff tracking.
- **Control Panel & Context Exporter**: Native VS Code Webview control panel and one-click "Copy Context Pack" for pasting into Grok or Perplexity.
- **Zero Runtime Dependencies**: Written in strict TypeScript using standard Node.js APIs with zero external runtime package dependencies.

---

## Prerequisites

| Requirement | Version | Notes |
|---|---|---|
| **Node.js** | 18 or newer | `node --version` to check |
| **npm** | 9 or newer | Comes with Node.js |
| **VS Code** | 1.85 or newer | [Download](https://code.visualstudio.com/download) |
| **Git** | Any recent version | For cloning the repo |
| **Cloudflare account** | Free plan | Only for Cloudflare relay mode; local mode needs no account |
| **cloudflared** | Optional | Only for local mode + web AI tools; [download](https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/downloads/) |

**Verify your setup:**

```powershell
node --version    # Should print v18.x or higher
npm --version     # Should print 9.x or higher
code --version    # Should print 1.85.x or higher
git --version
```

If `code --version` fails, install the `code` shell command: in VS Code, open the Command Palette (`Ctrl+Shift+P`) and run **"Shell Command: Install 'code' command in PATH"**.

---

## Quick Start (recommended)

The fastest path — one command does everything:

```powershell
git clone https://github.com/jyothir-369/codebridge.git
cd codebridge
npm install
npm run setup
```

`npm run setup` is interactive. It asks where the relay should run:

- **Option 1 — This computer** (no account needed): The relay runs locally at `http://127.0.0.1:8787`. Start it with `npm start`. Local MCP clients connect to `http://127.0.0.1:8787/mcp`. For web AI tools (Claude, ChatGPT), you also need `cloudflared` for a tunnel — `npm start` opens one automatically if installed.
- **Option 2 — Cloudflare** (recommended, always on): Signs you in to Cloudflare, deploys the Worker, stores the secrets, and prints the connector address (`https://<your-worker>.workers.dev/mcp`) and a one-time owner passphrase.

After setup completes:

1. Add the connector address in Claude or ChatGPT (see [Connect an AI Tool](#connect-an-ai-tool)).
2. Approve the connection with the owner passphrase when prompted.
3. Ask a question about your code.

**Day-to-day commands:**

```powershell
npm run doctor    # Check every link and show what to fix
npm start         # Start the local relay (local mode only)
npm run setup     # Re-run to upgrade in place (keeps existing secrets)
npm run setup -- --rotate  # Replace the secrets (revokes old connections)
```

---

## Manual Setup (advanced)

If you prefer to run each step yourself:

### 1. Clone and install

```powershell
git clone https://github.com/jyothir-369/codebridge.git
cd codebridge
npm install
```

### 2. Build the monorepo

```powershell
npm run build
```

This compiles all three workspaces: `shared`, `relay`, and `extension`.

### 3. Run the tests

```powershell
npm test
```

Expected output ends with `pass 58, fail 0` (or more as tests are added).

### 4. Lint (type-check without emitting)

```powershell
npm run lint
```

### 5. Start the local relay

```powershell
npm run dev:relay
```

The relay listens on `http://127.0.0.1:8787`. Endpoints:

| Endpoint | Purpose |
|---|---|
| `GET /health` | Returns `{"status":"ok","online":true/false}` |
| `POST /mcp` | MCP JSON-RPC endpoint (requires Bearer token) |
| `GET /.well-known/oauth-protected-resource` | OAuth resource metadata |
| `GET /.well-known/oauth-authorization-server` | OAuth server metadata |
| `WS /connect` | WebSocket endpoint for the VS Code extension |

### 6. Package the VS Code extension

```powershell
cd extension
node esbuild.mjs       # Bundle extension + shared into dist/extension.js
npx @vscode/vsce package --no-dependencies --skip-license --allow-missing-repository --out ../codebridge.vsix
cd ..
```

Or use the shortcut from the repo root:

```powershell
npm run package -w extension
```

### 7. Install the extension in VS Code

```powershell
code --install-extension codebridge.vsix --force
```

Alternatively, in VS Code: Extensions panel → **...** menu → **Install from VSIX...** → pick `codebridge.vsix`.

### 8. Open your project in VS Code

Open any project folder. CodeBridge detects the workspace automatically. When it finds a `.git` directory, it offers to add `.codebridge/` to `.git/info/exclude` so memory files stay out of version control.

### 9. Configure the relay connection

Open VS Code Settings (`Ctrl+,`) and search for `codebridge`:

| Setting | Default | Description |
|---|---|---|
| `codebridge.relayUrl` | `ws://127.0.0.1:8787/connect` | WebSocket URL of the relay |
| `codebridge.deviceKey` | _(empty)_ | Device secret key (stored in VS Code SecretStorage) |
| `codebridge.projects` | `[]` | Enabled project names or workspace folders |

Or use the Command Palette: **CodeBridge: Set Device Key** to store the key securely.

For Cloudflare mode, set `codebridge.relayUrl` to `wss://<your-worker>.workers.dev/connect`.

### 10. Verify the status bar

The status bar (bottom right) shows the connection state:

- **Connected** — the extension is paired and online
- **Connecting** — attempting to reach the relay
- **Offline** — relay unreachable or not started
- **Paused** — kill switch activated

Click the status bar item to open the Quick Menu, or run **CodeBridge: Open Control Panel** from the Command Palette.

### 11. Connect web AI tools (optional, for cloud relay)

For local mode with web AI tools, open a Cloudflare tunnel:

```powershell
cloudflared tunnel --url http://localhost:8787
```

The tunnel prints a public URL like `https://random-words.trycloudflare.com`. Use `https://random-words.trycloudflare.com/mcp` as the connector address (it changes each time you restart the tunnel).

For Cloudflare mode, the connector address is printed by `npm run setup` and remains constant.

See [Connect an AI Tool](#connect-an-ai-tool) for step-by-step instructions.

---

## Connect an AI Tool

### Claude (claude.ai)

1. Go to **Settings → Connectors → Add custom connector**.
2. Enter the connector URL: `https://<your-worker>.workers.dev/mcp` (Cloudflare mode) or your tunnel URL + `/mcp` (local mode).
3. Sign in with your **owner passphrase** on the CodeBridge login page.
4. Approve the connection.
5. In a new chat, enable the connector and try:
   - "Use CodeBridge: list my projects."
   - "Give me the architecture of codebridge using repo_map."
   - "What changed since my last session? Use resume_context."

### ChatGPT (paid plan required)

1. **Settings → Security → Developer mode** → enable.
2. Add a custom MCP app with the connector URL.
3. Authenticate with OAuth (owner passphrase).
4. ChatGPT shows an "Elevated risk" badge — this is expected for custom connectors.

> On the Free plan, use the [Context Pack](#context-pack-for-grok--perplexity) instead.

### Gemini, Grok, Perplexity

These tools do not support custom MCP connectors in their consumer web apps. Use the **Context Pack** instead:

1. Open the CodeBridge Control Panel in VS Code.
2. Click **Copy Context Pack** (or run **CodeBridge: Copy Context Pack** from the Command Palette).
3. Paste the context pack into your AI chat.

The context pack includes the repo map, recent changes, and saved memory within a 60 KB budget.

### Context Pack for Grok & Perplexity

The Control Panel's "Copy Context Pack" (or **CodeBridge: Copy Context Pack** command) creates a Markdown file with the repo map, recent changes, and saved memory, which you paste into Grok or Perplexity. This follows every tool's terms because you are the one sharing it.

---

## OAuth 2.0

CodeBridge implements a minimal OAuth 2.0 authorization server with PKCE (S256):

| Endpoint | Method | Purpose |
|---|---|---|
| `/.well-known/oauth-protected-resource` | GET | Resource metadata (RFC 9728) |
| `/.well-known/oauth-authorization-server` | GET | Authorization server metadata (RFC 8414) |
| `/register` | POST | Dynamic client registration (RFC 7591) |
| `/authorize` | GET | Authorization endpoint (owner passphrase + consent) |
| `/token` | POST | Token endpoint (authorization code → Bearer token) |
| `/mcp` | POST | MCP endpoint (requires Bearer token) |

**Flow:**

1. The AI tool discovers the OAuth endpoints via the `/.well-known` documents.
2. It registers a client via `/register` (redirect URI must be HTTPS and match `ALLOWED_REDIRECT_HOSTS`).
3. The user signs in with the owner passphrase at `/authorize` and approves.
4. The tool exchanges the authorization code for a Bearer token at `/token`.
5. All `/mcp` requests include `Authorization: Bearer <token>`.

Tokens are stateless HMAC-SHA256 JWTs signed with `TOKEN_SECRET`. The audience claim must match the `/mcp` URL.

**Rate limiting**: 60 requests/minute per client/IP on `/mcp`.

**Security notes:**

- Missing `OWNER_PASS_HASH` → login returns `503 Not configured` (fails closed).
- Missing `TOKEN_SECRET` → `/mcp`, `/authorize`, `/token`, `/register` return `503`.
- Redirect URIs must use HTTPS and match `ALLOWED_REDIRECT_HOSTS` (`localhost` allowed only in `DEV_MODE=1`).
- Login lockout: 5 failed attempts within 15 minutes (tracked per IP via `CF-Connecting-IP` on Cloudflare).

---

## MCP Client Connection

### MCP Inspector (for testing)

The [MCP Inspector](https://github.com/modelcontextprotocol/inspector) is the easiest way to test the relay:

```powershell
npx @modelcontextprotocol/inspector
```

1. Transport: **Streamable HTTP**
2. URL: `http://127.0.0.1:8787/mcp` (local) or your Cloudflare URL
3. Click **Connect** → OAuth login with owner passphrase → Approve
4. Call `list_projects`, `repo_map`, `read_files`, `remember`, `recall`

### Programmatic connection

Any MCP-compatible client can connect to the `/mcp` endpoint. The server speaks JSON-RPC 2.0 with the MCP protocol version `2024-11-05`.

---

## Extension Setup

### Commands

| Command | Title | Purpose |
|---|---|---|
| `codebridge.connect` | CodeBridge: Connect to Relay | Start/reconnect the WebSocket |
| `codebridge.disconnect` | CodeBridge: Disconnect | Disconnect from the relay |
| `codebridge.killSwitch` | CodeBridge: Kill Switch (Pause) | Pause all connections immediately |
| `codebridge.showMenu` | CodeBridge: Show Menu | Show the Quick Menu |
| `codebridge.openPanel` | CodeBridge: Open Control Panel | Open the Webview control panel |
| `codebridge.copyContextPack` | CodeBridge: Copy Context Pack (for Grok/Perplexity) | Copy context pack to clipboard |
| `codebridge.setDeviceKey` | CodeBridge: Set Device Key | Store the device key in SecretStorage |

### Settings

| Setting | Type | Default | Description |
|---|---|---|---|
| `codebridge.relayUrl` | string | `ws://127.0.0.1:8787/connect` | WebSocket URL of the relay |
| `codebridge.deviceKey` | string | _(empty)_ | Device secret key (prefer SecretStorage via command) |
| `codebridge.projects` | array | `[]` | Enabled project names or workspace folders |

Or use the Command Palette: **CodeBridge: Set Device Key** to store the key securely.

For Cloudflare mode, set `codebridge.relayUrl` to `wss://<your-worker>.workers.dev/connect`.

### Pairing

When you run `npm run setup`, it writes a pairing file to `~/.codebridge/pairing.json` and opens VS Code with a `vscode://codebridge.codebridge/pair` URI. VS Code shows a modal asking you to approve the pairing. Approve it, and the extension stores the relay URL and device key automatically.

If the pairing prompt does not appear, run `npm run setup` again.

---

## Cloudflare Deployment

Cloudflare mode gives you an always-on relay on the free plan. The relay is a Worker backed by a Durable Object.

### Prerequisites

- A free [Cloudflare](https://dash.cloudflare.com) account.
- Your `workers.dev` subdomain configured (Workers & Pages → your subdomain).

### First-time deployment

The easiest path is `npm run setup` and choose **Cloudflare**. It handles everything. If you prefer manual control:

```powershell
# 1. Sign in
npx wrangler login

# 2. Verify sign-in
npx wrangler whoami

# 3. Generate secrets (writes .dev.vars, prints device key once)
npm run secrets

# 4. Upload secrets to Cloudflare (each prompts for the value from .dev.vars)
npx wrangler secret put TOKEN_SECRET
npx wrangler secret put OWNER_PASS_HASH
npx wrangler secret put DEVICE_KEY_HASH

# 5. Deploy
npx wrangler deploy
```

Wrangler prints the live URL (`https://codebridge.<subdomain>.workers.dev`). Use `https://codebridge.<subdomain>.workers.dev/mcp` as the connector address.

### Verify the deployment

```powershell
# Health check
curl https://codebridge.<subdomain>.workers.dev/health

# OAuth discovery documents
curl https://codebridge.<subdomain>.workers.dev/.well-known/oauth-protected-resource
curl https://codebridge.<subdomain>.workers.dev/.well-known/oauth-authorization-server

# Full protocol check (health, discovery, 401 challenge)
node relay/scripts/check-relay.mjs https://codebridge.<subdomain>.workers.dev
```

### Configuration reference

`wrangler.toml`:

| Key | Value | Purpose |
|---|---|---|
| `name` | `codebridge` | Worker name |
| `main` | `relay/src/adapters/cloudflare/worker.ts` | Entry point |
| `compatibility_date` | `2026-11-01` | Node.js compat |
| `compatibility_flags` | `["nodejs_compat"]` | Enable Node APIs |
| `workers_dev` | `true` | Deploy to workers.dev |
| `ALLOWED_REDIRECT_HOSTS` | `claude.ai,chatgpt.com` | OAuth redirect allowlist |
| `SESSION_OBJECT` | `SessionObject` | Durable Object binding |
| `new_sqlite_classes` | `["SessionObject"]` | SQLite-backed DO |

**Secrets (set via `wrangler secret put`):**

| Secret | Generated by | Purpose |
|---|---|---|
| `TOKEN_SECRET` | `npm run secrets` or `npm run setup` | HMAC signing key for OAuth tokens |
| `OWNER_PASS_HASH` | `npm run secrets` or `npm run setup` | PBKDF2 hash of the owner passphrase |
| `DEVICE_KEY_HASH` | `npm run secrets` or `npm run setup` | SHA-256 hash of the device key |

### Local development with Wrangler

`wrangler dev` runs the real Workers runtime (workerd) locally with `.dev.vars`. This catches Node.js compatibility issues before deploying:

```powershell
npx wrangler dev
```

Then point the extension at `ws://127.0.0.1:8787/connect` and test with MCP Inspector or `node relay/scripts/check-relay.mjs http://127.0.0.1:8787`.

### Updating secrets

```powershell
npm run setup -- --rotate    # Generates new secrets, redeploys
```

This revokes all existing OAuth tokens and device keys. Reconnect your AI tools afterwards.

### Logs and rollback

```powershell
npx wrangler tail            # Live request logs
npx wrangler rollback        # Revert to the previous deployment
```

---

## Health Checks

### npm run doctor

The `doctor` command checks every link and reports what to fix:

```powershell
npm run doctor
```

It verifies:

- Node.js version (≥18)
- Setup has been run
- VS Code-family editor found on PATH
- CodeBridge extension installed
- Relay reachable at the configured URL
- Relay online (a VS Code window connected)
- `/health`, OAuth discovery documents, and `/mcp` 401 challenge

### node relay/scripts/check-relay.mjs

A standalone protocol check script:

```powershell
node relay/scripts/check-relay.mjs http://127.0.0.1:8787
# or against the live Cloudflare URL:
node relay/scripts/check-relay.mjs https://codebridge.<subdomain>.workers.dev
```

It prints `PASS`/`FAIL` for each check:

- `/health` returns 200 with `{status: "ok"}`
- `/.well-known/oauth-protected-resource` returns 200 with resource + authorization_servers
- `/.well-known/oauth-authorization-server` returns 200 with issuer + endpoints
- `/mcp` without token returns 401 with `WWW-Authenticate: Bearer`

---

## Troubleshooting

| Symptom | Likely cause | Fix |
|---|---|---|
| `code --version` not found | `code` shell command not installed | VS Code → Command Palette → **"Shell Command: Install 'code' command in PATH"** |
| `npm run build` fails | Missing dependencies | Run `npm install` then `npm run build` again |
| Relay not reachable | Local relay not started | Run `npm start` or `npm run dev:relay` |
| Relay online but extension offline | VS Code not connected | Open VS Code and look for "CodeBridge: Connected" in status bar; run **CodeBridge: Connect** if needed |
| Extension says "offline" after setup | Not paired yet | Re-run `npm run setup` or run **CodeBridge: Set Device Key** in VS Code |
| OAuth login rejected | Missing or wrong `OWNER_PASS_HASH` | Regenerate secrets: `npm run setup -- --rotate` |
| `/mcp` returns 401 | Missing Bearer token | Authenticate via OAuth first; tokens expire — reconnect |
| Tunnel URL changes each restart | `cloudflared` quick tunnel behavior | Add the new URL as a new connector; use Cloudflare mode for a stable URL |
| Secrets not persisted | `.dev.vars` is git-ignored | That's expected — secrets live in `~/.codebridge/config.json` and Cloudflare secrets |
| Extensions panel not showing CodeBridge | Packaging incomplete | Run `npm run package -w extension` then `code --install-extension codebridge.vsix --force` |

**Get verbose diagnostics:** open the Output panel in VS Code (`Ctrl+Shift+U`) and select **CodeBridge** from the dropdown. For relay logs, run the relay with `npx tsx relay/src/adapters/node/server.ts` and watch console output, or use `npx wrangler tail` on Cloudflare.

---

## Security Model

- **Local containment**: All file reads and searches are checked against strict path containment rules. Files outside the project root are inaccessible.
- **Sensitive file refusal**: `.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, and `secrets/**` are refused outright.
- **Automatic redaction**: Private keys, AWS access keys (`AKIA...`), common token prefixes (`sk-`, `ghp_`, `xox-`, `AIza...`), and secret assignment values are masked before any response leaves your machine.
- **Device key hashing**: The device key is hashed (`SHA-256`) on the relay; the plain key never leaves your machine (sent only in an `AuthFrame` over the WebSocket, never in the URL).
- **OAuth**: Stateless HMAC-SHA256 JWTs signed with `TOKEN_SECRET`; redirect URIs restricted to `ALLOWED_REDIRECT_HOSTS` (`claude.ai`, `chatgpt.com`); HTTPS only in production.
- **Login lockout**: 5 failed passphrase attempts within 15 minutes locks out the IP.
- **Rate limiting**: 60 `/mcp` requests/minute per client/IP.
- **Audit logging**: Every tool invocation is recorded to `.codebridge/audit.jsonl` with tool name, argument summary, bytes returned, and redaction counts.
- **Kill switch**: Instantly pauses the relay and disconnects all web AI connections via **CodeBridge: Kill Switch** or the status bar.
- **Zero runtime dependencies**: No third-party packages run at runtime; only Node.js built-ins.

---

## MCP Tool Reference

| Tool | Read-only | Parameters |
|---|---|---|
| `echo` | Yes | `text` (string, required) |
| `list_projects` | Yes | None |
| `read_files` | Yes | `project` (optional), `path` (optional), `paths` (optional array), `cursor` (optional), `startLine` (optional), `endLine` (optional) |
| `search_code` | Yes | `query` (string, required), `regex` (optional), `glob` (optional), `project` (optional) |
| `git_history` | Yes | `path` (optional), `since` (optional), `limit` (optional, default 20), `project` (optional) |
| `diagnostics` | Yes | `path` (optional), `project` (optional) |
| `repo_map` | Yes | `depth` (optional, default 2), `path` (optional), `project` (optional) |
| `find_symbol` | Yes | `name` (string, required), `kind` (optional), `references` (optional), `project` (optional) |
| `resume_context` | Yes | `project` (optional) |
| `remember` | No | `topic` (string, required, max 80 chars), `note` (string, required, max 4000 chars), `files` (optional array), `kind` (optional: `note\|decision\|question\|brief`), `project` (optional) |
| `recall` | Yes | `query` (optional), `topic` (optional), `project` (optional) |
| `progress_report` | Yes | `project` (optional) |
| `save_plan` | No | `title` (string, required), `markdown` (string, required), `project` (optional) |

> `resume_context` should be called first in a new conversation to load prior memory notes, brief, changed files since last session, and open questions. `remember` stores findings before finishing.

---

## Repository Layout

```
codebridge/
├── package.json            # Monorepo scripts (build, test, lint, setup, start, doctor)
├── package-lock.json
├── tsconfig.base.json
├── wrangler.toml           # Cloudflare Worker configuration
├── .dev.vars               # Local secrets (git-ignored)
├── .gitignore
├── scripts/
│   └── codebridge.mjs      # setup | start | doctor one-command tooling
├── shared/                 # Shared protocol (frames, JSON-RPC, ports, errors)
├── relay/                  # MCP relay (Node.js local server + Cloudflare Worker)
│   ├── src/core/           # router, MCP handler, guard, ports
│   ├── src/auth/           # OAuth, discovery, tokens
│   ├── src/adapters/node/  # Node HTTP/WebSocket server
│   ├── src/adapters/cloudflare/  # Cloudflare Worker + Durable Object
│   └── scripts/            # check-relay.mjs, secrets.mjs
├── extension/              # VS Code extension
│   ├── src/extension.ts    # Extension activation
│   ├── src/channel/        # WebSocket client + CodeBridgeClient
│   ├── src/tools/          # Tool registry (13 MCP tools)
│   ├── src/ui/             # Control panel, status bar
│   ├── src/memory/         # Memory store, snapshots
│   ├── src/workspace/      # File reader, search, git, diagnostics
│   ├── src/export/         # Context pack
│   ├── esbuild.mjs         # Bundler for extension + shared
│   └── package.json
├── .codebridge/            # Local runtime data (pairing, audit, snapshots)
├── docs/                   # Architecture, decisions, protocol, tools
└── README.md
```

---

## License

MIT — see [LICENSE](LICENSE).

---

*Generated documentation verified against the actual implementation (source code, package files, scripts, `wrangler.toml`) on 2026-12-06. `npm run build`, `npm run lint`, and `npm test` (58 tests) all pass.*
