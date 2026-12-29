#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import readline from 'node:readline';
import { fileURLToPath } from 'node:url';
import { CodexDesktopBridge } from './lib/bridge.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DASHBOARD_URI = 'ui://codex-desktop/dashboard.html';
const DASHBOARD_MIME = 'text/html;profile=mcp-app';

const SERVER_INFO = {
  name: 'codex-desktop-worker',
  version: '0.15.0',
};

const PROTOCOL_VERSION = '2024-11-05';

const DASHBOARD_ENTRYPOINT_META = {
  ui: { resourceUri: DASHBOARD_URI },
  'com.google.antigravity/ui': {
    entrypoints: [
      { type: 'aux_pane', title: 'Codex Tasks' },
      { type: 'global', title: 'Codex Tasks' },
    ],
  },
};

const INLINE_APP_META = {
  ui: { resourceUri: DASHBOARD_URI },
};

const APP_ONLY_META = {
  ui: { visibility: ['app'] },
};

const TOOLS = [
  {
    name: 'codex_briefing',
    description:
      'Fetch a concise multi-session Executive Briefing across all watched and currently running Codex Desktop sessions (assigned stable short refs #1, #2, #3...), including latest final answers, live progress commentary, independent Git diff summaries, new-update flags, and plan quota.',
    inputSchema: {
      type: 'object',
      properties: {
        includeRunning: {
          type: 'boolean',
          default: true,
          description: 'Automatically add any currently running Codex Desktop thread into the watchlist.',
        },
        seedCount: {
          type: 'integer',
          minimum: 0,
          maximum: 10,
          default: 3,
          description: 'If the watchlist is empty, seed it with up to this many most-recent threads.',
        },
        includeGitSnapshot: { type: 'boolean', default: true },
        markBriefed: {
          type: 'boolean',
          default: true,
          description: 'Mark latest turn IDs as briefed so future briefings highlight only new updates.',
        },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_watchlist',
    description:
      'Manage the persistent multi-session watchlist assigning stable short slots (#1, #2, #3...), custom aliases, and 1-to-1 bound Gemini conversation IDs to Codex Desktop threads.',
    inputSchema: {
      type: 'object',
      properties: {
        action: {
          type: 'string',
          enum: ['list', 'sync', 'add', 'remove', 'rename', 'bind_gemini', 'unbind_gemini', 'clear'],
          default: 'list',
        },
        threadId: { type: 'string', description: 'Full threadId UUID (for add) or target thread.' },
        ref: { type: 'string', description: 'Watchlist slot ("#1", "1"), alias, or threadId (for remove/rename/bind_gemini).' },
        alias: { type: 'string', description: 'Optional short human alias (e.g., "api", "web", "docs").' },
        title: { type: 'string', description: 'Optional display title override.' },
        geminiConversationId: { type: 'string', description: 'Antigravity conversation UUID to bind 1-to-1 with this Codex thread.' },
      },
      required: ['action'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_open_dashboard',
    title: 'Codex Tasks',
    description:
      'Open or refresh the interactive Codex Tasks dashboard UI (side pane and full-page sidebar) showing all live Codex Desktop threads, plan quota, turn outputs, Git diffs, and interactive controls.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: {
          type: 'string',
          description: 'Optional threadId to focus in the dashboard.',
        },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
      },
      additionalProperties: false,
    },
    _meta: DASHBOARD_ENTRYPOINT_META,
  },
  {
    name: 'codex_app_snapshot',
    description: 'Internal app-only tool to fetch a combined health, quota, projects, threads, watchlist, Gemini Desk outputs, and optional selected Codex detail in one call.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: ['string', 'null'] },
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 30 },
        includeDetail: { type: 'boolean', default: true },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_desk_send',
    description: 'App-only direct channel: sends a user message (and optional screenshots) straight to a watched Codex session dedicated agy Gemini session without going through main.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: ['string', 'null'] },
        message: { type: 'string', default: '' },
        all: { type: 'boolean', default: false },
        attachments: {
          type: 'array',
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              mimeType: { type: 'string' },
              dataUrl: { type: 'string' },
              thumbDataUrl: { type: 'string' },
            },
            required: ['dataUrl'],
            additionalProperties: false,
          },
        },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_desk_dispatch',
    description: 'App-only approval action: approves (dispatches directly to Codex Desktop) or cancels a pendingDispatch prompt drafted by a dedicated Gemini session.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        pendingId: { type: 'string' },
        action: { type: 'string', enum: ['approve', 'cancel'], default: 'approve' },
        prompt: { type: 'string' },
        steer: { type: 'boolean', default: false },
        createNewThread: { type: 'boolean', default: false },
        newTitle: { type: ['string', 'null'] },
        unwatchOld: { type: 'boolean', default: false },
      },
      required: ['ref', 'pendingId', 'action'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_desk_reset',
    description: 'App-only helper: resets the dedicated agy Gemini conversation history for a watched Codex session.',
    inputSchema: {
      type: 'object',
      properties: { ref: { type: 'string' } },
      required: ['ref'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_desk_settings',
    description: 'App-only helper: read or update Gemini Desk settings (e.g. autoSummarize on Codex task completion).',
    inputSchema: {
      type: 'object',
      properties: {
        autoSummarize: { type: 'boolean' },
      },
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_desk_upload',
    description: 'App-only helper: save pasted or picked screenshots to local plugin attachments directory and return file paths.',
    inputSchema: {
      type: 'object',
      properties: {
        attachments: {
          type: 'array',
          maxItems: 4,
          items: {
            type: 'object',
            properties: {
              name: { type: 'string' },
              mimeType: { type: 'string' },
              dataUrl: { type: 'string' },
              thumbDataUrl: { type: 'string' },
            },
            required: ['dataUrl'],
            additionalProperties: false,
          },
        },
      },
      required: ['attachments'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_desk_image',
    description: 'App-only helper: read a saved attachment image as a data URL for full-size preview.',
    inputSchema: {
      type: 'object',
      properties: {
        id: { type: 'string' },
      },
      required: ['id'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_desk_seen',
    description: 'App-only helper: mark a watched session Gemini summary/reply as read so it moves from the Unread queue to Idle.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
      },
      required: ['ref'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_desk_stage',
    description: 'App-only helper: update the concise <=20-char currentStage summary for a watched Codex session.',
    inputSchema: {
      type: 'object',
      properties: {
        ref: { type: 'string' },
        stage: { type: 'string' },
      },
      required: ['ref', 'stage'],
      additionalProperties: false,
    },
    _meta: APP_ONLY_META,
  },
  {
    name: 'codex_health',
    description:
      'Verify live connection to the local Windows Codex Desktop App Server pipe and report available capabilities.',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'codex_usage_summary',
    description:
      'Get a clean, redacted summary of current Codex plan quota usage (remaining %, reset window, credit balance, free resets).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'codex_list_projects',
    description:
      'List all projects registered in Codex Desktop (with projectId, label, path, and isGitRepository).',
    inputSchema: { type: 'object', properties: {}, additionalProperties: false },
  },
  {
    name: 'codex_list_threads',
    description: 'List recent Codex Desktop threads (tasks), with optional title search.',
    inputSchema: {
      type: 'object',
      properties: {
        limit: { type: 'integer', minimum: 1, maximum: 50, default: 20 },
        searchTerm: { type: 'string', description: 'Optional case-insensitive title substring filter.' },
      },
      additionalProperties: false,
    },
  },
  {
    name: 'codex_delegate_task',
    description:
      'Delegate a coding or investigation task to the live Codex Desktop GUI. Auto-resolves a registered Codex project from cwd/projectName/projectId (or runs projectless), optionally isolates work in a git worktree, waits for turn completion, and returns Codex output alongside an independent Git diff snapshot for verification.',
    inputSchema: {
      type: 'object',
      properties: {
        prompt: {
          type: 'string',
          description: 'Clear, bounded task specification with acceptance criteria and explicit file boundaries.',
        },
        cwd: {
          type: 'string',
          description: 'Local workspace directory path; automatically matched to a registered Codex Desktop project.',
        },
        projectId: { type: 'string', description: 'Explicit projectId from codex_list_projects.' },
        projectName: { type: 'string', description: 'Optional project label to match in Codex Desktop.' },
        projectless: {
          type: 'boolean',
          default: false,
          description: 'Set true to run an isolated scratch thread without attaching to a saved project.',
        },
        environment: {
          type: 'string',
          enum: ['local', 'worktree'],
          default: 'local',
          description: 'Use "worktree" on Git projects to isolate edits from your current working tree.',
        },
        title: { type: 'string', description: 'Short task title shown in Codex Desktop sidebar.' },
        model: {
          type: 'string',
          description:
            'Optional model slug override; OMIT both model and thinking by default to inherit ~/.codex/config.toml defaults. Do NOT pass model without thinking.',
        },
        thinking: {
          type: 'string',
          enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
          description:
            'Optional reasoning effort override; OMIT by default to inherit ~/.codex/config.toml defaults. If a configured effort (e.g. persistent) is omitted by Desktop schema, the bridge automatically omits overrides to inherit config.toml.',
        },
        wait: {
          type: 'boolean',
          default: true,
          description: 'Wait for the first turn to complete before returning.',
        },
        timeoutMs: {
          type: 'integer',
          minimum: 1000,
          maximum: 300000,
          default: 120000,
        },
        navigate: {
          type: 'boolean',
          default: false,
          description: 'If true, focus the new thread inside the Codex Desktop GUI window.',
        },
        includeGitSnapshot: {
          type: 'boolean',
          default: true,
          description: 'Attach independent local git status + diff --stat after turn completion.',
        },
      },
      required: ['prompt'],
      additionalProperties: false,
    },
    _meta: INLINE_APP_META,
  },
  {
    name: 'codex_continue_task',
    description:
      'Send follow-up instructions or review feedback to an existing Codex Desktop session (accepts watchlist ref like "#1", custom alias, or full threadId UUID), optionally steer a running turn, wait for completion, and return an updated independent Git diff snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Watchlist ref ("#1"), alias, or full threadId UUID.' },
        prompt: { type: 'string' },
        model: {
          type: 'string',
          description: 'Optional model override; omit to preserve the thread model and config defaults.',
        },
        thinking: {
          type: 'string',
          enum: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra', 'persistent'],
          description: 'Optional reasoning effort override; omit to preserve the thread effort (e.g. persistent).',
        },
        steer: {
          type: 'boolean',
          default: false,
          description: 'Set true to steer a turn that is currently running.',
        },
        wait: { type: 'boolean', default: true },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000, default: 120000 },
        navigate: { type: 'boolean', default: false },
        includeGitSnapshot: { type: 'boolean', default: true },
      },
      required: ['threadId', 'prompt'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_wait_task',
    description: 'Poll until an active Codex Desktop session ("#1", alias, or UUID) finishes its current turn.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Watchlist ref ("#1"), alias, or full threadId UUID.' },
        timeoutMs: { type: 'integer', minimum: 1000, maximum: 300000, default: 120000 },
      },
      required: ['threadId'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_inspect_task',
    description:
      'Inspect a Codex Desktop session ("#1", alias, or UUID) status, summarized turns/tool activity, and an independent Git diff snapshot.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Watchlist ref ("#1"), alias, or full threadId UUID.' },
        includeTurns: { type: 'boolean', default: true },
        includeGitSnapshot: { type: 'boolean', default: true },
      },
      required: ['threadId'],
      additionalProperties: false,
    },
    _meta: INLINE_APP_META,
  },
  {
    name: 'codex_soft_stop',
    description: 'Send a soft-stop message asking a running Codex Desktop session ("#1", alias, or UUID) to wrap up cleanly.',
    inputSchema: {
      type: 'object',
      properties: { threadId: { type: 'string', description: 'Watchlist ref ("#1"), alias, or full threadId UUID.' } },
      required: ['threadId'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_open_in_desktop',
    description:
      'Switch the Codex Desktop GUI window to a session ("#1", alias, or UUID), and optionally open its built-in Diff Review panel or a specific file.',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Watchlist ref ("#1"), alias, or full threadId UUID.' },
        openReview: {
          type: 'boolean',
          default: false,
          description: 'Open Codex Desktop review diff pane on the right.',
        },
        reviewView: {
          type: 'string',
          enum: ['last-turn', 'unstaged', 'staged', 'branch'],
          default: 'last-turn',
        },
        filePath: { type: 'string', description: 'Optional file path to open in Codex Desktop.' },
        line: { type: 'integer', minimum: 1 },
      },
      required: ['threadId'],
      additionalProperties: false,
    },
  },
  {
    name: 'codex_manage_thread',
    description: 'Archive, unarchive, or delete a Codex Desktop session ("#1", alias, or UUID).',
    inputSchema: {
      type: 'object',
      properties: {
        threadId: { type: 'string', description: 'Watchlist ref ("#1"), alias, or full threadId UUID.' },
        action: { type: 'string', enum: ['archive', 'unarchive', 'delete'] },
      },
      required: ['threadId', 'action'],
      additionalProperties: false,
    },
  },
];

