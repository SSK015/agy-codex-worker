import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { AgyDeskManager } from '../server/lib/agy-desk.mjs';

function makeTempDataDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-desk-'));
}

// 1x1 transparent PNG
const TINY_PNG_DATA_URL =
  'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=';

test('AgyDeskManager manages stage goal truncation, settings, handoff seeding, and read flags', () => {
  const dataDir = makeTempDataDir();
  try {
    const desk = new AgyDeskManager({ dataDir });
    const tid = '66666666-6666-4666-8666-666666666666';

    assert.equal(desk.getSettings().autoSummarize, true);
    desk.updateSettings({ autoSummarize: false });
    assert.equal(desk.getSettings().autoSummarize, false);

    // Stage goal trims trailing punctuation and enforces <= 20 chars
    const st = desk.setStage(tid, '实现完整的认证中间件并补充边界条件单测和文档！！！');
    assert.equal(Array.from(st.currentStage).length, 20);
    assert.ok(!st.currentStage.endsWith('！'));

    // Seed handoff session inherits stage and adds initial Gemini note
    const newTid = '77777777-7777-4777-8777-777777777777';
    desk.seedHandoffSession(newTid, {
      fromRef: '#1',
      fromTitle: 'api',
      newTitle: 'Auth Phase 2',
      summary: 'Phase 1 tests passed',
      currentStage: '实现鉴权中间件并补齐单测',
    });
    const summary = desk.getSummary(newTid);
    assert.equal(summary.messageCount, 1);
    assert.equal(summary.currentStage, '实现鉴权中间件并补齐单测');
    assert.match(summary.latestGeminiOutput, /#1 api/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});

test('AgyDeskManager saves valid screenshots and rejects path traversal on read', () => {
  const dataDir = makeTempDataDir();
  try {
    const desk = new AgyDeskManager({ dataDir });
    const saved = desk.saveAttachments([
      { name: 'bug.png', mimeType: 'image/png', dataUrl: TINY_PNG_DATA_URL },
      { name: 'evil.txt', mimeType: 'text/plain', dataUrl: 'data:text/plain;base64,SGVsbG8=' },
    ]);
    assert.equal(saved.length, 1);
    assert.equal(saved[0].mimeType, 'image/png');
    assert.ok(fs.existsSync(saved[0].filePath));

    const loaded = desk.readAttachmentDataUrl(saved[0].id);
    assert.equal(loaded.mimeType, 'image/png');
    assert.ok(loaded.dataUrl.startsWith('data:image/png;base64,'));

    assert.throws(() => desk.readAttachmentDataUrl('../desk-settings.json'), /Invalid attachment id/);
    assert.throws(() => desk.readAttachmentDataUrl('..\\secret.png'), /Invalid attachment id/);
  } finally {
    fs.rmSync(dataDir, { recursive: true, force: true });
  }
});
