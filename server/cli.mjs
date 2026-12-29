#!/usr/bin/env node
import { CodexDesktopBridge } from './lib/bridge.mjs';

const [, , cmd = 'health', ...rest] = process.argv;

function parseFlags(args) {
  const flags = {};
  const positional = [];
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg.startsWith('--')) {
      const key = arg.slice(2);
      const next = args[i + 1];
      if (!next || next.startsWith('--')) {
        flags[key] = true;
      } else {
        flags[key] = next;
        i++;
      }
    } else {
      positional.push(arg);
    }
  }
  return { flags, positional };
}

const { flags, positional } = parseFlags(rest);
const bridge = new CodexDesktopBridge();

try {
  let output;
  switch (cmd) {
    case 'health':
      output = await bridge.health();
      break;
    case 'briefing':
      output = await bridge.getBriefing({
        includeRunning: !flags['no-running'],
        seedCount: flags.seed != null ? Number(flags.seed) : 3,
        includeGitSnapshot: !flags['no-git'],
        markBriefed: !flags['no-mark'],
      });
      break;
    case 'watchlist':
      output = await bridge.manageWatchlist({
        action: positional[0] || flags.action || 'list',
        ref: flags.ref || positional[1] || null,
        threadId: flags.thread || null,
        alias: flags.alias || positional[2] || null,
        title: flags.title || null,
      });
      break;
    case 'usage':
      output = flags.raw ? await bridge.getUsageLimits() : await bridge.getUsageSummary();
      break;
    case 'projects':
      output = await bridge.listProjects();
      break;
    case 'resolve':
      output = await bridge.resolveProject({
        cwd: flags.cwd || positional[0] || null,
        projectName: flags.name || null,
        projectId: flags.project || null,
      });
      break;
    case 'threads':
      output = await bridge.listThreads({
        limit: Number(flags.limit || 10),
        searchTerm: flags.search || null,
      });
      break;
    case 'delegate':
    case 'create':
      output = await bridge.delegateTask({
        prompt: flags.prompt || positional.join(' '),
        projectId: flags.project || null,
        cwd: flags.cwd || null,
        projectName: flags.name || null,
        projectless: Boolean(flags.projectless || (!flags.project && !flags.cwd && !flags.name)),
        environment: flags.worktree ? 'worktree' : 'local',
        title: flags.title || null,
        model: flags.model || null,
        thinking: flags.thinking || null,
        wait: !flags['no-wait'],
        timeoutMs: Number(flags.timeout || 120_000),
        navigate: Boolean(flags.navigate),
      });
      break;
    case 'send':
    case 'continue':
      output = await bridge.continueTask({
        threadId: flags.thread || positional[0],
        prompt: flags.prompt || positional.slice(1).join(' '),
        thinking: flags.thinking || null,
        model: flags.model || null,
        steer: Boolean(flags.steer),
        wait: !flags['no-wait'],
        timeoutMs: Number(flags.timeout || 120_000),
        navigate: Boolean(flags.navigate),
      });
      break;
    case 'wait':
      output = await bridge.waitForThread(flags.thread || positional[0], {
        timeoutMs: Number(flags.timeout || 120_000),
      });
      break;
    case 'inspect':
    case 'read':
      output = await bridge.inspectTask(flags.thread || positional[0], {
        includeTurns: !flags['no-turns'],
      });
      break;
    case 'open':
      output = await bridge.openInDesktop({
        threadId: flags.thread || positional[0],
        openReview: Boolean(flags.review),
        reviewView: typeof flags.review === 'string' ? flags.review : 'last-turn',
        filePath: flags.file || null,
        line: flags.line ? Number(flags.line) : null,
      });
      break;
    case 'stop':
      output = await bridge.softStop(flags.thread || positional[0]);
      break;
    case 'archive':
      output = await bridge.setThreadArchived(flags.thread || positional[0], true);
      break;
    case 'delete':
      output = await bridge.deleteThread(flags.thread || positional[0]);
      break;
    default:
      throw new Error(`Unknown command: ${cmd}`);
  }
  console.log(JSON.stringify(output, null, 2));
} finally {
  await bridge.close();
}