let bridgeInstance = null;
function getBridge() {
  if (!bridgeInstance) {
    bridgeInstance = new CodexDesktopBridge();
    bridgeInstance.startAutoSummaryMonitor({ intervalMs: 6000 });
  }
  return bridgeInstance;
}

function readDashboardHtml() {
  const htmlPath = process.env.CODEX_DASHBOARD_HTML || path.join(__dirname, 'ui', 'dashboard.html');
  return fs.readFileSync(htmlPath, 'utf8');
}

function send(message) {
  process.stdout.write(`${JSON.stringify(message)}\n`);
}

async function buildDashboardSnapshot(bridge, { threadId = null, limit = 30, includeDetail = true } = {}) {
  let health;
  try {
    health = await bridge.health();
  } catch (error) {
    health = {
      ready: false,
      toolCount: 0,
      hasCoreTools: false,
      hasDesktopUiTools: false,
      error: error?.message || String(error),
    };
  }

  let usage = null;
  let projects = [];
  let threads = [];
  if (health.ready) {
    const [usageRes, projectsRes, threadsRes] = await Promise.allSettled([
      bridge.getUsageSummary(),
      bridge.listProjects(),
      bridge.listThreads({ limit: Math.max(1, Math.min(Number(limit) || 30, 50)) }),
    ]);
    usage = usageRes.status === 'fulfilled' ? usageRes.value : null;
    projects = projectsRes.status === 'fulfilled' ? projectsRes.value.data || [] : [];
    threads = threadsRes.status === 'fulfilled' ? threadsRes.value.data || [] : [];
  }
  const watchedIds = bridge.watchlist.list().map((w) => w.threadId);
  await bridge.refreshRolloutStats(watchedIds);
  const geminiDesk = bridge.buildGeminiDesk(threads);
  const watchlist = bridge.watchlist.list();

  const runningThread = threads.find((t) =>
    ['active', 'inprogress', 'running'].includes(String(t?.status?.type ?? t?.status ?? '').toLowerCase()),
  );
  const targetId = threadId || runningThread?.id || threads[0]?.id || null;
  let selectedThread = null;
  if (health.ready && includeDetail && targetId) {
    try {
      selectedThread = await bridge.inspectTask(targetId, {
        includeTurns: true,
        includeGitSnapshot: true,
      });
    } catch {
      selectedThread = null;
    }
  }

  return {
    health,
    usage,
    projects,
    threads,
    watchlist,
    geminiDesk,
    deskSettings: bridge.getDeskSettings(),
    selectedThreadId: targetId,
    selectedThread,
  };
}

