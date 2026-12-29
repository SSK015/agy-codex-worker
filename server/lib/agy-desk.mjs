import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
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

const RESPONSE_SCHEMA = {
  type: 'object',
  properties: {
    reply: {
      type: 'string',
      description:
        'Concise, plain-language Chinese response or progress briefing for the user. Never dump raw JSON or noisy command lists.',
    },
    currentStage: {
      type: ['string', 'null'],
      description:
        'User-assigned current task objective/milestone (STRICTLY <= 20 Chinese characters, no trailing punctuation). Must describe the high-level goal the user wants accomplished—NOT a transient micro-step like "第二轮压测中". Populate when empty or ONLY when the user explicitly shifts to a new objective; otherwise return null to keep the existing objective unchanged.',
    },
    pendingDispatch: {
      type: ['object', 'null'],
      description:
        'Provide this ONLY when the user gave an instruction intended to be sent to Codex Desktop and needs a polished prompt for approval. Set null for pure status briefings or questions.',
      properties: {
        summary: {
          type: 'string',
          description: 'One-line Chinese summary of what this prompt instructs Codex to do.',
        },
        prompt: {
          type: 'string',
          description:
            'Polished, self-contained engineering prompt ready to dispatch to Codex Desktop once the user clicks Approve.',
        },
        steer: {
          type: 'boolean',
          description:
            'True if Codex is currently running and this should steer the active turn; false to start a new turn.',
        },
        createNewThread: {
          type: 'boolean',
          description:
            'Set true ONLY when the user asks to hand off / start a brand-new clean Codex Desktop thread (e.g. migrating off a huge thread or starting a new milestone). Default false for normal follow-ups on the current thread.',
        },
        newTitle: {
          type: ['string', 'null'],
          description:
            'Short Chinese or English title (<= 30 chars) for the brand-new Codex Desktop thread when createNewThread is true; null otherwise.',
        },
      },
      required: ['summary', 'prompt', 'steer'],
      additionalProperties: false,
    },
  },
  required: ['reply'],
  additionalProperties: false,
};

function normalizeStageText(raw) {
  const cleaned = String(raw || '')
    .replace(/[\r\n]+/g, ' ')
    .trim()
    .replace(/[。！!.,;；：:]+$/, '');
  if (!cleaned) return null;
  const chars = Array.from(cleaned);
  return chars.length > 20 ? chars.slice(0, 20).join('') : cleaned;
}

export function resolveAgyBinary(env = process.env) {
  const explicit = String(env.AGY_CLI_PATH || env.CODEX_DESK_AGY_PATH || '').trim();
  if (explicit && fs.existsSync(explicit)) return explicit;

  if (process.platform === 'win32') {
    const localAppData = env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
    const candidates = [
      path.join(localAppData, 'agy', 'bin', 'agy.exe'),
      path.join(localAppData, 'Programs', 'agy', 'agy.exe'),
    ];
    for (const c of candidates) {
      if (fs.existsSync(c)) return c;
    }
  } else {
    const homeBin = path.join(os.homedir(), '.local', 'bin', 'agy');
    if (fs.existsSync(homeBin)) return homeBin;
  }
  return 'agy';
}

function safeFileId(threadId) {
  return String(threadId || 'unknown').replace(/[^a-zA-Z0-9_-]/g, '_');
}

