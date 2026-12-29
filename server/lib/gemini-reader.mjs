import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const DEFAULT_BRAIN_ROOT = path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

function cleanUserRequest(raw) {
  const str = String(raw || '').trim();
  const match = str.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i);
  return (match ? match[1] : str).trim();
}

function cleanSystemMessage(raw) {
  const str = String(raw || '').trim();
  const block = str.match(/<SYSTEM_MESSAGE>\s*([\s\S]*?)\s*<\/SYSTEM_MESSAGE>/i);
  const inner = (block ? block[1] : str).trim();
  const contentIdx = inner.indexOf('content=');
  if (contentIdx === -1) return '';
  const body = inner.slice(contentIdx + 'content='.length).trim();
  if (/^\[Notice\]/i.test(body)) return '';
  return body;
}

function unquoteJsonString(value) {
  if (typeof value !== 'string') return '';
  const trimmed = value.trim();
  if (trimmed.startsWith('"') && trimmed.endsWith('"')) {
    try {
      const parsed = JSON.parse(trimmed);
      if (typeof parsed === 'string') return parsed.trim();
    } catch {
      // Fall back to raw text
    }
  }
  return trimmed;
}

function readJsonlLines(filePath) {
  try {
    return fs.readFileSync(filePath, 'utf8').split(/\r?\n/).filter(Boolean);
  } catch {
    return [];
  }
}

/**
 * Reads a local Antigravity (Gemini) conversation or dedicated subagent's
 * transcript.jsonl (falling back to transcript_full.jsonl only for truncated lines)
 * and extracts clean user/Gemini messages and live activity status.
 */
export function readGeminiConversation(
  conversationId,
  { brainRoot = process.env.ANTIGRAVITY_BRAIN_ROOT || DEFAULT_BRAIN_ROOT, maxMessages = 16 } = {},
) {
  const id = String(conversationId || '').trim();
  if (!id || !UUID_RE.test(id)) return null;

  const logsDir = path.join(brainRoot, id, '.system_generated', 'logs');
  const compactPath = path.join(logsDir, 'transcript.jsonl');
  if (!fs.existsSync(compactPath)) {
    return {
      conversationId: id,
      exists: false,
      isWorking: true,
      messageCount: 0,
      latestGeminiOutput: '',
      latestUpdatedAt: null,
      messages: [],
    };
  }

  const fullPath = path.join(logsDir, 'transcript_full.jsonl');
  const lines = readJsonlLines(compactPath);
  let fullLinesCache = null;
  const getFullObj = (lineIdx) => {
    if (fullLinesCache === null) {
      fullLinesCache = fs.existsSync(fullPath) ? readJsonlLines(fullPath) : [];
    }
    const raw = fullLinesCache[lineIdx];
    if (!raw) return null;
    try {
      return JSON.parse(raw);
    } catch {
      return null;
    }
  };

  const messages = [];
  let lastStep = null;
  let latestUpdatedAt = null;
  let lastTurnUsedSendMessage = false;

  for (let i = 0; i < lines.length; i++) {
    let obj;
    try {
      obj = JSON.parse(lines[i]);
    } catch {
      continue;
    }
    lastStep = obj;
    if (obj?.created_at) latestUpdatedAt = obj.created_at;

    const type = String(obj?.type || '');
    const truncatedFields = Array.isArray(obj?.truncated_fields) ? obj.truncated_fields : [];

    if (type === 'USER_INPUT') {
      lastTurnUsedSendMessage = false;
      let content = obj?.content;
      if (truncatedFields.includes('content')) {
        const fullObj = getFullObj(i);
        if (fullObj && typeof fullObj.content === 'string') content = fullObj.content;
      }
      const text = cleanUserRequest(content);
      if (text) {
        messages.push({
          role: 'user',
          text,
          createdAt: obj?.created_at || null,
          stepIndex: obj?.step_index ?? i,
        });
      }
      continue;
    }

    if (type === 'SYSTEM_MESSAGE') {
      lastTurnUsedSendMessage = false;
      let content = obj?.content;
      if (truncatedFields.includes('content')) {
        const fullObj = getFullObj(i);
        if (fullObj && typeof fullObj.content === 'string') content = fullObj.content;
      }
      const text = cleanSystemMessage(content);
      if (text) {
        messages.push({
          role: 'user',
          text,
          createdAt: obj?.created_at || null,
          stepIndex: obj?.step_index ?? i,
        });
      }
      continue;
    }

    if (type === 'PLANNER_RESPONSE') {
      let toolCalls = Array.isArray(obj?.tool_calls) ? obj.tool_calls : [];
      if (truncatedFields.includes('tool_calls')) {
        const fullObj = getFullObj(i);
        if (Array.isArray(fullObj?.tool_calls)) toolCalls = fullObj.tool_calls;
      }

      const sendMsgCalls = toolCalls.filter((tc) => tc?.name === 'send_message');
      if (sendMsgCalls.length) {
        for (const tc of sendMsgCalls) {
          const rawMsg = tc?.args?.Message ?? tc?.arguments?.Message ?? '';
          const msgText = unquoteJsonString(rawMsg);
          if (msgText) {
            messages.push({
              role: 'gemini',
              text: msgText,
              createdAt: obj?.created_at || null,
              stepIndex: obj?.step_index ?? i,
            });
            lastTurnUsedSendMessage = true;
          }
        }
        continue;
      }

      let content = obj?.content;
      if (truncatedFields.includes('content')) {
        const fullObj = getFullObj(i);
        if (fullObj && typeof fullObj.content === 'string') content = fullObj.content;
      }
      const text = String(content || '').trim();
      // Skip brief post-send_message acknowledgement notes so the actual briefing stays primary
      if (text && !(lastTurnUsedSendMessage && text.length < 80)) {
        messages.push({
          role: 'gemini',
          text,
          createdAt: obj?.created_at || null,
          stepIndex: obj?.step_index ?? i,
        });
      }
    }
  }

  const lastType = String(lastStep?.type || '');
  const lastStatus = String(lastStep?.status || '');
  const lastContent = String(lastStep?.content || '').trim();
  const isWorking = Boolean(
    lastStep &&
      (lastStatus !== 'DONE' ||
        lastType === 'USER_INPUT' ||
        lastType === 'SYSTEM_MESSAGE' ||
        lastType === 'GENERIC' ||
        (lastType === 'PLANNER_RESPONSE' && !lastContent)),
  );

  const geminiMessages = messages.filter((m) => m.role === 'gemini');
  const latestGeminiOutput = geminiMessages.length ? geminiMessages[geminiMessages.length - 1].text : '';

  return {
    conversationId: id,
    exists: true,
    isWorking,
    messageCount: messages.length,
    latestGeminiOutput,
    latestUpdatedAt,
    messages: messages.slice(-maxMessages),
  };
}
