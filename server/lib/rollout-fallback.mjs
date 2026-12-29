import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_SESSIONS_ROOT = path.join(os.homedir(), '.codex', 'sessions');
const INDEX_TTL_MS = 5_000;
const TAIL_BYTES = 6 * 1024 * 1024; // 6 MiB tail covers recent turns even on 50+ MB mega-threads

let cachedIndex = null;
let scanningPromise = null;

function rolloutPattern(threadId) {
  const escaped = String(threadId).toLowerCase().replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?:^|[^0-9a-z])${escaped}(?:_[\\s\\S]*)?$`);
}

async function scanRolloutFiles(root = DEFAULT_SESSIONS_ROOT) {
  const files = [];
  const stack = [root];
  while (stack.length) {
    const dir = stack.pop();
    let entries;
    try {
      entries = await fs.readdir(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        stack.push(full);
      } else if (entry.name.toLowerCase().endsWith('.jsonl')) {
        files.push({ name: entry.name.toLowerCase(), path: full });
      }
    }
  }
  cachedIndex = { at: Date.now(), root, files };
  return files;
}

async function getRolloutFiles(root = DEFAULT_SESSIONS_ROOT) {
  if (cachedIndex && cachedIndex.root === root && Date.now() - cachedIndex.at < INDEX_TTL_MS) {
    return cachedIndex.files;
  }
  if (!scanningPromise) {
    scanningPromise = scanRolloutFiles(root).finally(() => {
      scanningPromise = null;
    });
  }
  return scanningPromise;
}

export async function findLatestRolloutFile(threadId, root = DEFAULT_SESSIONS_ROOT) {
  const pattern = rolloutPattern(threadId);
  const files = await getRolloutFiles(root);
  let newestPath = null;
  let newestMtime = -Infinity;
  for (const file of files) {
    const stem = file.name.slice(0, -'.jsonl'.length);
    if (!pattern.test(stem)) continue;
    let stat;
    try {
      stat = await fs.stat(file.path);
    } catch {
      continue;
    }
    if (stat.mtimeMs > newestMtime) {
      newestMtime = stat.mtimeMs;
      newestPath = file.path;
    }
  }
  return newestPath;
}

export async function getRolloutSizeStats(threadIds = [], root = DEFAULT_SESSIONS_ROOT) {
  const result = new Map();
  if (!Array.isArray(threadIds) || !threadIds.length) return result;
  const files = await getRolloutFiles(root);
  await Promise.all(
    threadIds.map(async (tid) => {
      const id = String(tid || '');
      if (!id) return;
      const pattern = rolloutPattern(id);
      let newestStat = null;
      let newestPath = null;
      for (const file of files) {
        const stem = file.name.slice(0, -'.jsonl'.length);
        if (!pattern.test(stem)) continue;
        let stat;
        try {
          stat = await fs.stat(file.path);
        } catch {
          continue;
        }
        if (!newestStat || stat.mtimeMs > newestStat.mtimeMs) {
          newestStat = stat;
          newestPath = file.path;
        }
      }
      if (newestStat) {
        result.set(id, {
          filePath: newestPath,
          sizeBytes: newestStat.size,
          sizeMB: Math.round((newestStat.size / (1024 * 1024)) * 10) / 10,
        });
      }
    }),
  );
  return result;
}

function extractTextFromContent(content) {
  if (!Array.isArray(content)) return '';
  return content
    .map((part) => (typeof part === 'string' ? part : part?.text || ''))
    .filter(Boolean)
    .join('\n')
    .trim();
}

function isBoilerplateUserContext(text) {
  const trimmed = String(text || '').trim();
  if (!trimmed) return true;
  if (trimmed.startsWith('# AGENTS.md instructions')) return true;
  if (trimmed.startsWith('<environment_context>')) return true;
  if (trimmed.startsWith('<INSTRUCTIONS>')) return true;
  if (trimmed.startsWith('<permissions instructions>')) return true;
  return false;
}

/**
 * Fallback thread reader directly from Codex's local rollout JSONL file on disk.
 * Used transparently when Codex Desktop's Named Pipe `read_thread` hits its 1 MiB
 * `DESKTOP_TOOL_RESPONSE_TOO_LARGE` limit on long-running / large sessions.
 */
export async function readThreadFromLocalRollout(
  threadId,
  { liveMeta = null, sessionsRoot = DEFAULT_SESSIONS_ROOT, maxTurns = 8 } = {},
) {
  const filePath = await findLatestRolloutFile(threadId, sessionsRoot);
  if (!filePath) return null;

  const stat = await fs.stat(filePath);
  const handle = await fs.open(filePath, 'r');
  let headerCwd = null;
  let tailText = '';
  try {
    // 1. Read first 32 KiB for session_meta (cwd)
    const headLen = Math.min(stat.size, 32 * 1024);
    if (headLen > 0) {
      const headBuf = Buffer.allocUnsafe(headLen);
      await handle.read(headBuf, 0, headLen, 0);
      const headLines = headBuf.toString('utf8').split('\n');
      for (const line of headLines.slice(0, 12)) {
        if (!line.trim()) continue;
        try {
          const rec = JSON.parse(line);
          if (rec?.type === 'session_meta' && rec?.payload?.cwd) {
            headerCwd = rec.payload.cwd;
            break;
          }
          if (rec?.type === 'turn_context' && rec?.payload?.cwd) {
            headerCwd = rec.payload.cwd;
            break;
          }
        } catch {}
      }
    }

    // 2. Read tail (up to 6 MiB) for recent turns
    const offset = Math.max(0, stat.size - TAIL_BYTES);
    const readLen = stat.size - offset;
    const tailBuf = Buffer.allocUnsafe(readLen);
    await handle.read(tailBuf, 0, readLen, offset);
    tailText = tailBuf.toString('utf8');
    if (offset > 0) {
      const nl = tailText.indexOf('\n');
      tailText = nl >= 0 ? tailText.slice(nl + 1) : '';
    }
  } finally {
    await handle.close();
  }

  const turns = [];
  let currentTurn = null;
  let fallbackTurnSeq = 0;

  const ensureTurn = (preferredId = null, initialStatus = 'inProgress') => {
    if (!currentTurn) {
      fallbackTurnSeq += 1;
      currentTurn = {
        id: preferredId ? String(preferredId) : `rollout-turn-${fallbackTurnSeq}`,
        status: initialStatus,
        items: [],
        _seenTexts: new Set(),
      };
      turns.push(currentTurn);
    } else if (preferredId && currentTurn.id.startsWith('rollout-turn-')) {
      currentTurn.id = String(preferredId);
    }
    return currentTurn;
  };

  for (const line of tailText.split('\n')) {
    if (!line.trim()) continue;
    let rec;
    try {
      rec = JSON.parse(line);
    } catch {
      continue;
    }
    const payload = rec?.payload || {};

    if (rec.type === 'turn_context' && payload.cwd) {
      headerCwd = payload.cwd;
      if (payload.turn_id && currentTurn && currentTurn.id.startsWith('rollout-turn-')) {
        currentTurn.id = String(payload.turn_id);
      }
      continue;
    }

    if (rec.type === 'event_msg') {
      const evType = payload.type;
      if (evType === 'task_started') {
        const tid = payload.turn_id ? String(payload.turn_id) : null;
        if (!currentTurn || (tid && currentTurn.id !== tid)) {
          fallbackTurnSeq += 1;
          currentTurn = {
            id: tid || `rollout-turn-${fallbackTurnSeq}`,
            status: 'inProgress',
            items: [],
            _seenTexts: new Set(),
          };
          turns.push(currentTurn);
        } else {
          currentTurn.status = 'inProgress';
        }
        continue;
      }

      if (evType === 'user_message') {
        const text = String(payload.message || '').trim();
        if (text && !isBoilerplateUserContext(text)) {
          const turn = ensureTurn(payload.turn_id || null, 'inProgress');
          const key = `u:${text.slice(0, 120)}`;
          if (!turn._seenTexts.has(key)) {
            turn._seenTexts.add(key);
            turn.items.push({ type: 'userMessage', content: [{ type: 'text', text }] });
          }
        }
        continue;
      }

      if (evType === 'agent_message') {
        const text = String(payload.message || '').trim();
        if (text) {
          const turn = ensureTurn(payload.turn_id || null, 'inProgress');
          const phase = payload.phase || 'commentary';
          const key = `a:${phase}:${text.slice(0, 120)}`;
          if (!turn._seenTexts.has(key)) {
            turn._seenTexts.add(key);
            turn.items.push({ type: 'agentMessage', phase, text });
          }
        }
        continue;
      }

      if (evType === 'item_completed') {
        const turn = ensureTurn(payload.turn_id || null, 'inProgress');
        const itemType = String(payload.item?.type || '').replace(/[^a-z]/gi, '').toLowerCase();
        if (itemType === 'commandexecution') {
          turn.items.push({ type: 'commandExecution', status: payload.item?.status || 'completed' });
        } else if (itemType === 'filechange') {
          turn.items.push({ type: 'fileChange', status: payload.item?.status || 'completed' });
        }
        continue;
      }

      if (evType === 'task_complete') {
        const turn = ensureTurn(payload.turn_id || null, 'completed');
        if (payload.turn_id) turn.id = String(payload.turn_id);
        turn.status = 'completed';
        const finalMsg = String(payload.last_agent_message || '').trim();
        if (finalMsg) {
          const key = `a:final_answer:${finalMsg.slice(0, 120)}`;
          if (!turn._seenTexts.has(key)) {
            turn._seenTexts.add(key);
            turn.items.push({ type: 'agentMessage', phase: 'final_answer', text: finalMsg });
          }
        }
        currentTurn = null; // next event starts a new turn
        continue;
      }

      if (evType === 'turn_aborted') {
        const turn = ensureTurn(payload.turn_id || null, 'interrupted');
        if (payload.turn_id) turn.id = String(payload.turn_id);
        turn.status = 'interrupted';
        currentTurn = null;
        continue;
      }
      continue;
    }

    if (rec.type === 'response_item') {
      if (payload.type === 'message') {
        const text = extractTextFromContent(payload.content);
        if (!text) continue;
        if (payload.role === 'user') {
          if (isBoilerplateUserContext(text)) continue;
          const turn = ensureTurn(payload.turn_id || null, 'inProgress');
          const key = `u:${text.slice(0, 120)}`;
          if (!turn._seenTexts.has(key)) {
            turn._seenTexts.add(key);
            turn.items.push({ type: 'userMessage', content: [{ type: 'text', text }] });
          }
        } else if (payload.role === 'assistant') {
          const turn = ensureTurn(payload.turn_id || null, 'inProgress');
          const phase = payload.phase || null;
          const key = `a:${phase || 'none'}:${text.slice(0, 120)}`;
          if (!turn._seenTexts.has(key)) {
            turn._seenTexts.add(key);
            turn.items.push({ type: 'agentMessage', phase, text });
          }
        }
      } else if (payload.type === 'function_call' || payload.type === 'custom_tool_call') {
        const turn = ensureTurn(payload.turn_id || null, 'inProgress');
        const name = String(payload.name || '').toLowerCase();
        if (name.includes('exec') || name.includes('shell')) {
          turn.items.push({ type: 'commandExecution', status: 'completed' });
        } else if (name.includes('patch') || name.includes('write') || name.includes('edit')) {
          turn.items.push({ type: 'fileChange', status: 'completed' });
        }
      }
    }
  }

  const cleanedTurns = turns.slice(-Math.max(1, maxTurns)).map(({ _seenTexts, ...t }) => t);
  const lastTurn = cleanedTurns.at(-1);
  const inferredStatus =
    liveMeta?.status ??
    (lastTurn?.status === 'inProgress' ? { type: 'active' } : { type: 'idle' });

  return {
    source: 'local-rollout-fallback',
    rolloutFile: filePath,
    rolloutSizeBytes: stat.size,
    thread: {
      id: String(threadId),
      name: liveMeta?.name || null,
      status: inferredStatus,
      cwd: liveMeta?.cwd || headerCwd || null,
      turns: cleanedTurns,
    },
  };
}

function candidateDayDirs(root = DEFAULT_SESSIONS_ROOT) {
  const dirs = new Set();
  const now = Date.now();
  for (const offsetMs of [0, -86_400_000, 86_400_000]) {
    const dt = new Date(now + offsetMs);
    const localDir = path.join(
      root,
      String(dt.getFullYear()),
      String(dt.getMonth() + 1).padStart(2, '0'),
      String(dt.getDate()).padStart(2, '0'),
    );
    const utcDir = path.join(
      root,
      String(dt.getUTCFullYear()),
      String(dt.getUTCMonth() + 1).padStart(2, '0'),
      String(dt.getUTCDate()).padStart(2, '0'),
    );
    dirs.add(localDir);
    dirs.add(utcDir);
  }
  return [...dirs];
}

async function findRecentRolloutFast(threadId, root = DEFAULT_SESSIONS_ROOT) {
  const needle = String(threadId || '').toLowerCase();
  if (!needle) return null;
  for (const dir of candidateDayDirs(root)) {
    let entries;
    try {
      entries = await fs.readdir(dir);
    } catch {
      continue;
    }
    for (const name of entries) {
      if (name.toLowerCase().endsWith('.jsonl') && name.toLowerCase().includes(needle)) {
        return path.join(dir, name);
      }
    }
  }
  return null;
}

/**
 * Briefly polls for a newly created thread's rollout header and extracts its
 * actual effective model, reasoning effort, persistent mode, and permission policy.
 */
export async function readRolloutInitialSettings(
  threadId,
  { timeoutMs = 4_000, pollIntervalMs = 250, sessionsRoot = DEFAULT_SESSIONS_ROOT } = {},
) {
  const id = String(threadId || '').trim();
  if (!id) return null;
  const deadline = Date.now() + Math.max(0, Number(timeoutMs) || 0);

  while (true) {
    const filePath = await findRecentRolloutFast(id, sessionsRoot);
    if (filePath) {
      try {
        const stat = await fs.stat(filePath);
        const headLen = Math.min(stat.size, 512 * 1024);
        if (headLen > 0) {
          const handle = await fs.open(filePath, 'r');
          let headText = '';
          try {
            const buf = Buffer.allocUnsafe(headLen);
            await handle.read(buf, 0, headLen, 0);
            headText = buf.toString('utf8');
          } finally {
            await handle.close();
          }

          let tc = null;
          let tsa = null;
          let persistentMode = false;
          for (const line of headText.split('\n').slice(0, 40)) {
            if (!line.trim()) continue;
            if (line.includes('<persistent_mode>')) persistentMode = true;
            let rec;
            try {
              rec = JSON.parse(line);
            } catch {
              continue;
            }
            if (rec?.type === 'turn_context' && !tc) {
              tc = rec.payload || null;
            } else if (
              rec?.type === 'event_msg' &&
              rec?.payload?.type === 'thread_settings_applied' &&
              !tsa
            ) {
              tsa = rec.payload.thread_settings || null;
            }
          }

          if (tc || tsa) {
            const approvalPolicy = tsa?.approval_policy ?? tc?.approval_policy ?? null;
            const effort = tsa?.reasoning_effort ?? tc?.effort ?? null;
            const model = tsa?.model ?? tc?.model ?? null;
            const sandboxPolicy = tc?.sandbox_policy?.type ?? null;
            const activePermissionProfile =
              tsa?.active_permission_profile?.id ??
              tc?.active_permission_profile?.id ??
              null;
            const permProfile = tsa?.permission_profile ?? tc?.permission_profile ?? null;
            const network =
              permProfile?.type === 'disabled'
                ? 'unrestricted'
                : (permProfile?.network ??
                  (tc?.sandbox_policy?.network_access === false ? 'restricted' : null));
            if (approvalPolicy || effort) {
              return {
                rolloutFile: filePath,
                model,
                effort,
                persistentMode: Boolean(persistentMode || effort === 'persistent'),
                approvalPolicy,
                sandboxPolicy,
                activePermissionProfile,
                network,
              };
            }
          }
        }
      } catch {}
    }

    if (Date.now() >= deadline) return null;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
}
