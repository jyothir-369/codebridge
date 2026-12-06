# CodeBridge Design Decisions Log

## Phase 1 — Foundation and Protocol
- **Monorepo structure**: Used npm workspaces with `shared`, `relay`, and `extension` packages, sharing a strict base TypeScript configuration (`tsconfig.base.json`).
- **Zero runtime dependencies**: All protocol validation, frame encoding/decoding, and JSON-RPC handling are hand-written in TypeScript without external schema validation libraries or runtime packages.
- **Strict type checking**: Enabled `strict`, `noUncheckedIndexedAccess`, and `exactOptionalPropertyTypes` across all packages to guarantee robust type safety.

## Phase 2 — MCP Core and Local Relay
- **MCP Protocol Version**: Verified against official Model Context Protocol specification (`modelcontextprotocol.io`). Used protocol version `"2024-11-05"` with capability negotiation (`tools: { listChanged: false }`).
- **Transport**: Implemented streamable HTTP JSON-RPC endpoint at `POST /mcp` (never SSE, compatible with Cloudflare quick tunnels and HTTP clients), with GET `/mcp` returning 405 Method Not Allowed.
- **Pure Core & Adapters Architecture**: `relay/src/core/` contains pure routing and MCP logic using web-standard `Request`/`Response`, while `relay/src/adapters/node/` provides the Node HTTP server.
- **Stub Tools**: Implemented `echo` and a static sample `repo_map` in the stub relay ports for testing tool listing and calling before WebSocket channel integration in Phase 3.

## Phase 3 — The Channel: WebSocket, Session Router, Extension Skeleton
- **WebSocket from Scratch (RFC 6455)**: Implemented RFC 6455 WebSocket server in Node.js without external websocket libraries, parsing handshakes, opcode frames, masking, and length encodings.
- **Session Router & Chunk Reassembly**: Built session router handling call forwarding, timeouts with cancel frames, chunk reassembly out of order, and offline replies when the extension is disconnected.
- **Extension Client & Reconnect**: Implemented VS Code extension channel client with automatic exponential backoff reconnect and jitter, heartbeats (ping/pong), and tool registration.

## Phase 4 — Workspace Tools, Redaction and Paging
- **Path Containment & Security**: Rigorous path validation ensuring all requested files resolve strictly within the project root, rejecting `..` traversal and symlink escapes outside the root.
- **Sensitive File Protection**: Automatic refusal of sensitive files/patterns (`.env*`, `*.pem`, `*.key`, `*.p12`, `id_rsa*`, `secrets/**`).
- **Redaction Engine**: Regex-based redaction removing private keys, AWS access keys (`AKIA...`), common token prefixes (`sk-`, `ghp_`, `xox-`, `AIza`), and secret assignment values before text leaves the workspace.
- **Paging & Budget**: Base64url opaque cursors with 64 KB page chunks (`PAGE_BYTES`) and `TOOL_RESPONSE_MAX` (100 KB) budget enforcement with truncation notices.
- **Audit Logging**: Append-only audit trail written to `.codebridge/audit.jsonl` recording time, tool name, argument summary, bytes returned, and redaction counts.

## Phase 5 — Code Intelligence: Indexer and Repo Map
- **AST-Free Parsing**: Used robust custom tokenization to strip strings and comments before symbol extraction, avoiding false positives inside string literals or comments without requiring heavy AST compiler dependencies.
- **Repo Map Budget**: Designed repo map formatting to aggregate stats, directory tree, and module exports compactly within the 8 KB size budget.

## Phase 6 — Memory and Change Tracking
- **Append-Only Memory**: Stored persistent memory notes in an append-only JSONL format (`memory.jsonl`) with stale detection via SHA-256 file hash comparison against current repository index hashes.
- **Change Tracking**: Automatically captured session-end file snapshots and computed `changesSince()` added, edited, and deleted file diffs.

## Phase 7 — Security and Connecting Real AI Tools
- **Stateless OAuth & PKCE S256**: Implemented standard OAuth 2.0 authorization code grant with PKCE (S256), stateless signed client IDs and authorization codes (HMAC-SHA256 via `crypto.subtle`), and secure session management.
- **Device Key Hashing**: Replaced plain-text device keys with SHA-256 hashed device keys (`deviceKeyHash`) for secure WebSocket relay pairing.
- **Robust Guard & 401 Challenge**: Enforced Bearer token authentication on `/mcp` endpoints with `WWW-Authenticate` resource metadata discovery challenge, rate limiting (60 req/min), and audit logging.
