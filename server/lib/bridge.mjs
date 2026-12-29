import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { discoverDesktopAppToolsPipe } from '../vendor/codex-bridge/desktop-app-tools-discovery.mjs';
import { DesktopAppToolsClient } from '../vendor/codex-bridge/desktop-app-tools-client.mjs';
import {
  DesktopControlledAppServer,
  unwrap,
} from '../vendor/codex-bridge/desktop-controlled-app-server.mjs';
import { discoverControlThreadId } from './control-thread.mjs';
import { collectGitSnapshot } from './git-summary.mjs';
import { readGeminiConversation } from './gemini-reader.mjs';
import {
  getRolloutSizeStats,
  readRolloutInitialSettings,
  readThreadFromLocalRollout,
} from './rollout-fallback.mjs';
import { AgyDeskManager } from './agy-desk.mjs';
import { SessionWatchlist } from './watchlist.mjs';

function readCodexConfigDefaults(env = process.env) {
  const home = env.CODEX_HOME || path.join(env.USERPROFILE || env.HOME || os.homedir(), '.codex');
  const configPath = path.join(home, 'config.toml');
  const defaults = { model: null, effort: null, approvalPolicy: null, defaultPermissions: null };
  try {
    const lines = fs.readFileSync(configPath, 'utf8').split(/\r?\n/);
    for (const rawLine of lines) {
      const line = rawLine.trim();
      if (!line || line.startsWith('#')) continue;
      if (line.startsWith('[')) break; // top-level keys only
      const m = line.match(/^([a-zA-Z0-9_-]+)\s*=\s*"([^"]*)"/);
      if (!m) continue;
      if (m[1] === 'model') defaults.model = m[2];
      else if (m[1] === 'model_reasoning_effort') defaults.effort = m[2];
      else if (m[1] === 'approval_policy') defaults.approvalPolicy = m[2];
      else if (m[1] === 'default_permissions') defaults.defaultPermissions = m[2];
    }
  } catch {}
  return defaults;
}

function normalizePath(p) {
  if (!p || typeof p !== 'string') return '';
  return path.resolve(p).replaceAll('/', '\\').replace(/\\+$/, '').toLowerCase();
}

function canonicalizePath(p) {
  if (!p || typeof p !== 'string') return '';
  try {
    const real = fs.realpathSync.native(p);
    return normalizePath(real);
  } catch {
    return normalizePath(p);
  }
}

function pathVariants(p) {
  const raw = normalizePath(p);
  const canon = canonicalizePath(p);
  if (!raw) return [];
  return canon && canon !== raw ? [raw, canon] : [raw];
}

function extractText(item) {
  if (typeof item?.text === 'string') return item.text;
  if (typeof item?.content === 'string') return item.content;
  if (Array.isArray(item?.content)) {
    return item.content
      .map((part) => (typeof part === 'string' ? part : part?.text ?? ''))
      .filter(Boolean)
      .join('\n');
  }
  return '';
}

function cleanCommandPreview(cmd) {
  const raw = Array.isArray(cmd) ? cmd.join(' ') : String(cmd || '');
  const singleLine = raw.replace(/\s+/g, ' ').trim();
  if (!singleLine) return '';
  if (singleLine.includes('-EncodedCommand')) return 'powershell (encoded script)';
  return singleLine.length > 120 ? `${singleLine.slice(0, 117)}…` : singleLine;
}

export function summarizeTurn(turn) {
  if (!turn || typeof turn !== 'object') return null;
  const items = Array.isArray(turn.items) ? turn.items : [];
  const userMessages = [];
  const commentary = [];
  const finalAnswers = [];
  const fallbackAssistant = [];
  const toolActivities = [];
  let commandCount = 0;
  let fileChangeCount = 0;

  for (const item of items) {
    const type = String(item?.type ?? '').toLowerCase();
    if (type === 'usermessage') {
      const text = extractText(item).trim();
      if (text) userMessages.push(text);
      continue;
    }

    if (type === 'agentmessage' || type === 'assistantmessage' || type === 'message') {
      const role = String(item?.role ?? 'assistant').toLowerCase();
      if (role === 'user') {
        const text = extractText(item).trim();
        if (text) userMessages.push(text);
        continue;
      }
      if (role === 'assistant' || type === 'agentmessage' || type === 'assistantmessage') {
        const text = extractText(item).trim();
        if (!text) continue;
        const phase = String(item?.phase ?? '').toLowerCase();
        if (phase === 'commentary') {
          commentary.push(text);
        } else if (phase === 'final_answer' || phase === 'final') {
          finalAnswers.push(text);
        } else {
          fallbackAssistant.push(text);
        }
      }
      continue;
    }

    if (!type || type === 'functioncalloutput' || type === 'reasoning') continue;

    if (type === 'commandexecution') {
      commandCount++;
      if (toolActivities.length < 25) {
        toolActivities.push({
          id: item?.id ?? null,
          type: 'command',
          status: item?.status ?? null,
          exitCode: item?.exitCode ?? null,
          command: cleanCommandPreview(item?.command ?? item?.cmd),
        });
      }
    } else if (type === 'filechange' || type === 'patchapply' || type === 'editfile') {
      fileChangeCount++;
      if (toolActivities.length < 25) {
        toolActivities.push({
          id: item?.id ?? null,
          type: 'file',
          status: item?.status ?? null,
          path: item?.path ?? undefined,
        });
      }
    } else if (toolActivities.length < 25) {
      toolActivities.push({
        id: item?.id ?? null,
        type: item?.type ?? 'tool',
        status: item?.status ?? null,
        command: cleanCommandPreview(item?.command ?? item?.cmd) || undefined,
        path: item?.path ?? undefined,
      });
    }
  }

  const finalAnswer =
    finalAnswers.join('\n\n').trim() ||
    fallbackAssistant.join('\n\n').trim();
  const assistantText = finalAnswer || commentary.at(-1) || '';

  return {
    id: turn.id ?? turn.turnId ?? null,
    status: turn.status ?? null,
    userText: userMessages.join('\n\n').trim(),
    finalAnswer,
    commentary,
    assistantText,
    commandCount,
    fileChangeCount,
    itemCount: items.length,
    toolActivities,
  };
}

export function formatUsageSummary(raw) {
  const rl = raw?.rateLimits ?? {};
  const primary = rl?.primary ?? null;
  const secondary = rl?.secondary ?? null;

  const formatWindow = (win) => {
    if (!win) return null;
    const usedPercent = Number(win.usedPercent ?? 0);
    const remainingPercent = Math.max(0, 100 - usedPercent);
    const resetsAtMs = win.resetsAt ? Number(win.resetsAt) * 1000 : null;
    const hoursUntilReset =
      resetsAtMs != null ? Math.max(0, Math.round(((resetsAtMs - Date.now()) / 3_600_000) * 10) / 10) : null;
    return {
      usedPercent,
      remainingPercent,
      windowHours: win.windowDurationMins ? Math.round((win.windowDurationMins / 60) * 10) / 10 : null,
      resetsAt: resetsAtMs ? new Date(resetsAtMs).toISOString() : null,
      hoursUntilReset,
    };
  };

  return {
    planType: rl?.planType ?? 'unknown',
    ordinaryUsageAllowed: Boolean(raw?.ordinaryUsageAllowed),
    spendControlReached: Boolean(rl?.spendControlReached),
    primaryWindow: formatWindow(primary),
    secondaryWindow: formatWindow(secondary),
    credits: rl?.credits
      ? {
          hasCredits: Boolean(rl.credits.hasCredits),
          unlimited: Boolean(rl.credits.unlimited),
          balance: rl.credits.balance != null ? Number(rl.credits.balance) : null,
        }
      : null,
    freeResetCreditsAvailable: Number(raw?.rateLimitResetCredits?.availableCount ?? 0),
  };
}

