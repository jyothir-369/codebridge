import * as fs from 'node:fs';
import * as path from 'node:path';
import * as crypto from 'node:crypto';
import { readProjectFile } from '../workspace/reader.js';
import { searchCode } from '../workspace/search.js';
import { enforceBudget } from '../context/budget.js';
import { isValidCalendarIso } from '../memory/snapshot.js';

export interface ExecutionStep {
  id: string;
  title: string;
  action: string;
  status: 'pending' | 'running' | 'success' | 'failed' | 'skipped';
  output?: string;
  error?: string;
}

export interface ExecutionRun {
  version: number;
  id: string;
  projectRoot?: string;
  planPath?: string;
  title: string;
  startedAt: string;
  completedAt?: string;
  status: 'running' | 'completed' | 'failed' | 'interrupted';
  steps: ExecutionStep[];
  interrupted?: boolean;
}

export interface ExecutionDiagnostic {
  line: number;
  error: string;
}

const MAX_FIELD_LENGTH = 1024;
const MAX_OUTPUT_LENGTH = 100 * 1024;

// Per-project execution log lock.
//
// Lock protocol (all operations on the same filesystem path):
//  - acquire: atomic mkdirSync(lockPath) (fails with EEXIST when held).
//  - ownership: the holder writes an `owner.json` file inside the lock dir
//    containing a random token + pid. Release only removes the lock when the
//    token on disk still matches the holder's token, so a process can never
//    delete another process's active lock.
//  - stale recovery: a lock whose owner.json says it belongs to a dead pid
//    (or that has no owner.json and is older than the grace period) is
//    considered stale. A live owner is never evicted merely because its
//    operation runs longer than a fixed duration; ownership/pid liveness is
//    checked instead of age alone.
const LOCK_OWNER_FILE = 'owner.json';
const LOCK_STALE_GRACE_MS = 2000;
const LOCK_ACQUIRE_TIMEOUT_MS = 30000;
const LOCK_RETRY_SLEEP_MS = 5;

export interface ProjectLockHandle {
  lockPath: string;
  token: string;
}