function summaryTextForTool(name, data) {
  if (name === 'codex_open_dashboard' || name === 'codex_app_snapshot') {
    const activeCount = (data.threads || []).filter((t) =>
      ['active', 'inprogress', 'running'].includes(String(t?.status?.type ?? t?.status ?? '').toLowerCase()),
    ).length;
    const rem = data.usage?.primaryWindow?.remainingPercent;
    return [
      `Codex Tasks Dashboard refreshed (${data.threads?.length ?? 0} threads, ${activeCount} active).`,
      rem != null ? `Codex ${data.usage?.planType ?? ''} quota: ${rem}% remaining.` : '',
      data.selectedThreadId ? `Focused thread: ${data.selectedThreadId}` : '',
    ]
      .filter(Boolean)
      .join(' ');
  }
  return JSON.stringify(data, null, 2);
}

async function handleToolCall(name, args = {}) {
  const bridge = getBridge();
  switch (name) {
    case 'codex_briefing':
      return bridge.getBriefing(args);
    case 'codex_watchlist':
      return bridge.manageWatchlist(args);
    case 'codex_open_dashboard':
    case 'codex_app_snapshot':
      return buildDashboardSnapshot(bridge, args);
    case 'codex_desk_send':
      return bridge.sendDeskMessage(args);
    case 'codex_desk_dispatch':
      return bridge.handleDeskDispatch(args);
    case 'codex_desk_reset':
      return bridge.resetDeskSession(args.ref);
    case 'codex_desk_settings':
      if (args && Object.keys(args).length > 0) {
        return bridge.updateDeskSettings(args);
      }
      return bridge.getDeskSettings();
    case 'codex_desk_upload':
      return bridge.saveDeskAttachments(args.attachments || []);
    case 'codex_desk_image':
      return bridge.readDeskAttachment(args.id);
    case 'codex_desk_seen':
      return bridge.markDeskRead(args.ref);
    case 'codex_desk_stage':
      return bridge.setDeskStage(args.ref, args.stage);
    case 'codex_health':
      return bridge.health();
    case 'codex_usage_summary':
      return bridge.getUsageSummary({ forceRefresh: true });
    case 'codex_list_projects':
      return bridge.listProjects({ forceRefresh: true });
    case 'codex_list_threads':
      return bridge.listThreads(args);
    case 'codex_delegate_task':
      return bridge.delegateTask(args);
    case 'codex_continue_task':
      return bridge.continueTask(args);
    case 'codex_wait_task':
      return bridge.waitForThread(args.threadId, { timeoutMs: args.timeoutMs });
    case 'codex_inspect_task':
      return bridge.inspectTask(args.threadId, args);
    case 'codex_soft_stop':
      return bridge.softStop(args.threadId);
    case 'codex_open_in_desktop':
      return bridge.openInDesktop(args);
    case 'codex_manage_thread':
      if (args.action === 'delete') return bridge.deleteThread(args.threadId);
      return bridge.setThreadArchived(args.threadId, args.action === 'archive');
    default:
      throw new Error(`Unknown tool: ${name}`);
  }
}

