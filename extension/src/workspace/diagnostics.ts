import * as vscode from 'vscode';
import * as path from 'node:path';

export interface DiagnosticItem {
  path: string;
  severity: string;
  message: string;
  range: {
    start: { line: number; character: number };
    end: { line: number; character: number };
  };
}

export function getDiagnostics(rootPath?: string): DiagnosticItem[] {
  const allDiagnostics = vscode.languages.getDiagnostics();
  const items: DiagnosticItem[] = [];

  for (const [uri, diags] of allDiagnostics) {
    const fsPath = uri.fsPath;
    if (rootPath) {
      const rel = path.relative(rootPath, fsPath);
      if (rel.startsWith('..') || path.isAbsolute(rel)) {
        continue;
      }
    }

    for (const d of diags) {
      let severity = 'info';
      if (d.severity === vscode.DiagnosticSeverity.Error) {
        severity = 'error';
      } else if (d.severity === vscode.DiagnosticSeverity.Warning) {
        severity = 'warning';
      }

      items.push({
        path: rootPath ? path.relative(rootPath, fsPath) : fsPath,
        severity,
        message: d.message,
        range: {
          start: { line: d.range.start.line + 1, character: d.range.start.character },
          end: { line: d.range.end.line + 1, character: d.range.end.character },
        },
      });
    }
  }

  return items;
}