function sleepSync(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

function isProcessAlive(pid: number): boolean {
  if (!Number.isFinite(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err: any) {
    // EPERM means the process exists but belongs to another user.
    return err?.code === 'EPERM';
  }
}

interface LockOwnerRecord {
  token: string;
  pid: number;
  createdAt: number;
}

function readLockOwner(lockPath: string): LockOwnerRecord | null {
  try {
    const raw = fs.readFileSync(path.join(lockPath, LOCK_OWNER_FILE), 'utf8');
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed.token === 'string' && typeof parsed.pid === 'number') {
      return {
        token: parsed.token,
        pid: parsed.pid,
        createdAt: typeof parsed.createdAt === 'number' ? parsed.createdAt : 0,
      };
    }
    return null;
  } catch {
    return null;
  }
}

function isLockStale(lockPath: string, stat: fs.Stats): boolean {
  const owner = readLockOwner(lockPath);
  if (owner) {
    // The owner is alive: never evict due to age. Long-running operations keep their lock.
    if (owner.pid === process.pid || isProcessAlive(owner.pid)) {
      return false;
    }
    return true; // owner process is gone -> stale
  }
  // Owner metadata is missing or unreadable. Only treat as stale after the grace period
  // so a freshly-created lock whose owner.json is still being written is not stolen.
  return Date.now() - stat.mtimeMs > LOCK_STALE_GRACE_MS;
}

function tryRestoreQuarantine(codebridgeDir: string, quarantinePath: string): void {
  try {
    const lockPath = path.join(codebridgeDir, 'execution.lock');
    fs.mkdirSync(lockPath);
    try {
      const qOwnerPath = path.join(quarantinePath, LOCK_OWNER_FILE);
      const lOwnerPath = path.join(lockPath, LOCK_OWNER_FILE);
      if (fs.existsSync(qOwnerPath)) {
        fs.renameSync(qOwnerPath, lOwnerPath);
      }
      fs.rmSync(quarantinePath, { recursive: true, force: true });
    } catch {
      try { fs.rmdirSync(lockPath); } catch {}
    }
  } catch (err: any) {
    if (err?.code === 'EEXIST') {
      // lockPath already exists (replacement lock created by another process)!
      // Leave quarantine intact without overwriting or deleting replacement lock.
    } else {
      // Other error / restoration failure: leave unverified quarantine intact without deletion.
    }
  }
}

export interface ProjectLockTestHooks {
  onQuarantineCreated?: (quarantinePath: string, lockPath: string) => void;
  onLockAttempt?: (lockPath: string) => void;
  onLockContention?: (lockPath: string) => void;
  onContention?: (lockPath: string) => void;
}

export function _acquireProjectLockForTesting(codebridgeDir: string, testHooks?: ProjectLockTestHooks): ProjectLockHandle {
  return acquireProjectLock(codebridgeDir, testHooks);
}

function acquireProjectLock(codebridgeDir: string, testHooks?: ProjectLockTestHooks): ProjectLockHandle {
  const lockPath = path.join(codebridgeDir, 'execution.lock');
  const token = crypto.randomUUID();
  const owner: LockOwnerRecord = { token, pid: process.pid, createdAt: Date.now() };
  const start = Date.now();

  while (true) {
    if (testHooks?.onLockAttempt) {
      testHooks.onLockAttempt(lockPath);
    }
    try {
      fs.mkdirSync(lockPath);
      // We own the lock now; write ownership metadata.
      try {
        fs.writeFileSync(path.join(lockPath, LOCK_OWNER_FILE), JSON.stringify(owner), 'utf8');
      } catch (err) {
        // If metadata cannot be written we cannot safely prove ownership; release and fail.
        try { fs.rmdirSync(lockPath); } catch {}
        throw err;
      }
      return { lockPath, token };
    } catch (err: any) {
      if (err?.code !== 'EEXIST') {
        throw err;
      }
      if (testHooks?.onLockContention) {
        testHooks.onLockContention(lockPath);
      }
      if (testHooks?.onContention) {
        testHooks.onContention(lockPath);
      }
      try {
        const stat = fs.statSync(lockPath);
        const staleOwner = readLockOwner(lockPath);
        if (isLockStale(lockPath, stat)) {
          const recheck = readLockOwner(lockPath);
          const ownedByLiveProcess = recheck ? (recheck.pid === process.pid || isProcessAlive(recheck.pid)) : false;
          const sameStaleOwner = (recheck === null && staleOwner === null) ||
                                 (recheck !== null && staleOwner !== null && recheck.token === staleOwner.token && recheck.pid === staleOwner.pid);
          if (!ownedByLiveProcess && sameStaleOwner) {
            // Re-verify immediately before removal to prevent TOCTOU race (stale-lock safety)
            const finalCheck = readLockOwner(lockPath);
            const stillSame = (finalCheck === null && staleOwner === null) ||
                              (finalCheck !== null && staleOwner !== null && finalCheck.token === staleOwner.token && finalCheck.pid === staleOwner.pid);
            if (stillSame) {
              // Reclamation Protocol: Atomic rename of observed stale lock to a unique quarantine path,
              // followed by verification of the moved owner before cleanup. If ownership changes, restore safely.
              const quarantinePath = path.join(codebridgeDir, `execution.lock.quarantine.${crypto.randomUUID()}`);
              try {
                fs.renameSync(lockPath, quarantinePath);
                if (testHooks?.onQuarantineCreated) {
                  testHooks.onQuarantineCreated(quarantinePath, lockPath);
                }
                const quarantinedOwner = readLockOwner(quarantinePath);
                const isStillStaleOwner = (quarantinedOwner === null && staleOwner === null) ||
                                          (quarantinedOwner !== null && staleOwner !== null && quarantinedOwner.token === staleOwner.token && quarantinedOwner.pid === staleOwner.pid);
                const quarantineLive = quarantinedOwner ? (quarantinedOwner.pid === process.pid || isProcessAlive(quarantinedOwner.pid)) : false;

                if (isStillStaleOwner && !quarantineLive) {
                  // Verified dead stale lock: safe to remove quarantine (never recursively delete unverified lock)
                  fs.rmSync(quarantinePath, { recursive: true, force: true });
                } else {
                  // Ownership changed or live process holds it: never delete unverified/live quarantine.
                  tryRestoreQuarantine(codebridgeDir, quarantinePath);
                }
              } catch {
                // Catch handler must NEVER delete an unverified quarantine. Leave quarantine intact.
              }
              continue;
            }
          }
        }
      } catch {
        // Lock vanished between EEXIST and stat; retry.
        continue;
      }
      if (Date.now() - start > LOCK_ACQUIRE_TIMEOUT_MS) {
        throw new Error(`lock_timeout: Unable to acquire execution lock at ${lockPath}`);
      }
      sleepSync(LOCK_RETRY_SLEEP_MS);
    }
  }
}

function releaseProjectLock(handle: ProjectLockHandle): void {
  try {
    const owner = readLockOwner(handle.lockPath);
    if (owner && owner.token === handle.token) {
      fs.rmSync(handle.lockPath, { recursive: true, force: true });
    }
    // If the token does not match we are not the owner: never delete someone else's lock.
  } catch {
    // Best-effort release; never throw from cleanup.
  }
}

export function createExecutionRun(
  projectRoot: string,
  title: string,
  stepInputs: Array<{ title: string; action: string }>,
  planPath?: string
): ExecutionRun {
  const resolvedRoot = path.resolve(projectRoot);
  const id = 'exec-' + crypto.randomUUID();
  const steps: ExecutionStep[] = stepInputs.map((s, index) => ({
    id: `step-${index + 1}`,
    title: (s.title || '').slice(0, MAX_FIELD_LENGTH),
    action: (s.action || '').slice(0, MAX_FIELD_LENGTH),
    status: 'pending',
  }));

  const run: ExecutionRun = {
    version: 2,
    id,
    projectRoot: resolvedRoot,
    ...(planPath ? { planPath: planPath.slice(0, MAX_FIELD_LENGTH) } : {}),
    title: (title || 'Untitled Run').slice(0, MAX_FIELD_LENGTH),
    startedAt: new Date().toISOString(),
    status: 'running',
    steps,
  };

  persistExecutionRun(resolvedRoot, run);
  return run;
}

export function persistExecutionRun(projectRoot: string, run: ExecutionRun, testHooks?: ProjectLockTestHooks): void {
  try {
    const resolvedRoot = path.resolve(projectRoot);
    if (!resolvedRoot || typeof resolvedRoot !== 'string' || !resolvedRoot.trim().length) {
      throw new Error(`persistence_error: Missing or invalid projectRoot: "${projectRoot}"`);
    }
    const codebridgeDir = path.join(resolvedRoot, '.codebridge');
    if (!fs.existsSync(codebridgeDir)) {
      fs.mkdirSync(codebridgeDir, { recursive: true });
    }
    const filePath = path.join(codebridgeDir, 'execution.jsonl');

    // Acquire the shared per-project execution lock (with stale-lock recovery
    // and ownership checks) before touching the log.
    const lockHandle = acquireProjectLock(codebridgeDir, testHooks);

    try {
      // Strict validation of required fields without defaulting startedAt, step IDs, or statuses
      if (!run || typeof run !== 'object') {
        throw new Error('validation_error: ExecutionRun must be a non-null object');
      }
      if (typeof run.id !== 'string' || !run.id.trim()) {
        throw new Error('validation_error: Missing or invalid required field id');
      }
      if (typeof run.title !== 'string') {
        throw new Error('validation_error: Missing or invalid required field title');
      }
      if (typeof run.startedAt !== 'string' || !isValidCalendarIso(run.startedAt)) {
        throw new Error(`validation_error: Missing or invalid calendar-valid ISO startedAt: "${run.startedAt}"`);
      }
      if (run.completedAt !== undefined && (typeof run.completedAt !== 'string' || !isValidCalendarIso(run.completedAt))) {
        throw new Error(`validation_error: Invalid calendar-valid ISO completedAt timestamp: "${run.completedAt}"`);
      }
      if (typeof run.status !== 'string' || !['running', 'completed', 'failed', 'interrupted'].includes(run.status)) {
        throw new Error(`validation_error: Missing or invalid status: "${run.status}"`);
      }
      if (!Array.isArray(run.steps)) {
        throw new Error('validation_error: steps must be an array');
      }

      const validatedSteps: ExecutionStep[] = [];
      for (let idx = 0; idx < run.steps.length; idx++) {
        const s = run.steps[idx];
        if (!s || typeof s !== 'object' || Array.isArray(s)) {
          throw new Error(`validation_error: Step at index ${idx} must be an object`);
        }
        if (typeof s.id !== 'string' || !s.id.trim()) {
          throw new Error(`validation_error: Missing or invalid step id at index ${idx}`);
        }
        if (typeof s.title !== 'string') {
          throw new Error(`validation_error: Missing or invalid step title at index ${idx}`);
        }
        if (typeof s.action !== 'string') {
          throw new Error(`validation_error: Missing or invalid step action at index ${idx}`);
        }
        if (typeof s.status !== 'string' || !['pending', 'running', 'success', 'failed', 'skipped'].includes(s.status)) {
          throw new Error(`validation_error: Missing or invalid step status at index ${idx}: "${s.status}"`);
        }
        validatedSteps.push({
          id: s.id,
          title: s.title,
          action: s.action,
          status: s.status,
          ...(s.output !== undefined ? { output: String(s.output).slice(0, MAX_OUTPUT_LENGTH) } : {}),
          ...(s.error !== undefined ? { error: String(s.error).slice(0, MAX_OUTPUT_LENGTH) } : {}),
        });
      }

      const record: ExecutionRun = {
        version: 2,
        id: run.id.slice(0, 256),
        projectRoot: resolvedRoot,
        ...(run.planPath ? { planPath: String(run.planPath).slice(0, MAX_FIELD_LENGTH) } : {}),
        title: run.title.slice(0, MAX_FIELD_LENGTH),
        startedAt: run.startedAt,
        ...(run.completedAt ? { completedAt: run.completedAt } : {}),
        status: run.status,
        steps: validatedSteps,
        ...(run.interrupted !== undefined ? { interrupted: Boolean(run.interrupted) } : {}),
      };

      // Enforce physical LF (Unix \n only, 0x0A) JSONL delimiter — no CRLF, no literal "\\n".
      const line = JSON.stringify(record) + '\n';
      if (Buffer.byteLength(line, 'utf8') > 1024 * 1024) {
        throw new Error('too_large: Execution run record exceeds 1MB line limit');
      }

      // Transition-level idempotency: prevent duplicate identical consecutive state entries
      if (fs.existsSync(filePath)) {
        try {
          const stats = fs.statSync(filePath);
          if (stats.size < 10 * 1024 * 1024) {
            const content = fs.readFileSync(filePath, 'utf-8');
            const rawLines = content.split('\n').filter(l => l.trim().length > 0);
            if (rawLines.length > 0) {
              const lastLine = rawLines[rawLines.length - 1];
              try {
                const lastParsed = JSON.parse(lastLine!);
                if (lastParsed && lastParsed.id === record.id) {
                  const { startedAt: _, completedAt: __, ...restLast } = lastParsed;
                  const { startedAt: ___, completedAt: ____, ...restRecord } = record;
                  if (JSON.stringify(restLast) === JSON.stringify(restRecord)) {
                    return; // Duplicate state - skip appending (idempotent)
                  }
                }
              } catch {}
            }
          }
        } catch {}
      }

      fs.appendFileSync(filePath, line, 'utf8');
    } finally {
      releaseProjectLock(lockHandle);
    }
  } catch (err: any) {
    if (err.message && (err.message.startsWith('too_large') || err.message.startsWith('validation_error'))) {
      throw err;
    }
    throw new Error(`persistence_error: Failed to persist execution run: ${err?.message || err}`);
  }
}

export async function executeWithTimeout<T>(
  fn: (signal: AbortSignal) => Promise<T>,
  timeoutMs: number = 10000,
  externalSignal?: AbortSignal
): Promise<T> {
  const controller = new AbortController();
  const signal = controller.signal;

  let abortHandler: (() => void) | undefined;
  if (externalSignal) {
    if (externalSignal.aborted) {
      throw new Error('aborted: Operation aborted');
    }
    abortHandler = () => controller.abort();
    externalSignal.addEventListener('abort', abortHandler, { once: true });
  }

  let timer: NodeJS.Timeout;
  const timeoutPromise = new Promise<never>((_, reject) => {
    timer = setTimeout(() => {
      controller.abort();
      reject(new Error(`timeout: Execution action timed out after ${timeoutMs}ms`));
    }, timeoutMs);
  });

  try {
    return await Promise.race([fn(signal), timeoutPromise]);
  } finally {
    clearTimeout(timer!);
    if (externalSignal && abortHandler) {
      externalSignal.removeEventListener('abort', abortHandler);
    }
  }
}

export interface WorkflowTestHooks {
  controlledActionResolver?: (resolver: (val: any) => void) => void;
  onRunCaptured?: (run: ExecutionRun) => void;
}

export async function runWorkflow(
  projectRoot: string,
  title: string,
  stepInputs: Array<{ title: string; action: string }>,
  planPath?: string,
  signal?: AbortSignal,
  testHooks?: WorkflowTestHooks
): Promise<ExecutionRun> {
  const resolvedRoot = path.resolve(projectRoot);
  if (signal?.aborted) {
    throw new Error('aborted: Workflow aborted before start');
  }

  const run = createExecutionRun(resolvedRoot, title, stepInputs, planPath);
  if (testHooks?.onRunCaptured) {
    testHooks.onRunCaptured(run);
  }

  if (planPath) {
    const fullPlanPath = path.resolve(resolvedRoot, planPath);
    if (!fs.existsSync(fullPlanPath)) {
      run.status = 'failed';
      for (const s of run.steps) {
        s.status = 'skipped';
      }
      persistExecutionRun(resolvedRoot, run);
      throw new Error(`not_found: Plan file not found at ${planPath}`);
    }
  }

  for (const step of run.steps) {
    if (signal?.aborted) {
      run.status = 'interrupted';
      run.interrupted = true;
      run.completedAt = new Date().toISOString();
      step.status = 'skipped';
      persistExecutionRun(resolvedRoot, run);
      throw new Error('aborted: Workflow aborted during execution');
    }

    step.status = 'running';
    persistExecutionRun(resolvedRoot, run);
    try {
      const action = step.action.trim();
      const timeoutMatch = action.match(/timeout_(\d+):/);
      const timeoutMsFromAction = timeoutMatch ? parseInt(timeoutMatch[1]!, 10) : 0;
      const sleepMatch = action.startsWith('sleep:') ? parseInt(action.replace('sleep:', '').trim(), 10) : 0;
      const timeoutLimit = timeoutMsFromAction > 0 ? timeoutMsFromAction : (sleepMatch > 0 ? Math.min(sleepMatch, 2000) : 10000);

      await executeWithTimeout(async (actSignal) => {
        if (actSignal.aborted) {
          throw new Error('aborted: Action aborted');
        }
        if (action.startsWith('fail_')) {
          throw new Error(`Execution failed intentionally for action: ${action}`);
        } else if (action.startsWith('read:')) {
          const filePath = action.replace('read:', '').trim();
          const res = readProjectFile(resolvedRoot, filePath);
          if (res.error) {
            throw new Error(`file_read_failed: ${res.error} for path ${filePath}`);
          }
          const budgetedOutput = enforceBudget(`Successfully read file ${filePath} (${res.size} bytes)\n${res.content || ''}`, undefined, 10000);
          step.output = budgetedOutput.text;
        } else if (action.startsWith('search:')) {
          const query = action.replace('search:', '').trim();
          const results = searchCode(resolvedRoot, query, false);
          const budgetedOutput = enforceBudget(`Search query "${query}" found ${results.matches.length} matches`, undefined, 10000);
          step.output = budgetedOutput.text;
        } else if (action.startsWith('diagnostics')) {
          const { getDiagnostics } = await import('../workspace/diagnostics.js');
          const diags = getDiagnostics(resolvedRoot);
          step.output = `Retrieved ${diags.length} diagnostics from workspace`;
        } else if (action.startsWith('check_plan')) {
          if (!planPath) {
            throw new Error('bad_args: check_plan action requires a planPath');
          }
          const fullPlanPath = path.resolve(resolvedRoot, planPath);
          const content = fs.readFileSync(fullPlanPath, 'utf-8');
          if (!content.trim()) {
            throw new Error('invalid_plan: Plan file is empty');
          }
          step.output = `Plan verified successfully at ${planPath}`;
        } else if (action.startsWith('sleep:')) {
          const ms = parseInt(action.replace('sleep:', '').trim(), 10) || 100;
          await new Promise((resolve, reject) => {
            let t: NodeJS.Timeout;
            const abortListener = () => {
              if (t) clearTimeout(t);
              actSignal.removeEventListener('abort', abortListener);
              reject(new Error('aborted: Sleep aborted'));
            };
            if (actSignal.aborted) {
              return reject(new Error('aborted: Sleep aborted'));
            }
            actSignal.addEventListener('abort', abortListener, { once: true });
            t = setTimeout(() => {
              actSignal.removeEventListener('abort', abortListener);
              resolve(undefined);
            }, ms);
          });
          step.output = `Slept for ${ms}ms`;
        } else if (action.includes('pending_action')) {
          await new Promise((resolve, reject) => {
            if (testHooks?.controlledActionResolver) {
              testHooks.controlledActionResolver(resolve);
            }
            const abortListener = () => {
              actSignal.removeEventListener('abort', abortListener);
              reject(new Error('aborted: Action aborted'));
            };
            if (actSignal.aborted) {
              return reject(new Error('aborted: Action aborted'));
            }
            actSignal.addEventListener('abort', abortListener, { once: true });
          });
          if (actSignal.aborted) {
            throw new Error('aborted: Action aborted');
          }
          step.output = 'Pending action completed';
        } else if (action.includes('non_cooperative_pending')) {
          await new Promise((resolve) => {
            if (testHooks?.controlledActionResolver) {
              testHooks.controlledActionResolver(resolve);
            }
            // Deliberately ignores AbortSignal and installs no abort listener that rejects.
          });
          if (signal?.aborted || actSignal.aborted) {
            return;
          }
          step.output = 'Non-cooperative pending action completed';
        } else {
          throw new Error(`unsupported_action: Unsupported execution action: ${action}`);
        }
      }, timeoutLimit, signal);

      if (signal?.aborted) {
        run.status = 'interrupted';
        run.interrupted = true;
        run.completedAt = new Date().toISOString();
        persistExecutionRun(resolvedRoot, run);
        throw new Error('aborted: Workflow aborted after action');
      }

      step.status = 'success';
    } catch (err: any) {
      step.status = 'failed';
      const errText = err?.message || String(err);
      const budgetedErr = enforceBudget(errText, undefined, 2000);
      step.error = budgetedErr.text;
      if (signal?.aborted || errText.includes('aborted')) {
        run.status = 'interrupted';
        run.interrupted = true;
      } else {
        run.status = 'failed';
      }
      run.completedAt = new Date().toISOString();
      persistExecutionRun(resolvedRoot, run);
      if (signal?.aborted || errText.includes('aborted')) {
        throw err;
      }
      break;
    }
    persistExecutionRun(resolvedRoot, run);
  }

  if (run.status === 'running') {
    run.status = 'completed';
  }
  run.completedAt = new Date().toISOString();

  persistExecutionRun(resolvedRoot, run);
  return run;
}

export interface RecoveryTestHooks {
  onLockAcquired?: (lockPath: string) => void;
}

export function loadExecutionRunsWithDiagnostics(
  projectRoot: string,
  testHooks?: RecoveryTestHooks
): { runs: ExecutionRun[]; diagnostics: ExecutionDiagnostic[] } {
  const resolvedRoot = path.resolve(projectRoot);
  const diagnostics: ExecutionDiagnostic[] = [];
  const runsMap = new Map<string, ExecutionRun>();

  let lockHandle: ProjectLockHandle | undefined;
  try {
    const filePath = path.join(resolvedRoot, '.codebridge', 'execution.jsonl');
    if (!fs.existsSync(path.join(resolvedRoot, '.codebridge'))) {
      return { runs: [], diagnostics: [] };
    }
    if (!fs.existsSync(filePath)) {
      return { runs: [], diagnostics: [] };
    }

    const stat = fs.statSync(filePath);
    if (stat.size > 20 * 1024 * 1024) {
      throw new Error('too_large: Execution log file exceeds 20MB size limit');
    }

    // Hold the shared per-project lock across read + recovery rewrite so recovery
    // cannot overwrite a concurrent append. persistExecutionRun uses the same
    // lock, making read-modify-write atomic against appenders.
    lockHandle = acquireProjectLock(path.join(resolvedRoot, '.codebridge'));
    if (testHooks?.onLockAcquired) {
      testHooks.onLockAcquired(lockHandle.lockPath);
    }

    const content = fs.readFileSync(filePath, 'utf-8');
    const unquoted = content.replace(/"([^"\\]|\\.)*"/g, '');
    if (/\\n/.test(unquoted)) {
      if (diagnostics.length < 100) {
        diagnostics.push({ line: 0, error: 'Invalid execution log: literal \\n delimiter outside string contents not allowed' });
      }
      throw new Error('validation_error: Literal \\n delimiter outside string contents not allowed in JSONL');
    }
    const lines = content.split(/\r?\n/);

    lines.forEach((line, index) => {
      const trimmed = line.trim();
      if (!trimmed) return;

      const lineNum = index + 1;

      const unquotedLine = trimmed.replace(/"([^"\\]|\\.)*"/g, '');
      if (/\\n/.test(unquotedLine)) {
        if (diagnostics.length < 100) {
          diagnostics.push({ line: lineNum, error: 'Invalid execution record schema: literal \\n delimiter outside string contents' });
        }
        return;
      }

      // Enforce per-line 1MB limit
      if (Buffer.byteLength(trimmed, 'utf8') > 1024 * 1024) {
        if (diagnostics.length < 100) {
          diagnostics.push({ line: lineNum, error: 'Execution record line exceeds 1MB size limit' });
        }
        return;
      }

      try {
        const parsed = JSON.parse(trimmed);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: 'Invalid execution record schema: must be a non-null object' });
          }
          return;
        }

        // Require explicit valid integer version 1 or 2
        const version = parsed.version;
        if (version === undefined || typeof version !== 'number' || !Number.isInteger(version) || (version !== 1 && version !== 2)) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: `Invalid execution record schema: missing or invalid integer version (1 or 2): ${version}` });
          }
          return;
        }

        // Require projectRoot ownership
        if (typeof parsed.projectRoot !== 'string' || !parsed.projectRoot.trim().length) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: 'Invalid execution record schema: missing projectRoot' });
          }
          return;
        }

        const resolvedRunRoot = path.resolve(parsed.projectRoot);
        if (resolvedRunRoot !== resolvedRoot) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: `Execution record projectRoot ownership mismatch: record root ${resolvedRunRoot} does not match workspace root ${resolvedRoot}` });
          }
          return;
        }

        // Strict required fields validation without silent defaulting (including startedAt)
        if (typeof parsed.id !== 'string' || !parsed.id.trim()) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: 'Invalid execution record schema: missing or invalid required field id' });
          }
          return;
        }
        if (typeof parsed.title !== 'string') {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: 'Invalid execution record schema: missing or invalid required field title' });
          }
          return;
        }
        if (typeof parsed.startedAt !== 'string' || !isValidCalendarIso(parsed.startedAt)) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: 'Invalid execution record schema: missing or invalid calendar-valid ISO startedAt' });
          }
          return;
        }
        if (parsed.completedAt !== undefined && (typeof parsed.completedAt !== 'string' || !isValidCalendarIso(parsed.completedAt))) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: 'Invalid execution record schema: invalid calendar-valid ISO completedAt timestamp' });
          }
          return;
        }
        if (typeof parsed.status !== 'string' || !['running', 'completed', 'failed', 'interrupted'].includes(parsed.status)) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: `Invalid execution record schema: missing or invalid status: ${parsed.status}` });
          }
          return;
        }
        if (!Array.isArray(parsed.steps)) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: 'Invalid execution record schema: steps must be an array' });
          }
          return;
        }

        // Validate each step object strictly without silent defaults
        const validatedSteps: ExecutionStep[] = [];
        let stepsValid = true;
        for (let sIdx = 0; sIdx < parsed.steps.length; sIdx++) {
          const s = parsed.steps[sIdx];
          if (!s || typeof s !== 'object' || Array.isArray(s)) {
            stepsValid = false;
            break;
          }
          if (typeof s.id !== 'string' || !s.id.trim() ||
              typeof s.title !== 'string' || !s.title.trim() ||
              typeof s.action !== 'string' || !s.action.trim() ||
              typeof s.status !== 'string' || !['pending', 'running', 'success', 'failed', 'skipped'].includes(s.status)) {
            stepsValid = false;
            break;
          }
          validatedSteps.push({
            id: s.id,
            title: s.title,
            action: s.action,
            status: s.status,
            ...(typeof s.output === 'string' ? { output: s.output } : {}),
            ...(typeof s.error === 'string' ? { error: s.error } : {}),
          });
        }

        if (!stepsValid) {
          if (diagnostics.length < 100) {
            diagnostics.push({ line: lineNum, error: 'Invalid execution record schema: malformed step object or missing required step fields' });
          }
          return;
        }

        const run: ExecutionRun = {
          version,
          id: parsed.id,
          projectRoot: resolvedRoot,
          planPath: typeof parsed.planPath === 'string' ? parsed.planPath : undefined,
          title: parsed.title,
          startedAt: parsed.startedAt,
          completedAt: parsed.completedAt,
          status: parsed.status,
          steps: validatedSteps,
          ...(parsed.interrupted === true ? { interrupted: true } : {}),
        };

        runsMap.set(run.id, run);
      } catch {
        if (diagnostics.length < 100) {
          diagnostics.push({ line: lineNum, error: `JSON parse error: malformed execution record` });
        }
      }
    });

    const runs: ExecutionRun[] = [];
    let recoveredInterrupted = false;
    for (const run of runsMap.values()) {
      if (run.status === 'running') {
        run.status = 'interrupted';
        run.interrupted = true;
        if (!run.completedAt) {
          run.completedAt = new Date().toISOString();
        }
        recoveredInterrupted = true;
      }
      runs.push(run);
    }

    if (recoveredInterrupted) {
      try {
        const filePath = path.join(resolvedRoot, '.codebridge', 'execution.jsonl');
        // Strict LF bytes for recovery rewrite
        const lines = runs.map(r => JSON.stringify(r)).join('\n') + '\n';
        fs.writeFileSync(filePath, lines, 'utf-8');
      } catch {}
    }

    return { runs, diagnostics };
  } catch (err: any) {
    if (err.message && (err.message.startsWith('too_large') || err.message.startsWith('lock_timeout'))) {
      throw err;
    }
    throw new Error(`load_error: Failed to load execution runs: ${err?.message || err}`);
  } finally {
    if (lockHandle) {
      releaseProjectLock(lockHandle);
    }
  }
}

