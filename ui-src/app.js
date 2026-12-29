import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';

const app = new App({ name: 'Codex Tasks', version: '0.15.0' }, {});

const state = {
  health: null,
  usage: null,
  projects: [],
  threads: [],
  watchlist: [],
  geminiDesk: [],
  selectedThreadId: null,
  selectedDetail: null,
  lastRenderedDetailKey: '',
  lastRenderedDeskKey: '',
  viewMode: 'desk', // 'desk' (1:1 Gemini Desk, default) | 'direct' (Raw Codex + Direct send)
  sendMode: 'gemini', // in Direct view composer: 'gemini' | 'direct'
  composerTargetId: null,
  editingAliasFor: null,
  editingStageFor: null,
  spawningFor: null,
  filter: 'all',
  search: '',
  refreshInFlight: false,
  autoRefresh: true,
  autoSummarize: true,
  seenAutoSummaryAt: {}, // threadId -> ISO timestamp last seen
  seenInitialized: false,
  deskAttachments: [], // [{ name, mimeType, dataUrl, thumbDataUrl }]
  directAttachments: [],
  sidebarCollapsed: false,
  canMessageHost: false,
  canOpenLinks: false,
  bannerTimer: null,
  confirmDeleteId: null,
};

const els = {
  deskWorkspace: document.getElementById('desk-workspace'),
  directWorkspace: document.getElementById('direct-workspace'),
  deskList: document.getElementById('desk-list'),
  deskDetail: document.getElementById('desk-detail'),
  btnAddWatched: document.getElementById('btn-add-watched'),
  btnViewDesk: document.getElementById('btn-view-desk'),
  btnViewDirect: document.getElementById('btn-view-direct'),
  btnToggleSidebar: document.getElementById('btn-toggle-sidebar'),
  healthDot: document.getElementById('health-dot'),
  planBadge: document.getElementById('plan-badge'),
  quotaWrap: document.getElementById('quota-wrap'),
  quotaFill: document.getElementById('quota-fill'),
  quotaText: document.getElementById('quota-text'),
  btnAuto: document.getElementById('btn-auto'),
  btnNewTask: document.getElementById('btn-new-task'),
  btnRefresh: document.getElementById('btn-refresh'),
  refreshIcon: document.getElementById('refresh-icon'),
  banner: document.getElementById('banner'),
  drawer: document.getElementById('new-task-drawer'),
  btnCloseDrawer: document.getElementById('btn-close-drawer'),
  newProject: document.getElementById('new-project'),
  newModel: document.getElementById('new-model'),
  newThinking: document.getElementById('new-thinking'),
  newTitle: document.getElementById('new-title'),
  newWorktree: document.getElementById('new-worktree'),
  newNavigate: document.getElementById('new-navigate'),
  newPrompt: document.getElementById('new-prompt'),
  newTaskStatus: document.getElementById('new-task-status'),
  btnSubmitTask: document.getElementById('btn-submit-task'),
  searchInput: document.getElementById('search-input'),
  threadList: document.getElementById('thread-list'),
  detailPane: document.getElementById('detail-pane'),
};

const READONLY_PROGRESS_PROMPT =
  '请在不打断 Codex 当前任务的前提下，仅基于当前实时快照向我汇报最新进展：1) Codex 当前是否在运行、正在执行哪一步；2) 目前已完成的阶段性产出与文件改动；3) 是否有卡点、报错或在等待确认。只做纯汇报即可，不需要起草或发送给 Codex 的指令（pendingDispatch 设为 null）。';

const HANDOFF_DRAFT_PROMPT =
  '请帮我准备一份「接力到全新 Codex 线程」的交接草案（不要修改当前代码或打断旧线程）：结合当前会话进展与 Git 状态，1) 在 reply 中简明总结已完成里程碑与交接要点；2) 在 pendingDispatch 中将 createNewThread 设为 true、steer 设为 false，填一个简洁的新线程标题 newTitle（≤24字），并把 prompt 写成一份自包含、边界清晰的工程交接指令（写明当前 Git 分支/commit、关键文件或报告路径、已完成且无需重做的部分、剩余风险与下一阶段明确目标），等我确认后一键开启全新 Codex 线程。';

function applyThemeContext(ctx) {
  if (!ctx) return;
  if (ctx.theme) {
    applyDocumentTheme(ctx.theme);
    document.documentElement.dataset.theme = ctx.theme;
  }
  if (ctx.styles?.variables) {
    applyHostStyleVariables(ctx.styles.variables);
  }
}

function openImageLightbox({ id = null, dataUrl = null, name = '', filePath = '' } = {}) {
  const existing = document.getElementById('img-lightbox');
  if (existing) existing.remove();

  const overlay = document.createElement('div');
  overlay.id = 'img-lightbox';
  overlay.className = 'img-lightbox';

  const closeBtn = document.createElement('button');
  closeBtn.type = 'button';
  closeBtn.className = 'img-lightbox-close';
  closeBtn.textContent = '关闭 (Esc)';

  const img = document.createElement('img');
  if (dataUrl) img.src = dataUrl;
  img.alt = name || 'screenshot';

  const caption = document.createElement('div');
  caption.className = 'img-lightbox-caption';
  caption.textContent = filePath || name || '';

  const close = () => {
    document.removeEventListener('keydown', onKey);
    overlay.remove();
  };
  const onKey = (e) => {
    if (e.key === 'Escape') close();
  };
  closeBtn.addEventListener('click', close);
  overlay.addEventListener('click', (e) => {
    if (e.target === overlay) close();
  });
  document.addEventListener('keydown', onKey);

  overlay.appendChild(closeBtn);
  overlay.appendChild(img);
  if (caption.textContent) overlay.appendChild(caption);
  document.body.appendChild(overlay);

  if (id) {
    void callTool('codex_desk_image', { id })
      .then((res) => {
        if (res?.dataUrl && document.body.contains(img)) img.src = res.dataUrl;
        if (res?.filePath && document.body.contains(caption)) caption.textContent = res.filePath;
      })
      .catch(() => {});
  }
}

function prepareImageAttachment(file) {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new Error('Failed to read image file'));
    reader.onload = () => {
      const rawUrl = String(reader.result || '');
      const img = new Image();
      img.onerror = () => reject(new Error('Unsupported or corrupted image'));
      img.onload = () => {
        try {
          const w = img.naturalWidth || img.width || 1;
          const h = img.naturalHeight || img.height || 1;

          // Full clarity image capped at 1600px on longest side
          const maxFull = 1600;
          const scaleFull = Math.min(1, maxFull / Math.max(w, h));
          const fw = Math.max(1, Math.round(w * scaleFull));
          const fh = Math.max(1, Math.round(h * scaleFull));
          const cFull = document.createElement('canvas');
          cFull.width = fw;
          cFull.height = fh;
          const ctxFull = cFull.getContext('2d');
          ctxFull.drawImage(img, 0, 0, fw, fh);

          let dataUrl;
          let mimeType = file.type || 'image/png';
          if (scaleFull === 1 && mimeType === 'image/png' && rawUrl.length < 480_000) {
            dataUrl = rawUrl;
          } else {
            dataUrl = cFull.toDataURL('image/jpeg', 0.88);
            mimeType = 'image/jpeg';
          }

          // Compact thumbnail for chat history & draft preview (~6-10 KiB)
          const maxThumb = 240;
          const scaleThumb = Math.min(1, maxThumb / Math.max(w, h));
          const tw = Math.max(1, Math.round(w * scaleThumb));
          const th = Math.max(1, Math.round(h * scaleThumb));
          const cThumb = document.createElement('canvas');
          cThumb.width = tw;
          cThumb.height = th;
          const ctxThumb = cThumb.getContext('2d');
          ctxThumb.drawImage(img, 0, 0, tw, th);
          const thumbDataUrl = cThumb.toDataURL('image/jpeg', 0.74);

          resolve({
            name: file.name || `screenshot-${Date.now()}.jpg`,
            mimeType,
            dataUrl,
            thumbDataUrl,
          });
        } catch (err) {
          reject(err);
        }
      };
      img.src = rawUrl;
    };
    reader.readAsDataURL(file);
  });
}

