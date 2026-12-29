import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import readline from 'node:readline';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { formatUsageSummary, summarizeTurn } from '../server/lib/bridge.mjs';
import { discoverControlThreadId } from '../server/lib/control-thread.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

test('summarizeTurn separates commentary, final answers, and tool counts', () => {
  const turn = {
    id: 'turn-42',
    status: 'completed',
    items: [
      { type: 'userMessage', content: [{ type: 'text', text: 'Fix login redirect' }] },
      { type: 'agentMessage', phase: 'commentary', text: 'Reading routes.mjs' },
      { type: 'commandExecution', id: 'c1', status: 'completed', exitCode: 0, command: 'npm test' },
      { type: 'commandExecution', id: 'c2', status: 'completed', exitCode: 0, command: 'powershell -EncodedCommand AAA' },
      { type: 'fileChange', id: 'f1', status: 'completed', path: 'src/routes.mjs' },
      { type: 'agentMessage', phase: 'final_answer', text: 'Fixed the redirect and all tests pass.' },
    ],
  };

  const out = summarizeTurn(turn);
  assert.equal(out.id, 'turn-42');
  assert.equal(out.userText, 'Fix login redirect');
  assert.deepEqual(out.commentary, ['Reading routes.mjs']);
  assert.equal(out.finalAnswer, 'Fixed the redirect and all tests pass.');
  assert.equal(out.commandCount, 2);
  assert.equal(out.fileChangeCount, 1);
  assert.equal(out.toolActivities[1].command, 'powershell (encoded script)');
});

test('formatUsageSummary computes remaining percent and credits cleanly', () => {
  const futureSec = Math.floor((Date.now() + 3_600_000 * 2.5) / 1000);
  const out = formatUsageSummary({
    ordinaryUsageAllowed: true,
    rateLimits: {
      planType: 'plus',
      spendControlReached: false,
      primary: { usedPercent: 35, windowDurationMins: 300, resetsAt: futureSec },
      credits: { hasCredits: true, unlimited: false, balance: '12.5' },
    },
    rateLimitResetCredits: { availableCount: 2 },
  });

  assert.equal(out.planType, 'plus');
  assert.equal(out.ordinaryUsageAllowed, true);
  assert.equal(out.primaryWindow.remainingPercent, 65);
  assert.equal(out.primaryWindow.windowHours, 5);
  assert.equal(out.credits.balance, 12.5);
  assert.equal(out.freeResetCreditsAvailable, 2);
});

test('discoverControlThreadId prefers recent thread with existing rollout file', () => {
  const codexHome = fs.mkdtempSync(path.join(os.tmpdir(), 'agy-codex-home-'));
  try {
    const idWithRollout = '88888888-8888-4888-8888-888888888888';
    const idWithoutRollout = '99999999-9999-4999-8999-999999999999';

    const now = new Date();
    const dayDir = path.join(
      codexHome,
      'sessions',
      String(now.getFullYear()),
      String(now.getMonth() + 1).padStart(2, '0'),
      String(now.getDate()).padStart(2, '0'),
    );
    fs.mkdirSync(dayDir, { recursive: true });
    fs.writeFileSync(path.join(dayDir, `rollout-test-${idWithRollout}.jsonl`), '{}\n', 'utf8');

    const indexPath = path.join(codexHome, 'session_index.jsonl');
    fs.writeFileSync(
      indexPath,
      [
        JSON.stringify({ id: idWithRollout }),
        JSON.stringify({ id: idWithoutRollout }),
      ].join('\n') + '\n',
      'utf8',
    );

    const discovered = discoverControlThreadId({ CODEX_HOME: codexHome });
    assert.equal(discovered, idWithRollout);
  } finally {
    fs.rmSync(codexHome, { recursive: true, force: true });
  }
});

test('MCP server responds cleanly to initialize, tools/list, resources/list, and resources/read', async () => {
  const serverPath = path.join(REPO_ROOT, 'server', 'mcp-server.mjs');
  const child = spawn(process.execPath, [serverPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });

  const rl = readline.createInterface({ input: child.stdout });
  const pending = new Map();
  rl.on('line', (line) => {
    const msg = JSON.parse(line);
    const resolver = pending.get(msg.id);
    if (resolver) {
      pending.delete(msg.id);
      resolver(msg);
    }
  });

  const rpc = (id, method, params = {}) =>
    new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`Timeout waiting for ${method}`)), 5000);
      pending.set(id, (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id, method, params })}\n`);
    });

  try {
    const init = await rpc(1, 'initialize', { protocolVersion: '2024-11-05' });
    assert.equal(init.result.serverInfo.name, 'codex-desktop-worker');
    assert.equal(init.result.serverInfo.version, '0.15.0');

    const tools = await rpc(2, 'tools/list');
    assert.ok(Array.isArray(tools.result.tools));
    assert.ok(tools.result.tools.some((t) => t.name === 'codex_open_dashboard'));
    assert.ok(tools.result.tools.some((t) => t.name === 'codex_briefing'));

    const resList = await rpc(3, 'resources/list');
    assert.equal(resList.result.resources[0].uri, 'ui://codex-desktop/dashboard.html');
    assert.equal(resList.result.resources[0].mimeType, 'text/html;profile=mcp-app');

    const resRead = await rpc(4, 'resources/read', { uri: 'ui://codex-desktop/dashboard.html' });
    assert.ok(resRead.result.contents[0].text.includes('Codex Tasks'));
  } finally {
    rl.close();
    child.stdin.end();
    child.kill();
  }
});