function isRunningThreadStatus(status) {
  const s = String(status?.type ?? status ?? '').toLowerCase();
  return s === 'active' || s === 'inprogress' || s === 'running' || s === 'pending';
}

function isTerminalTurnStatus(status) {
  const s = String(status?.type ?? status ?? '').toLowerCase();
  return ['completed', 'complete', 'failed', 'cancelled', 'canceled', 'interrupted'].includes(s);
}

export class CodexDesktopBridge {
  #observedThreads = new Map(); // threadId -> { wasRunning, updatedAt }
  #liveThreadMeta = new Map(); // threadId -> { name, status, cwd, updatedAt }
  #rolloutStats = new Map(); // threadId -> { sizeBytes, sizeMB, filePath }
  #checkingAutoSummary = new Set();
  #autoMonitorTimer = null;
  #autoMonitorTicking = false;
  #projectsCache = null; // { value, fetchedAt }
  #projectsInFlight = null;
  #usageCache = null; // { value, fetchedAt }
  #usageInFlight = null;

  constructor({
    contextThreadId = discoverControlThreadId(),
    // Never pin process.env.CODEX_APP_TOOLS_PIPE_PATH as fixedPipePath:
    // discoverDesktopAppToolsPipe() already treats it as a non-binding hint and
    // auto-discovers the fresh pipe whenever Codex Desktop restarts or updates.
    pipePath = null,
    requestTimeoutMs = 135_000,
  } = {}) {
    if (!contextThreadId) {
      throw new Error(
        'No local Codex thread ID found in ~/.codex/session_index.jsonl; set CODEX_CONTROL_THREAD_ID explicitly.',
      );
    }
    this.contextThreadId = contextThreadId;
    this.pipePath = pipePath;
    this.requestTimeoutMs = requestTimeoutMs;
    this.watchlist = new SessionWatchlist();
    this.agyDesk = new AgyDeskManager();
    this.appServer = new DesktopControlledAppServer({
      clientFactory: () =>
        new DesktopAppToolsClient({
          pipePath: this.pipePath,
          discoverPipePath: (options) => discoverDesktopAppToolsPipe(options),
          contextThreadId: this.contextThreadId,
          requestTimeoutMs: this.requestTimeoutMs,
        }),
    });
    this.appServer.on('error', () => {});
  }

  async connect() {
    await this.appServer.start({ waitForReady: true });
    return this;
  }

  async close() {
    this.stopAutoSummaryMonitor();
    await this.appServer.stop();
  }

  getDeskSettings() {
    return this.agyDesk.getSettings();
  }

  updateDeskSettings(opts = {}) {
    return this.agyDesk.updateSettings(opts);
  }

  startAutoSummaryMonitor({ intervalMs = 6000 } = {}) {
    if (this.#autoMonitorTimer) return;
    const ms = Math.max(3000, Number(intervalMs) || 6000);
    this.#autoMonitorTimer = setInterval(() => {
      if (this.#autoMonitorTicking) return;
      if (!this.agyDesk.getSettings().autoSummarize) return;
      if (!this.watchlist.list().length) return;
      this.#autoMonitorTicking = true;
      void this.listThreads({ limit: 30 })
        .then(({ data }) => {
          this.observeLiveThreads(data || []);
        })
        .catch(() => {})
        .finally(() => {
          this.#autoMonitorTicking = false;
        });
    }, ms);
  }

