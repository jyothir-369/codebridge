# CodeBridge — VS Code Extension

Connects your local VS Code workspace to web-based AI tools (Claude, ChatGPT, ...) through the CodeBridge relay (see the root `README.md` for full setup instructions).

## What it does

- Connects to the relay WebSocket (`codebridge.relayUrl`, default `ws://127.0.0.1:8787/connect`).
- Exposes the 13 MCP tools (echo, list_projects, read_files, search_code, git_history, diagnostics, repo_map, find_symbol, resume_context, remember, recall, progress_report, save_plan) to AI tools over the relay channel.
- Shows connection status in the status bar and offers a control panel, context pack export, and kill switch.

## Commands

- **CodeBridge: Connect to Relay** / **Disconnect**
- **CodeBridge: Kill Switch (Pause)**
- **CodeBridge: Open Control Panel**
- **CodeBridge: Copy Context Pack (for Grok/Perplexity)**
- **CodeBridge: Show Menu**
- **CodeBridge: Set Device Key**

## Settings

- `codebridge.relayUrl` — relay WebSocket URL (default `ws://127.0.0.1:8787/connect`)
- `codebridge.deviceKey` — device key (stored in VS Code SecretStorage)
- `codebridge.projects` — enabled project names or workspace folders

See the root README for prerequisites, setup, and troubleshooting.