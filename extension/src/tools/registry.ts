import * as vscode from 'vscode';

export interface ToolDefinition {
  name: string;
  title?: string;
  description: string;
  inputSchema: {
    type: 'object';
    properties?: Record<string, unknown>;
    required?: string[];
    [key: string]: unknown;
  };
  annotations?: {
    readOnlyHint?: boolean;
  };
  handler: (args: Record<string, unknown>) => Promise<unknown> | unknown;
}

export class ToolRegistry {
  private tools = new Map<string, ToolDefinition>();

  constructor() {
    this.registerDefaults();
  }

  private registerDefaults() {
    this.register({
      name: 'echo',
      title: 'Echo',
      description: 'Echo back input arguments for testing',
      inputSchema: {
        type: 'object',
        properties: {
          text: { type: 'string', description: 'Text to echo' },
        },
        required: ['text'],
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const text = args['text'] !== undefined ? String(args['text']) : JSON.stringify(args);
        return {
          content: [
            {
              type: 'text',
              text,
            },
          ],
        };
      },
    });

    this.register({
      name: 'list_projects',
      title: 'List Projects',
      description: 'List open projects and workspace folders in VS Code',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      annotations: { readOnlyHint: true },
      handler: async () => {
        const workspaceFolders = vscode.workspace.workspaceFolders || [];
        const projects = workspaceFolders.map((folder, index) => ({
          id: `proj-${index}-${folder.name}`,
          name: folder.name,
          path: folder.uri.fsPath,
        }));

        return {
          content: [
            {
              type: 'text',
              text: JSON.stringify(
                {
                  projects,
                  count: projects.length,
                },
                null,
                2
              ),
            },
          ],
        };
      },
    });
  }

  public register(tool: ToolDefinition) {
    this.tools.set(tool.name, tool);
  }

  public get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  public listDefinitions() {
    const list: Array<{
      name: string;
      title?: string;
      description: string;
      inputSchema: object;
      annotations?: { readOnlyHint?: boolean };
    }> = [];
    for (const tool of this.tools.values()) {
      const def: {
        name: string;
        title?: string;
        description: string;
        inputSchema: object;
        annotations?: { readOnlyHint?: boolean };
      } = {
        name: tool.name,
        description: tool.description,
        inputSchema: tool.inputSchema,
      };
      if (tool.title !== undefined) {
        def.title = tool.title;
      }
      if (tool.annotations !== undefined) {
        def.annotations = tool.annotations;
      }
      list.push(def);
    }
    return list;
  }

  public async execute(name: string, args: Record<string, unknown>): Promise<unknown> {
    const tool = this.tools.get(name);
    if (!tool) {
      throw new Error(`unknown_tool: Tool ${name} not found`);
    }
    return await tool.handler(args);
  }
}