function formatCodexContextForAgy(entry, snapshot) {
  const title = snapshot?.name || entry?.title || entry?.threadId;
  const alias = entry?.alias ? `（别名：${entry.alias}）` : '';
  const statusRaw = snapshot?.status;
  const status = typeof statusRaw === 'string' ? statusRaw : statusRaw?.type ?? 'unknown';
  const cwd = snapshot?.cwd || 'unknown';
  const turns = Array.isArray(snapshot?.turns) ? snapshot.turns : [];
  const recent = turns.slice(-2);

  const lines = [
    `[Codex 会话实时快照]`,
    `- 编号与标题: ${entry?.ref || ''}${alias} ${title}`,
    `- threadId: ${entry?.threadId}`,
    `- 工作目录: ${cwd}`,
    `- 当前状态: ${status}`,
    `- 总轮数: ${snapshot?.turnCount ?? turns.length}`,
  ];

  recent.forEach((t, idx) => {
    const turnNum = Math.max(1, turns.length - recent.length + idx + 1);
    const tStatus = typeof t?.status === 'string' ? t.status : t?.status?.type ?? 'unknown';
    lines.push(
      `\n--- Turn ${turnNum} (${tStatus}, commands=${t?.commandCount || 0}, fileChanges=${t?.fileChangeCount || 0}) ---`,
    );
    if (t?.userText) lines.push(`用户指令: ${t.userText.slice(0, 500)}`);
    if (t?.finalAnswer) lines.push(`Codex 最终答复: ${t.finalAnswer.slice(0, 1600)}`);
    if (Array.isArray(t?.commentary) && t.commentary.length) {
      const recentCommentary = t.commentary.slice(-4);
      if (recentCommentary.length === 1) {
        lines.push(`最新进度播报: ${recentCommentary[0].slice(0, 600)}`);
      } else {
        lines.push(`最近进度播报（共 ${t.commentary.length} 条，展示最近 ${recentCommentary.length} 条）:`);
        recentCommentary.forEach((c, cIdx) => {
          const stepIdx = t.commentary.length - recentCommentary.length + cIdx + 1;
          lines.push(`  [${stepIdx}] ${String(c).slice(0, 420)}`);
        });
      }
    }
  });

  if (snapshot?.gitSnapshot?.isGitRepo) {
    const gs = snapshot.gitSnapshot;
    lines.push(
      `\n[本地 Git 状态] branch=${gs.branch}, clean=${gs.clean}, changedCount=${gs.changedCount}`,
    );
    if (gs.diffStat) lines.push(`diffStat:\n${gs.diffStat.slice(0, 600)}`);
  }

  return lines.join('\n');
}

export class AgyDeskManager {
  constructor({ dataDir = process.env.CODEX_DESK_DATA_DIR || DEFAULT_DATA_DIR } = {}) {
    this.dataDir = dataDir;
    this.sessionsDir = path.join(this.dataDir, 'desk-sessions');
    this.attachmentsDir = path.join(this.dataDir, 'attachments');
    this.schemaPath = path.join(this.dataDir, 'desk-response.schema.json');
    this.settingsPath = path.join(this.dataDir, 'desk-settings.json');
    this.inFlight = new Map(); // threadId -> { startedAt, kind: 'user' | 'auto_summary', turnId? }
    this.#ensureDirs();
  }

