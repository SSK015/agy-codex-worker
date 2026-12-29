import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_DATA_DIR = path.join(
  os.homedir(),
  '.gemini',
  'antigravity',
  'plugin_data',
  'codex-desktop-worker',
);

function resolveDefaultWatchlistPath(env = process.env) {
  if (env.CODEX_WATCHLIST_FILE) return env.CODEX_WATCHLIST_FILE;
  return path.join(env.CODEX_DESK_DATA_DIR || DEFAULT_DATA_DIR, 'watchlist.json');
}

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

export class SessionWatchlist {
  constructor(filePath = resolveDefaultWatchlistPath()) {
    this.filePath = filePath;
    this.state = this.#load();
  }

  #load() {
    try {
      const raw = JSON.parse(fs.readFileSync(this.filePath, 'utf8'));
      const entries = Array.isArray(raw?.entries) ? raw.entries : [];
      const maxSlot = entries.reduce((max, e) => Math.max(max, Number(e?.slot) || 0), 0);
      return {
        nextSlot: Math.max(Number(raw?.nextSlot) || 1, maxSlot + 1),
        entries,
      };
    } catch {
      return { nextSlot: 1, entries: [] };
    }
  }

  #save() {
    fs.mkdirSync(path.dirname(this.filePath), { recursive: true });
    const tmp = `${this.filePath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(this.state, null, 2), 'utf8');
    fs.renameSync(tmp, this.filePath);
  }

  reload() {
    this.state = this.#load();
    return this;
  }

  list() {
    this.reload();
    return [...this.state.entries]
      .sort((a, b) => a.slot - b.slot)
      .map((e) => ({ ...e, ref: `#${e.slot}` }));
  }

  /**
   * Resolves "#1", "1", a custom alias, or a full threadId UUID into a watchlist entry or threadId.
   */
  resolve(ref) {
    this.reload();
    const raw = String(ref ?? '').trim();
    if (!raw) return null;

    const slotMatch = raw.match(/^#?(\d+)$/);
    if (slotMatch) {
      const slotNum = Number(slotMatch[1]);
      const entry = this.state.entries.find((e) => e.slot === slotNum);
      if (entry) return { threadId: entry.threadId, entry: { ...entry, ref: `#${entry.slot}` } };
      return null;
    }

    const lower = raw.toLowerCase();
    const byAlias = this.state.entries.find(
      (e) => e.alias && String(e.alias).toLowerCase() === lower,
    );
    if (byAlias) return { threadId: byAlias.threadId, entry: { ...byAlias, ref: `#${byAlias.slot}` } };

    const byId = this.state.entries.find((e) => e.threadId === raw);
    if (byId) return { threadId: byId.threadId, entry: { ...byId, ref: `#${byId.slot}` } };

    if (UUID_RE.test(raw)) {
      return { threadId: raw, entry: null };
    }

    // Fallback: partial case-insensitive title match within watchlist
    const byTitle = this.state.entries.find(
      (e) => e.title && String(e.title).toLowerCase().includes(lower),
    );
    if (byTitle) return { threadId: byTitle.threadId, entry: { ...byTitle, ref: `#${byTitle.slot}` } };

    return null;
  }

  add(threadId, { alias = null, title = null, geminiConversationId = null } = {}) {
    this.reload();
    const id = String(threadId || '').trim();
    if (!id) throw new Error('threadId is required');

    const existing = this.state.entries.find((e) => e.threadId === id);
    if (existing) {
      let changed = false;
      if (alias != null && String(alias).trim() !== (existing.alias || '')) {
        existing.alias = String(alias).trim() || null;
        changed = true;
      }
      if (title && title !== existing.title) {
        existing.title = String(title).trim();
        changed = true;
      }
      if (geminiConversationId != null && String(geminiConversationId).trim() !== (existing.geminiConversationId || '')) {
        existing.geminiConversationId = String(geminiConversationId).trim() || null;
        changed = true;
      }
      if (changed) this.#save();
      return { ...existing, ref: `#${existing.slot}`, created: false };
    }

    const entry = {
      slot: this.state.nextSlot++,
      alias: alias ? String(alias).trim() : null,
      threadId: id,
      title: title ? String(title).trim() : null,
      geminiConversationId: geminiConversationId ? String(geminiConversationId).trim() : null,
      addedAt: new Date().toISOString(),
      lastBriefedTurnId: null,
    };
    this.state.entries.push(entry);
    this.#save();
    return { ...entry, ref: `#${entry.slot}`, created: true };
  }

  bindGemini(ref, geminiConversationId) {
    this.reload();
    const resolved = this.resolve(ref);
    if (!resolved?.entry) throw new Error(`Session not found in watchlist: ${ref}`);
    const entry = this.state.entries.find((e) => e.threadId === resolved.threadId);
    entry.geminiConversationId = geminiConversationId ? String(geminiConversationId).trim() : null;
    this.#save();
    return { ...entry, ref: `#${entry.slot}` };
  }

  remove(ref) {
    this.reload();
    const resolved = this.resolve(ref);
    if (!resolved?.entry) return { removed: false, ref };
    this.state.entries = this.state.entries.filter((e) => e.threadId !== resolved.threadId);
    this.#save();
    return { removed: true, entry: resolved.entry };
  }

  rename(ref, alias) {
    this.reload();
    const resolved = this.resolve(ref);
    if (!resolved?.entry) throw new Error(`Session not found in watchlist: ${ref}`);
    const entry = this.state.entries.find((e) => e.threadId === resolved.threadId);
    entry.alias = alias ? String(alias).trim() : null;
    this.#save();
    return { ...entry, ref: `#${entry.slot}` };
  }

  clear() {
    this.state = { nextSlot: 1, entries: [] };
    this.#save();
    return { cleared: true };
  }

  markBriefed(updates) {
    this.reload();
    let changed = false;
    for (const { threadId, turnId, title } of updates) {
      const entry = this.state.entries.find((e) => e.threadId === threadId);
      if (!entry) continue;
      if (turnId && entry.lastBriefedTurnId !== turnId) {
        entry.lastBriefedTurnId = turnId;
        changed = true;
      }
      if (title && entry.title !== title) {
        entry.title = title;
        changed = true;
      }
    }
    if (changed) this.#save();
  }

  /**
   * Ensures currently running threads are tracked, and if the watchlist is completely empty,
   * seeds it with running threads + up to `seedCount` most recently updated threads.
   */
  syncFromLiveThreads(liveThreads, { includeRunning = true, seedCount = 3 } = {}) {
    this.reload();
    const isRunning = (status) => {
      const s = String(status?.type ?? status ?? '').toLowerCase();
      return s === 'active' || s === 'inprogress' || s === 'running' || s === 'pending';
    };

    const existingIds = new Set(this.state.entries.map((e) => e.threadId));
    const byId = new Map(liveThreads.map((t) => [t.id, t]));
    let changed = false;

    // Refresh titles for already-watched entries
    for (const entry of this.state.entries) {
      const live = byId.get(entry.threadId);
      if (live?.name && live.name !== entry.title) {
        entry.title = live.name;
        changed = true;
      }
    }

    if (includeRunning) {
      for (const t of liveThreads) {
        if (isRunning(t.status) && !existingIds.has(t.id)) {
          this.state.entries.push({
            slot: this.state.nextSlot++,
            alias: null,
            threadId: t.id,
            title: t.name || t.id,
            addedAt: new Date().toISOString(),
            lastBriefedTurnId: null,
          });
          existingIds.add(t.id);
          changed = true;
        }
      }
    }

    if (this.state.entries.length === 0 && seedCount > 0) {
      const sorted = [...liveThreads].sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0));
      for (const t of sorted.slice(0, seedCount)) {
        if (existingIds.has(t.id)) continue;
        this.state.entries.push({
          slot: this.state.nextSlot++,
          alias: null,
          threadId: t.id,
          title: t.name || t.id,
          addedAt: new Date().toISOString(),
          lastBriefedTurnId: null,
        });
        existingIds.add(t.id);
        changed = true;
      }
    }

    if (changed) this.#save();
    return this.list();
  }
}