async function handleMessage(msg) {
  const { id, method, params } = msg;
  const hasId = id !== undefined && id !== null;

  try {
    if (method === 'initialize') {
      if (hasId) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            protocolVersion: params?.protocolVersion || PROTOCOL_VERSION,
            capabilities: {
              tools: {},
              resources: {},
            },
            serverInfo: SERVER_INFO,
          },
        });
      }
      return;
    }

    if (method === 'notifications/initialized') {
      // Arm background Codex task-completion watcher shortly after MCP server initializes
      setTimeout(() => {
        try {
          getBridge();
        } catch {}
      }, 2500);
      return;
    }

    if (method === 'notifications/cancelled') {
      return;
    }

    if (method === 'ping') {
      if (hasId) send({ jsonrpc: '2.0', id, result: {} });
      return;
    }

    if (method === 'resources/list') {
      if (hasId) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            resources: [
              {
                uri: DASHBOARD_URI,
                name: 'Codex Tasks Dashboard',
                description: 'Interactive Codex Desktop task monitor, output viewer, and Git diff panel.',
                mimeType: DASHBOARD_MIME,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        });
      }
      return;
    }

    if (method === 'resources/read') {
      const uri = params?.uri;
      if (uri !== DASHBOARD_URI) {
        if (hasId) {
          send({
            jsonrpc: '2.0',
            id,
            error: { code: -32002, message: `Resource not found: ${uri}` },
          });
        }
        return;
      }
      const html = readDashboardHtml();
      if (hasId) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            contents: [
              {
                uri: DASHBOARD_URI,
                mimeType: DASHBOARD_MIME,
                text: html,
                _meta: { ui: { prefersBorder: false } },
              },
            ],
          },
        });
      }
      return;
    }

    if (method === 'tools/list') {
      if (hasId) send({ jsonrpc: '2.0', id, result: { tools: TOOLS } });
      return;
    }

    if (method === 'tools/call') {
      const toolName = params?.name;
      const data = await handleToolCall(toolName, params?.arguments || {});
      const structuredContent =
        data && typeof data === 'object' && !Array.isArray(data) ? data : { value: data };
      if (hasId) {
        send({
          jsonrpc: '2.0',
          id,
          result: {
            content: [{ type: 'text', text: summaryTextForTool(toolName, structuredContent) }],
            structuredContent,
          },
        });
      }
      return;
    }

    if (hasId) {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32601, message: `Method not found: ${method}` },
      });
    }
  } catch (error) {
    if (!hasId) return;
    const payload = error?.availableProjects
      ? `${error.message}\n\nRegistered projects:\n${JSON.stringify(error.availableProjects, null, 2)}`
      : error?.message || String(error);
    if (method === 'tools/call') {
      send({
        jsonrpc: '2.0',
        id,
        result: {
          isError: true,
          content: [{ type: 'text', text: payload }],
        },
      });
    } else {
      send({
        jsonrpc: '2.0',
        id,
        error: { code: -32000, message: payload },
      });
    }
  }
}

const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });
rl.on('line', (line) => {
  const trimmed = line.trim();
  if (!trimmed) return;
  let msg;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    return;
  }
  void handleMessage(msg);
});

const shutdown = async () => {
  try {
    await bridgeInstance?.close();
  } finally {
    process.exit(0);
  }
};
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
rl.on('close', shutdown);
