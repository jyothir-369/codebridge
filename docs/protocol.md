# CodeBridge Frame Protocol

All frames are UTF-8 JSON text messages sent over a single WebSocket connection between the VS Code extension (laptop) and the relay.

Every frame object contains:
- `v`: Protocol version number (starting at `1`)
- `type`: String identifying the frame type

---

## Frame Types and Examples

### 1. `hello` (laptop → relay)
Announced by the laptop immediately after connecting.
```json
{
  "type": "hello",
  "v": 1,
  "device": "laptop-main",
  "extVersion": "1.0.0",
  "projects": [
    { "id": "proj-sample-1234", "name": "sample-project" }
  ]
}
```

### 2. `welcome` (relay → laptop)
Sent by the relay to accept the connection.
```json
{
  "type": "welcome",
  "v": 1,
  "session": "sess-abcdef12",
  "heartbeatMs": 25000
}
```

### 3. `call` (relay → laptop)
Forwards an AI tool call down to the extension.
```json
{
  "type": "call",
  "v": 1,
  "id": "r-7f9a2b1c",
  "tool": "read_files",
  "args": {
    "project": "proj-sample-1234",
    "path": "src/index.ts"
  },
  "deadlineMs": 20000
}
```

### 4. `result` (laptop → relay)
Successful tool result (payload ≤ 256 KB).
```json
{
  "type": "result",
  "v": 1,
  "id": "r-7f9a2b1c",
  "ok": true,
  "data": {
    "text": "console.log('Hello');",
    "truncated": false
  }
}
```

### 5. `chunk` (laptop → relay)
Part of a large result (payload > 256 KB). Reassembled by the relay.
```json
{
  "type": "chunk",
  "v": 1,
  "id": "r-7f9a2b1c",
  "seq": 1,
  "total": 2,
  "data": "chunked text content..."
}
```

### 6. `error` (laptop → relay)
Tool execution failed.
```json
{
  "type": "error",
  "v": 1,
  "id": "r-7f9a2b1c",
  "code": "not_found",
  "message": "File src/missing.ts not found"
}
```

### 7. `cancel` (relay → laptop)
Sent when an AI request timed out or was dropped.
```json
{
  "type": "cancel",
  "v": 1,
  "id": "r-7f9a2b1c"
}
```

### 8. `ping` / `pong` (bidirectional)
App-level heartbeat sent every 25 seconds.
```json
{
  "type": "ping",
  "v": 1,
  "t": 1717324800000
}
```
```json
{
  "type": "pong",
  "v": 1,
  "t": 1717324800000
}
```

### 9. `bye` (bidirectional)
Graceful close notification.
```json
{
  "type": "bye",
  "v": 1,
  "reason": "shutdown"
}
```
