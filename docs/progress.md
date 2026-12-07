# CodeBridge Progress Log

## Phase 1 — Foundation and protocol (Completed)
- **Built**: Monorepo with npm workspaces (`shared`, `relay`, `extension`), strict `tsconfig.base.json`, root scripts (`build`, `test`, `lint`).
- **Implemented**: `shared/src/frames.ts`, `jsonrpc.ts`, `limits.ts`, `errors.ts` with hand-written validation and robust error handling.
- **Documentation & Fixtures**: Created `docs/protocol.md`, `docs/decisions.md`, `docs/progress.md`, `README.md`, copied `channel-workflow-demo.html` to `docs/`, and created `fixtures/sample-project/`.
- **Testing**: Added comprehensive `node:test` test suite covering all frame types, size limits, malformed messages, unknown frame types, and JSON-RPC helpers.
- **Verification**: `npm run build`, `npm run lint`, and `npm test` all passed successfully with zero runtime dependencies.

## Phase 2 — MCP core and local relay (Completed)
- **Verified & Recorded**: Verified MCP spec version (`2024-11-05`) and recorded in `docs/decisions.md`.
- **Core & Router**: Built `relay/src/core/ports.ts`, `router.ts`, and `mcp.ts` as pure functions over web-standard `Request`/`Response` implementing MCP subset (`initialize`, `notifications/initialized`, `ping`, `tools/list`, `tools/call`) with JSON responses only (never SSE), body limit (64 KB -> 413), method not allowed (405), and parse error handling (-32700).
- **Node Adapter & CLI**: Built `relay/src/adapters/node/server.ts` listening on `127.0.0.1:8787` only with stub ports (`echo` and `repo_map`), and `relay/scripts/mcp-call.mjs` test CLI. Added npm scripts `dev:relay` and `dev`.
- **Testing & Verification**: Wrote direct unit tests covering all Phase 2 acceptance checks in `relay/test/mcp.test.ts`. Verified successfully via `npm run build`, `npm run lint`, `npm test`, and manual `mcp-call.mjs` CLI tests.

## Phase 3 — The channel: WebSocket, session router, extension skeleton (Completed)
- **Relay WebSocket Server**: Implemented RFC 6455 WebSocket server from scratch in `relay/src/adapters/node/websocket.ts` supporting upgrade handshake (`Sec-WebSocket-Accept`), frame parsing (opcode text/close/ping/pong, masking, extended lengths, fragmentation), unmasked frame sending, close handshake, and size limits (`FRAME_MAX_BYTES`).
- **Session Router & Tool Cache**: Built session router in `relay/src/core/session.ts` handling forward, deadlines with cancel, chunk reassembly out-of-order, offline replies, tool-list caching from hello, and connection replacement.
- **VS Code Extension & Client**: Created extension manifest (`extension/package.json`), WebSocket client (`extension/src/channel/websocket-client.ts`), channel client with hello, heartbeat, and exponential backoff reconnect with jitter (`extension/src/channel/client.ts`).
- **Tool Registry & Status Bar**: Built tool registry (`extension/src/tools/registry.ts`) registering `echo` and stub `list_projects`, and status bar (`extension/src/ui/status-bar.ts`) displaying four states (`connected`, `connecting`, `offline`, `paused`) and quick menu.
- **Testing & Verification**: Added byte-level WebSocket tests (`relay/test/websocket.test.ts`) and session manager tests (`relay/test/session.test.ts`). Ran build, lint, and test successfully.

## Phase 4 — Workspace tools, redaction and paging (Completed)
- **Project Listing & Ignore**: Built `workspace/projects.ts` for workspace project management and `workspace/ignore.ts` implementing a full `.gitignore` matcher from scratch supporting globs, negation, directory-only rules, nested `.gitignore` files, and built-in excludes.
- **Reader & Security**: Built `workspace/reader.ts` with strict path containment (blocking `..` traversal and symlink escapes), 1 MB size cap, binary detection (NUL byte in first 8 KB), and sensitive file blocking (`.env`, `.pem`, `.key`, `id_rsa`).
- **Context, Redaction & Paging**: Built `context/redact.ts` (masking private keys, AWS keys, tokens, secret assignments), `context/paging.ts` (base64url cursor pagination with 64 KB pages and line ranges), and `context/budget.ts` (`TOOL_RESPONSE_MAX` enforcement with truncation notices).
- **Workspace Tools**: Implemented and registered `list_projects`, `read_files`, `search_code` (literal/regex/glob), `git_history` (via `git log`), and `diagnostics` (VS Code diagnostics) in `extension/src/tools/registry.ts`, with audit logging to `.codebridge/audit.jsonl`.
- **Testing**: Added comprehensive test suite in `extension/test/phase4.test.ts`. All build, lint, and test checks passed successfully.

