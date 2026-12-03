import * as vscode from 'vscode';
import { ToolRegistry } from './tools/registry.js';
import { CodeBridgeClient } from './channel/client.js';
import { StatusBarManager } from './ui/status-bar.js';

let client: CodeBridgeClient | undefined;
let statusBarManager: StatusBarManager | undefined;

export function activate(context: vscode.ExtensionContext) {
  const registry = new ToolRegistry();
  client = new CodeBridgeClient(registry);
  statusBarManager = new StatusBarManager(client);

  context.subscriptions.push(
    vscode.commands.registerCommand('codebridge.connect', () => {
      client?.resume();
      vscode.window.showInformationMessage('CodeBridge connecting...');
    }),
    vscode.commands.registerCommand('codebridge.disconnect', () => {
      client?.disconnect();
      vscode.window.showInformationMessage('CodeBridge disconnected.');
    }),
    vscode.commands.registerCommand('codebridge.killSwitch', () => {
      client?.pause();
      vscode.window.showWarningMessage('CodeBridge Kill Switch activated (paused).');
    }),
    vscode.commands.registerCommand('codebridge.showMenu', () => {
      statusBarManager?.showMenu();
    }),
    {
      dispose: () => {
        statusBarManager?.dispose();
        client?.disconnect();
      },
    }
  );

  // Initial connect on startup
  client.connect();
}

export function deactivate() {
  client?.disconnect();
  statusBarManager?.dispose();
}