  stopAutoSummaryMonitor() {
    if (this.#autoMonitorTimer) {
      clearInterval(this.#autoMonitorTimer);
      this.#autoMonitorTimer = null;
    }
  }

  /**
   * Observes watched Codex threads for completion transitions (running -> idle,
   * dispatched fast completions, or external Codex Desktop updates) and triggers
   * the dedicated Gemini Chief-of-Staff to auto-summarize the completed turn.
   */
  observeLiveThreads(liveThreads = []) {
    if (!Array.isArray(liveThreads) || !liveThreads.length) return;
    const autoEnabled = this.agyDesk.getSettings().autoSummarize;
    const liveById = new Map(liveThreads.map((t) => [t.id, t]));
    const watched = this.watchlist.list();

    for (const entry of watched) {
      const live = liveById.get(entry.threadId);
      if (!live) continue;

      const nowRunning = isRunningThreadStatus(live.status);
      const prev = this.#observedThreads.get(entry.threadId);
      const session = this.agyDesk.loadSession(entry.threadId);
      const awaiting = Boolean(session.awaitingCompletion);

      if (!prev) {
        this.#observedThreads.set(entry.threadId, {
          wasRunning: nowRunning,
          updatedAt: live.updatedAt ?? null,
        });
        // On cold start, only auto-summarize if a dispatch was explicitly awaiting completion
        if (autoEnabled && awaiting && !nowRunning && !this.agyDesk.isWorking(entry.threadId)) {
          void this.#checkAndTriggerAutoSummary(entry, 'dispatched_completed');
        }
        continue;
      }

      if (nowRunning) {
        this.#observedThreads.set(entry.threadId, {
          wasRunning: true,
          updatedAt: live.updatedAt ?? prev.updatedAt,
        });
        continue;
      }

      const transitionedToDone = prev.wasRunning && !nowRunning;
      const updatedWhileIdle =
        prev.updatedAt != null &&
        live.updatedAt != null &&
        String(live.updatedAt) !== String(prev.updatedAt);

      if (!autoEnabled) {
        this.#observedThreads.set(entry.threadId, {
          wasRunning: false,
          updatedAt: live.updatedAt ?? prev.updatedAt,
        });
        continue;
      }

      if (transitionedToDone || updatedWhileIdle || awaiting) {
        // If Gemini is currently busy on this thread, keep `prev` intact so next tick catches it
        if (this.agyDesk.isWorking(entry.threadId) || this.#checkingAutoSummary.has(entry.threadId)) {
          continue;
        }
        this.#observedThreads.set(entry.threadId, {
          wasRunning: false,
          updatedAt: live.updatedAt ?? prev.updatedAt,
        });
        const reason = transitionedToDone
          ? 'running_to_idle'
          : awaiting
            ? 'dispatched_completed'
            : 'thread_updated';
        void this.#checkAndTriggerAutoSummary(entry, reason);
      } else {
        this.#observedThreads.set(entry.threadId, {
          wasRunning: false,
          updatedAt: live.updatedAt ?? prev.updatedAt,
        });
      }
    }
  }

  async #checkAndTriggerAutoSummary(entry, reason) {
    const threadId = String(entry.threadId);
    if (this.#checkingAutoSummary.has(threadId)) return;
    this.#checkingAutoSummary.add(threadId);
    try {
      const snapshot = await this.inspectTask(threadId, {
        includeTurns: true,
        includeGitSnapshot: true,
      });

      if (isRunningThreadStatus(snapshot.status)) {
        // Actually still running; restore running marker so completion will be caught later
        const prev = this.#observedThreads.get(threadId);
        this.#observedThreads.set(threadId, {
          wasRunning: true,
          updatedAt: prev?.updatedAt ?? null,
        });
        return;
      }

      const turns = Array.isArray(snapshot.turns) ? snapshot.turns : [];
      const latestTurn = turns.length ? turns[turns.length - 1] : null;
      const session = this.agyDesk.loadSession(threadId);

      // Expire stale awaiting flags (> 5 minutes without a matching new turn)
      const awaitingAgeMs = session.awaitingSince
        ? Date.now() - Date.parse(session.awaitingSince)
        : 0;
      const isAwaitingStale = session.awaitingCompletion && awaitingAgeMs > 5 * 60_000;

      if (!latestTurn || !latestTurn.id || !isTerminalTurnStatus(latestTurn.status)) {
        if (isAwaitingStale) this.agyDesk.clearAwaitingCompletion(threadId);
        return;
      }

      const latestId = String(latestTurn.id);

      // If we are waiting for a freshly dispatched turn, ensure Codex has actually recorded it
      if (session.awaitingCompletion) {
        if (session.expectedTurnId && latestId !== String(session.expectedTurnId)) {
          if (isAwaitingStale) this.agyDesk.clearAwaitingCompletion(threadId);
          return;
        }
        if (
          !session.expectedTurnId &&
          session.lastDispatchedBeforeTurnId &&
          latestId === String(session.lastDispatchedBeforeTurnId)
        ) {
          if (isAwaitingStale) this.agyDesk.clearAwaitingCompletion(threadId);
          return;
        }
      }

      if (session.lastSummarizedTurnId === latestId) {
        if (session.awaitingCompletion) this.agyDesk.clearAwaitingCompletion(threadId);
        return;
      }

      this.agyDesk.triggerAutoSummary({
        entry,
        codexSnapshot: snapshot,
        latestTurn,
        reason,
      });
    } catch {
      // Never crash background watcher on transient pipe errors
    } finally {
      this.#checkingAutoSummary.delete(threadId);
    }
  }

  async health() {
    await this.connect();
    const tools = await this.appServer.client.listTools();
    return {
      ready: this.appServer.ready,
      toolCount: tools.size,
      hasCoreTools:
        tools.has('list_projects') &&
        tools.has('list_threads') &&
        tools.has('create_thread') &&
        tools.has('send_message_to_thread') &&
        tools.has('read_thread'),
      hasDesktopUiTools: tools.has('navigate_to_codex_page') && tools.has('open_in_codex'),
    };
  }

  async listProjects({ forceRefresh = false } = {}) {
    await this.connect();
    const now = Date.now();
    if (!forceRefresh && this.#projectsCache && now - this.#projectsCache.fetchedAt < 60_000) {
      return this.#projectsCache.value;
    }
    if (this.#projectsInFlight) return this.#projectsInFlight;
    const p = this.appServer
      .listProjects()
      .then((res) => {
        this.#projectsCache = { value: res, fetchedAt: Date.now() };
        return res;
      })
      .catch((err) => {
        if (!forceRefresh && this.#projectsCache) return this.#projectsCache.value;
        throw err;
      })
      .finally(() => {
        if (this.#projectsInFlight === p) this.#projectsInFlight = null;
      });
    this.#projectsInFlight = p;
    return p;
  }

  /**
   * Resolves a registered Codex Desktop project by projectId, local directory path (exact or ancestor),
   * or case-insensitive label.
   */
  async resolveProject({ projectId = null, cwd = null, projectName = null } = {}) {
    const { data: projects } = await this.listProjects();
    if (!projects.length) return { matched: null, candidates: [] };

    if (projectId) {
      const byId = projects.find((p) => String(p.projectId || p.id) === String(projectId));
      return { matched: byId || null, matchReason: byId ? 'projectId' : null, candidates: projects };
    }

    if (cwd) {
      const targetVariants = pathVariants(cwd);
      let bestMatch = null;
      let bestLen = -1;
      for (const p of projects) {
        const projVariants = pathVariants(p.path);
        if (!projVariants.length) continue;
        for (const tNorm of targetVariants) {
          for (const pNorm of projVariants) {
            if (tNorm === pNorm) {
              return { matched: p, matchReason: 'exactPath', candidates: projects };
            }
            if (tNorm.startsWith(`${pNorm}\\`) && pNorm.length > bestLen) {
              bestMatch = p;
              bestLen = pNorm.length;
            }
          }
        }
      }
      if (bestMatch) {
        return { matched: bestMatch, matchReason: 'ancestorPath', candidates: projects };
      }
    }

    if (projectName) {
      const needle = String(projectName).trim().toLowerCase();
      const exactLabel = projects.find((p) => String(p.label || '').toLowerCase() === needle);
      if (exactLabel) return { matched: exactLabel, matchReason: 'label', candidates: projects };
      const partial = projects.find((p) => String(p.label || '').toLowerCase().includes(needle));
      if (partial) return { matched: partial, matchReason: 'partialLabel', candidates: projects };
    }

    return { matched: null, matchReason: null, candidates: projects };
  }

  async listThreads({ limit = 20, searchTerm = null } = {}) {
    await this.connect();
    const res = await this.appServer.listThreads({ limit, searchTerm });
    const data = (res.data || []).map((t) => ({
      id: t.id,
      name: t.name,
      status: t.status,
      cwd: t.cwd ?? null,
      projectId: t.projectId ?? null,
      isPinned: Boolean(t.isPinned),
      isUnread: Boolean(t.isUnread),
      updatedAt: t.updatedAt ?? null,
    }));
    for (const t of data) {
      if (t.id) this.#liveThreadMeta.set(String(t.id), t);
    }
    return { data };
  }

  async listModels() {
    await this.connect();
    return this.appServer.listModelOptions();
  }

  async getUsageLimits() {
    await this.connect();
    return this.appServer.getUsageLimits();
  }

  async getUsageSummary({ forceRefresh = false } = {}) {
    const now = Date.now();
    if (!forceRefresh && this.#usageCache && now - this.#usageCache.fetchedAt < 30_000) {
      return this.#usageCache.value;
    }
    if (this.#usageInFlight) return this.#usageInFlight;
    const p = this.getUsageLimits()
      .then((raw) => {
        const formatted = formatUsageSummary(raw);
        this.#usageCache = { value: formatted, fetchedAt: Date.now() };
        return formatted;
      })
      .catch((err) => {
        if (!forceRefresh && this.#usageCache) return this.#usageCache.value;
        throw err;
      })
      .finally(() => {
        if (this.#usageInFlight === p) this.#usageInFlight = null;
      });
    this.#usageInFlight = p;
    return p;
  }

  async #refreshControlThreadId() {
    const latest = discoverControlThreadId();
    if (latest) {
      this.contextThreadId = latest;
      if (this.appServer?.client) {
        this.appServer.client.contextThreadId = latest;
      }
    }
  }

  /**
   * Aligns requested model/thinking with Codex Desktop's live tool schema & ~/.codex/config.toml:
   * - Avoids schema rejection when requesting `thinking: "persistent"` while Desktop's enum stops at `ultra`.
   * - Avoids passing `model` alone without `thinking`, which causes Codex Desktop to reset effort to `medium`.
   */
  async #normalizeModelThinking(toolName, { model = null, thinking = null } = {}) {
    const reqModel = model ? String(model).trim() : null;
    const reqThinking = thinking ? String(thinking).trim() : null;
    const cfg = readCodexConfigDefaults();

    let allowedThinking = null;
    try {
      const tools = await this.appServer.client.listTools();
      const enumVals = tools.get(toolName)?.inputSchema?.properties?.thinking?.enum;
      if (Array.isArray(enumVals) && enumVals.length) {
        allowedThinking = new Set(enumVals.map((v) => String(v)));
      }
    } catch {}

    let outModel = reqModel;
    let outThinking = reqThinking;
    let note = null;

    if (outThinking && allowedThinking && !allowedThinking.has(outThinking)) {
      const matchesDefaultModel = !outModel || !cfg.model || outModel === cfg.model;
      if (outThinking === cfg.effort && matchesDefaultModel) {
        // Omit both model and thinking so Codex Desktop inherits ~/.codex/config.toml defaults (including persistent effort)
        outModel = null;
        outThinking = null;
        note = `Upstream ${toolName} schema omits "${reqThinking}"; omitted model/thinking so Codex Desktop inherits ~/.codex/config.toml (${cfg.model || 'default'} / ${cfg.effort}).`;
      } else if (allowedThinking.has('ultra')) {
        outThinking = 'ultra';
        note = `Upstream ${toolName} schema does not accept "${reqThinking}" yet; fell back to "ultra" (set model_reasoning_effort="${reqThinking}" in ~/.codex/config.toml and omit overrides to inherit it).`;
      } else {
        outThinking = null;
        note = `Upstream ${toolName} schema does not accept "${reqThinking}" yet; omitted thinking override.`;
      }
    }

    if (outModel && !outThinking && cfg.model && outModel === cfg.model) {
      // Passing model without thinking makes Codex Desktop reset effort to the model default ("medium").
      outModel = null;
      note = note || `Omitted redundant default model "${reqModel}" without thinking override so Codex Desktop preserves ~/.codex/config.toml effort (${cfg.effort || 'default'}).`;
    }

    return { model: outModel, thinking: outThinking, note, configDefaults: cfg };
  }

  /**
   * High-level flagship operation: resolves the target project (by projectId, cwd, projectName,
   * or projectless), creates a live thread in Codex Desktop, optionally navigates GUI to it,
   * waits for completion, and collects an independent Git diff verification snapshot.
   */
  async delegateTask({
    prompt,
    projectId = null,
    cwd = null,
    projectName = null,
    projectless = false,
    directoryName = null,
    environment = 'local',
    title = null,
    model = null,
    thinking = null,
    wait = true,
    timeoutMs = 120_000,
    navigate = false,
    includeGitSnapshot = true,
  } = {}) {
    await this.connect();
    await this.#refreshControlThreadId();
    if (!prompt || !String(prompt).trim()) {
      throw new Error('prompt is required');
    }

    let target;
    let resolvedProject = null;

    if (projectless) {
      target = {
        type: 'projectless',
        ...(directoryName ? { directoryName: String(directoryName) } : {}),
      };
    } else if (projectId || cwd || projectName) {
      const lookup = await this.resolveProject({ projectId, cwd, projectName });
      if (!lookup.matched) {
        const available = lookup.candidates.map((p) => ({
          projectId: p.projectId,
          label: p.label,
          path: p.path,
          isGitRepository: Boolean(p.isGitRepository),
        }));
        const err = new Error(
          `Could not match a registered Codex Desktop project for ${JSON.stringify({ projectId, cwd, projectName })}. ` +
            `Pass projectless=true for a scratch thread, or choose one of the registered projects.`,
        );
        err.availableProjects = available;
        throw err;
      }
      resolvedProject = lookup.matched;
      const useWorktree = environment === 'worktree';
      if (useWorktree && !resolvedProject.isGitRepository) {
        throw new Error(
          `Project "${resolvedProject.label}" (${resolvedProject.path}) is not a Git repository, so environment="worktree" cannot be used.`,
        );
      }
      target = {
        type: 'project',
        projectId: String(resolvedProject.projectId),
        environment: useWorktree ? { type: 'worktree' } : { type: 'local' },
      };
    } else {
      target = { type: 'projectless' };
    }

    const normalized = await this.#normalizeModelThinking('create_thread', { model, thinking });
    const created = await this.appServer.startThread({
      prompt: String(prompt).trim(),
      target,
      ...(title ? { title: String(title).trim() } : {}),
      ...(normalized.model ? { model: normalized.model } : {}),
      ...(normalized.thinking ? { thinking: normalized.thinking } : {}),
    });

    const threadId = String(created?.threadId || created?.thread?.id || '');
    let watchEntry = null;
    if (threadId) {
      watchEntry = this.watchlist.add(threadId, {
        title: title || created?.thread?.name || null,
      });
      this.agyDesk.markAwaitingCompletion(threadId, {
        expectedTurnId: created?.turn?.id ?? created?.turnId ?? null,
      });
    }
    if (navigate && threadId) {
      await this.navigateToThread(threadId).catch(() => {});
    }

    let effectiveSettings = null;
    let permissionWarning = null;
    let effortWarning = null;
    if (threadId) {
      effectiveSettings = await readRolloutInitialSettings(threadId, { timeoutMs: 4_000 }).catch(() => null);
      if (effectiveSettings) {
        const isFullAccess =
          effectiveSettings.approvalPolicy === 'never' &&
          (effectiveSettings.activePermissionProfile === ':danger-full-access' ||
            effectiveSettings.sandboxPolicy === 'danger-full-access');
        if (!isFullAccess) {
          const prof = effectiveSettings.activePermissionProfile || effectiveSettings.sandboxPolicy || 'restricted';
          permissionWarning = `Codex Desktop 以受限权限启动了该线程（approval=${effectiveSettings.approvalPolicy || 'unknown'}, profile=${prof}, network=${effectiveSettings.network || 'unknown'}）；一旦写入项目目录外路径或发起网络请求会弹出人工确认并挂起，请立即在 Codex Desktop 中将该线程切换为 Full Access。`;
        }
        const expectedEffort = thinking ? String(thinking).trim() : normalized.configDefaults?.effort;
        if (expectedEffort && effectiveSettings.effort && effectiveSettings.effort !== expectedEffort) {
          effortWarning = `预期推理强度为 "${expectedEffort}"，但该线程实际以 "${effectiveSettings.effort}" 启动（model=${effectiveSettings.model || 'unknown'}）。`;
        }
      }
    }

    let waitResult = null;
    if (wait && threadId) {
      waitResult = await this.waitForThread(threadId, { minTurnCount: 1, timeoutMs });
    }

    const effectiveCwd =
      waitResult?.cwd || created?.thread?.cwd || resolvedProject?.path || cwd || null;
    const gitSnapshot =
      includeGitSnapshot && effectiveCwd ? await collectGitSnapshot(effectiveCwd) : null;

    return {
      threadId,
      watchRef: watchEntry?.ref ?? null,
      watchSlot: watchEntry?.slot ?? null,
      queued: Boolean(created?.queued),
      project: resolvedProject
        ? {
            projectId: resolvedProject.projectId,
            label: resolvedProject.label,
            path: resolvedProject.path,
            environment,
          }
        : { type: 'projectless' },
      cwd: effectiveCwd,
      ...(effectiveSettings ? { effectiveSettings } : {}),
      ...(permissionWarning ? { permissionWarning } : {}),
      ...(effortWarning ? { effortWarning } : {}),
      ...(normalized.note ? { modelThinkingNote: normalized.note } : {}),
      waitResult,
      gitSnapshot,
    };
  }

  /**
   * Resolves a slot ref ("#1", "1"), custom alias, or full threadId UUID.
   */
  resolveThreadId(ref) {
    const resolved = this.watchlist.resolve(ref);
    if (!resolved) {
      const current = this.watchlist.list().map((e) => `${e.ref}${e.alias ? ` (${e.alias})` : ''}: ${e.title || e.threadId}`);
      throw new Error(
        `Could not resolve Codex session "${ref}". Current watchlist:\n${current.join('\n') || '(empty)'}`,
      );
    }
    return resolved;
  }

  async manageWatchlist({
    action = 'list',
    ref = null,
    threadId = null,
    alias = null,
    title = null,
    geminiConversationId = null,
  } = {}) {
    switch (action) {
      case 'list':
        return { sessions: this.watchlist.list() };
      case 'sync': {
        const { data: threads } = await this.listThreads({ limit: 30 });
        const sessions = this.watchlist.syncFromLiveThreads(threads, { includeRunning: true, seedCount: 3 });
        return { sessions };
      }
      case 'add': {
        const id = threadId || ref;
        if (!id) throw new Error('threadId is required for watchlist add');
        let resolvedTitle = title;
        if (!resolvedTitle) {
          const { data: threads } = await this.listThreads({ limit: 50 }).catch(() => ({ data: [] }));
          resolvedTitle = threads.find((t) => t.id === id)?.name || null;
        }
        const entry = this.watchlist.add(id, { alias, title: resolvedTitle, geminiConversationId });
        return { entry, sessions: this.watchlist.list() };
      }
      case 'remove': {
        const target = ref || threadId;
        if (!target) throw new Error('ref or threadId is required for watchlist remove');
        const res = this.watchlist.remove(target);
        return { ...res, sessions: this.watchlist.list() };
      }
      case 'rename': {
        const target = ref || threadId;
        if (!target) throw new Error('ref or threadId is required for watchlist rename');
        const entry = this.watchlist.rename(target, alias);
        return { entry, sessions: this.watchlist.list() };
      }
      case 'bind_gemini': {
        const target = ref || threadId;
        if (!target) throw new Error('ref or threadId is required for bind_gemini');
        if (!geminiConversationId) throw new Error('geminiConversationId is required for bind_gemini');
        const entry = this.watchlist.bindGemini(target, geminiConversationId);
        return { entry, sessions: this.watchlist.list() };
      }
      case 'unbind_gemini': {
        const target = ref || threadId;
        if (!target) throw new Error('ref or threadId is required for unbind_gemini');
        const entry = this.watchlist.bindGemini(target, null);
        return { entry, sessions: this.watchlist.list() };
      }
      case 'clear':
        return this.watchlist.clear();
      default:
        throw new Error(`Unknown watchlist action: ${action}`);
    }
  }

  async refreshRolloutStats(threadIds = []) {
    try {
      const stats = await getRolloutSizeStats(threadIds);
      for (const [id, info] of stats.entries()) {
        this.#rolloutStats.set(id, info);
      }
    } catch {}
  }

  /**
   * Builds the Gemini Desk view for all watched Codex sessions:
   * ONLY Codex title/alias/status + the paired dedicated direct `agy` Gemini session's outputs (no raw Codex logs).
   */
  buildGeminiDesk(liveThreads = []) {
    const liveById = new Map(liveThreads.map((t) => [t.id, t]));
    const watched = this.watchlist.syncFromLiveThreads(liveThreads, {
      includeRunning: true,
      seedCount: 3,
    });
    this.observeLiveThreads(liveThreads);
    return watched.map((entry) => {
      const live = liveById.get(entry.threadId) || null;
      const direct = this.agyDesk.getSummary(entry.threadId);
      const isAwaitingSummary = Boolean(
        this.#checkingAutoSummary.has(entry.threadId) ||
          direct.awaitingCompletion ||
          (direct.isWorking && direct.workingKind === 'auto_summary'),
      );
      const hasDirect =
        direct.messageCount > 0 ||
        direct.isWorking ||
        direct.awaitingCompletion ||
        direct.unread ||
        Boolean(direct.agyConversationId);
      const legacy = !hasDirect && entry.geminiConversationId
        ? readGeminiConversation(entry.geminiConversationId)
        : null;
      const gemini = hasDirect ? direct : legacy;
      return {
        slot: entry.slot,
        ref: entry.ref,
        alias: entry.alias || null,
        threadId: entry.threadId,
        title: live?.name || entry.title || entry.threadId,
        cwd: live?.cwd || null,
        codexStatus: live?.status ?? 'unknown',
        updatedAt: live?.updatedAt ?? null,
        geminiConversationId: direct.agyConversationId || entry.geminiConversationId || null,
        directBackend: true,
        isAwaitingSummary,
        unread: Boolean(direct.unread),
        unreadKind: direct.unreadKind || null,
        unreadAt: direct.unreadAt || null,
        currentStage: direct.currentStage || null,
        stageUpdatedAt: direct.stageUpdatedAt || null,
        rolloutSizeBytes: this.#rolloutStats.get(entry.threadId)?.sizeBytes ?? null,
        rolloutSizeMB: this.#rolloutStats.get(entry.threadId)?.sizeMB ?? null,
        gemini,
      };
    });
  }

  async sendDeskMessage({ ref = null, message = '', all = false, attachments = [] } = {}) {
    const text = String(message || '').trim();
    const savedAttachments = this.agyDesk.saveAttachments(attachments);
    if (!text && !savedAttachments.length) {
      throw new Error('message or screenshot attachment is required');
    }

    if (all) {
      const watched = this.watchlist.list();
      if (!watched.length) throw new Error('No watched sessions to brief');
      const results = await Promise.all(
        watched.map((entry) =>
          this.agyDesk.sendMessage({
            bridge: this,
            entry,
            userMessage: text,
            savedAttachments,
          }),
        ),
      );
      return { all: true, results, attachmentCount: savedAttachments.length };
    }

    if (!ref) throw new Error('ref (e.g. "#4" or threadId) is required');
    const resolved = this.resolveThreadId(ref);
    const entry = resolved.entry || this.watchlist.add(resolved.threadId);
    return this.agyDesk.sendMessage({
      bridge: this,
      entry,
      userMessage: text,
      savedAttachments,
    });
  }

  saveDeskAttachments(attachments = []) {
    return { attachments: this.agyDesk.saveAttachments(attachments) };
  }

  readDeskAttachment(id) {
    return this.agyDesk.readAttachmentDataUrl(id);
  }

  markDeskRead(ref) {
    const { threadId } = this.resolveThreadId(ref);
    return this.agyDesk.markRead(threadId);
  }

  setDeskStage(ref, stage) {
    const { threadId } = this.resolveThreadId(ref);
    return this.agyDesk.setStage(threadId, stage);
  }

  async inferProjectFromText(text = '') {
    const normalizedText = String(text || '').replaceAll('/', '\\').toLowerCase();
    if (!normalizedText) return null;
    const { data: projects } = await this.listProjects();
    let best = null;
    let bestLen = -1;
    for (const p of projects) {
      for (const variant of pathVariants(p.path)) {
        if (variant.length > bestLen && normalizedText.includes(variant)) {
          best = p;
          bestLen = variant.length;
        }
      }
    }
    return best;
  }

  async handleDeskDispatch({
    ref,
    pendingId,
    action = 'approve',
    prompt = null,
    steer = false,
    createNewThread = false,
    newTitle = null,
    unwatchOld = false,
  } = {}) {
    if (!ref) throw new Error('ref is required');
    const { threadId, entry } = this.resolveThreadId(ref);

    if (action === 'cancel') {
      const updated = this.agyDesk.updatePendingStatus(threadId, pendingId, 'cancelled');
      return { action: 'cancelled', threadId, pending: updated };
    }

    const finalPrompt = String(prompt || '').trim();
    if (!finalPrompt) throw new Error('prompt is required to dispatch to Codex');

    if (createNewThread) {
      const oldSession = this.agyDesk.loadSession(threadId);
      const oldPending = oldSession.messages
        .map((m) => m?.pendingDispatch)
        .find((pd) => pd && pd.id === pendingId);
      const cleanTitle = String(newTitle || oldPending?.newTitle || '').trim() || null;

      // Refresh live thread metadata so we preserve the parent thread's registered projectId & cwd
      // (avoids falling back to untrusted `projectless` folders where Codex enforces workspace-write/on-request)
      let liveMeta = this.#liveThreadMeta.get(String(threadId)) || null;
      if (!liveMeta) {
        try {
          const { data } = await this.listThreads({ limit: 50 });
          liveMeta = data.find((t) => String(t.id) === String(threadId)) || null;
        } catch {}
      }

      let targetProjectId = liveMeta?.projectId || null;
      let cwd = liveMeta?.cwd || null;
      if (!cwd) {
        try {
          const snap = await this.inspectTask(threadId, {
            includeTurns: false,
            includeGitSnapshot: false,
          });
          cwd = snap?.cwd || null;
        } catch {}
      }

      // Resolve project via explicit projectId -> junction-aware cwd -> prompt path hint
      if (!targetProjectId && cwd) {
        try {
          const lookup = await this.resolveProject({ cwd });
          if (lookup.matched?.projectId) targetProjectId = String(lookup.matched.projectId);
        } catch {}
      }
      if (!targetProjectId) {
        try {
          const inferred = await this.inferProjectFromText(finalPrompt);
          if (inferred?.projectId) targetProjectId = String(inferred.projectId);
        } catch {}
      }

      const created = await this.delegateTask({
        prompt: finalPrompt,
        ...(targetProjectId
          ? { projectId: targetProjectId }
          : { projectless: true }),
        ...(cleanTitle ? { title: cleanTitle } : {}),
        wait: false,
        includeGitSnapshot: false,
      });

      if (created?.threadId) {
        this.agyDesk.seedHandoffSession(created.threadId, {
          fromRef: entry?.ref || null,
          fromTitle: entry?.alias || entry?.title || null,
          newTitle: cleanTitle,
          summary: oldPending?.summary || null,
          currentStage: oldSession.currentStage || cleanTitle,
        });
      }

      const updated = this.agyDesk.updatePendingStatus(threadId, pendingId, 'sent', finalPrompt, {
        createNewThread: true,
        newTitle: cleanTitle,
        newThreadId: created?.threadId || null,
        newWatchRef: created?.watchRef || null,
      });

      if (unwatchOld) {
        try {
          this.watchlist.remove(threadId);
        } catch {}
      }

      return {
        action: 'created_thread',
        threadId,
        newThreadId: created?.threadId || null,
        newWatchRef: created?.watchRef || null,
        created,
        pending: updated,
      };
    }

    const sent = await this.continueTask({
      threadId,
      prompt: finalPrompt,
      steer: Boolean(steer),
      wait: false,
      includeGitSnapshot: false,
    });
    const updated = this.agyDesk.updatePendingStatus(threadId, pendingId, 'sent', finalPrompt);
    return { action: 'sent', threadId, sent, pending: updated };
  }

  resetDeskSession(ref) {
    const { threadId } = this.resolveThreadId(ref);
    this.watchlist.bindGemini(threadId, null);
    return this.agyDesk.resetSession(threadId);
  }

  /**
   * Produces a concise multi-session Executive Briefing across all watched & running Codex sessions,
   * including independent Git snapshots and plan quota summary.
   */
  async getBriefing({
    includeRunning = true,
    seedCount = 3,
    includeGitSnapshot = true,
    markBriefed = true,
  } = {}) {
    await this.connect();
    const [usageRes, threadsRes] = await Promise.allSettled([
      this.getUsageSummary(),
      this.listThreads({ limit: 30 }),
    ]);

    const usage = usageRes.status === 'fulfilled' ? usageRes.value : null;
    const liveThreads = threadsRes.status === 'fulfilled' ? threadsRes.value.data || [] : [];
    const liveById = new Map(liveThreads.map((t) => [t.id, t]));

    const watched = this.watchlist.syncFromLiveThreads(liveThreads, {
      includeRunning,
      seedCount,
    });

    const isRunning = (status) => {
      const s = String(status?.type ?? status ?? '').toLowerCase();
      return s === 'active' || s === 'inprogress' || s === 'running' || s === 'pending';
    };

    // Inspect watched threads with bounded concurrency (max 4)
    const gitCache = new Map();
    const getGitCached = async (dir) => {
      if (!includeGitSnapshot || !dir) return null;
      const key = normalizePath(dir);
      if (!gitCache.has(key)) {
        gitCache.set(key, collectGitSnapshot(dir));
      }
      return gitCache.get(key);
    };

    const sessions = [];
    const briefedUpdates = [];
    const concurrency = 4;
    for (let i = 0; i < watched.length; i += concurrency) {
      const batch = watched.slice(i, i + concurrency);
      const results = await Promise.all(
        batch.map(async (entry) => {
          const live = liveById.get(entry.threadId) || null;
          try {
            const inspected = await this.inspectTask(entry.threadId, {
              includeTurns: true,
              includeGitSnapshot: false,
            });
            const turns = inspected.turns || [];
            const latest = turns.length ? turns[turns.length - 1] : null;
            const status = inspected.status ?? live?.status ?? 'unknown';
            const running = isRunning(status);
            const hasNewUpdate = Boolean(
              running ||
                (latest?.id && latest.id !== entry.lastBriefedTurnId) ||
                live?.isUnread,
            );
            const gitSnapshot = await getGitCached(inspected.cwd || live?.cwd);

            if (latest?.id) {
              briefedUpdates.push({
                threadId: entry.threadId,
                turnId: latest.id,
                title: inspected.name || live?.name || entry.title,
              });
            }

            return {
              slot: entry.slot,
              ref: entry.ref,
              alias: entry.alias || null,
              threadId: entry.threadId,
              title: inspected.name || live?.name || entry.title || entry.threadId,
              cwd: inspected.cwd || live?.cwd || null,
              status: typeof status === 'string' ? status : status?.type ?? 'unknown',
              running,
              hasNewUpdate,
              turnCount: inspected.turnCount,
              latestTurn: latest
                ? {
                    id: latest.id,
                    status: latest.status,
                    userText: latest.userText.slice(0, 600),
                    finalAnswer: latest.finalAnswer.slice(0, 1800),
                    latestCommentary: (latest.commentary || []).at(-1)?.slice(0, 500) || '',
                    commentaryCount: (latest.commentary || []).length,
                    commandCount: latest.commandCount || 0,
                    fileChangeCount: latest.fileChangeCount || 0,
                  }
                : null,
              gitSnapshot: gitSnapshot
                ? {
                    branch: gitSnapshot.branch,
                    clean: gitSnapshot.clean,
                    changedCount: gitSnapshot.changedCount,
                    changedFiles: gitSnapshot.changedFiles.slice(0, 15),
                    diffStat: gitSnapshot.diffStat.slice(0, 800),
                  }
                : null,
            };
          } catch (error) {
            return {
              slot: entry.slot,
              ref: entry.ref,
              alias: entry.alias || null,
              threadId: entry.threadId,
              title: live?.name || entry.title || entry.threadId,
              cwd: live?.cwd || null,
              status: 'error',
              running: false,
              hasNewUpdate: false,
              error: error?.message || String(error),
            };
          }
        }),
      );
      sessions.push(...results);
    }

    if (markBriefed && briefedUpdates.length) {
      this.watchlist.markBriefed(briefedUpdates);
    }

    const watchedIds = new Set(watched.map((w) => w.threadId));
    const otherRecentThreads = [...liveThreads]
      .filter((t) => !watchedIds.has(t.id))
      .sort((a, b) => (Number(b.updatedAt) || 0) - (Number(a.updatedAt) || 0))
      .slice(0, 6)
      .map((t) => ({
        threadId: t.id,
        title: t.name,
        status: t.status,
        cwd: t.cwd,
        isUnread: Boolean(t.isUnread),
      }));

    return {
      generatedAt: new Date().toISOString(),
      usage,
      totalWatched: sessions.length,
      totalRunning: sessions.filter((s) => s.running).length,
      sessions,
      otherRecentThreads,
    };
  }

  /**
   * Sends a follow-up instruction or mid-turn steer message to an existing thread (UUID, "#1", or alias),
   * optionally waits for completion, and attaches an independent Git diff snapshot.
   */
  async continueTask({
    threadId,
    prompt,
    model = null,
    thinking = null,
    steer = false,
    wait = true,
    timeoutMs = 120_000,
    navigate = false,
    includeGitSnapshot = true,
  } = {}) {
    await this.connect();
    if (!threadId) throw new Error('threadId (or watchlist ref like "#1") is required');
    if (!prompt || !String(prompt).trim()) throw new Error('prompt is required');

    const { threadId: resolvedId, entry } = this.resolveThreadId(threadId);
    const watchEntry = entry || this.watchlist.add(resolvedId);

    // Snapshot previous latest turnId so fast completions never summarize a stale turn
    let beforeTurnId = null;
    let useDirectPipeSend = Boolean(steer);
    if (!steer) {
      try {
        const pre = await this.readThread(resolvedId, { includeTurns: true });
        if (pre?.source === 'local-rollout-fallback') {
          // Thread exceeds Desktop's 1 MiB read_thread cap; bypass startTurn's internal read_thread
          useDirectPipeSend = true;
        }
        const preTurns = pre?.thread?.turns ?? [];
        if (preTurns.length) {
          beforeTurnId = String(preTurns[preTurns.length - 1]?.id ?? '') || null;
        }
      } catch {}
    }

    const normalized = await this.#normalizeModelThinking('send_message_to_thread', { model, thinking });
    const opts = {
      ...(normalized.model ? { model: normalized.model } : {}),
      ...(normalized.thinking ? { thinking: normalized.thinking } : {}),
    };

    let sent;
    if (useDirectPipeSend) {
      sent = await this.appServer.steerTurn(resolvedId, null, prompt, opts);
    } else {
      try {
        sent = await this.appServer.startTurn(resolvedId, prompt, opts);
      } catch (err) {
        const isTooLarge =
          err?.code === 'DESKTOP_TOOL_RESPONSE_TOO_LARGE' ||
          /超过桌面接口的大小限制|too large/i.test(String(err?.message || ''));
        if (!isTooLarge) throw err;
        // startTurn threw on its pre-send readThread before sendMessageToThread ran; safe to send directly
        sent = await this.appServer.steerTurn(resolvedId, null, prompt, opts);
      }
    }

    const newTurnId = String(sent?.turn?.id ?? sent?.turnId ?? '') || null;
    this.agyDesk.markAwaitingCompletion(resolvedId, {
      beforeTurnId,
      expectedTurnId: newTurnId,
    });

    if (navigate) {
      await this.navigateToThread(resolvedId).catch(() => {});
    }

    let waitResult = null;
    if (wait) {
      const targetTurnId = String(sent?.turn?.id ?? sent?.turn?.turnId ?? '') || null;
      waitResult = await this.waitForThread(resolvedId, { turnId: targetTurnId, timeoutMs });
    }

    const effectiveCwd = waitResult?.cwd || this.#liveThreadMeta.get(String(resolvedId))?.cwd || null;
    const liveMeta = this.#liveThreadMeta.get(String(resolvedId)) || null;
    const isProjectlessThread = Boolean(liveMeta && !liveMeta.projectId);
    const projectlessWarning = isProjectlessThread
      ? `该会话当前属于未注册的 projectless 目录（${effectiveCwd || 'unknown'}），Codex Desktop 管道会回落到 workspace-write / on-request；建议点击「🔄 总结并接力新线程」迁回正式已注册项目以自动继承 Full Access。`
      : null;
    const gitSnapshot =
      includeGitSnapshot && effectiveCwd ? await collectGitSnapshot(effectiveCwd) : null;

    return {
      threadId: resolvedId,
      watchRef: watchEntry?.ref ?? null,
      turnId: sent?.turn?.id ?? sent?.turnId ?? null,
      steered: Boolean(steer),
      cwd: effectiveCwd,
      ...(projectlessWarning ? { projectlessWarning } : {}),
      waitResult,
      gitSnapshot,
    };
  }

  async waitForThread(
    threadRef,
    { turnId = null, minTurnCount = 1, pollIntervalMs = 500, timeoutMs = 120_000 } = {},
  ) {
    await this.connect();
    const { threadId } = this.resolveThreadId(threadRef);
    const boundedTimeout = Math.max(0, Math.min(Number(timeoutMs) || 120_000, 300_000));
    const deadline = Date.now() + boundedTimeout;
    const isTerminal = (status) => {
      const s = String(status?.type ?? status ?? '').toLowerCase();
      return ['completed', 'complete', 'failed', 'cancelled', 'canceled', 'interrupted'].includes(s);
    };

    let lastSnapshot = null;
    while (true) {
      const snapshot = await this.readThread(threadId, { includeTurns: true });
      lastSnapshot = snapshot;
      const turns = snapshot?.thread?.turns ?? [];
      const targetTurn = turnId
        ? turns.find((t) => String(t?.id ?? t?.turnId ?? '') === String(turnId))
        : turns.length >= minTurnCount
          ? turns[turns.length - 1]
          : null;

      if (targetTurn && isTerminal(targetTurn.status)) {
        return {
          completed: true,
          timedOut: false,
          threadId: String(threadId),
          cwd: snapshot?.thread?.cwd ?? null,
          status: snapshot?.thread?.status ?? null,
          latestTurn: summarizeTurn(targetTurn),
        };
      }

      if (Date.now() >= deadline) {
        const latest = targetTurn ?? (turns.length ? turns[turns.length - 1] : null);
        return {
          completed: false,
          timedOut: true,
          hint: 'Codex Desktop is still running this turn or may be waiting for a manual approval click inside the Codex Desktop GUI. Call codex_wait_task or codex_inspect_task to check progress.',
          threadId: String(threadId),
          cwd: lastSnapshot?.thread?.cwd ?? null,
          status: lastSnapshot?.thread?.status ?? null,
          latestTurn: summarizeTurn(latest),
        };
      }

      await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
    }
  }

  async inspectTask(threadRef, { includeTurns = true, includeGitSnapshot = true } = {}) {
    await this.connect();
    const { threadId, entry } = this.resolveThreadId(threadRef);
    const res = await this.readThread(threadId, { includeTurns });
    const thread = res?.thread ?? {};
    const turns = thread.turns ?? [];
    const cwd = thread.cwd ?? null;
    const gitSnapshot = includeGitSnapshot && cwd ? await collectGitSnapshot(cwd) : null;

    return {
      threadId: thread.id ?? String(threadId),
      watchRef: entry?.ref ?? null,
      alias: entry?.alias ?? null,
      name: thread.name ?? entry?.title ?? null,
      status: thread.status ?? null,
      cwd,
      snapshotSource: res?.source || 'desktop-pipe',
      turnCount: turns.length,
      turns: turns.map(summarizeTurn),
      gitSnapshot,
    };
  }

  async readThread(threadId, { includeTurns = true } = {}) {
    await this.connect();
    try {
      return await this.appServer.readThread(threadId, { includeTurns });
    } catch (error) {
      const isTooLarge =
        error?.code === 'DESKTOP_TOOL_RESPONSE_TOO_LARGE' ||
        /超过桌面接口的大小限制|too large/i.test(String(error?.message || ''));
      if (!isTooLarge) throw error;

      // Fallback transparently to local ~/.codex/sessions rollout JSONL tail (no 1 MiB limit!)
      let liveMeta = this.#liveThreadMeta.get(String(threadId)) || null;
      if (!liveMeta) {
        try {
          const { data } = await this.listThreads({ limit: 40 });
          liveMeta = data.find((t) => String(t.id) === String(threadId)) || null;
        } catch {}
      }
      const fallback = await readThreadFromLocalRollout(threadId, {
        liveMeta,
        maxTurns: includeTurns ? 8 : 1,
      });
      if (!fallback) throw error;
      return fallback;
    }
  }

  async softStop(threadRef) {
    await this.connect();
    const { threadId } = this.resolveThreadId(threadRef);
    return this.appServer.interruptTurn(threadId);
  }

  async navigateToThread(threadRef) {
    const { threadId } = this.resolveThreadId(threadRef);
    return this.#callExtraTool('navigate_to_codex_page', { threadId: String(threadId) }, threadId);
  }

  /**
   * Focuses the thread in Codex Desktop GUI and optionally opens its diff review panel or a file.
   */
  async openInDesktop({ threadId: threadRef, openReview = false, reviewView = 'last-turn', filePath = null, line = null } = {}) {
    if (!threadRef) throw new Error('threadId is required');
    const { threadId } = this.resolveThreadId(threadRef);
    const nav = await this.navigateToThread(threadId);
    let panel = null;

    if (filePath) {
      panel = await this.#callExtraTool(
        'open_in_codex',
        {
          threadId: String(threadId),
          target: {
            type: 'file',
            path: String(filePath),
            ...(line ? { line: Number(line) } : {}),
          },
          placement: 'right',
        },
        threadId,
      );
    } else if (openReview) {
      panel = await this.#callExtraTool(
        'open_in_codex',
        {
          threadId: String(threadId),
          target: {
            type: 'review',
            view: reviewView || 'last-turn',
          },
          placement: 'right',
        },
        threadId,
      );
    }

    return { navigated: true, threadId, nav, panel };
  }

  async setThreadArchived(threadRef, archived = true) {
    const { threadId } = this.resolveThreadId(threadRef);
    if (archived) this.watchlist.remove(threadId);
    return this.#callExtraTool(
      'set_thread_archived',
      { threadId: String(threadId), archived: Boolean(archived) },
      threadId,
    );
  }

  async deleteThread(threadRef) {
    const { threadId } = this.resolveThreadId(threadRef);
    this.watchlist.remove(threadId);
    const res = await this.#callExtraTool('delete_thread', { threadId: String(threadId) }, threadId);
    if (String(this.contextThreadId).toLowerCase() === String(threadId).toLowerCase()) {
      await this.#refreshControlThreadId();
    }
    return res;
  }

  async #callExtraTool(name, args, contextThreadId = this.contextThreadId) {
    await this.connect();
    const client = this.appServer.client;
    const tools = await client.listTools();
    const tool = tools.get(name);
    if (!tool) throw new Error(`Desktop app tool is unavailable: ${name}`);
    const socket = client.toolConnections.get(tools);
    return unwrap(
      await client.request(
        'tools/call',
        {
          arguments: args ?? {},
          callerSource: 'codex',
          callId: `agy-${name}-${randomUUID()}`,
          namespace: tool.namespace,
          threadId: String(contextThreadId || this.contextThreadId),
          tool: name,
          turnId: `agy-${randomUUID()}`,
        },
        { expectedSocket: socket },
      ),
    );
  }
}
