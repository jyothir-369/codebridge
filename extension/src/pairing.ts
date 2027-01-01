import * as vscode from 'vscode';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { PairingFile, parsePairing } from './pairing-parser.js';

export { PairingFile, parsePairing };

const PAIRING_FILE = path.join(os.homedir(), '.codebridge', 'pairing.json');

function readPairingFile(): PairingFile | undefined {
  try {
    return parsePairing(fs.readFileSync(PAIRING_FILE, 'utf8'));
  } catch {
    return undefined;
  }
}

export function registerPairingHandler(
  context: vscode.ExtensionContext,
  onPaired: () => void,
  log: vscode.OutputChannel
): vscode.Disposable {
  return vscode.window.registerUriHandler({
    async handleUri(uri: vscode.Uri) {
      if (uri.path !== '/pair') return;

      const pairing = readPairingFile();
      if (!pairing) {
        void vscode.window.showWarningMessage(
          'CodeBridge: no pairing request is waiting. Run "npm run setup" again.'
        );
        return;
      }

      const host = new URL(pairing.relayUrl.replace(/^ws/i, 'http')).host;
      const choice = await vscode.window.showWarningMessage(
        `Pair CodeBridge with ${host}?`,
        {
          modal: true,
          detail:
            'AI tools signed in to this relay will be able to read the projects you enable in VS Code. ' +
            'Only continue if you just ran the CodeBridge setup yourself.',
        },
        'Pair'
      );

      if (choice !== 'Pair') {
        log.appendLine('Pairing cancelled by user.');
        return;
      }

      await vscode.workspace
        .getConfiguration('codebridge')
        .update('relayUrl', pairing.relayUrl, vscode.ConfigurationTarget.Global);
      await context.secrets.store('codebridge.deviceKey', pairing.deviceKey);
      if (pairing.envelopeSigningKey) {
        await context.secrets.store('codebridge.envelopeSigningKey', pairing.envelopeSigningKey);
      }
      try {
        fs.rmSync(PAIRING_FILE, { force: true }); // one-time use
      } catch {}

      log.appendLine(`Paired with ${host}.`);
      void vscode.window.showInformationMessage(`CodeBridge paired with ${host}.`);
      onPaired();
    },
  });
}
