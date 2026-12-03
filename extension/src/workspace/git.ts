import * as cp from 'node:child_process';
import * as util from 'node:util';

const execFile = util.promisify(cp.execFile);

export interface GitCommitInfo {
  hash: string;
  author: string;
  date: string;
  message: string;
  files: string[];
}

export async function getGitHistory(rootPath: string, filePath?: string, since?: string, limit: number = 20): Promise<GitCommitInfo[]> {
  const args = ['log', `-n`, String(limit), '--name-only', '--format=COMMIT:%H|%an|%ad|%s', '--date=iso'];
  if (since) {
    args.push(`--since=${since}`);
  }
  if (filePath) {
    args.push('--', filePath);
  }

  try {
    const { stdout } = await execFile('git', args, { cwd: rootPath, timeout: 5000 });
    const commits: GitCommitInfo[] = [];
    const chunks = stdout.split('COMMIT:').filter(Boolean);

    for (const chunk of chunks) {
      const lines = chunk.split(/\r?\n/);
      const headerLine = lines[0] || '';
      const [hash = '', author = '', date = '', message = ''] = headerLine.split('|');
      const files = lines.slice(1).map(l => l.trim()).filter(Boolean);

      if (hash) {
        commits.push({
          hash,
          author,
          date,
          message,
          files,
        });
      }
    }

    return commits;
  } catch (err: any) {
    throw new Error(`Git error or git not installed: ${err.message}`);
  }
}
