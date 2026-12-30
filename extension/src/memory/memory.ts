import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';

export interface MemoryNote {
  id: string;
  kind: 'note' | 'decision' | 'question' | 'brief';
  topic: string;
  note: string;
  files?: Record<string, string>; // path -> hash
  by: string;
  at: string;
  stale?: boolean;
}

export function getMemoryPath(projectRoot: string): string {
  return path.join(projectRoot, '.codebridge', 'memory.jsonl');
}

function atomicWrite(filePath: string, content: string): void {
  const dir = path.dirname(filePath);
  if (!fs.existsSync(dir)) {
    try {
      fs.mkdirSync(dir, { recursive: true });
    } catch (err: any) {
      throw new Error(`persistence_error: Failed to create directory ${dir}: ${err?.message || err}`);
    }
  }
  const tempPath = filePath + '.' + crypto.randomUUID() + '.tmp';
  try {
    fs.writeFileSync(tempPath, content, 'utf-8');
    fs.renameSync(tempPath, filePath);
  } catch (err: any) {
    try {
      if (fs.existsSync(tempPath)) fs.unlinkSync(tempPath);
    } catch {}
    throw new Error(`persistence_error: Failed to persist memory file ${filePath}: ${err?.message || err}`);
  }
}

export interface CorruptionWarning {
  file: string;
  line: number;
  content: string;
  reason: string;
}

const memoryCorruptionWarnings = new Map<string, CorruptionWarning[]>();

export function getMemoryCorruptionWarnings(projectRoot: string): CorruptionWarning[] {
  const resolvedRoot = path.resolve(projectRoot);
  return memoryCorruptionWarnings.get(resolvedRoot) || [];
}

export function validateMemoryFilePath(projectRoot: string, filePath: string): string {
  if (typeof filePath !== 'string' || !filePath.trim()) {
    throw new Error(`bad_args: Invalid file path '${filePath}'`);
  }
  if (path.isAbsolute(filePath)) {
    throw new Error(`bad_args: Absolute path '${filePath}' is not allowed in memory`);
  }
  const normalized = path.normalize(filePath);
  if (normalized.split(path.sep).includes('..') || filePath.includes('..')) {
    throw new Error(`bad_args: Traversal path '${filePath}' is not allowed in memory`);
  }
  const resolvedRoot = path.resolve(projectRoot);
  const resolvedPath = path.resolve(resolvedRoot, filePath);
  const rel = path.relative(resolvedRoot, resolvedPath);
  if (rel.startsWith('..') || path.isAbsolute(rel)) {
    throw new Error(`bad_args: Path '${filePath}' is outside project root`);
  }
  return rel.split(path.sep).join('/');
}

export function loadMemoryNotes(projectRoot: string): MemoryNote[] {
  const resolvedRoot = path.resolve(projectRoot);
  const p = getMemoryPath(resolvedRoot);
  const notes: MemoryNote[] = [];
  const warnings: CorruptionWarning[] = [];
  try {
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf-8');
      const lines = content.split(/\r?\n/);
      for (let i = 0; i < lines.length; i++) {
        const line = lines[i];
        if (!line) continue;
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string' && typeof parsed.topic === 'string') {
            notes.push(parsed as MemoryNote);
          } else {
            warnings.push({
              file: p,
              line: i + 1,
              content: trimmed,
              reason: 'Invalid memory note structure (missing id or topic)',
            });
          }
        } catch (err: any) {
          warnings.push({
            file: p,
            line: i + 1,
            content: trimmed,
            reason: `JSON parse error: ${err?.message || err}`,
          });
        }
      }
    }
  } catch (err: any) {
    throw new Error(`load_error: Failed to load memory notes from ${p}: ${err?.message || err}`);
  }
  memoryCorruptionWarnings.set(resolvedRoot, warnings);
  return notes;
}

export function saveMemoryNotes(projectRoot: string, notes: MemoryNote[]): void {
  const resolvedRoot = path.resolve(projectRoot);
  const p = getMemoryPath(resolvedRoot);
  const lines = notes.map(n => JSON.stringify(n));
  atomicWrite(p, lines.join('\n') + (lines.length > 0 ? '\n' : ''));
}

