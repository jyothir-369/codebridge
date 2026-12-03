import * as fs from 'node:fs';
import * as path from 'node:path';

export function savePlan(projectRoot: string, title: string, markdown: string): string {
  const plannerDir = path.join(projectRoot, '.planner');
  if (!fs.existsSync(plannerDir)) {
    try {
      fs.mkdirSync(plannerDir, { recursive: true });
    } catch {}
  }

  const slug = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '');

  const dateStr = new Date().toISOString().split('T')[0];
  const filename = `${dateStr}-${slug || 'plan'}.md`;
  const filePath = path.join(plannerDir, filename);
  const relPath = path.join('.planner', filename).replace(/\\/g, '/');

  if (fs.existsSync(filePath)) {
    throw new Error(`not_allowed: Plan file already exists at ${relPath}. Refusing to overwrite.`);
  }

  fs.writeFileSync(filePath, markdown, 'utf-8');
  return relPath;
}
