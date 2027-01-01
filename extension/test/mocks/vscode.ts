import * as path from 'node:path';

const sampleProjectRoot = path.resolve('fixtures/sample-project');

export const workspace = {
  workspaceFolders: [
    {
      name: 'sample-project',
      uri: { fsPath: sampleProjectRoot },
    },
  ],
  getConfiguration: () => ({
    get: () => undefined,
  }),
};

export const window = {
  createOutputChannel: () => ({
    appendLine: () => {},
    show: () => {},
  }),
  showInformationMessage: () => {},
  showErrorMessage: () => {},
};

export const commands = {
  registerCommand: () => ({ dispose: () => {} }),
};

export const languages = {
  getDiagnostics: () => [],
};

export const DiagnosticSeverity = {
  Error: 0,
  Warning: 1,
  Information: 2,
  Hint: 3,
};
