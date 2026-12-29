import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

/**
 * Discovers a valid local Codex thread UUID required as the context envelope
 * when invoking global codex_app tools (list_projects, list_threads, create_thread, etc.).
 */
export function discoverControlThreadId(env = process.env) {
  const explicit = String(
    env.CODEX_CONTROL_THREAD_ID || env.CODEX_MOBILE_CONTROL_THREAD_ID || '',
  ).trim();
  if (explicit) return explicit;

  const home = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.codex');
  const indexPath = path.join(home, 'session_index.jsonl');
  const sessionsRoot = path.join(home, 'sessions');
  const existingRolloutIds = new Set();
  try {
    const now = Date.now();
    for (let d = 0; d < 14; d++) {
      const dt = new Date(now - d * 86_400_000);
      const dir = path.join(
        sessionsRoot,
        String(dt.getFullYear()),
        String(dt.getMonth() + 1).padStart(2, '0'),
        String(dt.getDate()).padStart(2, '0'),
      );
      if (!fs.existsSync(dir)) continue;
      for (const name of fs.readdirSync(dir)) {
        const m = name.match(/([0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12})\.jsonl$/i);
        if (m) existingRolloutIds.add(m[1].toLowerCase());
      }
    }
  } catch {}
  try {
    const lines = fs.readFileSync(indexPath, 'utf8').split(/\r?\n/).filter(Boolean).reverse();
    let fallbackId = '';
    for (const line of lines) {
      let value;
      try {
        value = JSON.parse(line);
      } catch {
        continue;
      }
      const id = String(value?.id || '');
      if (!UUID_RE.test(id)) continue;
      if (!fallbackId) fallbackId = id;
      if (existingRolloutIds.size === 0 || existingRolloutIds.has(id.toLowerCase())) {
        return id;
      }
    }
    if (fallbackId) return fallbackId;
  } catch {
    // Allow callers to surface a clear error when no local thread exists.
  }
  return '';
}
