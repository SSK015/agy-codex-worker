import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  readRolloutInitialSettings,
  readThreadFromLocalRollout,
} from '../server/lib/rollout-fallback.mjs';

function makeTempSessionsDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-rollout-'));
}

test('readThreadFromLocalRollout parses turns, filters boilerplate, and tracks counts', async () => {
  const root = makeTempSessionsDir();
  try {
    const now = new Date();
    const dayDir = path.join(
      root,
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    );
    fs.mkdirSync(dayDir, { recursive: true });

    const threadId = '44444444-4444-4444-8444-444444444444';
    const file = path.join(dayDir, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
    const lines = [
      JSON.stringify({ type: 'session_meta', payload: { cwd: 'C:\\workspace\\demo-repo' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn-1' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', turn_id: 'turn-1', message: '# AGENTS.md instructions\nignored' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'user_message', turn_id: 'turn-1', message: 'Add unit tests for auth middleware' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'agent_message', turn_id: 'turn-1', phase: 'commentary', message: 'Inspecting auth.mjs' } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', item: { type: 'command_execution', status: 'completed' } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'item_completed', turn_id: 'turn-1', item: { type: 'file_change', status: 'completed' } } }),
      JSON.stringify({ type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn-1', last_agent_message: 'Added 5 passing auth middleware tests.' } }),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

    const res = await readThreadFromLocalRollout(threadId, { sessionsRoot: root });
    assert.ok(res);
    assert.equal(res.source, 'local-rollout-fallback');
    assert.equal(res.thread.cwd, 'C:\\workspace\\demo-repo');
    assert.equal(res.thread.turns.length, 1);
    assert.equal(res.thread.turns[0].id, 'turn-1');
    assert.equal(res.thread.turns[0].status, 'completed');
    const userItems = res.thread.turns[0].items.filter((i) => i.type === 'userMessage');
    assert.equal(userItems.length, 1);
    assert.equal(userItems[0].content[0].text, 'Add unit tests for auth middleware');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('readRolloutInitialSettings extracts model, effort, persistent mode, and permission profile', async () => {
  const root = makeTempSessionsDir();
  try {
    const now = new Date();
    const dayDir = path.join(
      root,
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    );
    fs.mkdirSync(dayDir, { recursive: true });

    const threadId = '55555555-5555-4555-8555-555555555555';
    const file = path.join(dayDir, `rollout-2026-01-01T00-00-00-${threadId}.jsonl`);
    const lines = [
      JSON.stringify({
        type: 'turn_context',
        payload: {
          cwd: 'C:\\workspace\\demo-repo',
          model: 'codex-default',
          effort: 'persistent',
          approval_policy: 'on-request',
          sandbox_policy: { type: 'workspace-write', network_access: false },
          active_permission_profile: { id: ':workspace' },
        },
      }),
      JSON.stringify({
        type: 'response_item',
        payload: { type: 'message', role: 'developer', content: [{ type: 'input_text', text: '<persistent_mode>enabled</persistent_mode>' }] },
      }),
    ];
    fs.writeFileSync(file, `${lines.join('\n')}\n`, 'utf8');

    const settings = await readRolloutInitialSettings(threadId, {
      sessionsRoot: root,
      timeoutMs: 1000,
    });
    assert.ok(settings);
    assert.equal(settings.model, 'codex-default');
    assert.equal(settings.effort, 'persistent');
    assert.equal(settings.persistentMode, true);
    assert.equal(settings.approvalPolicy, 'on-request');
    assert.equal(settings.activePermissionProfile, ':workspace');
    assert.equal(settings.network, 'restricted');
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