function wireImageComposerControls({ box, textarea, draftKey, footerLeft }) {
  const strip = document.createElement('div');
  strip.className = 'attach-strip hidden';

  const renderStrip = () => {
    const list = state[draftKey] || [];
    strip.innerHTML = '';
    strip.classList.toggle('hidden', !list.length);
    list.forEach((att, idx) => {
      const itemWrap = document.createElement('div');
      itemWrap.className = 'attach-thumb-wrap';
      const thumb = document.createElement('img');
      thumb.className = 'attach-thumb';
      thumb.src = att.thumbDataUrl || att.dataUrl;
      thumb.alt = att.name || 'screenshot';
      thumb.title = `${att.name || '截图'}（点击放大预览）`;
      thumb.addEventListener('click', () =>
        openImageLightbox({ dataUrl: att.dataUrl, name: att.name }),
      );
      const rmBtn = document.createElement('button');
      rmBtn.type = 'button';
      rmBtn.className = 'attach-remove';
      rmBtn.textContent = '×';
      rmBtn.title = '移除截图';
      rmBtn.addEventListener('click', (e) => {
        e.stopPropagation();
        state[draftKey].splice(idx, 1);
        renderStrip();
      });
      itemWrap.appendChild(thumb);
      itemWrap.appendChild(rmBtn);
      strip.appendChild(itemWrap);
    });
  };

  const addFiles = async (fileList) => {
    const imgs = [...(fileList || [])].filter((f) => f && /^image\//i.test(f.type || ''));
    if (!imgs.length) return;
    const room = Math.max(0, 4 - state[draftKey].length);
    if (!room) {
      showBanner('单条消息最多附带 4 张截图。', 'warn', 2500);
      return;
    }
    for (const file of imgs.slice(0, room)) {
      try {
        const prepared = await prepareImageAttachment(file);
        state[draftKey].push(prepared);
      } catch (err) {
        showBanner(`截图读取失败: ${err.message}`, 'error', 3000);
      }
    }
    if (imgs.length > room) {
      showBanner('已添加前 4 张截图（单条上限 4 张）。', 'warn', 2500);
    }
    renderStrip();
  };

  // Hidden file picker + button
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.accept = 'image/*';
  fileInput.multiple = true;
  fileInput.style.display = 'none';
  fileInput.addEventListener('change', () => {
    void addFiles(fileInput.files);
    fileInput.value = '';
  });

  const pickBtn = document.createElement('button');
  pickBtn.type = 'button';
  pickBtn.className = 'attach-btn';
  pickBtn.textContent = '📷 截图';
  pickBtn.title = '选择图片文件，或直接 Ctrl+V 粘贴截图 / 拖拽图片到输入框';
  pickBtn.addEventListener('click', () => fileInput.click());

  footerLeft.appendChild(fileInput);
  footerLeft.appendChild(pickBtn);

  // Ctrl+V paste screenshot directly in textarea
  textarea.addEventListener('paste', (e) => {
    const items = e.clipboardData?.items;
    if (!items) return;
    const pastedImages = [];
    for (const item of items) {
      if (item.kind === 'file' && /^image\//i.test(item.type || '')) {
        const f = item.getAsFile();
        if (f) pastedImages.push(f);
      }
    }
    if (pastedImages.length) {
      e.preventDefault();
      void addFiles(pastedImages);
    }
  });

  // Drag & drop screenshots onto composer box
  box.addEventListener('dragover', (e) => {
    if (e.dataTransfer?.types?.includes('Files')) {
      e.preventDefault();
      box.classList.add('is-dragover');
    }
  });
  box.addEventListener('dragleave', (e) => {
    if (!box.contains(e.relatedTarget)) box.classList.remove('is-dragover');
  });
  box.addEventListener('drop', (e) => {
    box.classList.remove('is-dragover');
    const files = e.dataTransfer?.files;
    if (files && files.length) {
      const hasImg = [...files].some((f) => /^image\//i.test(f.type || ''));
      if (hasImg) {
        e.preventDefault();
        void addFiles(files);
      }
    }
  });

  renderStrip();
  return { strip, renderStrip };
}

function showBanner(text, kind = 'warn', durationMs = 4500) {
  clearTimeout(state.bannerTimer);
  if (!text) {
    els.banner.classList.add('hidden');
    return;
  }
  els.banner.textContent = text;
  els.banner.className = `banner ${kind}`;
  if (durationMs > 0) {
    state.bannerTimer = setTimeout(() => els.banner.classList.add('hidden'), durationMs);
  }
}

function normalizeStatus(status) {
  const raw = typeof status === 'string' ? status : status?.type ?? 'unknown';
  return String(raw).toLowerCase();
}

function isRunningStatus(status) {
  const s = normalizeStatus(status);
  return s === 'active' || s === 'inprogress' || s === 'running' || s === 'pending';
}

function statusMeta(status) {
  const s = normalizeStatus(status);
  if (isRunningStatus(s)) return { label: 'Running', dot: 'dot-active', badge: 'badge-info' };
  if (s === 'idle' || s === 'completed' || s === 'complete') {
    return { label: 'Idle', dot: 'dot-ok', badge: 'badge-ok' };
  }
  if (s === 'failed' || s === 'error') return { label: 'Failed', dot: 'dot-err', badge: 'badge-err' };
  if (s === 'interrupted' || s === 'cancelled' || s === 'canceled') {
    return { label: 'Stopped', dot: 'dot-warn', badge: 'badge-warn' };
  }
  if (s === 'notloaded') return { label: 'Saved', dot: 'dot-muted', badge: 'badge-muted' };
  return { label: s || 'Unknown', dot: 'dot-muted', badge: 'badge-muted' };
}

function cleanTitle(raw, fallback = 'Untitled task') {
  const str = String(raw || '').trim();
  if (!str) return fallback;
  if (str.startsWith('# Files mentioned by the user:')) {
    const reqIdx = str.indexOf('## My request:');
    if (reqIdx !== -1) {
      const after = str.slice(reqIdx + '## My request:'.length).replace(/\s+/g, ' ').trim();
      if (after) return after;
    }
    const imgMatch = str.match(/##\s+([^\s:]+\.(?:png|jpg|jpeg|webp))/i);
    return imgMatch ? `Image task (${imgMatch[1].slice(0, 22)})` : 'Image attachment task';
  }
  return str.replace(/\s+/g, ' ').trim();
}

function shortPath(p) {
  if (!p) return 'projectless';
  const normalized = String(p).replaceAll('/', '\\');
  const parts = normalized.split('\\').filter(Boolean);
  return parts.length >= 2 ? parts.slice(-2).join('\\') : normalized;
}

function formatAgo(ts) {
  if (!ts) return '';
  const ms = typeof ts === 'string'
    ? Date.parse(ts)
    : Number(ts) > 1e12
      ? Number(ts)
      : Number(ts) * 1000;
  if (!Number.isFinite(ms)) return '';
  const diffSec = Math.max(0, Math.floor((Date.now() - ms) / 1000));
  if (diffSec < 60) return 'now';
  if (diffSec < 3600) return `${Math.floor(diffSec / 60)}m`;
  if (diffSec < 86400) return `${Math.floor(diffSec / 3600)}h`;
  return `${Math.floor(diffSec / 86400)}d`;
}

function extractResultPayload(result) {
  if (!result) return null;
  if (result.structuredContent && typeof result.structuredContent === 'object') {
    return result.structuredContent;
  }
  const textPart = Array.isArray(result.content)
    ? result.content.find((c) => c?.type === 'text' && typeof c.text === 'string')
    : null;
  if (!textPart) return null;
  try {
    return JSON.parse(textPart.text);
  } catch {
    return null;
  }
}

function watchEntryFor(threadId) {
  return state.watchlist.find((w) => w.threadId === threadId) || null;
}

function mergePayload(payload) {
  if (!payload || typeof payload !== 'object') return;
  if (payload.health) state.health = payload.health;
  if (payload.usage) state.usage = payload.usage;
  if (Array.isArray(payload.projects)) {
    state.projects = payload.projects;
    renderProjectSelect();
  }
  if (Array.isArray(payload.threads)) state.threads = payload.threads;
  if (Array.isArray(payload.watchlist)) state.watchlist = payload.watchlist;
  if (payload.deskSettings && typeof payload.deskSettings.autoSummarize === 'boolean') {
    state.autoSummarize = payload.deskSettings.autoSummarize;
  }
  if (Array.isArray(payload.geminiDesk)) {
    state.geminiDesk = payload.geminiDesk;
    if (!state.seenInitialized) {
      for (const d of payload.geminiDesk) {
        if (d.gemini?.latestAutoSummaryAt) {
          state.seenAutoSummaryAt[d.threadId] = d.gemini.latestAutoSummaryAt;
        }
      }
      state.seenInitialized = true;
    } else if (state.selectedThreadId) {
      const activeDesk = payload.geminiDesk.find((d) => d.threadId === state.selectedThreadId);
      if (activeDesk?.gemini?.latestAutoSummaryAt) {
        state.seenAutoSummaryAt[state.selectedThreadId] = activeDesk.gemini.latestAutoSummaryAt;
      }
    }
  }

  if (payload.selectedThreadId && !state.selectedThreadId) {
    state.selectedThreadId = payload.selectedThreadId;
  } else if (payload.threadId && !state.selectedThreadId) {
    state.selectedThreadId = payload.threadId;
  }

  if (payload.selectedThread) {
    if (!state.selectedThreadId || payload.selectedThread.threadId === state.selectedThreadId) {
      state.selectedDetail = payload.selectedThread;
      state.selectedThreadId = payload.selectedThread.threadId;
    }
  } else if (payload.threadId && Array.isArray(payload.turns)) {
    state.selectedDetail = payload;
    state.selectedThreadId = payload.threadId;
  }

  if (!state.selectedThreadId) {
    const firstDesk = state.geminiDesk.find((d) => isRunningStatus(d.codexStatus)) || state.geminiDesk[0];
    if (firstDesk) state.selectedThreadId = firstDesk.threadId;
    else if (state.threads.length) state.selectedThreadId = state.threads[0].id;
  }
}

/**
 * XSS-safe DOM Markdown renderer supporting fenced code blocks, headings,
 * bullet lists, inline code, bold text, http(s) links, codex://threads links, and local files.
 */
function renderMarkdownInto(container, rawText) {
  const text = String(rawText || '');
  const fenceParts = text.split(/```(?:[a-zA-Z0-9_-]*)\n?([\s\S]*?)```/g);

  const appendInline = (parent, line) => {
    const tokenRe = /(\[[^\]]+\]\((?:<[^>]+>|[^)\s]+)\)|`[^`]+`|\*\*[^*]+\*\*)/g;
    let last = 0;
    let m;
    while ((m = tokenRe.exec(line)) !== null) {
      if (m.index > last) parent.appendChild(document.createTextNode(line.slice(last, m.index)));
      const tok = m[0];
      if (tok.startsWith('[')) {
        const lm = tok.match(/^\[([^\]]+)\]\((?:<([^>]+)>|([^)\s]+))\)$/);
        const label = lm?.[1];
        const rawTarget = lm?.[2] || lm?.[3] || '';
        if (label && /^https?:\/\//i.test(rawTarget)) {
          const a = document.createElement('a');
          a.className = 'md-link';
          a.href = rawTarget;
          a.textContent = label;
          a.rel = 'noopener noreferrer';
          a.addEventListener('click', (e) => {
            e.preventDefault();
            if (state.canOpenLinks) {
              void app.openLink({ url: rawTarget }).catch(() => {});
            } else {
              window.open(rawTarget, '_blank', 'noopener,noreferrer');
            }
          });
          parent.appendChild(a);
        } else if (label && /^codex:\/\/threads\/([0-9a-f-]+)/i.test(rawTarget)) {
          const tid = rawTarget.match(/^codex:\/\/threads\/([0-9a-f-]+)/i)[1];
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'ref-chip';
          chip.textContent = `↗ ${label}`;
          chip.title = `Jump to Codex thread ${tid}`;
          chip.addEventListener('click', () => {
            state.viewMode = 'direct';
            renderTopbar();
            void selectThread(tid);
          });
          parent.appendChild(chip);
        } else if (label && /^(?:file:\/\/\/|\/?[A-Za-z]:[\\/]|\/)/.test(rawTarget)) {
          const cleanPath = rawTarget.replace(/^file:\/\/\//i, '').replace(/^\/([A-Za-z]:[\\/])/, '$1');
          const fileUri = `file:///${cleanPath.replaceAll('\\', '/').replace(/^\/+/, '')}`;
          const chip = document.createElement('button');
          chip.type = 'button';
          chip.className = 'ref-chip';
          chip.textContent = label;
          chip.title = cleanPath;
          chip.addEventListener('click', async () => {
            try {
              await app.request(
                {
                  method: 'com.google.antigravity/toggle-aux-pane',
                  params: { tabType: 'fileView', uri: fileUri },
                },
                { parse: (v) => v },
              );
            } catch {
              navigator.clipboard?.writeText(cleanPath).catch(() => {});
              showBanner(`Copied path: ${cleanPath}`, 'ok', 2500);
            }
          });
          parent.appendChild(chip);
        } else {
          parent.appendChild(document.createTextNode(tok));
        }
      } else if (tok.startsWith('`')) {
        const code = document.createElement('code');
        code.className = 'inline-code';
        code.textContent = tok.slice(1, -1);
        parent.appendChild(code);
      } else {
        const strong = document.createElement('strong');
        strong.textContent = tok.slice(2, -2);
        parent.appendChild(strong);
      }
      last = m.index + tok.length;
    }
    if (last < line.length) parent.appendChild(document.createTextNode(line.slice(last)));
  };

  fenceParts.forEach((part, idx) => {
    if (idx % 2 === 1) {
      const pre = document.createElement('pre');
      pre.className = 'code-block';
      pre.textContent = part.replace(/\n$/, '');
      container.appendChild(pre);
      return;
    }

    const lines = part.split(/\r?\n/);
    let currentList = null;
    let paraBuf = [];

    const flushPara = () => {
      if (!paraBuf.length) return;
      const p = document.createElement('p');
      paraBuf.forEach((l, i) => {
        if (i > 0) p.appendChild(document.createElement('br'));
        appendInline(p, l);
      });
      container.appendChild(p);
      paraBuf = [];
    };

    const flushList = () => {
      if (currentList) {
        container.appendChild(currentList);
        currentList = null;
      }
    };

    for (const line of lines) {
      const trimmed = line.trim();
      if (!trimmed) {
        flushPara();
        flushList();
        continue;
      }
      if (/^#{1,4}\s+/.test(trimmed)) {
        flushPara();
        flushList();
        const h = document.createElement('h4');
        appendInline(h, trimmed.replace(/^#{1,4}\s+/, ''));
        container.appendChild(h);
        continue;
      }
      if (/^[-*•]\s+/.test(trimmed)) {
        flushPara();
        if (!currentList) currentList = document.createElement('ul');
        const li = document.createElement('li');
        appendInline(li, trimmed.replace(/^[-*•]\s+/, ''));
        currentList.appendChild(li);
        continue;
      }
      flushList();
      paraBuf.push(line);
    }
    flushPara();
    flushList();
  });
}

function renderTopbar() {
  const ok = Boolean(state.health?.ready);
  els.healthDot.className = `dot ${ok ? 'dot-ok' : 'dot-warn'}`;
  els.healthDot.title = ok
    ? `Codex Desktop connected (${state.health.toolCount || 0} tools)`
    : 'Codex Desktop disconnected or reconnecting';

  els.btnAuto.classList.toggle('is-on', state.autoRefresh);
  els.btnViewDesk.classList.toggle('is-active', state.viewMode === 'desk');
  els.btnViewDirect.classList.toggle('is-active', state.viewMode === 'direct');
  els.deskWorkspace.classList.toggle('hidden', state.viewMode !== 'desk');
  els.directWorkspace.classList.toggle('hidden', state.viewMode !== 'direct');
  els.deskWorkspace.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);
  els.directWorkspace.classList.toggle('sidebar-collapsed', state.sidebarCollapsed);

  if (state.usage) {
    const plan = String(state.usage.planType || '').toUpperCase();
    if (plan) {
      els.planBadge.textContent = plan;
      els.planBadge.classList.remove('hidden');
    }
    const win = state.usage.primaryWindow;
    if (win) {
      els.quotaWrap.classList.remove('hidden');
      const rem = Number(win.remainingPercent ?? 0);
      els.quotaFill.style.width = `${Math.max(0, Math.min(100, rem))}%`;
      els.quotaFill.className = `quota-fill ${rem <= 15 ? 'danger' : rem <= 30 ? 'warn' : ''}`;
      const resetLabel = win.hoursUntilReset != null ? ` · ${win.hoursUntilReset}h` : '';
      els.quotaText.textContent = `${rem}%${resetLabel}`;
      els.quotaWrap.title = `${rem}% remaining · resets in ${win.hoursUntilReset ?? '?'}h`;
    }
  }
}

function renderProjectSelect() {
  const prev = els.newProject.value;
  els.newProject.innerHTML = '';
  const scratch = document.createElement('option');
  scratch.value = '__projectless__';
  scratch.textContent = 'Projectless (scratch)';
  els.newProject.appendChild(scratch);

  for (const proj of state.projects) {
    const opt = document.createElement('option');
    opt.value = proj.projectId;
    opt.textContent = `${proj.label || 'Project'} (${shortPath(proj.path)})`;
    els.newProject.appendChild(opt);
  }
  if (prev && [...els.newProject.options].some((o) => o.value === prev)) {
    els.newProject.value = prev;
  }
}

/* ===========================
 * VIEW 1: GEMINI DESK (1:1)
 * Only Codex Alias/Title + Codex Status + Dedicated Gemini Output!
 * ZERO raw Codex output!
 * =========================== */

function isDeskInRunningQueue(d) {
  return Boolean(
    isRunningStatus(d?.codexStatus) || d?.gemini?.isWorking || d?.isAwaitingSummary,
  );
}

function isDeskUnread(d) {
  return Boolean(!isDeskInRunningQueue(d) && (d?.unread || d?.gemini?.unread));
}

function renderDeskList() {
  els.deskList.innerHTML = '';
  if (!state.geminiDesk.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = 'No watched Codex sessions yet. Click "+ Watch" to pick from Codex Direct.';
    els.deskList.appendChild(empty);
    return;
  }

  const runningItems = state.geminiDesk
    .filter((d) => isDeskInRunningQueue(d))
    .sort((a, b) => a.slot - b.slot);

  const unreadItems = state.geminiDesk
    .filter((d) => isDeskUnread(d))
    .sort((a, b) => {
      const ta = Date.parse(a.unreadAt || a.gemini?.unreadAt || '') || 0;
      const tb = Date.parse(b.unreadAt || b.gemini?.unreadAt || '') || 0;
      if (tb !== ta) return tb - ta;
      return a.slot - b.slot;
    });

  const idleItems = state.geminiDesk
    .filter((d) => !isDeskInRunningQueue(d) && !isDeskUnread(d))
    .sort((a, b) => a.slot - b.slot);

  const appendGroup = (label, groupKind, items) => {
    if (!items.length) return;
    if (label) {
      const lbl = document.createElement('div');
      lbl.className = `group-label ${groupKind === 'running' ? 'is-running' : groupKind === 'unread' ? 'is-unread' : ''}`;
      lbl.textContent = label;
      els.deskList.appendChild(lbl);
    }
    for (const d of items) {
      const inRunning = groupKind === 'running';
      const inUnread = groupKind === 'unread';
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = `thread-item ${d.threadId === state.selectedThreadId ? 'selected' : ''} ${inUnread ? 'is-unread' : ''}`;
      btn.addEventListener('click', () => {
        state.selectedThreadId = d.threadId;
        state.editingAliasFor = null;
        state.editingStageFor = null;
        state.lastRenderedDeskKey = '';
        if (isDeskUnread(d)) {
          void markDeskRead(d.threadId);
        }
        renderDeskList();
        renderDeskDetail({ forceScrollBottom: true });
      });

      const cm = statusMeta(d.codexStatus);
      const top = document.createElement('div');
      top.className = 'thread-top';

      const dot = document.createElement('span');
      dot.className = `dot ${inRunning ? 'dot-active' : inUnread ? 'dot-ok' : cm.dot}`;
      dot.title = inRunning
        ? isRunningStatus(d.codexStatus)
          ? 'Codex 运行中'
          : '等待 / 正在生成 Gemini 总结'
        : inUnread
          ? '已有新的 Gemini 总结/回复待查看'
          : `Codex: ${cm.label}`;
      top.appendChild(dot);

      const slot = document.createElement('span');
      slot.className = 'slot-badge';
      slot.textContent = d.ref;
      top.appendChild(slot);

      const title = document.createElement('span');
      title.className = 'thread-title';
      title.textContent = d.alias || cleanTitle(d.title, d.threadId);
      title.title = d.alias ? `${d.alias} — ${cleanTitle(d.title, d.threadId)}` : cleanTitle(d.title, d.threadId);
      top.appendChild(title);

      const bottom = document.createElement('div');
      bottom.className = 'thread-meta';
      const subLeft = document.createElement('span');
      subLeft.className = 'thread-cwd';
      const stageTxt = d.currentStage || d.gemini?.currentStage || '';
      subLeft.textContent = stageTxt
        ? `🎯 ${stageTxt}`
        : d.alias
          ? cleanTitle(d.title, d.threadId)
          : shortPath(d.cwd);
      if (stageTxt) subLeft.title = `阶段目标：${stageTxt}`;

      const subRight = document.createElement('span');
      if (d.gemini?.isWorking) {
        subRight.textContent = d.gemini.workingKind === 'auto_summary' ? '自动总结中…' : 'Gemini…';
        subRight.style.color = 'var(--accent)';
      } else if (!isRunningStatus(d.codexStatus) && d.isAwaitingSummary) {
        subRight.textContent = '等待总结…';
        subRight.style.color = 'var(--accent)';
      } else if (inUnread) {
        subRight.className = 'unread-summary-pill';
        subRight.textContent = (d.unreadKind || d.gemini?.unreadKind) === 'auto_summary' ? '✨ 新总结' : '● 新回复';
      } else if (d.geminiConversationId) {
        subRight.textContent = d.gemini?.latestUpdatedAt ? formatAgo(d.gemini.latestUpdatedAt) : 'Bound';
      } else {
        subRight.textContent = 'Unbound';
      }

      bottom.appendChild(subLeft);
      bottom.appendChild(subRight);

      btn.appendChild(top);
      btn.appendChild(bottom);
      els.deskList.appendChild(btn);
    }
  };

  appendGroup(runningItems.length ? `RUNNING (${runningItems.length})` : null, 'running', runningItems);
  appendGroup(unreadItems.length ? `待查看 (${unreadItems.length})` : null, 'unread', unreadItems);
  appendGroup(idleItems.length ? `空闲 (${idleItems.length})` : null, 'idle', idleItems);
}

