import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { SessionWatchlist } from '../server/lib/watchlist.mjs';

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-watchlist-'));
}

test('SessionWatchlist allocates stable slots, resolves aliases/slots/UUIDs, and persists', () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'watchlist.json');
    const wl = new SessionWatchlist(file);

    const id1 = '11111111-1111-4111-8111-111111111111';
    const id2 = '22222222-2222-4222-8222-222222222222';

    const a = wl.add(id1, { alias: 'api', title: 'Auth Middleware' });
    assert.equal(a.slot, 1);
    assert.equal(a.ref, '#1');
    assert.equal(a.created, true);

    const b = wl.add(id2, { title: 'Frontend Refactor' });
    assert.equal(b.slot, 2);
    assert.equal(b.ref, '#2');

    assert.equal(wl.resolve('#1')?.threadId, id1);
    assert.equal(wl.resolve('1')?.threadId, id1);
    assert.equal(wl.resolve('API')?.threadId, id1);
    assert.equal(wl.resolve(id2)?.entry?.slot, 2);
    assert.equal(wl.resolve('frontend')?.threadId, id2);

    wl.rename('#2', 'web');
    assert.equal(wl.resolve('web')?.threadId, id2);

    wl.bindGemini('#1', 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    const reloaded = new SessionWatchlist(file);
    assert.equal(reloaded.resolve('#1')?.entry?.geminiConversationId, 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');

    const removed = reloaded.remove('#1');
    assert.equal(removed.removed, true);
    assert.equal(reloaded.list().length, 1);
    // Slot numbering stays monotonic even after removal
    const c = reloaded.add('33333333-3333-4333-8333-333333333333', { title: 'Docs' });
    assert.equal(c.slot, 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('SessionWatchlist syncFromLiveThreads tracks running threads and seeds empty list', () => {
  const dir = makeTempDir();
  try {
    const file = path.join(dir, 'watchlist.json');
    const wl = new SessionWatchlist(file);

    const live = [
      { id: '11111111-1111-4111-8111-111111111111', name: 'Old Task', status: 'idle', updatedAt: 100 },
      { id: '22222222-2222-4222-8222-222222222222', name: 'Active Task', status: { type: 'active' }, updatedAt: 200 },
      { id: '33333333-3333-4333-8333-333333333333', name: 'Recent Task', status: 'idle', updatedAt: 300 },
    ];

    const synced = wl.syncFromLiveThreads(live, { includeRunning: true, seedCount: 2 });
    assert.equal(synced.length, 1);
    assert.equal(synced[0].threadId, '22222222-2222-4222-8222-222222222222');

    // Empty watchlist with no running threads seeds top N most recent
    wl.clear();
    const idleOnly = live.map((t) => ({ ...t, status: 'idle' }));
    const seeded = wl.syncFromLiveThreads(idleOnly, { includeRunning: true, seedCount: 2 });
    assert.equal(seeded.length, 2);
    assert.equal(seeded[0].threadId, '33333333-3333-4333-8333-333333333333');
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});