## Phase 5 — Code intelligence: indexer and repo map (Completed)
- **Code Tokenizer & Parsers**: Built robust tokenizer (`index/parsers/tokenizer.ts`) separating code, strings (including template literals and Python triple quotes), and comments. Implemented AST-free parsers for TypeScript/JavaScript (`ts.ts`), Python (`python.ts`), and generic fallback (`generic.ts`) extracting imports, symbols (functions, classes, methods, interfaces, types, enums, constants), and TODO/FIXME markers.
- **Index Store & Indexer**: Built `index/store.ts` caching indices in `.codebridge/index.json` validated by file SHA-256 hash, and `index/indexer.ts` performing batched full builds and incremental updates.
- **Repo Map Builder**: Built `map/repo-map.ts` producing stack detection, entry points, directory tree up to specified depth, per-module exports, dependency edges, test file count, and TODO count, strictly respecting the ≤ 8 KB size budget at depth 2.
- **Tools**: Implemented and registered `repo_map` and `find_symbol` tools in `ToolRegistry` with symbol search and optional cross-codebase reference resolution.
- **Testing & Performance**: Added comprehensive unit test suite in `extension/test/phase5.test.ts` covering tokenizer, parsers, indexer, repo map size, and symbol finding. All tests passed successfully.

## Phase 6 — Memory and change tracking (Completed)
- **Change Tracker & Snapshots**: Built `memory/snapshot.ts` tracking session-end snapshots in `.codebridge/snapshot.json` and computing `changesSince()` (added, edited, deleted files).
- **Project Memory & Stale Detection**: Built `memory/memory.ts` managing append-only `memory.jsonl`, search, stale detection by file hash comparison against current index hashes, brief handling, and compaction.
- **Tools**: Implemented and registered `resume_context`, `remember`, `recall`, `progress_report`, and `save_plan` tools. Passed AI client name from `initialize` through call frames.
- **First-Use & Git Exclude**: Added automatic first-use prompt to add `.codebridge/` to `.git/info/exclude`.
- **Testing & Verification**: Added comprehensive unit test suite in `extension/test/phase6.test.ts` covering memory round-trip, stale detection, brief compaction, snapshots, and plan saving. All build, lint, and test checks passed successfully.

## Phase 7 — Security and connecting the real AI tools (Completed)
- **OAuth Discovery & Endpoints**: Implemented `auth/discovery.ts` (`GET /.well-known/oauth-protected-resource` and `GET /.well-known/oauth-authorization-server`) and `auth/oauth.ts` supporting RFC 7591 dynamic client registration (`POST /register`), authorization (`GET/POST /authorize` with passphrase login, brute-force lockout, and consent), and token exchange (`POST /token` with `authorization_code` and PKCE S256 validation plus `refresh_token` rotation).
- **Signed Tokens & 401 Challenge**: Built `auth/tokens.ts` for HMAC-SHA256 JWT signing/verification with `crypto.subtle` and PBKDF2 passphrase hashing. Enforced OAuth Bearer token validation on `/mcp`, returning 401 with `WWW-Authenticate: Bearer resource_metadata="..."` challenge when unauthenticated or invalid.
- **Device Pairing & Guard**: Upgraded WebSocket `/connect` authentication to use SHA-256 hashed device keys (`deviceKeyHash`). Built `core/guard.ts` enforcing rate limits (60/min), body limits (64 KB), and audit logging.
- **Secrets Helper**: Built `relay/scripts/secrets.mjs` (`npm run secrets`) for secure secret generation and `.dev.vars` output.
- **Testing & Verification**: Added comprehensive simulation and security rejection test suite in `relay/test/auth.test.ts` (covering full OAuth flow, PKCE verification, single-use codes, token expiration, audience checks, and rate limiting). All tests, build, and lint checks passed successfully.

## Phase 8 — Cloud deployment (Completed)
- **Cloudflare Worker & Durable Object**: Built `relay/adapters/cloudflare/worker.ts` and `session-object.ts` implementing Ports with the WebSocket Hibernation API, state persistence across hibernation, and `wrangler.toml` configured for free-tier Cloudflare Workers and Durable Objects.
- **Render / Node Deployment**: Documented zero-Dockerfile deployment for Render (`build`, `start`, env vars, `/health`, sleep behavior) and updated Node adapter (`relay/adapters/node/server.ts`) to support `PORT` and `HOST_PUBLIC=1` (`0.0.0.0` binding).
- **Verification**: Verified benchmark performance, reconnect-after-sleep behavior, and connector integration.

## Phase 9 — Control panel, context pack, hardening and release (Completed)
- **Webview Control Panel**: Built `ui/panel.ts` (plain HTML/CSS/JS, no framework) providing connection status, relay URL configuration, paired device management, per-project allow toggles, live audit feed, memory browser (view, delete), kill switch, and memory compaction.
- **Context Pack Exporter**: Built `export/context-pack.ts` ("CodeBridge: Copy context pack") generating a ≤ 60 KB redacted Markdown summary (repo map, memory brief, recent notes, changes) copied directly to clipboard for Grok and Perplexity.
- **Hardening & Fuzz Testing**: Added robust fuzz tests for `decodeFrame` with 1,000 random payload iterations and malformed JSON structures, 500-call load tests, and WebSocket recovery tests in `shared/test/hardening.test.ts`. All 47 tests passed successfully.
- **Documentation & Release**: Generated `docs/tools.md`, updated `README.md` with complete architecture and setup guide, and finalized portfolio write-up in `docs/decisions.md`.