function deskFingerprint(item) {
  return JSON.stringify({
    id: item?.threadId || null,
    alias: item?.alias || null,
    editing: state.editingAliasFor === item?.threadId,
    editingStage: state.editingStageFor === item?.threadId,
    stage: item?.currentStage || item?.gemini?.currentStage || null,
    stageUpdated: item?.stageUpdatedAt || item?.gemini?.stageUpdatedAt || null,
    sizeMB: item?.rolloutSizeMB ?? null,
    codexStatus: item?.codexStatus || null,
    geminiId: item?.geminiConversationId || null,
    canMsg: state.canMessageHost,
    autoSum: state.autoSummarize,
    unread: isDeskUnread(item),
    awaitingSum: Boolean(item?.isAwaitingSummary),
    gWorking: item?.gemini?.isWorking || false,
    gWorkingKind: item?.gemini?.workingKind || null,
    gCount: item?.gemini?.messageCount || 0,
    gUpdated: item?.gemini?.latestUpdatedAt || null,
    gErr: item?.gemini?.lastError || null,
    gPendings: (item?.gemini?.messages || [])
      .filter((m) => m.pendingDispatch)
      .map((m) => `${m.pendingDispatch.id}:${m.pendingDispatch.status}`),
  });
}

function renderDeskDetail({ forceScrollBottom = false } = {}) {
  const item =
    state.geminiDesk.find((d) => d.threadId === state.selectedThreadId) ||
    state.geminiDesk[0] ||
    null;

  if (!item) {
    state.lastRenderedDeskKey = '';
    els.deskDetail.innerHTML =
      '<div class="empty-state">No watched Codex sessions yet. Switch to <strong>Codex Direct</strong> to star sessions you want to watch.</div>';
    return;
  }

  state.selectedThreadId = item.threadId;
  if (item.gemini?.latestAutoSummaryAt) {
    state.seenAutoSummaryAt[item.threadId] = item.gemini.latestAutoSummaryAt;
  }
  const nextKey = deskFingerprint(item);
  if (!forceScrollBottom && nextKey === state.lastRenderedDeskKey) return;

  const prevStream = document.getElementById('desk-stream');
  const prevId = prevStream?.dataset?.threadId || null;
  const wasNearBottom =
    !prevStream ||
    prevStream.scrollHeight - prevStream.scrollTop - prevStream.clientHeight < 64;
  const prevScrollTop = prevStream ? prevStream.scrollTop : 0;

  state.lastRenderedDeskKey = nextKey;
  els.deskDetail.innerHTML = '';

  const cm = statusMeta(item.codexStatus);
  const fullTitle = cleanTitle(item.title, item.threadId);
  const displayName = item.alias || fullTitle;

  // Header
  const header = document.createElement('div');
  header.className = 'detail-header';

  const titleRow = document.createElement('div');
  titleRow.className = 'detail-title-row';

  const titleLeft = document.createElement('div');
  titleLeft.style.cssText = 'display:flex;align-items:center;gap:7px;min-width:0;flex:1;';

  const slot = document.createElement('span');
  slot.className = 'slot-badge';
  slot.textContent = item.ref;
  titleLeft.appendChild(slot);

  if (state.editingAliasFor === item.threadId) {
    const editor = document.createElement('form');
    editor.className = 'alias-editor';
    const inp = document.createElement('input');
    inp.type = 'text';
    inp.className = 'alias-input';
    inp.value = item.alias || '';
    inp.placeholder = '输入别名…';

    const saveBtn = document.createElement('button');
    saveBtn.type = 'submit';
    saveBtn.className = 'btn btn-primary btn-xs';
    saveBtn.textContent = 'Save';

    const cancelBtn = document.createElement('button');
    cancelBtn.type = 'button';
    cancelBtn.className = 'btn btn-ghost btn-xs';
    cancelBtn.textContent = 'Cancel';
    cancelBtn.addEventListener('click', () => {
      state.editingAliasFor = null;
      state.lastRenderedDeskKey = '';
      renderDeskDetail();
    });

    editor.addEventListener('submit', (e) => {
      e.preventDefault();
      void renameAlias(item.threadId, inp.value.trim());
    });

    editor.appendChild(inp);
    editor.appendChild(saveBtn);
    editor.appendChild(cancelBtn);
    titleLeft.appendChild(editor);
    requestAnimationFrame(() => inp.focus());
  } else {
    const h2 = document.createElement('h2');
    h2.className = 'detail-title';
    h2.textContent = displayName;
    h2.title = fullTitle;
    titleLeft.appendChild(h2);

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-ghost btn-xs';
    editBtn.textContent = item.alias ? '✎ Alias' : '+ Alias';
    editBtn.title = 'Set or rename alias for this watched Codex session';
    editBtn.addEventListener('click', () => {
      state.editingAliasFor = item.threadId;
      state.lastRenderedDeskKey = '';
      renderDeskDetail();
    });
    titleLeft.appendChild(editBtn);
  }

  const codexBadge = document.createElement('span');
  codexBadge.className = `badge ${cm.badge}`;
  codexBadge.textContent = `Codex: ${cm.label}`;
  titleRow.appendChild(titleLeft);
  if (isDeskUnread(item)) {
    const readBtn = document.createElement('button');
    readBtn.type = 'button';
    readBtn.className = 'btn btn-soft btn-xs';
    readBtn.textContent = '✓ 标为已读';
    readBtn.title = '确认已查看新总结/回复，将其移出「待查看」队列';
    readBtn.addEventListener('click', () => void markDeskRead(item.threadId));
    titleRow.appendChild(readBtn);
  }
  titleRow.appendChild(codexBadge);
  header.appendChild(titleRow);

  const toolbar = document.createElement('div');
  toolbar.className = 'detail-toolbar';

  const sub = document.createElement('div');
  sub.className = 'detail-sub';
  const subText = document.createElement('span');
  subText.className = 'path-chip';
  subText.textContent = item.alias ? `${fullTitle} · ${shortPath(item.cwd)}` : shortPath(item.cwd);
  subText.title = `${fullTitle}\n${item.cwd || 'projectless'}`;
  sub.appendChild(subText);

  const actions = document.createElement('div');
  actions.className = 'detail-actions';

  const briefOneBtn = document.createElement('button');
  briefOneBtn.type = 'button';
  briefOneBtn.className = 'btn btn-soft btn-xs';
  briefOneBtn.textContent = `查进展 ${item.ref}`;
  briefOneBtn.title = `只读让 ${item.ref} 专属 Gemini 汇报最新进展（绝不打断正在运行的 Codex 任务）`;
  briefOneBtn.addEventListener('click', () =>
    void sendDirectDeskMessage(item, READONLY_PROGRESS_PROMPT),
  );
  actions.appendChild(briefOneBtn);

  const briefAllBtn = document.createElement('button');
  briefAllBtn.type = 'button';
  briefAllBtn.className = 'btn btn-ghost btn-xs';
  briefAllBtn.textContent = '/all';
  briefAllBtn.title = '只读并发汇报所有已关注会话最新进展（不打断 Codex）';
  briefAllBtn.addEventListener('click', () =>
    void sendDirectDeskAll(READONLY_PROGRESS_PROMPT),
  );
  actions.appendChild(briefAllBtn);

  if (Number(item.rolloutSizeMB) >= 15) {
    const handoffChip = document.createElement('button');
    handoffChip.type = 'button';
    handoffChip.className = 'handoff-chip';
    handoffChip.textContent = `📦 ${item.rolloutSizeMB} MB · 建议接力`;
    handoffChip.title = `该 Codex 会话历史已达 ${item.rolloutSizeMB} MB，点击让专属 Gemini 总结精华并起草「接力新线程确认单」`;
    handoffChip.addEventListener('click', () =>
      void sendDirectDeskMessage(item, HANDOFF_DRAFT_PROMPT),
    );
    actions.appendChild(handoffChip);
  }

  const autoSumBtn = document.createElement('button');
  autoSumBtn.type = 'button';
  autoSumBtn.className = `auto-toggle ${state.autoSummarize ? 'is-on' : ''}`;
  autoSumBtn.textContent = state.autoSummarize ? '✨ 自动总结: 开' : '自动总结: 关';
  autoSumBtn.title = state.autoSummarize
    ? '开启中：任意已关注 Codex 任务完成返回后，专属 Gemini 幕僚长会自动总结'
    : '已关闭：点击开启任务完成后自动总结';
  autoSumBtn.addEventListener('click', () => void toggleAutoSummarize());
  actions.appendChild(autoSumBtn);

  const rawBtn = document.createElement('button');
  rawBtn.type = 'button';
  rawBtn.className = 'btn btn-ghost btn-xs';
  rawBtn.textContent = 'Codex Direct';
  rawBtn.title = 'Inspect raw Codex turns or send directly';
  rawBtn.addEventListener('click', () => {
    state.viewMode = 'direct';
    renderTopbar();
    void selectThread(item.threadId);
  });
  actions.appendChild(rawBtn);

  const more = document.createElement('details');
  more.className = 'more-menu';
  const moreSum = document.createElement('summary');
  moreSum.textContent = '⋯';
  more.appendChild(moreSum);
  const pop = document.createElement('div');
  pop.className = 'more-popover';

  const handoffMenuBtn = document.createElement('button');
  handoffMenuBtn.type = 'button';
  handoffMenuBtn.className = 'menu-item';
  handoffMenuBtn.textContent = '🔄 总结并接力新线程';
  handoffMenuBtn.title = '让专属 Gemini 总结当前里程碑，起草交接确认单以开启全新 Codex 线程';
  handoffMenuBtn.addEventListener('click', () => {
    more.open = false;
    void sendDirectDeskMessage(item, HANDOFF_DRAFT_PROMPT);
  });
  pop.appendChild(handoffMenuBtn);

  const resetBtn = document.createElement('button');
  resetBtn.type = 'button';
  resetBtn.className = 'menu-item';
  resetBtn.textContent = 'Reset Gemini history';
  resetBtn.addEventListener('click', () => {
    more.open = false;
    void resetDeskSession(item.threadId);
  });
  pop.appendChild(resetBtn);

  const unwatchBtn = document.createElement('button');
  unwatchBtn.type = 'button';
  unwatchBtn.className = 'menu-item danger';
  unwatchBtn.textContent = 'Remove from Watched';
  unwatchBtn.addEventListener('click', () => {
    more.open = false;
    void toggleWatch(item.threadId, fullTitle, true);
  });
  pop.appendChild(unwatchBtn);

  more.appendChild(pop);
  actions.appendChild(more);

  toolbar.appendChild(sub);
  toolbar.appendChild(actions);
  header.appendChild(toolbar);
  els.deskDetail.appendChild(header);

  // Pinned <= 20-char Current Stage mini-panel (always visible above chat stream)
  {
    const stageBar = document.createElement('div');
    stageBar.className = 'stage-panel';

    const stageLeft = document.createElement('div');
    stageLeft.className = 'stage-panel-left';

    const pill = document.createElement('span');
    pill.className = 'stage-pill';
    pill.textContent = '🎯 阶段目标';
    stageLeft.appendChild(pill);

    const curStage = item.currentStage || item.gemini?.currentStage || '';
    const stageUpdatedAt = item.stageUpdatedAt || item.gemini?.stageUpdatedAt || null;

    if (state.editingStageFor === item.threadId) {
      const form = document.createElement('form');
      form.className = 'stage-editor';
      const inp = document.createElement('input');
      inp.type = 'text';
      inp.className = 'stage-input';
      inp.maxLength = 20;
      inp.value = curStage;
      inp.placeholder = '20字以内写明本阶段任务目标…';

      const saveBtn = document.createElement('button');
      saveBtn.type = 'submit';
      saveBtn.className = 'btn btn-primary btn-xs';
      saveBtn.textContent = '保存';

      const cancelBtn = document.createElement('button');
      cancelBtn.type = 'button';
      cancelBtn.className = 'btn btn-ghost btn-xs';
      cancelBtn.textContent = '取消';
      cancelBtn.addEventListener('click', () => {
        state.editingStageFor = null;
        state.lastRenderedDeskKey = '';
        renderDeskDetail();
      });

      form.addEventListener('submit', (e) => {
        e.preventDefault();
        void saveDeskStage(item.threadId, inp.value.trim());
      });
      form.appendChild(inp);
      form.appendChild(saveBtn);
      form.appendChild(cancelBtn);
      stageLeft.appendChild(form);
      stageBar.appendChild(stageLeft);
      requestAnimationFrame(() => inp.focus());
    } else {
      const txt = document.createElement('span');
      txt.className = `stage-text ${curStage ? '' : 'is-empty'}`;
      txt.textContent = curStage || '尚未设定阶段目标（下次对话自动提炼，或点右侧 ✎ 手写）';
      txt.title = curStage ? `${curStage}（双击或点右侧编辑）` : '点击设定 20 字以内的阶段目标';
      txt.addEventListener('dblclick', () => {
        state.editingStageFor = item.threadId;
        state.lastRenderedDeskKey = '';
        renderDeskDetail();
      });
      stageLeft.appendChild(txt);

      const stageRight = document.createElement('div');
      stageRight.className = 'stage-panel-right';
      if (stageUpdatedAt) {
        const ago = document.createElement('span');
        ago.className = 'stage-time';
        ago.textContent = formatAgo(stageUpdatedAt);
        stageRight.appendChild(ago);
      }
      const editStageBtn = document.createElement('button');
      editStageBtn.type = 'button';
      editStageBtn.className = 'btn btn-ghost btn-xs';
      editStageBtn.textContent = '✎';
      editStageBtn.title = '手动修改阶段目标（≤20字）';
      editStageBtn.addEventListener('click', () => {
        state.editingStageFor = item.threadId;
        state.lastRenderedDeskKey = '';
        renderDeskDetail();
      });
      stageRight.appendChild(editStageBtn);

      stageBar.appendChild(stageLeft);
      stageBar.appendChild(stageRight);
    }

    els.deskDetail.appendChild(stageBar);
  }

  // Body: ONLY Dedicated Direct-agy Gemini Output (ZERO raw Codex output, ZERO main relay!)
  const stream = document.createElement('div');
  stream.id = 'desk-stream';
  stream.className = 'chat-stream';
  stream.dataset.threadId = item.threadId;
  if (isDeskUnread(item)) {
    const onUserRead = () => {
      if (isDeskUnread(item)) void markDeskRead(item.threadId);
    };
    stream.addEventListener('pointerdown', onUserRead, { once: true });
    stream.addEventListener('wheel', onUserRead, { once: true, passive: true });
  }

  const g = item.gemini;
  const msgs = g?.messages || [];

  if (!msgs.length && !g?.isWorking) {
    const card = document.createElement('div');
    card.className = 'desk-empty-card';

    const t = document.createElement('div');
    t.className = 'desk-empty-title';
    t.textContent = `${item.ref}「${displayName}」直连专属 Gemini（不经 main 中转）`;
    const desc = document.createElement('div');
    desc.className = 'desk-empty-desc';
    desc.textContent =
      `底层直连本机 agy CLI 独立会话：多会话 100% 并发运行、互不排队。直接点下方按钮或在底栏输入消息（敲 / 可随时切换会话），Gemini 润色的指令会在这里给出「一键批准发给 Codex」卡片。`;

    const actWrap = document.createElement('div');
    actWrap.className = 'desk-empty-actions';

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'btn btn-primary btn-sm';
    btn.textContent = `立即让 ${item.ref} 专属 Gemini 汇报进展`;
    btn.addEventListener('click', () =>
      void sendDirectDeskMessage(item, '请汇报当前最新进展、关键产出/卡点，以及下一步建议。'),
    );
    actWrap.appendChild(btn);

    card.appendChild(t);
    card.appendChild(desc);
    card.appendChild(actWrap);
    stream.appendChild(card);
  } else {
    msgs.forEach((msg, idx) => {
      if (msg.role === 'error') {
        const errDiv = document.createElement('div');
        errDiv.className = 'error-bubble';
        errDiv.textContent = msg.text;
        stream.appendChild(errDiv);
        return;
      }

      if (msg.role === 'user') {
        if (idx === 0 && msg.text.length > 220) {
          const det = document.createElement('details');
          det.className = 'steps-details';
          const sum = document.createElement('summary');
          sum.className = 'steps-summary';
          sum.textContent = `▸ 初始指令（${item.ref}）`;
          det.appendChild(sum);
          const b = document.createElement('div');
          b.className = 'steps-body';
          b.textContent = msg.text;
          det.appendChild(b);
          stream.appendChild(det);
          return;
        }

        const row = document.createElement('div');
        row.className = 'user-row';
        const bubble = document.createElement('div');
        bubble.className = 'user-bubble';
        if (Array.isArray(msg.attachments) && msg.attachments.length) {
          const attWrap = document.createElement('div');
          attWrap.className = 'msg-attachments';
          for (const att of msg.attachments) {
            const img = document.createElement('img');
            img.className = 'msg-attach-thumb';
            img.src = att.thumbDataUrl || '';
            img.alt = att.name || 'screenshot';
            img.title = `${att.name || '截图'}（点击查看大图）`;
            img.addEventListener('click', () =>
              openImageLightbox({
                id: att.id,
                dataUrl: att.thumbDataUrl,
                name: att.name,
                filePath: att.filePath,
              }),
            );
            attWrap.appendChild(img);
          }
          bubble.appendChild(attWrap);
        }
        if (msg.text) {
          const txtEl = document.createElement('div');
          txtEl.textContent = msg.text;
          bubble.appendChild(txtEl);
        }
        row.appendChild(bubble);
        stream.appendChild(row);
        return;
      }

      // Gemini message
      const block = document.createElement('div');
      block.className = `assistant-block ${msg.autoSummary ? 'is-auto-summary' : ''}`;
      const meta = document.createElement('div');
      meta.className = 'assistant-meta';
      const lbl = document.createElement('span');
      lbl.className = 'gemini-bubble-label';
      lbl.textContent = `Gemini · ${item.ref} ${displayName}`;
      meta.appendChild(lbl);
      if (msg.autoSummary) {
        const autoPill = document.createElement('span');
        autoPill.className = 'auto-summary-pill';
        autoPill.textContent = '✨ 任务完成 · 自动总结';
        meta.appendChild(autoPill);
      }
      if (msg.durationSeconds != null) {
        const dur = document.createElement('span');
        dur.textContent = `${Number(msg.durationSeconds).toFixed(1)}s`;
        meta.appendChild(dur);
      }
      if (msg.createdAt) {
        const ago = document.createElement('span');
        ago.textContent = formatAgo(msg.createdAt);
        meta.appendChild(ago);
      }
      block.appendChild(meta);

      const body = document.createElement('div');
      body.className = 'answer-body';
      renderMarkdownInto(body, msg.text);
      block.appendChild(body);

      // Inline Approve & Send Pending Dispatch Card (supports both normal follow-up and New Thread handoff!)
      if (msg.pendingDispatch) {
        const pd = msg.pendingDispatch;
        const isHandoff = Boolean(pd.createNewThread);
        const card = document.createElement('div');
        card.className = `dispatch-card ${isHandoff ? 'is-handoff' : ''} ${pd.status === 'sent' ? 'is-sent' : pd.status === 'cancelled' ? 'is-cancelled' : ''}`;

        const dHead = document.createElement('div');
        dHead.className = 'dispatch-head';
        const dLeft = document.createElement('div');
        dLeft.style.cssText = 'display:flex;align-items:center;gap:6px;';
        const dTitle = document.createElement('span');
        dTitle.className = 'dispatch-title';
        dTitle.textContent = isHandoff
          ? `🔄 接力新线程确认单（从 ${item.ref} 交接）`
          : `待发确认单 → ${item.ref}`;
        const modeTag = document.createElement('span');
        modeTag.className = `badge ${isHandoff ? 'badge-ok' : pd.steer ? 'badge-warn' : 'badge-info'}`;
        modeTag.textContent = isHandoff ? 'New Thread' : pd.steer ? 'Steer 纠偏' : 'New Turn';
        dLeft.appendChild(dTitle);
        dLeft.appendChild(modeTag);

        const stBadge = document.createElement('span');
        stBadge.className = `badge ${pd.status === 'sent' ? 'badge-ok' : pd.status === 'cancelled' ? 'badge-muted' : 'badge-warn'}`;
        stBadge.textContent =
          pd.status === 'sent'
            ? isHandoff
              ? `已开启新线程 ${pd.newWatchRef || ''} ✓`
              : '已发送 ✓'
            : pd.status === 'cancelled'
              ? '已取消'
              : '待你批准';

        dHead.appendChild(dLeft);
        dHead.appendChild(stBadge);
        card.appendChild(dHead);

        if (pd.summary) {
          const dSum = document.createElement('div');
          dSum.className = 'dispatch-summary';
          dSum.textContent = pd.summary;
          card.appendChild(dSum);
        }

        let titleInput = null;
        if (isHandoff) {
          const titleRow = document.createElement('label');
          titleRow.className = 'dispatch-title-row';
          const titleLbl = document.createElement('span');
          titleLbl.textContent = '新线程标题';
          titleInput = document.createElement('input');
          titleInput.type = 'text';
          titleInput.className = 'dispatch-title-input';
          titleInput.value = pd.newTitle || '';
          titleInput.placeholder = '输入新 Codex 线程标题（可选）…';
          titleInput.disabled = pd.status !== 'pending';
          titleRow.appendChild(titleLbl);
          titleRow.appendChild(titleInput);
          card.appendChild(titleRow);
        }

        const pArea = document.createElement('textarea');
        pArea.className = 'dispatch-prompt';
        pArea.value = pd.prompt;
        pArea.disabled = pd.status !== 'pending';
        card.appendChild(pArea);

        if (pd.status === 'pending') {
          const dActsWrap = document.createElement('div');
          dActsWrap.className = isHandoff ? 'dispatch-actions-split' : 'dispatch-actions';

          let unwatchCheck = null;
          if (isHandoff) {
            const optLbl = document.createElement('label');
            optLbl.className = 'dispatch-opt-check';
            unwatchCheck = document.createElement('input');
            unwatchCheck.type = 'checkbox';
            unwatchCheck.checked = false;
            const optTxt = document.createElement('span');
            optTxt.textContent = `交接后将 ${item.ref} 移出 Watched（保留历史）`;
            optLbl.appendChild(unwatchCheck);
            optLbl.appendChild(optTxt);
            dActsWrap.appendChild(optLbl);
          }

          const btnGroup = document.createElement('div');
          btnGroup.className = 'dispatch-actions';

          const cancelBtn = document.createElement('button');
          cancelBtn.type = 'button';
          cancelBtn.className = 'btn btn-ghost btn-xs';
          cancelBtn.textContent = '取消';
          cancelBtn.addEventListener('click', () =>
            void handleDeskDispatch(item.threadId, pd.id, 'cancel', pArea.value, pd.steer),
          );

          const okBtn = document.createElement('button');
          okBtn.type = 'button';
          okBtn.className = 'btn btn-primary btn-xs';
          okBtn.textContent = isHandoff ? '批准并开启新线程' : '批准发给 Codex';
          okBtn.addEventListener('click', () => {
            okBtn.disabled = true;
            okBtn.textContent = isHandoff ? '正在开启新线程…' : '发送中…';
            void handleDeskDispatch(item.threadId, pd.id, 'approve', pArea.value, pd.steer, {
              createNewThread: isHandoff,
              newTitle: titleInput ? titleInput.value.trim() : null,
              unwatchOld: Boolean(unwatchCheck?.checked),
            });
          });

          btnGroup.appendChild(cancelBtn);
          btnGroup.appendChild(okBtn);
          if (isHandoff) dActsWrap.appendChild(btnGroup);
          else {
            dActsWrap.appendChild(cancelBtn);
            dActsWrap.appendChild(okBtn);
          }
          card.appendChild(dActsWrap);
        } else if (pd.status === 'sent' && isHandoff && pd.newThreadId) {
          const jumpWrap = document.createElement('div');
          jumpWrap.className = 'dispatch-actions';
          const jumpBtn = document.createElement('button');
          jumpBtn.type = 'button';
          jumpBtn.className = 'btn btn-soft btn-xs';
          jumpBtn.textContent = `切换到新线程 ${pd.newWatchRef || ''} →`;
          jumpBtn.addEventListener('click', () => {
            state.selectedThreadId = pd.newThreadId;
            state.lastRenderedDeskKey = '';
            renderDeskList();
            renderDeskDetail({ forceScrollBottom: true });
          });
          jumpWrap.appendChild(jumpBtn);
          card.appendChild(jumpWrap);
        }

        block.appendChild(card);
      }

      stream.appendChild(block);
    });
  }

  if (g?.isWorking) {
    const liveBox = document.createElement('div');
    liveBox.className = 'live-progress';
    const dot = document.createElement('span');
    dot.className = 'dot dot-active';
    dot.style.marginTop = '6px';
    const txt = document.createElement('div');
    txt.textContent =
      g.workingKind === 'auto_summary'
        ? `✨ Codex (${item.ref}) 任务已完成，专属 Gemini 幕僚长正在自动总结结果…`
        : `专属 Gemini (${item.ref}) 正在直连 agy 分析并整理回复（并发不阻塞其他会话）…`;
    liveBox.appendChild(dot);
    liveBox.appendChild(txt);
    stream.appendChild(liveBox);
  }

  els.deskDetail.appendChild(stream);

  // Direct zero-main-relay prompt bar (works in BOTH Side Pane AND Full-Screen Global View!)
  {
    const existingDeskInput = document.getElementById('desk-route-input');
    const savedDeskDraft = existingDeskInput ? existingDeskInput.value : '';
    const wasDeskFocused = document.activeElement === existingDeskInput;

    let activeRouteTarget = item;
    let menuOpen = false;
    let menuHighlight = 0;

    const wrap = document.createElement('div');
    wrap.className = 'composer-wrap';

    const slashMenu = document.createElement('div');
    slashMenu.className = 'slash-menu hidden';
    wrap.appendChild(slashMenu);

    const box = document.createElement('div');
    box.className = 'composer-box';

    const routeBtn = document.createElement('button');
    routeBtn.type = 'button';
    routeBtn.className = 'route-pill-btn';
    routeBtn.title = '点击或输入 "/" 在 Prompt 行内直接切换目标会话（零 main 中转）';

    const ta = document.createElement('textarea');
    ta.id = 'desk-route-input';
    ta.rows = 3;
    ta.value = savedDeskDraft;

    const autoGrow = () => {
      ta.style.height = 'auto';
      ta.style.height = `${Math.max(84, Math.min(ta.scrollHeight, 240))}px`;
    };
    ta.addEventListener('focus', () => {
      if (isDeskUnread(item)) void markDeskRead(item.threadId);
    });
    ta.addEventListener('input', autoGrow);

    const sendBtn = document.createElement('button');
    sendBtn.type = 'button';
    sendBtn.className = 'send-btn';

    const getRoutePrefix = (target) => {
      if (target === '__main__') return '/main';
      if (target === '__all__') return '/all';
      return target.alias ? `/${target.alias}` : `/${target.slot}`;
    };

    const syncRouteUi = () => {
      const prefix = getRoutePrefix(activeRouteTarget);
      routeBtn.textContent = `${prefix} ▾`;
      sendBtn.textContent = activeRouteTarget === '__main__' ? 'Send Main' : `Send ${prefix}`;
      if (activeRouteTarget === '__main__') {
        ta.placeholder = '直接发给左侧主对话（输入 / 可切回直连任意 Codex 的专属 Gemini）…';
      } else if (activeRouteTarget === '__all__') {
        ta.placeholder = '并发向所有关注会话的专属 Gemini 发消息（直接回车默认全部汇报）…';
      } else {
        const name = activeRouteTarget.alias || cleanTitle(activeRouteTarget.title, activeRouteTarget.threadId);
        ta.placeholder = `直连 ${activeRouteTarget.ref}「${name.slice(0, 16)}」专属 Gemini（敲 / 切换目标，不经 main）…`;
      }
    };

    const buildSlashOptions = (query = '') => {
      const q = query.trim().toLowerCase();
      const opts = state.geminiDesk.map((d) => {
        const cmd = d.alias ? `/${d.alias}` : `/${d.slot}`;
        const label = d.alias
          ? `${d.ref} ${d.alias} · ${cleanTitle(d.title, d.threadId)}`
          : `${d.ref} ${cleanTitle(d.title, d.threadId)}`;
        const cm = statusMeta(d.codexStatus);
        return {
          kind: 'session',
          item: d,
          cmd,
          label,
          hint: d.gemini?.isWorking ? 'Gemini…' : cm.label,
          dot: cm.dot,
          searchKey: `${d.slot} #${d.slot} /${d.slot} ${d.alias || ''} ${d.title || ''}`.toLowerCase(),
        };
      });
      opts.push({
        kind: 'status',
        cmd: '/status',
        label: '只读汇报当前会话进展（不打断 Codex）',
        hint: 'Read-only',
        dot: 'dot-ok',
        searchKey: '/status status progress 进展 进度 汇报 查岗',
      });
      opts.push({
        kind: 'handoff',
        cmd: '/handoff',
        label: '总结精华并起草「接力新线程确认单」',
        hint: 'New Thread',
        dot: 'dot-ok',
        searchKey: '/handoff handoff 接力 交接 新线程 换线程',
      });
      opts.push({
        kind: 'all',
        cmd: '/all',
        label: '并发只读汇报所有关注会话（不打断 Codex）',
        hint: 'Parallel',
        dot: 'dot-ok',
        searchKey: '/all all 汇报 全部 briefing',
      });
      opts.push({
        kind: 'alias',
        cmd: '/alias',
        label: '给会话起别名（例：/alias 4 api）',
        hint: 'Local',
        dot: 'dot-muted',
        searchKey: '/alias alias 别名 rename',
      });
      if (state.canMessageHost) {
        opts.push({
          kind: 'main',
          cmd: '/main',
          label: '发给左侧当前主对话',
          hint: 'Main Chat',
          dot: 'dot-ok',
          searchKey: '/main main 主对话 当前 chat',
        });
      }
      return q ? opts.filter((o) => o.searchKey.includes(q)) : opts;
    };

    let currentOpts = [];

    const closeMenu = () => {
      menuOpen = false;
      slashMenu.classList.add('hidden');
    };

    const applyOption = (opt, stripLeadingSlashToken = false) => {
      if (stripLeadingSlashToken) {
        ta.value = ta.value.replace(/^[/#]\S*\s*/, '');
      }
      if (opt.kind === 'session') {
        activeRouteTarget = opt.item;
        syncRouteUi();
        if (isDeskUnread(opt.item)) {
          void markDeskRead(opt.item.threadId);
        }
        if (state.selectedThreadId !== opt.item.threadId) {
          state.selectedThreadId = opt.item.threadId;
          state.lastRenderedDeskKey = '';
          renderDeskList();
          renderDeskDetail({ forceScrollBottom: true });
          requestAnimationFrame(() => document.getElementById('desk-route-input')?.focus());
          return;
        }
      } else if (opt.kind === 'status') {
        closeMenu();
        ta.value = '';
        ta.style.height = '';
        const target =
          activeRouteTarget && typeof activeRouteTarget === 'object' ? activeRouteTarget : item;
        void sendDirectDeskMessage(target, READONLY_PROGRESS_PROMPT);
        ta.focus();
        return;
      } else if (opt.kind === 'handoff') {
        closeMenu();
        ta.value = '';
        ta.style.height = '';
        const target =
          activeRouteTarget && typeof activeRouteTarget === 'object' ? activeRouteTarget : item;
        void sendDirectDeskMessage(target, HANDOFF_DRAFT_PROMPT);
        ta.focus();
        return;
      } else if (opt.kind === 'main') {
        activeRouteTarget = '__main__';
        syncRouteUi();
      } else if (opt.kind === 'all') {
        activeRouteTarget = '__all__';
        syncRouteUi();
      } else if (opt.kind === 'alias') {
        ta.value = `/alias ${item.slot} `;
      }
      closeMenu();
      ta.focus();
    };

    const renderMenu = (query = '', stripOnPick = false) => {
      currentOpts = buildSlashOptions(query);
      if (!currentOpts.length) {
        closeMenu();
        return;
      }
      menuHighlight = Math.max(0, Math.min(menuHighlight, currentOpts.length - 1));
      slashMenu.innerHTML = '';
      currentOpts.forEach((opt, idx) => {
        const row = document.createElement('button');
        row.type = 'button';
        row.className = `slash-item ${idx === menuHighlight ? 'is-active' : ''}`;

        const left = document.createElement('div');
        left.className = 'slash-item-left';
        const dot = document.createElement('span');
        dot.className = `dot ${opt.dot}`;
        const cmdEl = document.createElement('span');
        cmdEl.className = 'slash-cmd';
        cmdEl.textContent = opt.cmd;
        const lblEl = document.createElement('span');
        lblEl.className = 'slash-label';
        lblEl.textContent = opt.label;
        left.appendChild(dot);
        left.appendChild(cmdEl);
        left.appendChild(lblEl);

        const hintEl = document.createElement('span');
        hintEl.className = 'slash-hint';
        hintEl.textContent = opt.hint;

        row.appendChild(left);
        row.appendChild(hintEl);
        row.addEventListener('mousedown', (e) => {
          e.preventDefault();
          applyOption(opt, stripOnPick);
        });
        slashMenu.appendChild(row);
      });
      menuOpen = true;
      slashMenu.classList.remove('hidden');
    };

    routeBtn.addEventListener('click', () => {
      if (menuOpen) closeMenu();
      else {
        menuHighlight = 0;
        renderMenu('', false);
      }
    });

    ta.addEventListener('input', () => {
      const val = ta.value;
      const m = val.match(/^([/#][^\s]*)$/);
      if (m) {
        menuHighlight = 0;
        renderMenu(m[1].slice(1), true);
      } else {
        closeMenu();
      }
    });

    let deskImgControls = null;

    const onSend = () => {
      const raw = ta.value.trim();
      const attachments = state.deskAttachments.slice();
      if (!raw && !attachments.length && activeRouteTarget !== '__all__') return;
      closeMenu();

      const clearInput = () => {
        ta.value = '';
        ta.style.height = '';
        state.deskAttachments = [];
        deskImgControls?.renderStrip();
      };

      // 1. Handle inline /alias <slot> <name> locally (0ms, no LLM needed!)
      const aliasMatch = raw.match(/^[/#]alias\s+#?(\d+)\s+(.+)$/i);
      if (aliasMatch) {
        clearInput();
        void renameAlias(`#${aliasMatch[1]}`, aliasMatch[2].trim());
        return;
      }

      // 2. Check explicit /token prefix in text
      const explicitMatch = raw.match(/^[/#]([^\s]+)(?:\s+([\s\S]*))?$/);
      if (explicitMatch) {
        const tok = explicitMatch[1].toLowerCase();
        const body = (explicitMatch[2] || '').trim();
        if (tok === 'handoff' || tok === '接力' || tok === '交接' || tok === '新线程') {
          clearInput();
          let target =
            activeRouteTarget && typeof activeRouteTarget === 'object' ? activeRouteTarget : item;
          if (body) {
            const cleanedRef = body.replace(/^[/#]/, '').trim().toLowerCase();
            const found = state.geminiDesk.find(
              (d) => String(d.slot) === cleanedRef || (d.alias && d.alias.toLowerCase() === cleanedRef),
            );
            if (found) target = found;
          }
          void sendDirectDeskMessage(target, HANDOFF_DRAFT_PROMPT, attachments);
          return;
        }
        if (tok === 'status' || tok === 'progress' || tok === '汇报' || tok === '进展') {
          clearInput();
          let target =
            activeRouteTarget && typeof activeRouteTarget === 'object' ? activeRouteTarget : item;
          if (body) {
            const cleanedRef = body.replace(/^[/#]/, '').trim().toLowerCase();
            const found = state.geminiDesk.find(
              (d) => String(d.slot) === cleanedRef || (d.alias && d.alias.toLowerCase() === cleanedRef),
            );
            if (found) {
              target = found;
              if (found.threadId !== state.selectedThreadId) {
                state.selectedThreadId = found.threadId;
                state.lastRenderedDeskKey = '';
                renderDeskList();
              }
            }
          }
          void sendDirectDeskMessage(target, READONLY_PROGRESS_PROMPT, attachments);
          return;
        }
        if (tok === 'main') {
          if ((!body && !attachments.length) || !state.canMessageHost) return;
          clearInput();
          void sendRawToMainWindow(body, attachments);
          return;
        }
        if (tok === 'all') {
          clearInput();
          void sendDirectDeskAll(
            body || (attachments.length ? '' : READONLY_PROGRESS_PROMPT),
            attachments,
          );
          return;
        }
        const matched = state.geminiDesk.find(
          (d) => String(d.slot) === tok || (d.alias && d.alias.toLowerCase() === tok),
        );
        if (matched) {
          clearInput();
          if (matched.threadId !== state.selectedThreadId) {
            state.selectedThreadId = matched.threadId;
            state.lastRenderedDeskKey = '';
            renderDeskList();
          }
          void sendDirectDeskMessage(
            matched,
            body || (attachments.length ? '' : READONLY_PROGRESS_PROMPT),
            attachments,
          );
          return;
        }
      }

      // 3. Otherwise route via activeRouteTarget directly (ZERO main hop!)
      clearInput();
      if (activeRouteTarget === '__main__') {
        if (state.canMessageHost) void sendRawToMainWindow(raw, attachments);
      } else if (activeRouteTarget === '__all__') {
        void sendDirectDeskAll(
          raw || (attachments.length ? '' : READONLY_PROGRESS_PROMPT),
          attachments,
        );
      } else {
        void sendDirectDeskMessage(activeRouteTarget, raw, attachments);
      }
    };

    sendBtn.addEventListener('click', onSend);
    ta.addEventListener('keydown', (e) => {
      if (menuOpen && currentOpts.length) {
        if (e.key === 'ArrowDown') {
          e.preventDefault();
          menuHighlight = (menuHighlight + 1) % currentOpts.length;
          const m = ta.value.match(/^([/#][^\s]*)$/);
          renderMenu(m ? m[1].slice(1) : '', Boolean(m));
          return;
        }
        if (e.key === 'ArrowUp') {
          e.preventDefault();
          menuHighlight = (menuHighlight - 1 + currentOpts.length) % currentOpts.length;
          const m = ta.value.match(/^([/#][^\s]*)$/);
          renderMenu(m ? m[1].slice(1) : '', Boolean(m));
          return;
        }
        if (e.key === 'Tab' || (e.key === 'Enter' && !e.shiftKey && !e.ctrlKey && !e.metaKey)) {
          e.preventDefault();
          const m = ta.value.match(/^([/#][^\s]*)$/);
          applyOption(currentOpts[menuHighlight], Boolean(m));
          return;
        }
        if (e.key === 'Escape') {
          e.preventDefault();
          closeMenu();
          return;
        }
      }
      if (e.key === 'Enter' && (e.ctrlKey || e.metaKey || (!e.shiftKey && !menuOpen))) {
        e.preventDefault();
        onSend();
      }
    });

    syncRouteUi();

    const footer = document.createElement('div');
    footer.className = 'composer-footer';
    const footerLeft = document.createElement('div');
    footerLeft.className = 'composer-footer-left';
    footerLeft.appendChild(routeBtn);
    deskImgControls = wireImageComposerControls({
      box,
      textarea: ta,
      draftKey: 'deskAttachments',
      footerLeft,
    });
    const hint = document.createElement('span');
    hint.className = 'composer-hint';
    hint.textContent = 'Ctrl+K / i 聚焦 · / 切会话 · Ctrl+V 贴图';
    footerLeft.appendChild(hint);
    footer.appendChild(footerLeft);
    footer.appendChild(sendBtn);

    box.appendChild(deskImgControls.strip);
    box.appendChild(ta);
    box.appendChild(footer);
    wrap.appendChild(box);
    els.deskDetail.appendChild(wrap);
    if (savedDeskDraft) requestAnimationFrame(autoGrow);

    if (wasDeskFocused) {
      ta.focus();
      ta.selectionStart = ta.selectionEnd = ta.value.length;
    }
  }

  requestAnimationFrame(() => {
    if (forceScrollBottom || prevId !== item.threadId || wasNearBottom) {
      stream.scrollTop = stream.scrollHeight;
    } else {
      stream.scrollTop = prevScrollTop;
    }
  });
}

/* ===========================
 * VIEW 2: CODEX DIRECT (RAW)
 * =========================== */

function filteredThreads() {
  const needle = state.search.trim().toLowerCase();
  return state.threads.filter((t) => {
    if (state.filter === 'active' && !isRunningStatus(t.status)) return false;
    if (state.filter === 'watched' && !watchEntryFor(t.id)) return false;
    if (!needle) return true;
    const w = watchEntryFor(t.id);
    return (
      cleanTitle(t.name, t.id).toLowerCase().includes(needle) ||
      String(t.cwd || '').toLowerCase().includes(needle) ||
      String(t.id || '').toLowerCase().includes(needle) ||
      (w && (w.ref.toLowerCase().includes(needle) || String(w.alias || '').toLowerCase().includes(needle)))
    );
  });
}

function buildThreadRow(t) {
  const btn = document.createElement('button');
  btn.type = 'button';
  btn.className = `thread-item ${t.id === state.selectedThreadId ? 'selected' : ''}`;
  btn.addEventListener('click', () => selectThread(t.id));

  const meta = statusMeta(t.status);
  const w = watchEntryFor(t.id);
  const top = document.createElement('div');
  top.className = 'thread-top';

  const dot = document.createElement('span');
  dot.className = `dot ${meta.dot}`;
  dot.title = meta.label;
  top.appendChild(dot);

  if (w) {
    const slot = document.createElement('span');
    slot.className = 'slot-badge';
    slot.textContent = w.ref;
    top.appendChild(slot);
  }

  const title = document.createElement('span');
  title.className = 'thread-title';
  title.textContent = w?.alias ? `${w.alias} · ${cleanTitle(t.name, t.id)}` : cleanTitle(t.name, t.id);
  top.appendChild(title);

  if (t.isUnread) {
    const unread = document.createElement('span');
    unread.className = 'badge badge-info';
    unread.textContent = 'New';
    top.appendChild(unread);
  }

  const bottom = document.createElement('div');
  bottom.className = 'thread-meta';
  const cwdSpan = document.createElement('span');
  cwdSpan.className = 'thread-cwd';
  cwdSpan.textContent = shortPath(t.cwd);
  const timeSpan = document.createElement('span');
  timeSpan.textContent = formatAgo(t.updatedAt);
  bottom.appendChild(cwdSpan);
  bottom.appendChild(timeSpan);

  btn.appendChild(top);
  btn.appendChild(bottom);
  return btn;
}

function renderThreadList() {
  const items = filteredThreads();
  els.threadList.innerHTML = '';

  if (!items.length) {
    const empty = document.createElement('div');
    empty.className = 'empty-state';
    empty.textContent = state.threads.length ? 'No matching tasks' : 'No Codex Desktop tasks';
    els.threadList.appendChild(empty);
    return;
  }

  const runningItems = items.filter((t) => isRunningStatus(t.status));
  const otherItems = items.filter((t) => !isRunningStatus(t.status));

  if (runningItems.length) {
    const lbl = document.createElement('div');
    lbl.className = 'group-label is-running';
    lbl.textContent = `Running (${runningItems.length})`;
    els.threadList.appendChild(lbl);
    for (const t of runningItems) els.threadList.appendChild(buildThreadRow(t));
  }

  if (otherItems.length) {
    if (runningItems.length) {
      const lbl = document.createElement('div');
      lbl.className = 'group-label';
      lbl.textContent = 'Recent';
      els.threadList.appendChild(lbl);
    }
    for (const t of otherItems) els.threadList.appendChild(buildThreadRow(t));
  }
}

function buildGitBar(gs) {
  const wrap = document.createElement('div');
  wrap.className = 'git-strip';
  const det = document.createElement('details');
  det.className = 'git-details';

  const files = gs.changedFiles || [];
  let untracked = 0;
  let modified = 0;
  for (const line of files) {
    if (line.startsWith('??')) untracked++;
    else modified++;
  }

  const summary = document.createElement('summary');
  summary.className = 'git-summary';
  const left = document.createElement('div');
  left.className = 'git-summary-left';
  const branchTag = document.createElement('span');
  branchTag.className = 'badge badge-muted';
  branchTag.textContent = `git · ${gs.branch}`;
  left.appendChild(branchTag);

  const infoText = document.createElement('span');
  infoText.className = 'muted-text';
  if (gs.clean) infoText.textContent = 'Clean working tree';
  else {
    const parts = [];
    if (modified) parts.push(`${modified} tracked`);
    if (untracked) parts.push(`${untracked} untracked`);
    infoText.textContent = parts.join(', ') || `${gs.changedCount} changed`;
  }
  left.appendChild(infoText);

  const right = document.createElement('div');
  right.className = 'git-summary-right';
  const countBadge = document.createElement('span');
  countBadge.className = `badge ${gs.clean ? 'badge-ok' : 'badge-warn'}`;
  countBadge.textContent = gs.clean ? 'Clean' : `${gs.changedCount} changed`;
  right.appendChild(countBadge);
  const chev = document.createElement('span');
  chev.className = 'git-chevron';
  chev.textContent = '▾';
  right.appendChild(chev);

  summary.appendChild(left);
  summary.appendChild(right);
  det.appendChild(summary);

  const panel = document.createElement('div');
  panel.className = 'git-panel';
  if (files.length) {
    const list = document.createElement('div');
    list.className = 'git-file-list';
    for (const line of files.slice(0, 35)) {
      const code = line.slice(0, 2).trim() || '?';
      const file = line.slice(3).trim() || line;
      const row = document.createElement('div');
      row.className = 'git-row';
      const codeEl = document.createElement('span');
      const kind = code.includes('D') ? 'del' : code.includes('A') ? 'add' : code === '??' ? '' : 'mod';
      codeEl.className = `git-code ${kind}`;
      codeEl.textContent = code;
      const fileEl = document.createElement('span');
      fileEl.textContent = file;
      row.appendChild(codeEl);
      row.appendChild(fileEl);
      list.appendChild(row);
    }
    panel.appendChild(list);
  }
  if (gs.diffStat) {
    const pre = document.createElement('pre');
    pre.className = 'git-stat';
    pre.textContent = gs.diffStat;
    panel.appendChild(pre);
  }
  det.appendChild(panel);
  wrap.appendChild(det);
  return wrap;
}

function buildTurnBlock(turn, idx) {
  const group = document.createElement('div');
  group.className = 'turn-group';
  const turnRunning = isRunningStatus(turn.status);

  if (turn.userText) {
    const userRow = document.createElement('div');
    userRow.className = 'user-row';
    const bubble = document.createElement('div');
    const isLong = turn.userText.length > 260 || turn.userText.split('\n').length > 5;
    bubble.className = `user-bubble ${isLong ? 'is-clamped' : ''}`;
    const textDiv = document.createElement('div');
    textDiv.className = 'user-text';
    textDiv.textContent = turn.userText;
    bubble.appendChild(textDiv);
    if (isLong) {
      const toggle = document.createElement('button');
      toggle.type = 'button';
      toggle.className = 'expand-link';
      toggle.textContent = 'Show full prompt';
      toggle.addEventListener('click', () => {
        const clamped = bubble.classList.toggle('is-clamped');
        toggle.textContent = clamped ? 'Show full prompt' : 'Collapse';
      });
      bubble.appendChild(toggle);
    }
    userRow.appendChild(bubble);
    group.appendChild(userRow);
  }

  const assistant = document.createElement('div');
  assistant.className = 'assistant-block';
  const meta = document.createElement('div');
  meta.className = 'assistant-meta';
  const label = document.createElement('span');
  label.className = 'codex-label';
  label.textContent = `Codex · Turn ${idx + 1}`;
  const tm = statusMeta(turn.status);
  const badge = document.createElement('span');
  badge.className = `badge ${tm.badge}`;
  badge.textContent = tm.label === 'Idle' ? 'Done' : tm.label;
  meta.appendChild(label);
  meta.appendChild(badge);
  assistant.appendChild(meta);

  const commentary = Array.isArray(turn.commentary) ? turn.commentary : [];
  const tools = Array.isArray(turn.toolActivities) ? turn.toolActivities : [];
  const cmdCount = Number(turn.commandCount || 0);
  const fileCount = Number(turn.fileChangeCount || 0);

  if (commentary.length || tools.length || cmdCount || fileCount) {
    const parts = [];
    if (commentary.length) parts.push(`${commentary.length} updates`);
    if (cmdCount) parts.push(`${cmdCount} commands`);
    if (fileCount) parts.push(`${fileCount} file edits`);
    if (!cmdCount && !fileCount && tools.length) parts.push(`${tools.length} tool calls`);

    const det = document.createElement('details');
    det.className = 'steps-details';
    const sum = document.createElement('summary');
    sum.className = 'steps-summary';
    sum.textContent = `▸ Process · ${parts.join(' · ')}`;
    det.appendChild(sum);

    const body = document.createElement('div');
    body.className = 'steps-body';
    for (const note of commentary) {
      const div = document.createElement('div');
      div.className = 'commentary-line';
      div.textContent = note;
      body.appendChild(div);
    }
    if (tools.length) {
      const ul = document.createElement('ul');
      ul.className = 'tool-list';
      for (const act of tools) {
        const li = document.createElement('li');
        const detailStr = act.command || act.path || act.type || 'activity';
        const suffix = act.exitCode != null && act.exitCode !== 0 ? ` (exit ${act.exitCode})` : '';
        li.textContent = `[${act.type || 'tool'}] ${detailStr}${suffix}`;
        ul.appendChild(li);
      }
      body.appendChild(ul);
    }
    det.appendChild(body);
    assistant.appendChild(det);
  }

  const answerText = turn.finalAnswer || (!turnRunning ? turn.assistantText : '');
  if (answerText) {
    const body = document.createElement('div');
    body.className = 'answer-body';
    renderMarkdownInto(body, answerText);
    assistant.appendChild(body);
  } else if (!turnRunning && !commentary.length) {
    const empty = document.createElement('div');
    empty.className = 'muted-text';
    empty.textContent = 'No response text recorded for this turn.';
    assistant.appendChild(empty);
  }

  if (turnRunning) {
    const liveBox = document.createElement('div');
    liveBox.className = 'live-progress';
    const dot = document.createElement('span');
    dot.className = 'dot dot-active';
    dot.style.marginTop = '6px';
    const txt = document.createElement('div');
    txt.textContent = commentary.at(-1) || 'Codex is working on this turn…';
    liveBox.appendChild(dot);
    liveBox.appendChild(txt);
    assistant.appendChild(liveBox);
  }

  group.appendChild(assistant);
  return group;
}

function detailFingerprint(threadId, summary, detail) {
  const w = watchEntryFor(threadId);
  return JSON.stringify({
    threadId,
    watchRef: w?.ref || null,
    watchAlias: w?.alias || null,
    sendMode: state.sendMode,
    targetId: state.composerTargetId,
    summaryStatus: summary?.status ?? null,
    canMsg: state.canMessageHost,
    detail: detail
      ? {
          status: detail.status,
          turnCount: detail.turnCount,
          turns: (detail.turns || []).map((t) => ({
            id: t.id,
            status: t.status,
            uLen: t.userText?.length || 0,
            fLen: t.finalAnswer?.length || 0,
            cLen: t.commentary?.length || 0,
            cmd: t.commandCount || 0,
          })),
          git: detail.gitSnapshot
            ? { branch: detail.gitSnapshot.branch, changedCount: detail.gitSnapshot.changedCount }
            : null,
        }
      : null,
  });
}

function renderDetail({ forceScrollBottom = false } = {}) {
  const detail = state.selectedDetail;
  const summary = state.threads.find((t) => t.id === state.selectedThreadId) || null;
  const threadId = detail?.threadId || summary?.id || state.selectedThreadId;

  if (!threadId) {
    state.lastRenderedDetailKey = '';
    els.detailPane.innerHTML =
      '<div class="empty-state">Select a Codex task to view raw turns or send directly.</div>';
    return;
  }

  const nextKey = detailFingerprint(threadId, summary, detail);
  if (!forceScrollBottom && nextKey === state.lastRenderedDetailKey) return;

  const prevStream = document.getElementById('chat-stream');
  const prevThreadId = prevStream?.dataset?.threadId || null;
  const wasNearBottom =
    !prevStream ||
    prevStream.scrollHeight - prevStream.scrollTop - prevStream.clientHeight < 64;
  const prevScrollTop = prevStream ? prevStream.scrollTop : 0;

  const existingDraft = document.getElementById('followup-input');
  const savedDraft =
    existingDraft && existingDraft.dataset.threadId === threadId ? existingDraft.value : '';
  const wasFocused = document.activeElement === existingDraft;

  state.lastRenderedDetailKey = nextKey;

  const statusObj = detail?.status ?? summary?.status ?? 'unknown';
  const sm = statusMeta(statusObj);
  const running = isRunningStatus(statusObj);
  const titleText = cleanTitle(detail?.name || summary?.name, threadId);
  const cwdText = detail?.cwd || summary?.cwd || 'projectless';
  const watchEntry = watchEntryFor(threadId);

  els.detailPane.innerHTML = '';

  const header = document.createElement('div');
  header.className = 'detail-header';

  const titleRow = document.createElement('div');
  titleRow.className = 'detail-title-row';
  const titleLeft = document.createElement('div');
  titleLeft.style.cssText = 'display:flex;align-items:center;gap:7px;min-width:0;flex:1;';
  if (watchEntry) {
    const sb = document.createElement('span');
    sb.className = 'slot-badge';
    sb.textContent = watchEntry.alias ? `${watchEntry.ref} · ${watchEntry.alias}` : watchEntry.ref;
    titleLeft.appendChild(sb);
  }
  const h2 = document.createElement('h2');
  h2.className = 'detail-title';
  h2.textContent = titleText;
  h2.title = titleText;
  titleLeft.appendChild(h2);
  const statusBadge = document.createElement('span');
  statusBadge.className = `badge ${sm.badge}`;
  statusBadge.textContent = sm.label;
  titleRow.appendChild(titleLeft);
  titleRow.appendChild(statusBadge);
  header.appendChild(titleRow);

  const toolbar = document.createElement('div');
  toolbar.className = 'detail-toolbar';

  const sub = document.createElement('div');
  sub.className = 'detail-sub';
  const pathChip = document.createElement('span');
  pathChip.className = 'path-chip';
  pathChip.textContent = shortPath(cwdText);
  pathChip.title = `${cwdText}\nThread ID: ${threadId}`;
  sub.appendChild(pathChip);

  const actions = document.createElement('div');
  actions.className = 'detail-actions';

  const addBtn = (label, cls, onClick, title = '') => {
    const b = document.createElement('button');
    b.type = 'button';
    b.className = `btn btn-xs ${cls}`;
    b.textContent = label;
    if (title) b.title = title;
    b.addEventListener('click', onClick);
    actions.appendChild(b);
  };

  if (running) addBtn('Stop', 'btn-danger-soft', () => softStop(threadId));
  addBtn(
    watchEntry ? '★ Watched' : '☆ Watch',
    watchEntry ? 'btn-soft' : 'btn-ghost',
    () => toggleWatch(threadId, titleText, Boolean(watchEntry)),
  );
  if (watchEntry) {
    addBtn('Gemini Desk', 'btn-ghost', () => {
      state.viewMode = 'desk';
      state.lastRenderedDeskKey = '';
      renderAll({ forceScrollBottom: true });
    });
  }
  addBtn('Codex', 'btn-ghost', () => openDesktop(threadId, false));
  addBtn('Diff', 'btn-ghost', () => openDesktop(threadId, true));

  const more = document.createElement('details');
  more.className = 'more-menu';
  const moreSum = document.createElement('summary');
  moreSum.textContent = '⋯';
  more.appendChild(moreSum);
  const pop = document.createElement('div');
  pop.className = 'more-popover';

  const copyBtn = document.createElement('button');
  copyBtn.type = 'button';
  copyBtn.className = 'menu-item';
  copyBtn.textContent = 'Copy Thread ID';
  copyBtn.addEventListener('click', () => {
    navigator.clipboard?.writeText(threadId).catch(() => {});
    more.open = false;
    showBanner(`Copied thread ID: ${threadId}`, 'ok', 2500);
  });
  pop.appendChild(copyBtn);

  const archBtn = document.createElement('button');
  archBtn.type = 'button';
  archBtn.className = 'menu-item';
  archBtn.textContent = 'Archive thread';
  archBtn.addEventListener('click', () => {
    more.open = false;
    void manageThread(threadId, 'archive');
  });
  pop.appendChild(archBtn);

  const delBtn = document.createElement('button');
  delBtn.type = 'button';
  delBtn.className = 'menu-item danger';
  delBtn.textContent = 'Delete thread';
  delBtn.addEventListener('click', () => {
    if (state.confirmDeleteId === threadId) {
      more.open = false;
      void manageThread(threadId, 'delete');
    } else {
      state.confirmDeleteId = threadId;
      delBtn.textContent = 'Click again to delete';
    }
  });
  pop.appendChild(delBtn);
  more.appendChild(pop);
  actions.appendChild(more);

  toolbar.appendChild(sub);
  toolbar.appendChild(actions);
  header.appendChild(toolbar);
  els.detailPane.appendChild(header);

  if (detail?.gitSnapshot?.isGitRepo) {
    els.detailPane.appendChild(buildGitBar(detail.gitSnapshot));
  }

  const stream = document.createElement('div');
  stream.id = 'chat-stream';
  stream.className = 'chat-stream';
  stream.dataset.threadId = threadId;

  const turns = detail?.turns ?? [];
  if (!detail) {
    const loading = document.createElement('div');
    loading.className = 'empty-state';
    loading.textContent = 'Loading Codex turns…';
    stream.appendChild(loading);
  } else if (!turns.length) {
    const none = document.createElement('div');
    none.className = 'empty-state';
    none.textContent = 'No turns recorded yet.';
    stream.appendChild(none);
  } else {
    turns.forEach((turn, idx) => {
      if (idx > 0) {
        const div = document.createElement('div');
        div.className = 'turn-divider';
        stream.appendChild(div);
      }
      stream.appendChild(buildTurnBlock(turn, idx));
    });
  }
  els.detailPane.appendChild(stream);

  // Composer: default Ask Gemini in side pane, switchable to Direct Codex + explicit Target selector
  const effectiveMode = state.canMessageHost ? state.sendMode : 'direct';
  const activeTargetId =
    state.composerTargetId &&
    (state.composerTargetId === '__new__' ||
      state.threads.some((t) => t.id === state.composerTargetId) ||
      state.watchlist.some((w) => w.threadId === state.composerTargetId))
      ? state.composerTargetId
      : threadId;
  const targetSummary = state.threads.find((t) => t.id === activeTargetId) || (activeTargetId === threadId ? summary : null);
  const targetRunning = activeTargetId !== '__new__' && isRunningStatus(targetSummary?.status ?? (activeTargetId === threadId ? statusObj : ''));
  const targetWatch = activeTargetId !== '__new__' ? watchEntryFor(activeTargetId) : null;

  const wrap = document.createElement('div');
  wrap.className = 'composer-wrap';
  const bar = document.createElement('div');
  bar.className = 'composer-bar';

  const modeSwitch = document.createElement('div');
  modeSwitch.className = 'mode-switch';
  if (state.canMessageHost) {
    const gemBtn = document.createElement('button');
    gemBtn.type = 'button';
    gemBtn.className = `mode-btn ${effectiveMode === 'gemini' ? 'is-active' : ''}`;
    gemBtn.textContent = 'Ask Gemini';
    gemBtn.addEventListener('click', () => {
      state.sendMode = 'gemini';
      state.lastRenderedDetailKey = '';
      renderDetail();
    });
    modeSwitch.appendChild(gemBtn);
  }
  const dirBtn = document.createElement('button');
  dirBtn.type = 'button';
  dirBtn.className = `mode-btn is-direct ${effectiveMode === 'direct' ? 'is-active' : ''}`;
  dirBtn.textContent = 'Direct Codex';
  dirBtn.addEventListener('click', () => {
    state.sendMode = 'direct';
    if (state.composerTargetId === '__new__') state.composerTargetId = null;
    state.lastRenderedDetailKey = '';
    renderDetail();
  });
  modeSwitch.appendChild(dirBtn);
  bar.appendChild(modeSwitch);

  const pickerWrap = document.createElement('label');
  pickerWrap.className = 'target-picker';
  const toLbl = document.createElement('span');
  toLbl.textContent = 'Target:';
  const targetSel = document.createElement('select');
  targetSel.className = 'target-select';

  const seenOpts = new Set();
  const addOpt = (val, label) => {
    if (seenOpts.has(val)) return;
    seenOpts.add(val);
    const opt = document.createElement('option');
    opt.value = val;
    opt.textContent = label;
    targetSel.appendChild(opt);
  };
  addOpt(threadId, `${watchEntry ? `${watchEntry.ref}${watchEntry.alias ? ` ${watchEntry.alias}` : ''} ` : ''}${titleText.slice(0, 22)}`);
  for (const w of state.watchlist) {
    const t = state.threads.find((x) => x.id === w.threadId);
    addOpt(w.threadId, `${w.ref}${w.alias ? ` ${w.alias}` : ''} ${cleanTitle(t?.name || w.title, w.threadId).slice(0, 22)}`);
  }
  for (const t of state.threads.slice(0, 12)) {
    addOpt(t.id, cleanTitle(t.name, t.id).slice(0, 28));
  }
  if (effectiveMode === 'gemini') addOpt('__new__', '+ New Codex session');

  targetSel.value = seenOpts.has(activeTargetId) ? activeTargetId : threadId;
  targetSel.addEventListener('change', () => {
    state.composerTargetId = targetSel.value === threadId ? null : targetSel.value;
    state.lastRenderedDetailKey = '';
    renderDetail();
  });

  pickerWrap.appendChild(toLbl);
  pickerWrap.appendChild(targetSel);
  bar.appendChild(pickerWrap);
  wrap.appendChild(bar);

  const box = document.createElement('div');
  box.className = `composer-box ${effectiveMode === 'direct' ? 'is-direct' : ''}`;
  const ta = document.createElement('textarea');
  ta.id = 'followup-input';
  ta.dataset.threadId = threadId;
  ta.rows = 3;
  ta.value = savedDraft;
  const autoGrowDirect = () => {
    ta.style.height = 'auto';
    ta.style.height = `${Math.max(84, Math.min(ta.scrollHeight, 240))}px`;
  };
  ta.addEventListener('input', autoGrowDirect);
  const tag =
    targetSel.value === '__new__'
      ? 'new session'
      : targetWatch
        ? `${targetWatch.ref}${targetWatch.alias ? ` ${targetWatch.alias}` : ''}`
        : cleanTitle(targetSummary?.name, targetSel.value).slice(0, 16);
  ta.placeholder =
    effectiveMode === 'gemini'
      ? `Tell Gemini what to draft for ${tag} (Ctrl+Enter)…`
      : targetRunning
        ? `Direct steer ${tag} in Codex (Ctrl+Enter)…`
        : `Direct send to ${tag} in Codex (Ctrl+Enter)…`;

  const sendBtn = document.createElement('button');
  sendBtn.type = 'button';
  sendBtn.className = `send-btn ${effectiveMode === 'direct' ? 'is-direct' : ''}`;
  sendBtn.textContent =
    effectiveMode === 'gemini' ? 'Ask Gemini' : targetRunning ? 'Direct Steer' : 'Direct Send';

  let directImgControls = null;
  const onSubmit = () => {
    const attachments = state.directAttachments.slice();
    const clearDirectAttachments = () => {
      state.directAttachments = [];
      directImgControls?.renderStrip();
    };
    if (effectiveMode === 'gemini') {
      void sendToGeminiForPolish(targetSel.value, ta, targetRunning, attachments, clearDirectAttachments);
    } else {
      void sendFollowUp(targetSel.value, ta, targetRunning, attachments, clearDirectAttachments);
    }
  };
  sendBtn.addEventListener('click', onSubmit);
  ta.addEventListener('keydown', (e) => {
    if (e.key === 'Enter' && (e.ctrlKey || e.metaKey)) {
      e.preventDefault();
      onSubmit();
    }
  });

  const footer = document.createElement('div');
  footer.className = 'composer-footer';
  const footerLeft = document.createElement('div');
  footerLeft.className = 'composer-footer-left';
  directImgControls = wireImageComposerControls({
    box,
    textarea: ta,
    draftKey: 'directAttachments',
    footerLeft,
  });
  const hint = document.createElement('span');
  hint.className = 'composer-hint';
  hint.textContent = 'Ctrl+V 贴图 · Ctrl+Enter 发送';
  footerLeft.appendChild(hint);
  footer.appendChild(footerLeft);
  footer.appendChild(sendBtn);

  box.appendChild(directImgControls.strip);
  box.appendChild(ta);
  box.appendChild(footer);
  wrap.appendChild(box);
  els.detailPane.appendChild(wrap);
  if (savedDraft) requestAnimationFrame(autoGrowDirect);

  requestAnimationFrame(() => {
    if (forceScrollBottom || prevThreadId !== threadId || wasNearBottom) {
      stream.scrollTop = stream.scrollHeight;
    } else {
      stream.scrollTop = prevScrollTop;
    }
  });
  if (wasFocused) {
    ta.focus();
    ta.selectionStart = ta.selectionEnd = ta.value.length;
  }
}

function renderAll(opts = {}) {
  renderTopbar();
  if (state.viewMode === 'desk') {
    renderDeskList();
    renderDeskDetail(opts);
  } else {
    renderThreadList();
    renderDetail(opts);
  }
}

/* ===========================
 * ACTIONS & MCP CALLS
 * =========================== */

async function callTool(name, args = {}) {
  const result = await app.callServerTool({ name, arguments: args });
  if (result?.isError) {
    const msg = result.content?.find((c) => c?.type === 'text')?.text || `${name} failed`;
    throw new Error(msg);
  }
  return extractResultPayload(result);
}

async function refreshSnapshot({ includeDetail = true, silent = false } = {}) {
  if (state.refreshInFlight) return;
  state.refreshInFlight = true;
  if (!silent) {
    els.btnRefresh.disabled = true;
    els.refreshIcon.classList.add('spinning');
  }
  try {
    const payload = await callTool('codex_app_snapshot', {
      threadId: state.viewMode === 'direct' && includeDetail ? state.selectedThreadId : null,
      limit: 30,
      includeDetail: state.viewMode === 'direct' && includeDetail,
    });
    mergePayload(payload);
    renderAll();
  } catch (err) {
    if (!silent) showBanner(err.message || 'Refresh failed', 'error');
  } finally {
    state.refreshInFlight = false;
    els.btnRefresh.disabled = false;
    els.refreshIcon.classList.remove('spinning');
  }
}

async function selectThread(threadId) {
  state.selectedThreadId = threadId;
  state.composerTargetId = null;
  state.confirmDeleteId = null;
  state.selectedDetail = null;
  state.lastRenderedDetailKey = '';
  renderThreadList();
  renderDetail({ forceScrollBottom: true });
  try {
    const detail = await callTool('codex_inspect_task', {
      threadId,
      includeTurns: true,
      includeGitSnapshot: true,
    });
    if (state.selectedThreadId === threadId) {
      state.selectedDetail = detail;
      renderDetail({ forceScrollBottom: true });
    }
  } catch (err) {
    showBanner(`Failed to load thread: ${err.message}`, 'error');
  }
}

async function renameAlias(threadId, alias) {
  try {
    await callTool('codex_watchlist', { action: 'rename', ref: threadId, alias });
    state.editingAliasFor = null;
    state.lastRenderedDeskKey = '';
    state.lastRenderedDetailKey = '';
    showBanner(alias ? `Alias set to "${alias}".` : 'Alias cleared.', 'ok', 2500);
    await refreshSnapshot({ includeDetail: false, silent: true });
  } catch (err) {
    showBanner(`Rename failed: ${err.message}`, 'error');
  }
}

async function spawnDedicatedGemini(item) {
  if (!state.canMessageHost) return;
  state.spawningFor = item.threadId;
  state.lastRenderedDeskKey = '';
  renderDeskDetail();
  try {
    const fullTitle = cleanTitle(item.title, item.threadId);
    const label = item.alias ? `${item.ref} ${item.alias}｜${fullTitle}` : `${item.ref}｜${fullTitle}`;
    const bootstrapPrompt =
      `【专属幕僚长会话 · ${label}】\n\n` +
      `你现在一对一绑定为 Codex Desktop 会话 ${item.ref}（标题：${fullTitle}，threadId: ${item.threadId}）的专属 Gemini 幕僚长。\n` +
      `规则：\n` +
      `1. 你只负责这一个 Codex 会话，不混入其他项目。\n` +
      `2. 请现在立刻调用 codex_inspect_task（threadId: "${item.threadId}"）检查它的最新进展和 Git 改动，用简洁、清晰的人话向我汇报现状、产出/卡点和下一步建议（不要照抄大段原始日志）。\n` +
      `3. 之后我在这个会话里给你的指示，请先润色成清晰的待发确认单，经我明确允许后再通过 codex_continue_task 发给它。`;

    const res = await app.sendMessage({
      role: 'user',
      content: [{ type: 'text', text: bootstrapPrompt }],
      _meta: { 'com.google.antigravity/message': { target: 'new' } },
    });

    const conversationId =
      res?._meta?.['com.google.antigravity/message']?.conversationId ||
      res?.conversationId ||
      null;

    if (!conversationId) {
      showBanner('Started Gemini conversation, but host did not return conversationId.', 'warn', 5000);
      return;
    }

    await callTool('codex_watchlist', {
      action: 'bind_gemini',
      ref: item.threadId,
      geminiConversationId: conversationId,
    });
    state.lastRenderedDeskKey = '';
    showBanner(`已创建并绑定专属 Gemini 会话（${conversationId.slice(0, 8)}…），正在生成首份汇报…`, 'ok', 4000);
    await refreshSnapshot({ includeDetail: false, silent: true });
  } catch (err) {
    showBanner(`Failed to create Gemini session: ${err.message}`, 'error');
  } finally {
    state.spawningFor = null;
    state.lastRenderedDeskKey = '';
    renderDeskDetail();
  }
}

async function sendDirectDeskMessage(item, message, attachments = []) {
  try {
    const res = await callTool('codex_desk_send', {
      ref: item.threadId,
      message: message || '',
      ...(attachments.length ? { attachments } : {}),
    });
    if (res?.alreadyWorking) {
      showBanner(res.message || `${item.ref} is still working.`, 'warn', 3000);
      return;
    }
    state.lastRenderedDeskKey = '';
    const imgNote = attachments.length ? `（含 ${attachments.length} 张截图）` : '';
    showBanner(`已直连发送给 ${item.ref} 专属 Gemini${imgNote}（不经 main）`, 'ok', 2500);
    await refreshSnapshot({ includeDetail: false, silent: true });
  } catch (err) {
    showBanner(`Direct send failed: ${err.message}`, 'error');
  }
}

async function sendDirectDeskAll(message, attachments = []) {
  try {
    await callTool('codex_desk_send', {
      all: true,
      message: message || '',
      ...(attachments.length ? { attachments } : {}),
    });
    state.lastRenderedDeskKey = '';
    const imgNote = attachments.length ? `（含 ${attachments.length} 张截图）` : '';
    showBanner(`已并发触发全部关注会话的专属 Gemini${imgNote}（不经 main）`, 'ok', 2800);
    await refreshSnapshot({ includeDetail: false, silent: true });
  } catch (err) {
    showBanner(`Brief all failed: ${err.message}`, 'error');
  }
}

async function handleDeskDispatch(
  threadId,
  pendingId,
  action,
  prompt,
  steer,
  { createNewThread = false, newTitle = null, unwatchOld = false } = {},
) {
  try {
    const res = await callTool('codex_desk_dispatch', {
      ref: threadId,
      pendingId,
      action,
      prompt,
      steer,
      ...(createNewThread ? { createNewThread: true, newTitle, unwatchOld } : {}),
    });
    state.lastRenderedDeskKey = '';
    if (res?.action === 'created_thread' && res.newThreadId) {
      state.selectedThreadId = res.newThreadId;
      const projNote = res?.created?.project?.label ? `（项目：${res.created.project.label}）` : '';
      showBanner(
        `已开启全新 Codex 线程 ${res.newWatchRef || ''}${projNote} 并完成交接！`,
        'ok',
        4500,
      );
    } else if (res?.sent?.projectlessWarning) {
      showBanner(res.sent.projectlessWarning, 'warn', 8000);
    } else {
      showBanner(
        action === 'approve' ? '已直接发往 Codex Desktop！' : '已取消该待发指令。',
        'ok',
        3000,
      );
    }
    await refreshSnapshot({ includeDetail: false, silent: true });
    if (res?.action === 'created_thread' && res.newThreadId) {
      state.selectedThreadId = res.newThreadId;
      state.lastRenderedDeskKey = '';
      renderDeskList();
      renderDeskDetail({ forceScrollBottom: true });
    }
  } catch (err) {
    state.lastRenderedDeskKey = '';
    renderDeskDetail();
    showBanner(`Dispatch failed: ${err.message}`, 'error');
  }
}

async function resetDeskSession(threadId) {
  try {
    await callTool('codex_desk_reset', { ref: threadId });
    state.lastRenderedDeskKey = '';
    showBanner('Reset dedicated Gemini history.', 'ok', 2500);
    await refreshSnapshot({ includeDetail: false, silent: true });
  } catch (err) {
    showBanner(`Reset failed: ${err.message}`, 'error');
  }
}

async function markDeskRead(threadId) {
  const target = state.geminiDesk.find((d) => d.threadId === threadId);
  if (target) {
    target.unread = false;
    target.unreadKind = null;
    target.unreadAt = null;
    if (target.gemini) {
      target.gemini.unread = false;
      target.gemini.unreadKind = null;
      target.gemini.unreadAt = null;
    }
    state.lastRenderedDeskKey = '';
    renderDeskList();
    if (state.selectedThreadId === threadId) renderDeskDetail();
  }
  try {
    await callTool('codex_desk_seen', { ref: threadId });
  } catch {}
}

async function saveDeskStage(threadId, stageText) {
  try {
    const res = await callTool('codex_desk_stage', { ref: threadId, stage: stageText });
    state.editingStageFor = null;
    const target = state.geminiDesk.find((d) => d.threadId === threadId);
    if (target) {
      target.currentStage = res?.currentStage || null;
      target.stageUpdatedAt = res?.stageUpdatedAt || null;
      if (target.gemini) {
        target.gemini.currentStage = target.currentStage;
        target.gemini.stageUpdatedAt = target.stageUpdatedAt;
      }
    }
    state.lastRenderedDeskKey = '';
    renderDeskList();
    renderDeskDetail();
    showBanner(res?.currentStage ? `现阶段任务已更新：「${res.currentStage}」` : '已清空现阶段标签。', 'ok', 2500);
  } catch (err) {
    showBanner(`保存失败: ${err.message}`, 'error');
  }
}

async function toggleAutoSummarize() {
  const next = !state.autoSummarize;
  state.autoSummarize = next;
  state.lastRenderedDeskKey = '';
  renderDeskDetail();
  try {
    const res = await callTool('codex_desk_settings', { autoSummarize: next });
    if (typeof res?.autoSummarize === 'boolean') state.autoSummarize = res.autoSummarize;
    showBanner(
      state.autoSummarize
        ? '已开启：Codex 任务完成后，专属 Gemini 幕僚长会自动总结。'
        : '已关闭任务完成后自动总结。',
      'ok',
      3000,
    );
    state.lastRenderedDeskKey = '';
    renderDeskDetail();
  } catch (err) {
    state.autoSummarize = !next;
    state.lastRenderedDeskKey = '';
    renderDeskDetail();
    showBanner(`设置保存失败: ${err.message}`, 'error');
  }
}

async function uploadAttachmentsToPaths(attachments = []) {
  if (!attachments.length) return [];
  const res = await callTool('codex_desk_upload', { attachments });
  return (res?.attachments || []).map((a) => a.filePath).filter(Boolean);
}

async function sendRawToMainWindow(text, attachments = []) {
  if (!state.canMessageHost) return;
  try {
    const paths = await uploadAttachmentsToPaths(attachments);
    const imgSuffix = paths.length
      ? `\n\n[附带截图路径，请用 read_file 查看]\n${paths.map((p) => `- ${p}`).join('\n')}`
      : '';
    const finalText = `${text || '请查看以下截图：'}${imgSuffix}`;
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text: finalText }] });
    showBanner(`Sent to main window${paths.length ? ` (+${paths.length} 截图)` : ''}.`, 'ok', 2500);
  } catch (err) {
    showBanner(`Could not message main window: ${err.message}`, 'error');
  }
}

async function routeCommandToMainWindow(item, message) {
  const prefix = item.alias ? `/${item.alias}` : `/${item.slot}`;
  await sendRawToMainWindow(`${prefix} ${message}`);
}

async function unbindGemini(threadId) {
  try {
    await callTool('codex_watchlist', { action: 'unbind_gemini', ref: threadId });
    state.lastRenderedDeskKey = '';
    showBanner('Unbound Gemini session.', 'ok', 2500);
    await refreshSnapshot({ includeDetail: false, silent: true });
  } catch (err) {
    showBanner(`Unbind failed: ${err.message}`, 'error');
  }
}

async function postGeminiJumpLink(item) {
  if (!state.canMessageHost || !item.geminiConversationId) return;
  const label = item.alias || cleanTitle(item.title, item.threadId);
  try {
    await app.sendMessage({
      role: 'user',
      content: [
        {
          type: 'text',
          text: `给我一个直达链接打开 ${item.ref}「${label}」的专属 Gemini 会话（conversationId: ${item.geminiConversationId}），不需要其他多余文字。`,
        },
      ],
    });
    showBanner('Sent jump-link request to current chat.', 'ok', 2500);
  } catch (err) {
    showBanner(`Could not message chat: ${err.message}`, 'error');
  }
}

async function sendFollowUp(threadId, textarea, steer, attachments = [], onCleared = null) {
  const rawPrompt = textarea.value.trim();
  if (!rawPrompt && !attachments.length) return;
  textarea.disabled = true;
  try {
    const paths = await uploadAttachmentsToPaths(attachments);
    const imgSuffix = paths.length
      ? `\n\n[附带本地截图文件，请查看]\n${paths.map((p) => `- ${p}`).join('\n')}`
      : '';
    const prompt = `${rawPrompt || '请查看附带截图并处理。'}${imgSuffix}`;
    await callTool('codex_continue_task', {
      threadId,
      prompt,
      steer,
      wait: false,
      includeGitSnapshot: false,
    });
    textarea.value = '';
    textarea.style.height = '';
    onCleared?.();
    showBanner(
      `${steer ? 'Direct steer' : 'Direct message'} sent to Codex${paths.length ? ` (+${paths.length} 截图)` : ''}.`,
      'ok',
      2800,
    );
    await refreshSnapshot({ includeDetail: true, silent: true });
  } catch (err) {
    showBanner(`Direct send failed: ${err.message}`, 'error');
  } finally {
    textarea.disabled = false;
  }
}

async function sendToGeminiForPolish(targetId, textarea, isRunning, attachments = [], onCleared = null) {
  if (!state.canMessageHost) return;
  const instruction = textarea.value.trim();
  if (!instruction && !attachments.length) return;
  textarea.disabled = true;
  try {
    const paths = await uploadAttachmentsToPaths(attachments);
    const imgSuffix = paths.length
      ? `\n\n[附带截图路径，请先用 read_file 查看]\n${paths.map((p) => `- ${p}`).join('\n')}`
      : '';
    let text;
    if (targetId === '__new__') {
      text = `请帮我把下面这个需求润色成适合新建 Codex Desktop 会话的工程 prompt（并建议目标项目和是否用 worktree），先给我待发确认单，等我确认后再通过 MCP 发出：\n\n${instruction || '请根据附带截图起草任务'}${imgSuffix}`;
    } else {
      const w = watchEntryFor(targetId);
      const t = state.threads.find((x) => x.id === targetId);
      const title = cleanTitle(t?.name || w?.title, targetId);
      const refLabel = w ? `${w.ref}${w.alias ? `(${w.alias})` : ''}「${title}」` : `「${title}」(threadId: ${targetId})`;
      const modeHint = isRunning ? '当前正在运行，请评估是否用 steer 纠偏' : '新 Turn 跟进';
      text = `请结合上下文，把我给 Codex 会话 ${refLabel}（${modeHint}）的指示润色成高质量工程 prompt，先列待发确认单，等我允许后再发给该会话：\n\n${instruction || '请根据附带截图起草跟进指令'}${imgSuffix}`;
    }
    await app.sendMessage({ role: 'user', content: [{ type: 'text', text }] });
    textarea.value = '';
    textarea.style.height = '';
    onCleared?.();
    showBanner('Sent to Gemini for prompt polishing & confirmation.', 'ok', 3000);
  } catch (err) {
    showBanner(`Could not message Gemini: ${err.message}`, 'error');
  } finally {
    textarea.disabled = false;
  }
}

async function softStop(threadId) {
  try {
    await callTool('codex_soft_stop', { threadId });
    showBanner('Sent soft-stop request to Codex.', 'ok', 3000);
  } catch (err) {
    showBanner(`Soft stop failed: ${err.message}`, 'error');
  }
}

async function openDesktop(threadId, openReview) {
  try {
    await callTool('codex_open_in_desktop', { threadId, openReview, reviewView: 'last-turn' });
    showBanner(openReview ? 'Opened Diff Review in Codex.' : 'Focused thread in Codex.', 'ok', 2800);
  } catch (err) {
    showBanner(`Open in Codex failed: ${err.message}`, 'error');
  }
}

async function manageThread(threadId, action) {
  try {
    await callTool('codex_manage_thread', { threadId, action });
    state.confirmDeleteId = null;
    if (action === 'delete' || action === 'archive') {
      state.selectedDetail = null;
      state.selectedThreadId = null;
      state.lastRenderedDetailKey = '';
      state.lastRenderedDeskKey = '';
    }
    showBanner(`Thread ${action}d.`, 'ok', 2800);
    await refreshSnapshot({ includeDetail: true, silent: true });
  } catch (err) {
    showBanner(`Failed to ${action}: ${err.message}`, 'error');
  }
}

async function toggleWatch(threadId, title, isWatched) {
  try {
    const res = await callTool(
      'codex_watchlist',
      isWatched ? { action: 'remove', ref: threadId } : { action: 'add', threadId, title },
    );
    if (Array.isArray(res?.sessions)) state.watchlist = res.sessions;
    state.lastRenderedDetailKey = '';
    state.lastRenderedDeskKey = '';
    showBanner(isWatched ? 'Removed from Watched.' : `Added to Watched as ${res?.entry?.ref || ''}.`, 'ok', 2500);
    await refreshSnapshot({ includeDetail: state.viewMode === 'direct', silent: true });
  } catch (err) {
    showBanner(`Watchlist update failed: ${err.message}`, 'error');
  }
}

async function submitNewTask() {
  const prompt = els.newPrompt.value.trim();
  if (!prompt) {
    els.newTaskStatus.textContent = 'Enter a prompt first.';
    return;
  }
  const projectVal = els.newProject.value;
  const projectless = !projectVal || projectVal === '__projectless__';

  els.btnSubmitTask.disabled = true;
  els.newTaskStatus.textContent = 'Dispatching…';
  try {
    const res = await callTool('codex_delegate_task', {
      prompt,
      ...(projectless ? { projectless: true } : { projectId: projectVal }),
      environment: !projectless && els.newWorktree.checked ? 'worktree' : 'local',
      ...(els.newModel.value.trim() ? { model: els.newModel.value.trim() } : {}),
      ...(els.newTitle.value.trim() ? { title: els.newTitle.value.trim() } : {}),
      ...(els.newThinking.value ? { thinking: els.newThinking.value } : {}),
      navigate: els.newNavigate.checked,
      wait: false,
      includeGitSnapshot: false,
    });
    els.newPrompt.value = '';
    els.newTitle.value = '';
    els.newModel.value = '';
    els.newTaskStatus.textContent = '';
    els.drawer.classList.add('hidden');
    if (res?.threadId) {
      state.selectedThreadId = res.threadId;
      state.lastRenderedDetailKey = '';
      state.lastRenderedDeskKey = '';
    }
    showBanner(`Dispatched to Codex Desktop (${res?.watchRef || 'watched'}).`, 'ok', 3000);
    await refreshSnapshot({ includeDetail: state.viewMode === 'direct', silent: true });
  } catch (err) {
    els.newTaskStatus.textContent = err.message || 'Dispatch failed';
  } finally {
    els.btnSubmitTask.disabled = false;
  }
}

// Event wiring
els.btnToggleSidebar.addEventListener('click', () => {
  state.sidebarCollapsed = !state.sidebarCollapsed;
  renderTopbar();
});
els.btnViewDesk.addEventListener('click', () => {
  state.viewMode = 'desk';
  state.lastRenderedDeskKey = '';
  renderAll({ forceScrollBottom: true });
  void refreshSnapshot({ includeDetail: false, silent: true });
});
els.btnViewDirect.addEventListener('click', () => {
  state.viewMode = 'direct';
  state.lastRenderedDetailKey = '';
  renderAll({ forceScrollBottom: true });
  if (state.selectedThreadId) void selectThread(state.selectedThreadId);
});
els.btnAddWatched.addEventListener('click', () => {
  state.viewMode = 'direct';
  state.filter = 'all';
  for (const b of document.querySelectorAll('.seg-btn')) {
    b.classList.toggle('is-active', b.dataset.filter === 'all');
  }
  renderAll({ forceScrollBottom: true });
  showBanner('Pick any Codex session and click "☆ Watch" to add it to Gemini Desk.', 'ok', 4000);
});
els.btnRefresh.addEventListener('click', () => refreshSnapshot({ includeDetail: state.viewMode === 'direct' }));
els.btnAuto.addEventListener('click', () => {
  state.autoRefresh = !state.autoRefresh;
  renderTopbar();
});
els.btnNewTask.addEventListener('click', () => {
  els.drawer.classList.toggle('hidden');
  if (!els.drawer.classList.contains('hidden')) els.newPrompt.focus();
});
els.btnCloseDrawer.addEventListener('click', () => els.drawer.classList.add('hidden'));
els.btnSubmitTask.addEventListener('click', () => submitNewTask());
els.searchInput.addEventListener('input', () => {
  state.search = els.searchInput.value;
  renderThreadList();
});

for (const btn of document.querySelectorAll('.seg-btn')) {
  btn.addEventListener('click', () => {
    for (const b of document.querySelectorAll('.seg-btn')) b.classList.remove('is-active');
    btn.classList.add('is-active');
    state.filter = btn.dataset.filter || 'all';
    renderThreadList();
  });
}

// In-panel keyboard shortcuts to quickly focus the prompt bar
function focusActivePrompt({ openSlash = false } = {}) {
  if (document.getElementById('img-lightbox')) return false;
  if (!els.drawer.classList.contains('hidden')) {
    els.newPrompt.focus();
    return true;
  }
  const input =
    state.viewMode === 'desk'
      ? document.getElementById('desk-route-input')
      : document.getElementById('followup-input');
  if (!input) return false;
  input.focus();
  if (openSlash && state.viewMode === 'desk') {
    if (!input.value.trim()) {
      input.value = '/';
      input.selectionStart = input.selectionEnd = 1;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    } else {
      input.selectionStart = input.selectionEnd = input.value.length;
      const routeBtn = input.closest('.composer-box')?.querySelector('.route-pill-btn');
      routeBtn?.click();
    }
  } else {
    input.selectionStart = input.selectionEnd = input.value.length;
  }
  return true;
}

document.addEventListener('keydown', (e) => {
  if (e.defaultPrevented || e.isComposing) return;
  if (document.getElementById('img-lightbox')) return;

  // Ctrl+K / Cmd+K focuses the prompt box from anywhere in the panel
  if ((e.ctrlKey || e.metaKey) && !e.altKey && !e.shiftKey && e.key.toLowerCase() === 'k') {
    if (focusActivePrompt({ openSlash: false })) {
      e.preventDefault();
    }
    return;
  }

  // Ignore bare key shortcuts when already typing inside any text field
  const ae = document.activeElement;
  const isTyping =
    ae &&
    (ae.tagName === 'TEXTAREA' ||
      ae.tagName === 'INPUT' ||
      ae.tagName === 'SELECT' ||
      ae.isContentEditable);
  if (isTyping || e.ctrlKey || e.metaKey || e.altKey) return;

  if (e.key === '/') {
    if (focusActivePrompt({ openSlash: true })) {
      e.preventDefault();
    }
  } else if (e.key === 'i' || e.key === 'I') {
    if (focusActivePrompt({ openSlash: false })) {
      e.preventDefault();
    }
  }
});

app.ontoolinput = ({ arguments: args } = {}) => {
  if (args?.threadId) state.selectedThreadId = args.threadId;
};

app.ontoolresult = (result) => {
  const payload = extractResultPayload(result);
  if (payload) {
    mergePayload(payload);
    renderAll({ forceScrollBottom: true });
    if (!Array.isArray(payload.geminiDesk)) {
      void refreshSnapshot({ includeDetail: state.viewMode === 'direct', silent: true });
    }
  }
};

app.onhostcontextchanged = (ctx) => applyThemeContext(ctx);

let pollTick = 0;
setInterval(() => {
  pollTick++;
  if (!state.autoRefresh || state.refreshInFlight) return;
  if (!els.drawer.classList.contains('hidden')) return;
  if (state.editingAliasFor || state.editingStageFor) return;
  const anyGeminiWorking = state.geminiDesk.some((d) => d.gemini?.isWorking);
  // Poll every 1.5s while any agy Gemini session is working; every 4.5s when idle
  if (!anyGeminiWorking && pollTick % 3 !== 0) return;
  const activeEl = document.activeElement;
  if (activeEl && (activeEl.tagName === 'TEXTAREA' || activeEl.tagName === 'INPUT') && !anyGeminiWorking) return;
  void refreshSnapshot({ includeDetail: state.viewMode === 'direct', silent: true });
}, 1500);

(async () => {
  try {
    await app.connect();
    applyThemeContext(app.getHostContext());
    const caps = app.getHostCapabilities() || {};
    state.canMessageHost = Boolean(caps.message);
    state.canOpenLinks = Boolean(caps.openLinks);
    renderAll({ forceScrollBottom: true });

    if (!state.geminiDesk.length && !state.threads.length) {
      void refreshSnapshot({ includeDetail: false, silent: false });
    }
  } catch (err) {
    showBanner(`MCP App handshake failed: ${err?.message || err}`, 'error', 0);
  }
})();
