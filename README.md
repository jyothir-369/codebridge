# CodeBridge

**CodeBridge** is a self-built, zero-dependency bridging channel that connects web-based AI tools (Claude, ChatGPT, Grok, Perplexity) directly to your local VS Code workspace through official MCP custom connectors and secure WebSockets. It enables AI assistants to read your code, search symbols, understand project architecture, and persist long-term memory across sessions—all while running entirely on free-tier infrastructure and keeping your code and secrets strictly on your local machine.

---

## Architecture Diagram

```
+------------------+         HTTPS / MCP          +---------------------------+       WebSocket        +-------------------------+
|  Web AI Tools    | <------------------------> |  Cloudflare Worker Relay  | <--------------------> |  VS Code Extension      |
| (Claude/ChatGPT) |   (OAuth 2.0 & Bearer Auth)|  (Durable Object / 8787)  |   (Hashed Device Key)  |  (Workspace / Tools)    |
+------------------+                            +---------------------------+                        +-------------------------+
```

---

## Features

- **Model Context Protocol (MCP)**: Implements official MCP tools (`read_files`, `search_code`, `repo_map`, `find_symbol`, `git_history`, `diagnostics`, `resume_context`, `remember`, `recall`, `progress_report`, `save_plan`).
- **Secure WebSocket Channel**: Built-in RFC 6455 WebSocket server and client with automatic backoff reconnect, ping/pong heartbeats, and offline reply handling.
- **Enterprise-Grade Security**: Path traversal protection, symlink escape prevention, `.env` file refusal, real-time regex redaction of AWS keys, tokens, and private keys, and append-only audit logging (`.codebridge/audit.jsonl`).
- **Persistent Memory & Change Tracking**: Append-only JSONL memory store with stale detection (file hash checking), automatic session-end snapshots, and diff tracking (`changesSince`).
- **Control Panel & Context Exporter**: Native VS Code Webview control panel and one-click "Copy Context Pack" for pasting into Grok or Perplexity within a 60 KB budget.
- **Zero Runtime Dependencies**: Written in strict TypeScript using standard Node.js APIs (`node:test`, `node:crypto`, `node:fs`, `node:http`, etc.) with zero external runtime package dependencies.

---

## 10-Step Setup Guide

1. **Clone and Install**:
   ```bash
   git clone https://github.com/jyothir-369/codebridge.git
   cd codebridge
   npm install
   ```

2. **Build the Monorepo**:
   ```bash
   npm run build
   ```

3. **Run the Test Suite**:
   ```bash
   npm test
   ```

4. **Start the Local Relay Server**:
   ```bash
   npm run dev:relay
   ```

5. **Package and Install VS Code Extension**:
   ```bash
   cd extension
   npx @vscode/vsce package
   code --install-extension codebridge-1.0.0.vsix
   ```

6. **Open Workspace in VS Code**:
   Open your project folder in VS Code. CodeBridge will automatically detect the workspace and offer to add `.codebridge/` to `.git/info/exclude`.

7. **Verify Status Bar**:
   Check the status bar in the bottom right: `$(globe) CodeBridge: Connected`. Click it to open the Quick Menu or Control Panel (`CodeBridge: Open Control Panel`).

8. **Run Cloudflare Tunnel / Public Relay** (Optional for cloud AI tools):
   ```bash
   cloudflared tunnel --url http://localhost:8787
   ```

9. **Connect Web AI Tools**:
   In Claude or ChatGPT Developer settings, add custom connector pointing to your relay endpoint (`/mcp`), authenticate via OAuth 2.0, and start asking questions about your codebase.

10. **Resume & Remember**:
    Always start conversations with `resume_context` and finish with `remember`.

---

## Security Model

- **Local Containment**: All file reads and searches are checked against strict path containment rules to prevent escaping project roots.
- **Automatic Redaction**: Secrets, private keys, API tokens (`sk-`, `ghp_`, `AKIA...`) are automatically masked before any response leaves the machine.
- **Audit Log**: Every tool invocation is recorded to `.codebridge/audit.jsonl` for full visibility.
- **Kill Switch**: Instantly pause the relay and disconnect all web AI connections with a single click in the status bar or control panel.

---

## Free-Tier Notes

- Designed to run entirely within free-tier quotas (Cloudflare Workers free plan with Workers & Durable Objects, or local Node.js / Render free tier).
- Sleeps after 15 minutes of inactivity on Render/Cloudflare free instances and wakes automatically on incoming requests with zero session loss.

---

## Terms Checklist

- [x] Authorized security and defensive use only.
- [x] No credentials or secrets transmitted or stored externally.
- [x] Open-source license (MIT).
