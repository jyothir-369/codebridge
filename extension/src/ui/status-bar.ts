import * as vscode from 'vscode';
import { CodeBridgeClient, ConnectionStatus } from '../channel/client.js';

export class StatusBarManager {
  private statusBarItem: vscode.StatusBarItem;

  constructor(private client: CodeBridgeClient) {
    this.statusBarItem = vscode.window.createStatusBarItem(
      vscode.StatusBarAlignment.Right,
      100
    );
    this.statusBarItem.command = 'codebridge.showMenu';

    this.client.onStatusChange((status) => {
      this.updateDisplay(status);
    });

    this.statusBarItem.show();
  }

  private updateDisplay(status: ConnectionStatus) {
    switch (status) {
      case 'connected':
        this.statusBarItem.text = '$(globe) CodeBridge: Connected';
        this.statusBarItem.tooltip = 'CodeBridge relay is connected and ready';
        this.statusBarItem.backgroundColor = undefined;
        break;
      case 'connecting':
        this.statusBarItem.text = '$(sync~spin) CodeBridge: Connecting';
        this.statusBarItem.tooltip = 'Connecting to CodeBridge relay...';
        this.statusBarItem.backgroundColor = undefined;
        break;
      case 'offline':
        this.statusBarItem.text = '$(cloud-offline) CodeBridge: Offline';
        this.statusBarItem.tooltip = 'CodeBridge relay is offline. Click to connect.';
        this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.warningBackground');
        break;
      case 'paused':
        this.statusBarItem.text = '$(debug-pause) CodeBridge: Paused';
        this.statusBarItem.tooltip = 'CodeBridge kill switch active (paused). Click to resume.';
        this.statusBarItem.backgroundColor = new vscode.ThemeColor('statusBarItem.errorBackground');
        break;
    }
  }

  public async showMenu() {
    const status = this.client.getStatus();
    const items: vscode.QuickPickItem[] = [];

    if (status === 'connected') {
      items.push({ label: 'Disconnect', description: 'Disconnect from CodeBridge relay' });
      items.push({ label: 'Kill Switch (Pause)', description: 'Pause CodeBridge and block all calls' });
    } else if (status === 'paused') {
      items.push({ label: 'Resume', description: 'Resume CodeBridge connection' });
    } else {
      items.push({ label: 'Connect', description: 'Connect to CodeBridge relay' });
    }

    const selected = await vscode.window.showQuickPick(items, {
      placeHolder: `CodeBridge Status: ${status}`,
    });

    if (!selected) return;

    if (selected.label === 'Connect' || selected.label === 'Resume') {
      this.client.resume();
    } else if (selected.label === 'Disconnect') {
      this.client.disconnect();
    } else if (selected.label === 'Kill Switch (Pause)') {
      this.client.pause();
    }
  }

  public dispose() {
    this.statusBarItem.dispose();
  }
}
