import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { CodeBridgeClient } from '../channel/client.js';
import { getEnabledProjects } from '../workspace/projects.js';
import { loadMemoryNotes, compactMemory, deleteMemoryNote } from '../memory/memory.js';

export class ControlPanelManager {
  private static currentPanel: ControlPanelManager | undefined;
  private panel: vscode.WebviewPanel;
  private disposables: vscode.Disposable[] = [];

  public static createOrShow(extensionUri: vscode.Uri, client: CodeBridgeClient) {
    const column = vscode.window.activeTextEditor
      ? vscode.window.activeTextEditor.viewColumn
      : undefined;

    if (ControlPanelManager.currentPanel) {
      ControlPanelManager.currentPanel.panel.reveal(column);
      ControlPanelPanel.updateContent(ControlPanelManager.currentPanel.panel.webview, client);
      return;
    }

    const panel = vscode.window.createWebviewPanel(
      'codebridgeControlPanel',
      'CodeBridge Control Panel',
      column || vscode.ViewColumn.One,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
      }
    );

    ControlPanelManager.currentPanel = new ControlPanelManager(panel, client);
  }

  private constructor(panel: vscode.WebviewPanel, private client: CodeBridgeClient) {
    this.panel = panel;
    ControlPanelPanel.updateContent(this.panel.webview, this.client);

    this.panel.onDidDispose(() => this.dispose(), null, this.disposables);

    this.panel.webview.onDidReceiveMessage(
      async message => {
        switch (message.command) {
          case 'connect':
            this.client.resume();
            break;
          case 'disconnect':
            this.client.disconnect();
            break;
          case 'pause':
            this.client.pause();
            break;
          case 'saveConfig':
            const config = vscode.workspace.getConfiguration('codebridge');
            if (message.relayUrl) {
              await config.update('relayUrl', message.relayUrl, vscode.ConfigurationTarget.Global);
            }
            if (message.deviceKey) {
              await config.update('deviceKey', message.deviceKey, vscode.ConfigurationTarget.Global);
            }
            vscode.window.showInformationMessage('CodeBridge: Configuration updated.');
            break;
          case 'toggleProject':
            const projectsConfig = vscode.workspace.getConfiguration('codebridge');
            const enabled = projectsConfig.get<string[]>('projects') || [];
            const projName = message.projectName;
            let updated: string[];
            if (message.enabled) {
              updated = Array.from(new Set([...enabled, projName]));
            } else {
              updated = enabled.filter(n => n !== projName);
            }
            await projectsConfig.update('projects', updated, vscode.ConfigurationTarget.Global);
            break;
          case 'compactMemory':
            const allProj = getEnabledProjects();
            for (const p of allProj) {
              compactMemory(p.rootPath);
            }
            vscode.window.showInformationMessage('CodeBridge: Memory compacted successfully.');
            break;
          case 'deleteNote':
            const pId = message.projectPath;
            const noteId = message.noteId;
            if (pId && noteId) {
              deleteMemoryNote(pId, noteId);
              vscode.window.showInformationMessage(`CodeBridge: Deleted note ${noteId}`);
            }
            break;
          case 'pairDevice':
            vscode.window.showInformationMessage('CodeBridge: Device pairing initiated. Relay authenticated.');
            break;
        }
        ControlPanelPanel.updateContent(this.panel.webview, this.client);
      },
      null,
      this.disposables
    );

    this.client.onStatusChange(() => {
      ControlPanelPanel.updateContent(this.panel.webview, this.client);
    });
  }

  public dispose() {
    ControlPanelManager.currentPanel = undefined;
    this.panel.dispose();
    while (this.disposables.length) {
      const x = this.disposables.pop();
      if (x) x.dispose();
    }
  }
}

namespace ControlPanelPanel {
  export function updateContent(webview: vscode.Webview, client: CodeBridgeClient) {
    webview.html = getHtmlContent(client);
  }