export function loadExecutionRuns(projectRoot: string, testHooks?: RecoveryTestHooks): ExecutionRun[] {
  return loadExecutionRunsWithDiagnostics(projectRoot, testHooks).runs;
}

export function _testQuarantineRestoration(
  codebridgeDir: string,
  createReplacementLock: boolean
): { quarantinePath: string; lockPathExists: boolean; replacementToken?: string | undefined } {
  const lockPath = path.join(codebridgeDir, 'execution.lock');
  fs.mkdirSync(lockPath, { recursive: true });
  const initialOwner = { token: 'initial-stale-token', pid: 999999, createdAt: Date.now() - 10000 };
  fs.writeFileSync(path.join(lockPath, LOCK_OWNER_FILE), JSON.stringify(initialOwner), 'utf8');

  const quarantinePath = path.join(codebridgeDir, `execution.lock.quarantine.${crypto.randomUUID()}`);
  fs.renameSync(lockPath, quarantinePath);

  if (createReplacementLock) {
    fs.mkdirSync(lockPath, { recursive: true });
    fs.writeFileSync(path.join(lockPath, LOCK_OWNER_FILE), JSON.stringify({ token: 'replacement-token-xyz', pid: 888888, createdAt: Date.now() }), 'utf8');
  }

  const quarantinedOwner = readLockOwner(quarantinePath);
  const isStillStaleOwner = quarantinedOwner !== null && quarantinedOwner.token === initialOwner.token;
  const quarantineLive = false;

  if (isStillStaleOwner && !quarantineLive) {
    tryRestoreQuarantine(codebridgeDir, quarantinePath);
  }

  let replacementToken: string | undefined;
  if (fs.existsSync(lockPath)) {
    const rep = readLockOwner(lockPath);
    if (rep) replacementToken = rep.token;
  }

  return {
    quarantinePath,
    lockPathExists: fs.existsSync(lockPath),
    replacementToken,
  };
}

export function _testQuarantineRestorationFailure(codebridgeDir: string): { quarantinePath: string; exists: boolean; originalOwnerToken: string } {
  const lockPath = path.join(codebridgeDir, 'execution.lock');
  fs.mkdirSync(lockPath, { recursive: true });
  const initialOwner = { token: 'quarantine-fail-token-123', pid: 999999, createdAt: Date.now() - 10000 };
  fs.writeFileSync(path.join(lockPath, LOCK_OWNER_FILE), JSON.stringify(initialOwner), 'utf8');

  const quarantinePath = path.join(codebridgeDir, `execution.lock.quarantine.${crypto.randomUUID()}`);
  fs.renameSync(lockPath, quarantinePath);

  fs.writeFileSync(lockPath, 'blocking-file', 'utf8');

  tryRestoreQuarantine(codebridgeDir, quarantinePath);

  const quarantineExists = fs.existsSync(quarantinePath);
  const qOwner = readLockOwner(quarantinePath);

  return {
    quarantinePath,
    exists: quarantineExists && qOwner?.token === initialOwner.token,
    originalOwnerToken: qOwner?.token || '',
  };
}
