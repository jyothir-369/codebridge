import * as fs from 'node:fs';
import * as path from 'node:path';
import { CodeIndex } from '../index/store.js';

export interface MilestoneProgress {
  title: string;
  patterns: string[];
  evidence: {
    filesFound: string[];
    symbolsCount: number;
    todosCount: number;
  };
}

export function generateProgressReport(projectRoot: string, index: CodeIndex): string {
  const milestonesPath = path.join(projectRoot, '.planner', 'milestones.md');
  const files = index.files || {};

  if (fs.existsSync(milestonesPath)) {
    try {
      const content = fs.readFileSync(milestonesPath, 'utf-8');
      const lines = content.split(/\r?\n/);
      const milestones: MilestoneProgress[] = [];
      let currentTitle = '';
      let currentPatterns: string[] = [];

      for (const line of lines) {
        if (line.startsWith('## ')) {
          if (currentTitle) {
            milestones.push(evaluateMilestone(currentTitle, currentPatterns, files, projectRoot));
          }
          currentTitle = line.replace('## ', '').trim();
          currentPatterns = [];
        } else if (line.trim().startsWith('- ')) {
          const pattern = line.trim().replace(/^- \s*/, '').trim();
          if (pattern) currentPatterns.push(pattern);
        }
      }
      if (currentTitle) {
        milestones.push(evaluateMilestone(currentTitle, currentPatterns, files, projectRoot));
      }

      if (milestones.length > 0) {
        return JSON.stringify({ source: 'milestones.md', milestones }, null, 2);
      }
    } catch {}
  }

  // Fallback: report per top-level module / folder
  const modules = new Map<string, { filesCount: number; symbolsCount: number; todosCount: number }>();
  for (const filePath of Object.keys(files)) {
    const parts = filePath.split('/');
    const topMod = parts.length > 1 ? parts[0]! : 'root';
    let mod = modules.get(topMod);
    if (!mod) {
      mod = { filesCount: 0, symbolsCount: 0, todosCount: 0 };
      modules.set(topMod, mod);
    }
    mod.filesCount++;
    const entry = files[filePath];
    if (entry) {
      mod.symbolsCount += entry.symbols.length;
      mod.todosCount += entry.todos.length;
    }
  }

  const moduleReports = Array.from(modules.entries()).map(([name, data]) => ({
    module: name,
    ...data,
  }));

  return JSON.stringify({ source: 'modules', modules: moduleReports, totalFiles: Object.keys(files).length }, null, 2);
}

function evaluateMilestone(
  title: string,
  patterns: string[],
  files: Record<string, any>,
  projectRoot: string
): MilestoneProgress {
  const filesFound: string[] = [];
  let symbolsCount = 0;
  let todosCount = 0;

  const filePaths = Object.keys(files);
  for (const p of filePaths) {
    // Simple matching against patterns
    const match = patterns.some(pat => {
      if (pat.includes('*')) {
        const regex = new RegExp('^' + pat.replace(/\./g, '\\.').replace(/\*/g, '.*') + '$');
        return regex.test(p);
      }
      return p === pat || p.startsWith(pat);
    });

    if (match) {
      filesFound.push(p);
      const entry = files[p];
      if (entry) {
        symbolsCount += (entry.symbols || []).length;
        todosCount += (entry.todos || []).length;
      }
    }
  }

  return {
    title,
    patterns,
    evidence: {
      filesFound,
      symbolsCount,
      todosCount,
    },
  };
}
