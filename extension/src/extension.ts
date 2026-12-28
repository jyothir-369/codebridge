import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { ToolRegistry } from './tools/registry.js';
import { CodeBridgeClient } from './channel/client.js';
import { StatusBarManager } from './ui/status-bar.js';
import { saveSnapshot } from './memory/snapshot.js';
import { getEnabledProjects } from './workspace/projects.js';
import { IndexStore } from './index/store.js';
import { Indexer } from './index/indexer.js';
import { ControlPanelManager } from './ui/panel.js';
import { copyContextPack } from './export/context-pack.js';
import { lastWebSocketImpl } from './channel/websocket-client.js';
import { registerPairingHandler } from './pairing.js';

let client: CodeBridgeClient | undefined;
let statusBarManager: StatusBarManager | undefined;

export function activate(context: vscode.ExtensionContext) {
  const log = vscode.window.createOutputChannel('CodeBridge');
  context.subscriptions.push(log);
  log.appendLine(`CodeBridge activating (VS Code ${vscode.version}, Node ${process.versions.node})`);
  try {
    activateInner(context, log);
    log.appendLine('CodeBridge activated.');
  } catch (err) {
    const message = err instanceof Error ? err.stack ?? err.message : String(err);
    log.appendLine(`Activation failed: ${message}`);
    log.show(true);
    void vscode.window.showErrorMessage('CodeBridge failed to start. See Output → CodeBridge for details.');
    throw err;
  }
}

function activateInner(context: vscode.ExtensionContext, log: vscode.OutputChannel) {
  const registry = new ToolRegistry();
  client = new CodeBridgeClient(registry, context.secrets);
  statusBarManager = new StatusBarManager(client);

  checkAndOfferGitExclude();

  context.subscriptions.push(
    vscode.commands.registerCommand('codebridge.connect', () => {
      client?.resume();
      vscode.window.showInformationMessage('CodeBridge connecting...');
    }),
    vscode.commands.registerCommand('codebridge.disconnect', () => {
      client?.disconnect(true);
      vscode.window.showInformationMessage('CodeBridge disconnected.');
    }),
    vscode.commands.registerCommand('codebridge.killSwitch', () => {
      client?.pause();
      vscode.window.showWarningMessage('CodeBridge Kill Switch activated (paused).');
    }),
    vscode.commands.registerCommand('codebridge.showMenu', () => {
      statusBarManager?.showMenu();
    }),
    vscode.commands.registerCommand('codebridge.openPanel', () => {
      if (client) {
        ControlPanelManager.createOrShow(context.extensionUri, client);
      }
    }),
    vscode.commands.registerCommand('codebridge.copyContextPack', async () => {
      await copyContextPack();
    }),
    vscode.commands.registerCommand('codebridge.setDeviceKey', async () => {
      const key = await vscode.window.showInputBox({
        prompt: 'Enter CodeBridge Device Key',
        password: true,
        placeHolder: 'Device secret key',
      });
      if (key !== undefined) {
        await context.secrets.store('codebridge.deviceKey', key);
        vscode.window.showInformationMessage('CodeBridge: Device key stored securely in SecretStorage.');
      }
    }),
    registerPairingHandler(context, () => client?.resume(), log),
    // The window you are working in becomes the active one (the relay serves one window at a time).
    vscode.window.onDidChangeWindowState(state => {
      if (state.focused) client?.claim();
    }),
    {
      dispose: () => {
        statusBarManager?.dispose();
        client?.disconnect();
      },
    }
  );

  // Initial connect on startup
  const relayUrl = vscode.workspace.getConfiguration('codebridge').get<string>('relayUrl');
  log.appendLine(`Connecting to relay at ${relayUrl ?? '(default)'}`);
  client.connect();
  log.appendLine(`WebSocket implementation: ${lastWebSocketImpl ?? 'not created'}`);
}

export function deactivate() {
  try {
    Indexer.disposeAll();
  } catch {}

  try {
    const projects = getEnabledProjects();
    for (const proj of projects) {
      try {
        const store = new IndexStore(proj.rootPath);
        const filesMap: Record<string, string> = {};
        for (const [p, entry] of Object.entries(store.getAll())) {
          filesMap[p] = entry.hash;
        }
        saveSnapshot(proj.rootPath, filesMap);
      } catch {}
    }
  } catch {}

  client?.disconnect();
  statusBarManager?.dispose();
}

function checkAndOfferGitExclude() {
  const workspaceFolders = vscode.workspace.workspaceFolders || [];
  for (const folder of workspaceFolders) {
    const rootPath = folder.uri.fsPath;
    const gitDir = path.join(rootPath, '.git');
    if (fs.existsSync(gitDir)) {
      const excludePath = path.join(gitDir, 'info', 'exclude');
      try {
        let content = '';
        if (fs.existsSync(excludePath)) {
          content = fs.readFileSync(excludePath, 'utf-8');
        }
        if (!content.includes('.codebridge')) {
          vscode.window
            .showInformationMessage(
              `CodeBridge: Add .codebridge/ to .git/info/exclude for project "${folder.name}" so memory files are not tracked in git?`,
              'Yes',
              'No'
            )
            .then(choice => {
              if (choice === 'Yes') {
                const infoDir = path.dirname(excludePath);
                if (!fs.existsSync(infoDir)) {
                  fs.mkdirSync(infoDir, { recursive: true });
                }
                const addition = (content.endsWith('\n') || content === '' ? '' : '\n') + '.codebridge/\n';
                fs.appendFileSync(excludePath, addition, 'utf-8');
                vscode.window.showInformationMessage('CodeBridge: Added .codebridge/ to .git/info/exclude.');
              }
            });
        }
      } catch {}
    }
  }
}