export function checkStale(note: MemoryNote, currentFiles: Record<string, { hash: string }>): boolean {
  if (!note.files || Object.keys(note.files).length === 0) {
    return false;
  }
  for (const [filePath, storedHash] of Object.entries(note.files)) {
    const curr = currentFiles[filePath];
    if (!curr || curr.hash !== storedHash) {
      return true;
    }
  }
  return false;
}

export function appendMemoryNote(
  projectRoot: string,
  input: {
    kind?: 'note' | 'decision' | 'question' | 'brief';
    topic: string;
    note: string;
    files?: string[];
    by?: string;
  },
  currentFiles: Record<string, { hash: string }>
): MemoryNote {
  const topic = String(input.topic || '').trim();
  const noteText = String(input.note || '').trim();

  if (!topic) {
    throw new Error('bad_args: Topic must not be empty');
  }
  if (!noteText) {
    throw new Error('bad_args: Note must not be empty');
  }
  if (topic.length > 80) {
    throw new Error('bad_args: Topic must be 80 characters or less');
  }
  if (noteText.length > 4000) {
    throw new Error('bad_args: Note must be 4000 characters or less');
  }

  const kind = input.kind || 'note';
  if (!['note', 'decision', 'question', 'brief'].includes(kind)) {
    throw new Error(`bad_args: Invalid memory kind: ${kind}`);
  }

  const by = input.by || 'claude';
  const at = new Date().toISOString();
  const id = 'n' + crypto.randomUUID().substring(0, 8);

  const resolvedRoot = path.resolve(projectRoot);
  const fileMap: Record<string, string> = {};
  if (Array.isArray(input.files)) {
    for (const f of input.files) {
      const validatedPath = validateMemoryFilePath(resolvedRoot, f);
      const entry = currentFiles[validatedPath] || currentFiles[f];
      if (entry) {
        fileMap[validatedPath] = entry.hash;
      } else {
        fileMap[validatedPath] = 'missing';
      }
    }
  }

  const newNote: MemoryNote = {
    id,
    kind,
    topic,
    note: noteText,
    ...(Object.keys(fileMap).length > 0 ? { files: fileMap } : {}),
    by,
    at,
  };

  const notes = loadMemoryNotes(resolvedRoot);
  notes.push(newNote);
  saveMemoryNotes(resolvedRoot, notes);

  return newNote;
}

export function searchMemoryNotes(
  notes: MemoryNote[],
  query?: string,
  topicFilter?: string,
  currentFiles: Record<string, { hash: string }> = {}
): MemoryNote[] {
  const q = query ? query.toLowerCase() : undefined;
  const tf = topicFilter ? topicFilter.toLowerCase() : undefined;

  const results: MemoryNote[] = [];
  for (const note of notes) {
    if (tf && !note.topic.toLowerCase().includes(tf)) {
      continue;
    }
    if (q) {
      const matchTopic = note.topic.toLowerCase().includes(q);
      const matchText = note.note.toLowerCase().includes(q);
      if (!matchTopic && !matchText) {
        continue;
      }
    }
    const stale = checkStale(note, currentFiles);
    results.push({ ...note, stale });
  }

  // Sort newest first
  results.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  return results;
}

export function getLatestBrief(notes: MemoryNote[]): MemoryNote | null {
  const briefs = notes.filter(n => n.kind === 'brief');
  if (briefs.length === 0) return null;
  briefs.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  return briefs[0] || null;
}

export function compactMemory(projectRoot: string): void {
  const resolvedRoot = path.resolve(projectRoot);
  const notes = loadMemoryNotes(resolvedRoot);
  const briefs = notes.filter(n => n.kind === 'brief');
  const decisions = notes.filter(n => n.kind === 'decision');
  const questions = notes.filter(n => n.kind === 'question');
  const otherNotes = notes.filter(n => n.kind === 'note');

  briefs.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  const latestBrief = briefs[0] ? [briefs[0]] : [];

  // Preserve decisions, unresolved questions, latest brief, and regular notes
  const compacted = [...latestBrief, ...decisions, ...questions, ...otherNotes];
  saveMemoryNotes(resolvedRoot, compacted);
}

export function deleteMemoryNote(projectRoot: string, noteId: string): void {
  const resolvedRoot = path.resolve(projectRoot);
  const notes = loadMemoryNotes(resolvedRoot);
  const filtered = notes.filter(n => n.id !== noteId);
  saveMemoryNotes(resolvedRoot, filtered);
}
