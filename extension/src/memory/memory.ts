import * as fs from 'node:fs';
import * as path from 'node:path';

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

export function loadMemoryNotes(projectRoot: string): MemoryNote[] {
  const p = getMemoryPath(projectRoot);
  const notes: MemoryNote[] = [];
  try {
    if (fs.existsSync(p)) {
      const content = fs.readFileSync(p, 'utf-8');
      const lines = content.split(/\r?\n/);
      for (const line of lines) {
        const trimmed = line.trim();
        if (!trimmed) continue;
        try {
          const parsed = JSON.parse(trimmed);
          if (parsed && typeof parsed === 'object' && typeof parsed.id === 'string' && typeof parsed.topic === 'string') {
            notes.push(parsed as MemoryNote);
          }
        } catch {}
      }
    }
  } catch {}
  return notes;
}

export function saveMemoryNotes(projectRoot: string, notes: MemoryNote[]): void {
  try {
    const codebridgeDir = path.join(projectRoot, '.codebridge');
    if (!fs.existsSync(codebridgeDir)) {
      fs.mkdirSync(codebridgeDir, { recursive: true });
    }
    const p = getMemoryPath(projectRoot);
    const lines = notes.map(n => JSON.stringify(n));
    fs.writeFileSync(p, lines.join('\n') + (lines.length > 0 ? '\n' : ''), 'utf-8');
  } catch {}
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

  if (topic.length > 80) {
    throw new Error('bad_args: Topic must be 80 characters or less');
  }
  if (noteText.length > 4000) {
    throw new Error('bad_args: Note must be 4000 characters or less');
  }

  const kind = input.kind || 'note';
  const by = input.by || 'claude';
  const at = new Date().toISOString();
  const id = 'n' + Math.random().toString(16).substring(2, 8);

  const fileMap: Record<string, string> = {};
  if (Array.isArray(input.files)) {
    for (const f of input.files) {
      if (typeof f === 'string') {
        const entry = currentFiles[f];
        if (entry) {
          fileMap[f] = entry.hash;
        } else {
          fileMap[f] = 'unknown';
        }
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

  const notes = loadMemoryNotes(projectRoot);
  notes.push(newNote);
  saveMemoryNotes(projectRoot, notes);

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
  const notes = loadMemoryNotes(projectRoot);
  const briefs = notes.filter(n => n.kind === 'brief');
  const others = notes.filter(n => n.kind !== 'brief');

  if (briefs.length <= 1) return;

  briefs.sort((a, b) => new Date(b.at).getTime() - new Date(a.at).getTime());
  const latestBrief = briefs[0];
  const compacted = latestBrief ? [latestBrief, ...others] : others;
  saveMemoryNotes(projectRoot, compacted);
}

export function deleteMemoryNote(projectRoot: string, noteId: string): void {
  const notes = loadMemoryNotes(projectRoot);
  const filtered = notes.filter(n => n.id !== noteId);
  saveMemoryNotes(projectRoot, filtered);
}
