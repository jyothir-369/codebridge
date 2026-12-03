import * as vscode from 'vscode';
import * as path from 'node:path';
import { getEnabledProjects, ProjectInfo } from '../workspace/projects.js';
import { readProjectFile } from '../workspace/reader.js';
import { searchCode } from '../workspace/search.js';
import { getGitHistory } from '../workspace/git.js';
import { getDiagnostics } from '../workspace/diagnostics.js';
import { readPage, decodeCursor } from '../context/paging.js';
import { enforceBudget } from '../context/budget.js';
import { logAudit } from '../workspace/audit.js';
import { Indexer } from '../index/indexer.js';
import { buildRepoMap } from '../map/repo-map.js';
import { findSymbol } from '../index/symbol-finder.js';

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
  private indexers = new Map<string, Indexer>();

  constructor() {
    this.registerDefaults();
  }

  private getIndexerForProject(proj: ProjectInfo): Indexer {
    let indexer = this.indexers.get(proj.id);
    if (!indexer) {
      indexer = new Indexer(proj.rootPath);
      // Kick off index build asynchronously
      indexer.buildFullIndex().catch(() => {});
      this.indexers.set(proj.id, indexer);
    }
    return indexer;
  }

  private resolveProject(projectIdentifier?: string): ProjectInfo {
    const projects = getEnabledProjects();
    if (projects.length === 0) {
      throw new Error('not_found: No enabled projects found in workspace');
    }
    if (!projectIdentifier) {
      return projects[0]!;
    }
    const found = projects.find(p => p.id === projectIdentifier || p.name === projectIdentifier);
    if (!found) {
      throw new Error(`not_found: Project ${projectIdentifier} not found or not enabled`);
    }
    return found;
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
          content: [{ type: 'text', text }],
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
        const projects = getEnabledProjects();
        const payload = JSON.stringify({ projects, count: projects.length }, null, 2);

        if (projects.length > 0) {
          logAudit(projects[0]!.rootPath, {
            time: new Date().toISOString(),
            tool: 'list_projects',
            argsSummary: '{}',
            bytesReturned: Buffer.byteLength(payload, 'utf8'),
            redactedCount: 0,
          });
        }

        return {
          content: [{ type: 'text', text: payload }],
        };
      },
    });

    this.register({
      name: 'read_files',
      title: 'Read Files',
      description: 'Read one or more files or file pages from a project workspace',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          path: { type: 'string', description: 'Single file path relative to project root' },
          paths: { type: 'array', items: { type: 'string' }, description: 'Array of file paths relative to project root' },
          cursor: { type: 'string', description: 'Opaque paging cursor' },
          startLine: { type: 'number', description: 'Optional start line number' },
          endLine: { type: 'number', description: 'Optional end line number' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg);
        const rootPath = proj.rootPath;

        let pathsToRead: string[] = [];
        if (typeof args['path'] === 'string') {
          pathsToRead.push(args['path']);
        }
        if (Array.isArray(args['paths'])) {
          for (const p of args['paths']) {
            if (typeof p === 'string') pathsToRead.push(p);
          }
        }

        const cursorStr = typeof args['cursor'] === 'string' ? args['cursor'] : undefined;
        if (cursorStr && pathsToRead.length === 0) {
          const decoded = decodeCursor(cursorStr);
          if (decoded) {
            pathsToRead.push(decoded.path);
          }
        }

        if (pathsToRead.length === 0) {
          throw new Error('bad_args: Either path, paths, or valid cursor is required');
        }

        const results = [];
        let totalRedacted = 0;

        for (const filePath of pathsToRead) {
          let startOffset = 0;
          let startLine = typeof args['startLine'] === 'number' ? args['startLine'] : 1;
          const endLine = typeof args['endLine'] === 'number' ? args['endLine'] : undefined;

          if (cursorStr) {
            const decoded = decodeCursor(cursorStr);
            if (decoded && decoded.path === filePath) {
              startOffset = decoded.offset;
              startLine = decoded.line;
            }
          }

          const fileRes = readProjectFile(rootPath, filePath);
          totalRedacted += fileRes.redactedCount;

          if (fileRes.error) {
            results.push({
              path: filePath,
              error: fileRes.error,
              binary: fileRes.binary,
            });
            continue;
          }

          if (fileRes.content !== undefined) {
            let pageText = fileRes.content;
            let nextCursor: string | undefined = undefined;

            if (endLine !== undefined && typeof args['startLine'] === 'number') {
              const lines = fileRes.content.split(/\r?\n/);
              const sliceLines = lines.slice(startLine - 1, endLine);
              pageText = sliceLines.join('\n');
            } else {
              const pageRes = readPage(fileRes.content, filePath, startOffset, startLine);
              pageText = pageRes.content;
              nextCursor = pageRes.nextCursor;
            }

            results.push({
              path: filePath,
              content: pageText,
              nextCursor,
              binary: false,
              size: fileRes.size,
              redactedCount: fileRes.redactedCount,
            });
          }
        }

        const jsonStr = JSON.stringify({ results }, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(rootPath, {
          time: new Date().toISOString(),
          tool: 'read_files',
          argsSummary: JSON.stringify({ paths: pathsToRead }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: totalRedacted,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'search_code',
      title: 'Search Code',
      description: 'Search for text or regex pattern across codebase files',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          query: { type: 'string', description: 'Search query string' },
          regex: { type: 'boolean', description: 'Treat query as regex' },
          glob: { type: 'boolean', description: 'Glob file filter' },
          cursor: { type: 'string', description: 'Paging cursor' },
        },
        required: ['query'],
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg);
        const query = String(args['query'] || '');
        const isRegex = Boolean(args['regex']);
        const globFilter = typeof args['glob'] === 'string' ? args['glob'] : undefined;

        const searchRes = searchCode(proj.rootPath, query, isRegex, globFilter);
        const jsonStr = JSON.stringify(searchRes, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'search_code',
          argsSummary: JSON.stringify({ query, isRegex, globFilter }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'git_history',
      title: 'Git History',
      description: 'Get git commit history and changes for a project or file',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          path: { type: 'string', description: 'Optional file path filter' },
          since: { type: 'string', description: 'Optional since date (e.g. 2 weeks ago)' },
          limit: { type: 'number', description: 'Max commits to return' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg);
        const filePath = typeof args['path'] === 'string' ? args['path'] : undefined;
        const since = typeof args['since'] === 'string' ? args['since'] : undefined;
        const limit = typeof args['limit'] === 'number' ? args['limit'] : 20;

        const commits = await getGitHistory(proj.rootPath, filePath, since, limit);
        const jsonStr = JSON.stringify({ commits, count: commits.length }, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'git_history',
          argsSummary: JSON.stringify({ path: filePath, limit }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'diagnostics',
      title: 'Diagnostics',
      description: 'Get compiler and linter diagnostics/errors from VS Code',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          path: { type: 'string', description: 'Optional file path filter' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg);
        const diags = getDiagnostics(proj.rootPath);

        const filePathFilter = typeof args['path'] === 'string' ? args['path'] : undefined;
        const filtered = filePathFilter ? diags.filter(d => d.path === filePathFilter) : diags;

        const jsonStr = JSON.stringify({ diagnostics: filtered, count: filtered.length }, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'diagnostics',
          argsSummary: JSON.stringify({ path: filePathFilter }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'repo_map',
      title: 'Repository Map',
      description: 'Get a concise overview of the codebase architecture, entry points, and module exports',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          depth: { type: 'number', description: 'Directory depth (default 2)' },
          path: { type: 'string', description: 'Optional subpath filter' },
        },
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg);
        const depth = typeof args['depth'] === 'number' ? args['depth'] : 2;
        const subpath = typeof args['path'] === 'string' ? args['path'] : undefined;

        const indexer = this.getIndexerForProject(proj);
        // Ensure index is built/loaded
        await indexer.buildFullIndex();

        const mapText = buildRepoMap(proj.rootPath, indexer.getStore(), { depth, path: subpath });
        const budgeted = enforceBudget(mapText);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'repo_map',
          argsSummary: JSON.stringify({ depth, path: subpath }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
        };
      },
    });

    this.register({
      name: 'find_symbol',
      title: 'Find Symbol',
      description: 'Find functions, classes, interfaces, and methods by name, with optional references',
      inputSchema: {
        type: 'object',
        properties: {
          project: { type: 'string', description: 'Project ID or name' },
          name: { type: 'string', description: 'Symbol name to search for' },
          kind: { type: 'string', description: 'Optional symbol kind (function, class, method, interface, type, enum, const)' },
          references: { type: 'boolean', description: 'Whether to find references across the codebase' },
        },
        required: ['name'],
      },
      annotations: { readOnlyHint: true },
      handler: async (args) => {
        const projectArg = typeof args['project'] === 'string' ? args['project'] : undefined;
        const proj = this.resolveProject(projectArg);
        const name = String(args['name'] || '');
        const kind = typeof args['kind'] === 'string' ? args['kind'] : undefined;
        const references = Boolean(args['references']);

        const indexer = this.getIndexerForProject(proj);
        await indexer.buildFullIndex();

        const symbols = findSymbol(proj.rootPath, indexer.getStore(), { name, kind, references });
        const jsonStr = JSON.stringify({ symbols, count: symbols.length }, null, 2);
        const budgeted = enforceBudget(jsonStr);

        logAudit(proj.rootPath, {
          time: new Date().toISOString(),
          tool: 'find_symbol',
          argsSummary: JSON.stringify({ name, kind, references }),
          bytesReturned: Buffer.byteLength(budgeted.text, 'utf8'),
          redactedCount: 0,
        });

        return {
          content: [{ type: 'text', text: budgeted.text }],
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
