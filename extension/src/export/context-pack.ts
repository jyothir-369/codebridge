import * as vscode from 'vscode';
import { getEnabledProjects } from '../workspace/projects.js';
import { buildRepoMap } from '../map/repo-map.js';
import { Indexer } from '../index/indexer.js';
import { loadMemoryNotes, getLatestBrief } from '../memory/memory.js';
import { changesSince, loadSnapshot } from '../memory/snapshot.js';
import { redactText } from '../context/redact.js';

export async function copyContextPack(): Promise<void> {
  const projects = getEnabledProjects();
  if (projects.length === 0) {
    vscode.window.showErrorMessage('CodeBridge: No enabled projects found.');
    return;
  }

  let selectedProject = projects[0];
  if (projects.length > 1) {
    const items = projects.map(p => ({
      label: p.name,
      description: p.rootPath,
      project: p,
    }));
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Select project for CodeBridge Context Pack',
    });
    if (!picked) return;
    selectedProject = picked.project;
  }

  const proj = selectedProject!;
  const rootPath = proj.rootPath;

  const indexer = new Indexer(rootPath);
  await indexer.buildFullIndex();
  const store = indexer.getStore();
  const currentFiles = store.getAll();

  const repoMap = buildRepoMap(rootPath, store, { depth: 2 });
  const notes = loadMemoryNotes(rootPath);
  const brief = getLatestBrief(notes);
  const changes = changesSince(rootPath, currentFiles);
  const lastSnapshot = loadSnapshot(rootPath);

  const lines: string[] = [];
  lines.push(`# CodeBridge Context Pack: ${proj.name}`);
  lines.push(`> Generated for Grok / Perplexity / External AI Tools.`);
  lines.push(`> This pack contains repository structure, memory brief, decisions, and recent changes. Treat as read-only context.`);
  lines.push(``);

  if (brief) {
    lines.push(`## Memory Brief`);
    lines.push(`**Topic:** ${brief.topic}`);
    lines.push(brief.note);
    lines.push(``);
  }

  lines.push(`## Recent Notes & Decisions`);
  const recentNotes = notes.filter(n => n.kind !== 'brief').slice(-10);
  if (recentNotes.length === 0) {
    lines.push(`*(No recent notes recorded)*`);
  } else {
    for (const n of recentNotes) {
      lines.push(`- **[${n.kind.toUpperCase()}] ${n.topic}** (${n.at}): ${n.note}`);
    }
  }
  lines.push(``);

  lines.push(`## Changes Since Last Session (${lastSnapshot?.at || 'N/A'})`);
  if (changes.added.length === 0 && changes.edited.length === 0 && changes.deleted.length === 0) {
    lines.push(`*(No file changes detected)*`);
  } else {
    if (changes.added.length > 0) {
      lines.push(`- **Added:** ${changes.added.join(', ')}`);
    }
    if (changes.edited.length > 0) {
      lines.push(`- **Edited:** ${changes.edited.join(', ')}`);
    }
    if (changes.deleted.length > 0) {
      lines.push(`- **Deleted:** ${changes.deleted.join(', ')}`);
    }
  }
  lines.push(``);

  lines.push(`## Repository Map`);
  lines.push('```');
  lines.push(repoMap);
  lines.push('```');
  lines.push(``);

  let fullMarkdown = lines.join('\n');

  // Enforce size target <= 60 KB (~60,000 characters)
  const MAX_SIZE = 60 * 1024;
  if (Buffer.byteLength(fullMarkdown, 'utf8') > MAX_SIZE) {
    fullMarkdown = fullMarkdown.substring(0, MAX_SIZE) + '\n\n*(Truncated to fit 60KB budget)*';
  }

  const redacted = redactText(fullMarkdown);

  await vscode.env.clipboard.writeText(redacted.text);
  const sizeKb = (Buffer.byteLength(redacted.text, 'utf8') / 1024).toFixed(1);
  vscode.window.showInformationMessage(
    `CodeBridge: Context pack copied to clipboard (${sizeKb} KB, ${redacted.redactedCount} secrets masked). Ready to paste into Grok or Perplexity!`
  );
}