  #ensureDirs() {
    fs.mkdirSync(this.sessionsDir, { recursive: true });
    fs.mkdirSync(this.attachmentsDir, { recursive: true });
    const schemaJson = JSON.stringify(RESPONSE_SCHEMA, null, 2);
    let existing = '';
    try {
      existing = fs.readFileSync(this.schemaPath, 'utf8');
    } catch {}
    if (existing !== schemaJson) {
      fs.writeFileSync(this.schemaPath, schemaJson, 'utf8');
    }
  }

  saveAttachments(rawAttachments = []) {
    if (!Array.isArray(rawAttachments) || !rawAttachments.length) return [];
    this.#ensureDirs();
    const mimeToExt = {
      'image/png': 'png',
      'image/jpeg': 'jpg',
      'image/jpg': 'jpg',
      'image/webp': 'webp',
      'image/gif': 'gif',
    };
    const saved = [];
    for (const item of rawAttachments.slice(0, 4)) {
      const dataUrl = String(item?.dataUrl || '').trim();
      const match = dataUrl.match(/^data:(image\/(?:png|jpeg|jpg|webp|gif));base64,([A-Za-z0-9+/=\s]+)$/i);
      if (!match) continue;
      const mimeType = match[1].toLowerCase() === 'image/jpg' ? 'image/jpeg' : match[1].toLowerCase();
      const ext = mimeToExt[mimeType] || 'png';
      const buf = Buffer.from(match[2].replace(/\s+/g, ''), 'base64');
      if (!buf.length || buf.length > 6 * 1024 * 1024) continue;
      const id = `img-${Date.now()}-${randomUUID().slice(0, 6)}.${ext}`;
      const filePath = path.join(this.attachmentsDir, id);
      fs.writeFileSync(filePath, buf);
      const rawThumb = typeof item?.thumbDataUrl === 'string' && item.thumbDataUrl.startsWith('data:image/')
        ? item.thumbDataUrl.slice(0, 45_000)
        : null;
      saved.push({
        id,
        name: String(item?.name || id).slice(0, 80),
        mimeType,
        filePath,
        sizeBytes: buf.length,
        thumbDataUrl: rawThumb,
      });
    }
    return saved;
  }

  readAttachmentDataUrl(id) {
    const clean = String(id || '').trim();
    if (!/^[a-zA-Z0-9._-]+$/.test(clean) || clean.includes('..')) {
      throw new Error('Invalid attachment id');
    }
    const filePath = path.join(this.attachmentsDir, clean);
    if (!fs.existsSync(filePath)) {
      throw new Error(`Attachment not found: ${clean}`);
    }
    const ext = path.extname(clean).toLowerCase();
    const mimeType =
      ext === '.jpg' || ext === '.jpeg'
        ? 'image/jpeg'
        : ext === '.webp'
          ? 'image/webp'
          : ext === '.gif'
            ? 'image/gif'
            : 'image/png';
    const buf = fs.readFileSync(filePath);
    return {
      id: clean,
      mimeType,
      filePath,
      sizeBytes: buf.length,
      dataUrl: `data:${mimeType};base64,${buf.toString('base64')}`,
    };
  }

  getSettings() {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.settingsPath, 'utf8'));
      return {
        autoSummarize: parsed?.autoSummarize !== false,
      };
    } catch {
      return {
        autoSummarize: true,
      };
    }
  }

  updateSettings({ autoSummarize } = {}) {
    this.#ensureDirs();
    const current = this.getSettings();
    const next = {
      ...current,
      ...(autoSummarize !== undefined ? { autoSummarize: Boolean(autoSummarize) } : {}),
    };
    const tmp = `${this.settingsPath}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(next, null, 2), 'utf8');
    fs.renameSync(tmp, this.settingsPath);
    return next;
  }

  isWorking(threadId) {
    return this.inFlight.has(String(threadId));
  }

  #sessionPath(threadId) {
    return path.join(this.sessionsDir, `${safeFileId(threadId)}.json`);
  }

  loadSession(threadId) {
    try {
      const parsed = JSON.parse(fs.readFileSync(this.#sessionPath(threadId), 'utf8'));
      return {
        threadId: String(threadId),
        agyConversationId: parsed?.agyConversationId || null,
        updatedAt: parsed?.updatedAt || null,
        lastError: parsed?.lastError || null,
        lastSummarizedTurnId: parsed?.lastSummarizedTurnId || null,
        awaitingCompletion: Boolean(parsed?.awaitingCompletion),
        awaitingSince: parsed?.awaitingSince || null,
        lastDispatchedBeforeTurnId: parsed?.lastDispatchedBeforeTurnId || null,
        expectedTurnId: parsed?.expectedTurnId || null,
        unread: Boolean(parsed?.unread),
        unreadKind: parsed?.unreadKind || null,
        unreadAt: parsed?.unreadAt || null,
        currentStage: parsed?.currentStage || null,
        stageUpdatedAt: parsed?.stageUpdatedAt || null,
        messages: Array.isArray(parsed?.messages) ? parsed.messages : [],
      };
    } catch {
      return {
        threadId: String(threadId),
        agyConversationId: null,
        updatedAt: null,
        lastError: null,
        lastSummarizedTurnId: null,
        awaitingCompletion: false,
        awaitingSince: null,
        lastDispatchedBeforeTurnId: null,
        expectedTurnId: null,
        unread: false,
        unreadKind: null,
        unreadAt: null,
        currentStage: null,
        stageUpdatedAt: null,
        messages: [],
      };
    }
  }

  setStage(threadId, stageText) {
    const session = this.loadSession(threadId);
    const normalized = normalizeStageText(stageText);
    session.currentStage = normalized;
    session.stageUpdatedAt = normalized ? new Date().toISOString() : null;
    this.#saveSession(session);
    return {
      threadId: String(threadId),
      currentStage: session.currentStage,
      stageUpdatedAt: session.stageUpdatedAt,
    };
  }

  markRead(threadId) {
    const session = this.loadSession(threadId);
    if (!session.unread && !session.unreadKind) return { threadId: String(threadId), unread: false };
    session.unread = false;
    session.unreadKind = null;
    session.unreadAt = null;
    this.#saveSession(session);
    return { threadId: String(threadId), unread: false };
  }

  markAwaitingCompletion(threadId, { beforeTurnId = null, expectedTurnId = null } = {}) {
    const session = this.loadSession(threadId);
    session.awaitingCompletion = true;
    session.awaitingSince = new Date().toISOString();
    session.lastDispatchedBeforeTurnId = beforeTurnId ? String(beforeTurnId) : null;
    session.expectedTurnId = expectedTurnId ? String(expectedTurnId) : null;
    this.#saveSession(session);
    return session;
  }

  clearAwaitingCompletion(threadId) {
    const session = this.loadSession(threadId);
    if (!session.awaitingCompletion && !session.expectedTurnId) return session;
    session.awaitingCompletion = false;
    session.awaitingSince = null;
    session.lastDispatchedBeforeTurnId = null;
    session.expectedTurnId = null;
    this.#saveSession(session);
    return session;
  }

  #saveSession(session) {
    this.#ensureDirs();
    const file = this.#sessionPath(session.threadId);
    const tmp = `${file}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(session, null, 2), 'utf8');
    fs.renameSync(tmp, file);
  }

  resetSession(threadId) {
    const file = this.#sessionPath(threadId);
    try {
      if (fs.existsSync(file)) fs.unlinkSync(file);
    } catch {}
    return { reset: true, threadId: String(threadId) };
  }

  getSummary(threadId, { maxMessages = 24 } = {}) {
    const s = this.loadSession(threadId);
    const active = this.inFlight.get(String(threadId)) || null;
    const geminiMsgs = s.messages.filter((m) => m.role === 'gemini');
    const lastAuto = [...geminiMsgs].reverse().find((m) => m.autoSummary) || null;
    return {
      backend: 'agy-cli',
      agyConversationId: s.agyConversationId,
      isWorking: Boolean(active),
      workingKind: active?.kind || null,
      workingSince: active?.startedAt || null,
      lastError: s.lastError,
      lastSummarizedTurnId: s.lastSummarizedTurnId,
      awaitingCompletion: s.awaitingCompletion,
      unread: Boolean(s.unread),
      unreadKind: s.unreadKind,
      unreadAt: s.unreadAt,
      currentStage: s.currentStage,
      stageUpdatedAt: s.stageUpdatedAt,
      latestAutoSummaryAt: lastAuto?.createdAt || null,
      messageCount: s.messages.length,
      latestGeminiOutput: geminiMsgs.length ? geminiMsgs[geminiMsgs.length - 1].text : '',
      latestUpdatedAt: s.updatedAt,
      messages: s.messages.slice(-maxMessages),
    };
  }

  async checkAgyReady() {
    const bin = resolveAgyBinary();
    return new Promise((resolve) => {
      const child = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      let out = '';
      child.stdout.on('data', (d) => (out += d.toString('utf8')));
      child.on('error', (err) => resolve({ installed: false, bin, error: err.message }));
      child.on('close', (code) =>
        resolve({ installed: code === 0, bin, version: out.trim() || null }),
      );
    });
  }

  /**
   * Starts a direct, non-blocking background `agy` CLI turn for a specific watched Codex session.
   * Multiple Codex sessions run concurrently with zero `main` conversation relay!
   */
  async sendMessage({
    bridge,
    entry,
    userMessage = '',
    attachments = [],
    savedAttachments = null,
    effort = process.env.CODEX_DESK_EFFORT || 'low',
    model = process.env.CODEX_DESK_MODEL || null,
  }) {
    const threadId = String(entry.threadId);
    if (this.inFlight.has(threadId)) {
      return {
        accepted: false,
        alreadyWorking: true,
        threadId,
        message: `${entry.ref} 的专属 Gemini 正在处理上一条消息，请稍候片刻。`,
      };
    }

    const storedAttachments = Array.isArray(savedAttachments)
      ? savedAttachments
      : this.saveAttachments(attachments);
    const trimmedText = String(userMessage || '').trim();
    if (!trimmedText && !storedAttachments.length) {
      throw new Error('message or image attachment is required');
    }
    const effectiveText =
      trimmedText || '请先查看我发来的截图，结合当前 Codex 会话上下文分析情况并给出建议。';

    const session = this.loadSession(threadId);
    const nowIso = new Date().toISOString();
    session.messages.push({
      id: `u-${randomUUID().slice(0, 8)}`,
      role: 'user',
      text: trimmedText,
      attachments: storedAttachments.map(({ id, name, filePath, thumbDataUrl }) => ({
        id,
        name,
        filePath,
        thumbDataUrl,
      })),
      createdAt: nowIso,
    });
    session.lastError = null;
    session.unread = false;
    session.unreadKind = null;
    session.unreadAt = null;
    session.updatedAt = nowIso;
    this.#saveSession(session);

    this.inFlight.set(threadId, { startedAt: nowIso, kind: 'user' });

    // Fire background turn so MCP App returns immediately (zero timeout, full concurrency)
    void this.#runTurnInBackground({
      bridge,
      entry,
      userMessage: effectiveText,
      attachments: storedAttachments,
      effort,
      model,
    });

    return {
      accepted: true,
      isWorking: true,
      threadId,
      ref: entry.ref,
      attachmentCount: storedAttachments.length,
    };
  }

  /**
   * Automatically triggers a concise Chinese completion summary when a Codex turn finishes,
   * without adding a fake user message bubble. Deduplicated by `latestTurn.id`.
   */
  triggerAutoSummary({
    entry,
    codexSnapshot,
    latestTurn,
    reason = 'task_completed',
    effort = process.env.CODEX_DESK_EFFORT || 'low',
    model = process.env.CODEX_DESK_MODEL || null,
  }) {
    const threadId = String(entry.threadId);
    const turnId = String(latestTurn?.id || '');
    if (!turnId) return { accepted: false, reason: 'no_turn_id' };
    if (this.inFlight.has(threadId)) return { accepted: false, alreadyWorking: true };

    const session = this.loadSession(threadId);
    if (session.lastSummarizedTurnId === turnId) {
      return { accepted: false, alreadySummarized: true };
    }

    const nowIso = new Date().toISOString();
    // Claim this turnId immediately so overlapping ticks can never double-trigger
    session.lastSummarizedTurnId = turnId;
    session.awaitingCompletion = false;
    session.awaitingSince = null;
    session.lastDispatchedBeforeTurnId = null;
    session.expectedTurnId = null;
    session.lastError = null;
    this.#saveSession(session);

    this.inFlight.set(threadId, { startedAt: nowIso, kind: 'auto_summary', turnId });
    void this.#runAutoSummaryInBackground({
      entry,
      codexSnapshot,
      latestTurn,
      reason,
      effort,
      model,
    });

    return { accepted: true, isWorking: true, threadId, turnId };
  }

  #buildRoleHeader(entry) {
    return (
      `你是 Codex Desktop 会话 ${entry.ref}（${entry.alias ? `别名 ${entry.alias}，` : ''}标题：${entry.title || entry.threadId}）的一对一专属 Gemini 幕僚长。\n` +
      `分工与职责：\n` +
      `1. 你只负责与用户对话讨论、看截图/看快照、用简洁清晰的人话汇报进展/产出/卡点和下一步建议；不要输出大段原始日志。\n` +
      `2. 实际的编程、修改代码、跑命令和执行实验都由 Codex Desktop 负责，你不亲自改项目文件或执行实验；不要调用任何 MCP 工具（如 codex_*），直接基于下方提供的实时快照回答。\n` +
      `3. 当用户提出要让 Codex 执行的新指示/纠偏/实验任务时，把指示润色为清晰的工程 prompt 填进 pendingDispatch（若 Codex 正在运行且需中途纠偏则 steer=true，否则 steer=false），在 reply 中简明说明思路，等待用户在界面点击批准后发送。\n` +
      `4. 当用户只是问现状、汇报、讨论思路，或进行任务完成后的自动总结时，将 pendingDispatch 设为 null（除非确有明确的待确认后续操作）。\n` +
      `5. currentStage 用于记录用户给本会话下达的「现阶段任务目标」（严格 ≤20 字，写目标本身，例如“实现鉴权中间件并补齐单测”，不要写“正在跑第2轮测试”这类瞬时子步骤）；该目标应保持稳定，只有当目标为空或用户明确切换到新的阶段目标时才填写/更新，其余情况设为 null 保持原目标不变。\n\n`
    );
  }

  #buildTurnReminder(entry, currentStage = null) {
    const aliasPart = entry.alias ? `（${entry.alias}）` : '';
    const stagePart = currentStage
      ? `当前阶段目标：「${currentStage}」（保持稳定：除非用户明确下达了新的阶段目标，否则请将 currentStage 设为 null 保持不变，不要改成瞬时执行步骤）。`
      : '当前尚未记录阶段目标：请在 currentStage 中用 ≤20 字提炼用户给本会话下达的核心任务目标（不要写瞬时子步骤）。';
    return `[角色提醒] 你是 ${entry.ref}${aliasPart} 的专属 Gemini 幕僚长：只负责与用户沟通、分析汇报和起草待派发的 pendingDispatch，不亲自编程、改文件、执行实验或调用 MCP 工具（如 codex_*）；请直接基于下方实时快照作答。${stagePart}\n\n`;
  }

  async #runAutoSummaryInBackground({ entry, codexSnapshot, latestTurn, reason, effort, model }) {
    const threadId = String(entry.threadId);
    try {
      const session = this.loadSession(threadId);
      const isFirstTurn = !session.agyConversationId;
      const contextBlock = formatCodexContextForAgy(entry, codexSnapshot);
      const roleHeader = isFirstTurn
        ? this.#buildRoleHeader(entry)
        : this.#buildTurnReminder(entry, session.currentStage);
      const turnStatus = String(latestTurn?.status?.type ?? latestTurn?.status ?? 'completed');

      const prompt =
        `${roleHeader}${contextBlock}\n\n` +
        `[系统事件：Codex 任务已完成并返回结果（turn状态=${turnStatus}）]\n` +
        `请直接向用户做一份简明、清晰、结构化的中文完成总结，包含：\n` +
        `1. **核心结果 / 关键产出**（完成了什么、改动了哪些文件或得出什么结论）\n` +
        `2. **问题 / 风险 / 卡点**（如有报错、未完成项或需要注意的变更；没有就一句话说明正常）\n` +
        `3. **建议下一步**（给用户 1–2 条最省心的下一步建议；默认把 pendingDispatch 设为 null，不要擅自派发）。`;

      const result = await this.#invokeAgy({
        prompt,
        conversationId: session.agyConversationId,
        effort,
        model,
      });

      const updated = this.loadSession(threadId);
      if (result.conversationId) {
        updated.agyConversationId = result.conversationId;
      }

      const structured = result.structuredOutput;
      const replyText =
        (structured && typeof structured.reply === 'string' && structured.reply.trim()) ||
        result.responseText ||
        '(Gemini returned an empty summary)';

      const pending =
        structured?.pendingDispatch &&
        typeof structured.pendingDispatch.prompt === 'string' &&
        structured.pendingDispatch.prompt.trim()
          ? {
              id: `pd-${randomUUID().slice(0, 8)}`,
              summary: String(structured.pendingDispatch.summary || '拟发给 Codex 的后续指令').trim(),
              prompt: structured.pendingDispatch.prompt.trim(),
              steer: Boolean(structured.pendingDispatch.steer),
              createNewThread: Boolean(structured.pendingDispatch.createNewThread),
              newTitle: structured.pendingDispatch.newTitle
                ? String(structured.pendingDispatch.newTitle).trim().slice(0, 40)
                : null,
              status: 'pending',
              sentAt: null,
            }
          : null;

      const doneAt = new Date().toISOString();
      const nextStage = normalizeStageText(structured?.currentStage);
      if (nextStage) {
        updated.currentStage = nextStage;
        updated.stageUpdatedAt = doneAt;
      }
      updated.messages.push({
        id: `g-${randomUUID().slice(0, 8)}`,
        role: 'gemini',
        autoSummary: true,
        triggerReason: reason,
        triggerTurnId: latestTurn?.id || null,
        triggerTurnStatus: turnStatus,
        text: replyText,
        pendingDispatch: pending,
        durationSeconds: result.durationSeconds ?? null,
        createdAt: doneAt,
      });
      updated.unread = true;
      updated.unreadKind = 'auto_summary';
      updated.unreadAt = doneAt;
      updated.lastError = null;
      updated.updatedAt = doneAt;
      this.#saveSession(updated);
    } catch (err) {
      const updated = this.loadSession(threadId);
      const rawMsg = err?.message || String(err);
      const friendly = /authentication required|not authenticated|login/i.test(rawMsg)
        ? '自动总结失败：Antigravity CLI (`agy`) 尚未登录，请先在终端运行一次 `agy` 登录。'
        : `自动总结失败：${rawMsg}`;
      updated.lastError = friendly;
      updated.messages.push({
        id: `e-${randomUUID().slice(0, 8)}`,
        role: 'error',
        autoSummary: true,
        text: friendly,
        createdAt: new Date().toISOString(),
      });
      updated.updatedAt = new Date().toISOString();
      this.#saveSession(updated);
    } finally {
      this.inFlight.delete(threadId);
    }
  }

  async #runTurnInBackground({ bridge, entry, userMessage, attachments = [], effort, model }) {
    const threadId = String(entry.threadId);
    try {
      let codexSnapshot = null;
      let snapshotError = null;
      try {
        codexSnapshot = await bridge.inspectTask(threadId, {
          includeTurns: true,
          includeGitSnapshot: true,
        });
      } catch (err) {
        codexSnapshot = null;
        snapshotError = err?.message || String(err);
      }

      const session = this.loadSession(threadId);
      const isFirstTurn = !session.agyConversationId;
      const contextBlock = codexSnapshot
        ? formatCodexContextForAgy(entry, codexSnapshot)
        : `[Codex 会话] ${entry.ref} ${entry.alias || entry.title || threadId} (快照暂不可用${snapshotError ? `：${snapshotError}` : ''})`;

      const roleHeader = isFirstTurn
        ? this.#buildRoleHeader(entry)
        : this.#buildTurnReminder(entry, session.currentStage);
      const attachmentBlock =
        Array.isArray(attachments) && attachments.length
          ? `\n\n[用户附带了 ${attachments.length} 张截图：请先调用 read_file 查看以下图片内容再作答；如果起草 pendingDispatch 给 Codex 执行且截图内容相关，请在 prompt 中附上这些绝对路径以便 Codex 读取]\n` +
            attachments.map((a, idx) => `- 截图 ${idx + 1}: ${a.filePath}`).join('\n')
          : '';

      const prompt = `${roleHeader}${contextBlock}${attachmentBlock}\n\n[用户最新消息]\n${userMessage}`;
      const result = await this.#invokeAgy({
        prompt,
        conversationId: session.agyConversationId,
        effort,
        model,
      });

      const updated = this.loadSession(threadId);
      if (result.conversationId) {
        updated.agyConversationId = result.conversationId;
      }

      // Advance watermark if Codex was already idle on a completed turn so we don't redundantly auto-summarize it
      const snapStatus = String(codexSnapshot?.status?.type ?? codexSnapshot?.status ?? '').toLowerCase();
      const snapRunning = ['active', 'inprogress', 'running', 'pending'].includes(snapStatus);
      const latestTurn = Array.isArray(codexSnapshot?.turns) && codexSnapshot.turns.length
        ? codexSnapshot.turns[codexSnapshot.turns.length - 1]
        : null;
      if (!snapRunning && latestTurn?.id) {
        updated.lastSummarizedTurnId = String(latestTurn.id);
        updated.awaitingCompletion = false;
        updated.awaitingSince = null;
      }

      const structured = result.structuredOutput;
      const replyText =
        (structured && typeof structured.reply === 'string' && structured.reply.trim()) ||
        result.responseText ||
        '(Gemini returned an empty response)';

      const pending =
        structured?.pendingDispatch &&
        typeof structured.pendingDispatch.prompt === 'string' &&
        structured.pendingDispatch.prompt.trim()
          ? {
              id: `pd-${randomUUID().slice(0, 8)}`,
              summary: String(structured.pendingDispatch.summary || '拟发给 Codex 的指令').trim(),
              prompt: structured.pendingDispatch.prompt.trim(),
              steer: Boolean(structured.pendingDispatch.steer),
              createNewThread: Boolean(structured.pendingDispatch.createNewThread),
              newTitle: structured.pendingDispatch.newTitle
                ? String(structured.pendingDispatch.newTitle).trim().slice(0, 40)
                : null,
              status: 'pending', // 'pending' | 'sent' | 'cancelled'
              sentAt: null,
            }
          : null;

      const doneAt = new Date().toISOString();
      const nextStage = normalizeStageText(structured?.currentStage);
      if (nextStage) {
        updated.currentStage = nextStage;
        updated.stageUpdatedAt = doneAt;
      }
      updated.messages.push({
        id: `g-${randomUUID().slice(0, 8)}`,
        role: 'gemini',
        text: replyText,
        pendingDispatch: pending,
        durationSeconds: result.durationSeconds ?? null,
        createdAt: doneAt,
      });
      updated.unread = true;
      updated.unreadKind = 'reply';
      updated.unreadAt = doneAt;
      updated.lastError = null;
      updated.updatedAt = doneAt;
      this.#saveSession(updated);
    } catch (err) {
      const updated = this.loadSession(threadId);
      const rawMsg = err?.message || String(err);
      const friendly = /authentication required|not authenticated|login/i.test(rawMsg)
        ? 'Antigravity CLI (`agy`) 尚未登录：请在终端运行一次 `agy` 完成登录授权后重试。'
        : rawMsg;
      updated.lastError = friendly;
      updated.messages.push({
        id: `e-${randomUUID().slice(0, 8)}`,
        role: 'error',
        text: friendly,
        createdAt: new Date().toISOString(),
      });
      updated.updatedAt = new Date().toISOString();
      this.#saveSession(updated);
    } finally {
      this.inFlight.delete(threadId);
    }
  }

  #invokeAgy({ prompt, conversationId = null, effort = 'low', model = null }) {
    const bin = resolveAgyBinary();
    const args = ['--add-dir', this.attachmentsDir];
    if (conversationId) args.push('--conversation', conversationId);
    if (model) args.push('--model', model);
    if (effort) args.push('--effort', effort);
    args.push(
      '--disable-slash-commands',
      '--output-format',
      'json',
      '--json-schema',
      this.schemaPath,
      '--print-timeout',
      '180s',
      '-p',
      prompt,
    );

    return new Promise((resolve, reject) => {
      const startedAtMs = Date.now();
      const child = spawn(bin, args, {
        cwd: this.dataDir,
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });

      let stdout = '';
      let stderr = '';
      child.stdout.on('data', (chunk) => (stdout += chunk.toString('utf8')));
      child.stderr.on('data', (chunk) => (stderr += chunk.toString('utf8')));
      child.on('error', (err) => reject(new Error(`Failed to launch agy CLI (${bin}): ${err.message}`)));

      child.on('close', (code) => {
        const wallSeconds = Math.max(0.1, (Date.now() - startedAtMs) / 1000);
        const trimmed = stdout.trim();
        let parsed = null;
        if (trimmed) {
          // Find the last JSON object line in stdout
          const lines = trimmed.split(/\r?\n/).reverse();
          for (const line of lines) {
            try {
              const obj = JSON.parse(line);
              if (obj && typeof obj === 'object') {
                parsed = obj;
                break;
              }
            } catch {}
          }
        }

        if (parsed && parsed.status === 'SUCCESS') {
          let structured = parsed.structured_output || null;
          if (!structured && typeof parsed.response === 'string') {
            try {
              const maybe = JSON.parse(parsed.response);
              if (maybe && typeof maybe === 'object' && 'reply' in maybe) structured = maybe;
            } catch {}
          }
          resolve({
            conversationId: parsed.conversation_id || conversationId || null,
            responseText: String(parsed.response || '').trim(),
            structuredOutput: structured,
            durationSeconds: wallSeconds,
          });
          return;
        }

        const errMsg =
          parsed?.error ||
          stderr.trim() ||
          trimmed ||
          `agy exited with code ${code}`;
        reject(new Error(errMsg));
      });
    });
  }

  /**
   * Marks a pendingDispatch card as sent or cancelled after user action.
   */
  updatePendingStatus(threadId, pendingId, status, editedPrompt = null, extra = null) {
    const session = this.loadSession(threadId);
    let target = null;
    for (const msg of session.messages) {
      if (msg?.pendingDispatch?.id === pendingId) {
        target = msg.pendingDispatch;
        target.status = status;
        if (editedPrompt != null) target.prompt = String(editedPrompt);
        if (status === 'sent') target.sentAt = new Date().toISOString();
        if (extra && typeof extra === 'object') {
          Object.assign(target, extra);
        }
        break;
      }
    }
    if (target) {
      session.unread = false;
      session.unreadKind = null;
      session.unreadAt = null;
      session.updatedAt = new Date().toISOString();
      this.#saveSession(session);
    }
    return target;
  }

  /**
   * Seeds a newly created handoff Codex thread's Gemini Desk session with a concise
   * handoff note and inherited stage objective so it starts warm.
   */
  seedHandoffSession(
    newThreadId,
    { fromRef = null, fromTitle = null, newTitle = null, summary = null, currentStage = null } = {},
  ) {
    const session = this.loadSession(newThreadId);
    const nowIso = new Date().toISOString();
    const stage = normalizeStageText(currentStage || newTitle);
    if (stage && !session.currentStage) {
      session.currentStage = stage;
      session.stageUpdatedAt = nowIso;
    }
    const origin = [fromRef, fromTitle].filter(Boolean).join(' ');
    const note = [
      `已从 **${origin || '旧会话'}** 接力开启全新 Codex 线程${newTitle ? `「${newTitle}」` : ''}。`,
      summary ? `交接摘要：${summary}` : '',
      `新线程正在 Codex Desktop 中启动，跑完本轮后我会自动为你总结结果。`,
    ]
      .filter(Boolean)
      .join('\n\n');
    session.messages.push({
      id: `g-${randomUUID().slice(0, 8)}`,
      role: 'gemini',
      text: note,
      pendingDispatch: null,
      createdAt: nowIso,
    });
    session.updatedAt = nowIso;
    this.#saveSession(session);
    return session;
  }
}
