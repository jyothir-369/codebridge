# CodeBridge Tool Reference

CodeBridge exposes a comprehensive set of Model Context Protocol (MCP) tools that allow AI assistants (Claude, ChatGPT, Grok, Perplexity) to interact securely and efficiently with local codebases inside VS Code.

---

## Tool Index

1. [echo](#echo)
2. [list_projects](#list_projects)
3. [read_files](#read_files)
4. [search_code](#search_code)
5. [git_history](#git_history)
6. [diagnostics](#diagnostics)
7. [repo_map](#repo_map)
8. [find_symbol](#find_symbol)
9. [resume_context](#resume_context)
10. [remember](#remember)
11. [recall](#recall)
12. [progress_report](#progress_report)
13. [save_plan](#save_plan)

---

### `echo`
- **Description:** Echo back input arguments for testing connectivity and protocol round-trips.
- **Parameters:**
  - `text` (string, required): Text to echo back.
- **Read-only:** Yes

### `list_projects`
- **Description:** List open projects and workspace folders currently active in VS Code.
- **Parameters:** None.
- **Read-only:** Yes

### `read_files`
- **Description:** Read one or more files or paginated file chunks from a project workspace with automatic redaction of sensitive credentials and size limits.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
  - `path` (string, optional): Single file path relative to project root.
  - `paths` (array of strings, optional): Array of file paths.
  - `cursor` (string, optional): Paging cursor for large files.
  - `startLine` (number, optional): Start line number.
  - `endLine` (number, optional): End line number.
- **Read-only:** Yes

### `search_code`
- **Description:** Search for text or regular expression patterns across codebase files, respecting `.gitignore` rules.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
  - `query` (string, required): Search query string or regex pattern.
  - `regex` (boolean, optional): Treat query as regex.
  - `glob` (string, optional): File glob filter.
- **Read-only:** Yes

### `git_history`
- **Description:** Retrieve git commit history and changes for a project or specific file path.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
  - `path` (string, optional): File path filter.
  - `since` (string, optional): Since time description (e.g. `2 weeks ago`).
  - `limit` (number, optional): Maximum commits to return (default 20).
- **Read-only:** Yes

### `diagnostics`
- **Description:** Get compiler and linter diagnostics and error warnings from VS Code.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
  - `path` (string, optional): File path filter.
- **Read-only:** Yes

### `repo_map`
- **Description:** Generate a concise architectural overview of the codebase, entry points, module exports, and structure within strict size budgets.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
  - `depth` (number, optional): Directory depth (default 2).
  - `path` (string, optional): Subpath filter.
- **Read-only:** Yes

### `find_symbol`
- **Description:** Find functions, classes, interfaces, and methods by name across the codebase, with optional reference tracking.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
  - `name` (string, required): Symbol name to search for.
  - `kind` (string, optional): Symbol kind (`function`, `class`, `method`, `interface`, `type`, `enum`, `const`).
  - `references` (boolean, optional): Find references across files.
- **Read-only:** Yes

### `resume_context`
- **Description:** **Must be called first** in a new conversation to load prior memory notes, brief, changed files since last session, and open questions.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
- **Read-only:** Yes

### `remember`
- **Description:** Store an important finding, decision, question, or brief into project memory before finishing the conversation.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
  - `topic` (string, required): Topic summary (max 80 chars).
  - `note` (string, required): Note text content (max 4000 chars).
  - `files` (array of strings, optional): Related file paths.
  - `kind` (`note` | `decision` | `question` | `brief`, optional): Note category.
- **Read-only:** No

### `recall`
- **Description:** Search project memory notes, decisions, and knowledge by query or topic.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
  - `query` (string, optional): Search query string.
  - `topic` (string, optional): Topic filter.
- **Read-only:** Yes

### `progress_report`
- **Description:** Get project progress report and milestone status based on code index and modules.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
- **Read-only:** Yes

### `save_plan`
- **Description:** Save a structured implementation plan in `.planner/` without overwriting existing files.
- **Parameters:**
  - `project` (string, optional): Project ID or name.
  - `title` (string, required): Plan title.
  - `markdown` (string, required): Plan markdown content.
- **Read-only:** No