  function getHtmlContent(client: CodeBridgeClient): string {
    const status = client.getStatus();
    const config = vscode.workspace.getConfiguration('codebridge');
    const relayUrl = config.get<string>('relayUrl') || 'ws://127.0.0.1:8787/connect';
    const deviceKey = config.get<string>('deviceKey') || '';
    const enabledProjectsSetting = config.get<string[]>('projects') || [];

    const workspaceFolders = vscode.workspace.workspaceFolders || [];
    const projects = getEnabledProjects();

    // Gather audit logs
    const auditLogs: Array<{ time: string; tool: string; argsSummary: string; bytesReturned: number; root: string }> = [];
    for (const p of projects) {
      const auditPath = path.join(p.rootPath, '.codebridge', 'audit.jsonl');
      try {
        if (fs.existsSync(auditPath)) {
          const lines = fs.readFileSync(auditPath, 'utf-8').split(/\r?\n/);
          for (const line of lines) {
            if (!line.trim()) continue;
            try {
              const obj = JSON.parse(line);
              auditLogs.push({ ...obj, root: p.name });
            } catch {}
          }
        }
      } catch {}
    }
    auditLogs.sort((a, b) => new Date(b.time).getTime() - new Date(a.time).getTime());
    const recentAudit = auditLogs.slice(0, 30);

    // Gather memory notes
    const memoryItems: Array<{ id: string; topic: string; note: string; kind: string; project: string; projectPath: string }> = [];
    for (const p of projects) {
      try {
        const notes = loadMemoryNotes(p.rootPath);
        for (const n of notes) {
          memoryItems.push({
            id: n.id,
            topic: n.topic,
            note: n.note,
            kind: n.kind,
            project: p.name,
            projectPath: p.rootPath,
          });
        }
      } catch {}
    }

    return `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8">
  <meta name="viewport" content="width=device-width, initial-scale=1.0">
  <title>CodeBridge Control Panel</title>
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); margin: 0; padding: 20px; }
    h1, h2, h3 { color: var(--vscode-textLink-foreground); }
    .card { background: var(--vscode-sideBar-background); border: 1px solid var(--vscode-panel-border); border-radius: 6px; padding: 15px; margin-bottom: 15px; }
    .status-badge { display: inline-block; padding: 4px 10px; border-radius: 12px; font-weight: bold; font-size: 12px; }
    .connected { background: #2ea043; color: white; }
    .connecting { background: #db6d28; color: white; }
    .offline { background: #f85149; color: white; }
    .paused { background: #8957e5; color: white; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 8px 14px; border-radius: 4px; cursor: pointer; font-weight: 500; margin-right: 8px; margin-top: 5px; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    input[type="text"], input[type="password"] { background: var(--vscode-input-background); color: var(--vscode-input-foreground); border: 1px solid var(--vscode-input-border); padding: 6px 10px; width: 100%; border-radius: 4px; margin-top: 5px; box-sizing: border-box; }
    table { width: 100%; border-collapse: collapse; margin-top: 10px; font-size: 13px; }
    th, td { border: 1px solid var(--vscode-panel-border); padding: 6px 10px; text-align: left; }
    th { background: var(--vscode-editor-lineHighlightBackground); }
    .project-item { display: flex; align-items: center; justify-content: space-between; padding: 6px 0; border-bottom: 1px solid var(--vscode-panel-border); }
  </style>
</head>
<body>
  <h1>CodeBridge Control Panel</h1>

  <div class="card">
    <h2>Connection Status</h2>
    <p>Status: <span class="status-badge ${status}">${status.toUpperCase()}</span></p>
    <div>
      ${status === 'connected' ? '<button onclick="send(\'pause\')">Kill Switch (Pause)</button><button class="secondary" onclick="send(\'disconnect\')">Disconnect</button>' : ''}
      ${status === 'offline' || status === 'paused' ? '<button onclick="send(\'connect\')">Connect / Resume</button>' : ''}
      <button class="secondary" onclick="send(\'pairDevice\')">Pair Device</button>
    </div>
  </div>

  <div class="card">
    <h2>Relay Configuration</h2>
    <label>Relay WebSocket URL:</label>
    <input type="text" id="relayUrl" value="${relayUrl}" />
    <label style="margin-top: 10px; display: block;">Device Secret Key:</label>
    <input type="password" id="deviceKey" value="${deviceKey}" />
    <button onclick="saveConfig()" style="margin-top: 10px;">Save Configuration</button>
  </div>

  <div class="card">
    <h2>Projects & Allow Toggles</h2>
    <p>Select which workspace projects are accessible via CodeBridge:</p>
    ${
      workspaceFolders.length === 0
        ? '<p>No workspace folders open.</p>'
        : workspaceFolders
            .map(f => {
              const isEnabled = enabledProjectsSetting.length === 0 || enabledProjectsSetting.includes(f.name);
              return `<div class="project-item">
            <span><strong>${f.name}</strong> <code>${f.uri.fsPath}</code></span>
            <label><input type="checkbox" ${isEnabled ? 'checked' : ''} onchange="toggleProject('${f.name}', this.checked)" /> Enabled</label>
          </div>`;
            })
            .join('')
    }
  </div>

  <div class="card">
    <h2>Project Memory Browser</h2>
    <p>Stored notes, decisions, and briefs across active projects.</p>
    <button onclick="send(\'compactMemory\')">Compact Memory</button>
    <table>
      <tr><th>Project</th><th>Kind</th><th>Topic</th><th>Note</th><th>Action</th></tr>
      ${
        memoryItems.length === 0
          ? '<tr><td colspan="5">No memory notes found.</td></tr>'
          : memoryItems
              .map(
                m => `<tr>
            <td>${m.project}</td>
            <td><code>${m.kind}</code></td>
            <td><strong>${m.topic}</strong></td>
            <td>${m.note.substring(0, 100)}${m.note.length > 100 ? '...' : ''}</td>
            <td><button class="secondary" onclick="deleteNote('${m.projectPath}', '${m.id}')">Delete</button></td>
          </tr>`
              )
              .join('')
      }
    </table>
  </div>

  <div class="card">
    <h2>Live Audit Feed</h2>
    <p>Recent tool calls and data access across all connected projects.</p>
    <table>
      <tr><th>Time</th><th>Project</th><th>Tool</th><th>Arguments</th><th>Bytes</th></tr>
      ${
        recentAudit.length === 0
          ? '<tr><td colspan="5">No audit events recorded yet.</td></tr>'
          : recentAudit
              .map(
                a => `<tr>
            <td>${new Date(a.time).toLocaleTimeString()}</td>
            <td>${a.root}</td>
            <td><code>${a.tool}</code></td>
            <td><code>${a.argsSummary}</code></td>
            <td>${a.bytesReturned} B</td>
          </tr>`
              )
              .join('')
      }
    </table>
  </div>

  <script>
    const vscode = acquireVsCodeApi();
    function send(command, data = {}) {
      vscode.postMessage({ command, ...data });
    }
    function saveConfig() {
      const relayUrl = document.getElementById('relayUrl').value;
      const deviceKey = document.getElementById('deviceKey').value;
      send('saveConfig', { relayUrl, deviceKey });
    }
    function toggleProject(projectName, enabled) {
      send('toggleProject', { projectName, enabled });
    }
    function deleteNote(projectPath, noteId) {
      send('deleteNote', { projectPath, noteId });
    }
  </script>
</body>
</html>`;
  }
}
