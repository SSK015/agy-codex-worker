import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function listFilesToAudit() {
  try {
    const out = execFileSync('git', ['ls-files', '-z'], { cwd: root }).toString('utf8');
    const tracked = out.split('\0').filter(Boolean);
    if (tracked.length > 0) return tracked;
  } catch {
    // Fall back to walking the working tree when run outside a git checkout.
  }
  const files = [];
  const skipDirs = new Set(['.git', 'node_modules', 'dist', 'coverage', 'plugin_data']);
  const walk = (dir) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (skipDirs.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(full);
      else files.push(path.relative(root, full).replaceAll('\\', '/'));
    }
  };
  walk(root);
  return files;
}

const files = listFilesToAudit();
const errors = [];

const forbiddenExtensions = new Set(['.exe', '.dll', '.pem', '.key', '.pfx', '.log', '.sqlite', '.db']);
const forbiddenFilenames = new Set(['watchlist.json', 'desk-settings.json', '.env']);

// Generic structural PII / secret patterns (never embed literal personal values here!)
const forbiddenPatterns = [
  { name: 'Windows user profile path', re: /[A-Za-z]:[\\/]Users[\\/][A-Za-z0-9._-]+[\\/]/i },
  { name: 'POSIX home user path', re: /\/(?:Users|home)\/[A-Za-z0-9._-]+\// },
  { name: 'Local Windows work path', re: /\b[D-Z]:\\(?:agy|Documents|Temp)\\/i },
  { name: 'Private key block', re: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/ },
  { name: 'GitHub token', re: /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/ },
  { name: 'API secret key', re: /\bsk-[A-Za-z0-9_-]{24,}\b/ },
  { name: 'Phone number', re: /(?<![0-9a-f-])1[3-9]\d{9}(?![0-9a-f-])/ },
  { name: 'Local proxy address', re: /127\.0\.0\.1:(?:7890|7897|10808|10809)/ },
  {
    name: 'Personal email address',
    re: /\b[A-Za-z0-9._%+-]+@(?!users\.noreply\.github\.com|example\.com)[A-Za-z0-9.-]+\.[A-Za-z]{2,}\b/i,
  },
  {
    name: 'Real Codex UUIDv7 thread ID',
    re: /\b019[a-f0-9]{5}-[a-f0-9]{4}-7[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}\b/i,
  },
];

// Dynamically check against current OS username without storing it in source
let osUsername = '';
try {
  osUsername = os.userInfo().username || '';
} catch {}
const genericUsernames = new Set(['root', 'admin', 'administrator', 'runner', 'user', 'vscode', 'codespace']);
const usernameRe =
  osUsername && osUsername.length >= 4 && !genericUsernames.has(osUsername.toLowerCase())
    ? new RegExp(`\\b${osUsername.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\b`, 'i')
    : null;

// 1. Check Git identity for accidental phone/personal email in commits
try {
  const gitEmail = execFileSync('git', ['config', '--get', 'user.email'], { cwd: root })
    .toString('utf8')
    .trim();
  const localPart = gitEmail.split('@')[0] || '';
  if (/^\d{7,}$/.test(localPart)) {
    errors.push('git user.email looks like a phone number; configure a noreply address in repo-local git config');
  }
  if (usernameRe && usernameRe.test(gitEmail)) {
    errors.push('git user.email contains the local OS username; use a GitHub noreply email');
  }
} catch {
  // OK when not inside a git repo or no git identity configured yet
}

// 2. Validate plugin.json and portable mcp_config.json
try {
  const pluginJson = JSON.parse(fs.readFileSync(path.join(root, 'plugin.json'), 'utf8'));
  for (const key of ['name', 'version', 'description']) {
    if (!pluginJson[key]) errors.push(`plugin.json missing required field: ${key}`);
  }
  if (pluginJson.logo && !fs.existsSync(path.join(root, pluginJson.logo))) {
    errors.push(`plugin.json logo does not exist: ${pluginJson.logo}`);
  }
} catch (err) {
  errors.push(`plugin.json parse error: ${err.message}`);
}

try {
  const mcpConfig = JSON.parse(fs.readFileSync(path.join(root, 'mcp_config.json'), 'utf8'));
  const serialized = JSON.stringify(mcpConfig);
  if (!serialized.includes('${PLUGIN_ROOT}')) {
    errors.push('mcp_config.json must use ${PLUGIN_ROOT} instead of hardcoded absolute paths');
  }
} catch (err) {
  errors.push(`mcp_config.json parse error: ${err.message}`);
}

if (!fs.existsSync(path.join(root, 'server', 'ui', 'dashboard.html'))) {
  errors.push('Missing prebuilt server/ui/dashboard.html (run npm run build:ui)');
}

// 3. Scan every file
for (const relative of files) {
  const fullPath = path.join(root, relative);
  if (!fs.existsSync(fullPath)) continue;
  const stats = fs.statSync(fullPath);
  const ext = path.extname(relative).toLowerCase();
  const base = path.basename(relative).toLowerCase();

  if (forbiddenExtensions.has(ext)) {
    errors.push(`${relative}: forbidden file extension (${ext})`);
  }
  if (forbiddenFilenames.has(base) || relative.startsWith('desk-sessions/') || relative.startsWith('attachments/')) {
    errors.push(`${relative}: runtime user data must not be tracked`);
  }
  if (stats.size > 2 * 1024 * 1024) {
    errors.push(`${relative}: larger than 2 MiB (${stats.size} bytes)`);
    continue;
  }

  // Skip scanning binary image assets and the audit script itself for text patterns
  if (relative === 'scripts/release-check.mjs' || ext === '.png' || ext === '.jpg' || ext === '.jpeg' || ext === '.webp') {
    continue;
  }

  const text = fs.readFileSync(fullPath, 'utf8');

  // Verify lockfile only points to official public npm registry
  if (base === 'package-lock.json') {
    const resolvedMatches = [...text.matchAll(/"resolved"\s*:\s*"([^"]+)"/g)];
    for (const m of resolvedMatches) {
      if (!m[1].startsWith('https://registry.npmjs.org/')) {
        errors.push(`${relative}: non-public registry URL in lockfile (${m[1]})`);
      }
    }
  }

  for (const { name, re } of forbiddenPatterns) {
    // Allow synthetic fixture UUIDs only inside test/
    if (name === 'Real Codex UUIDv7 thread ID' && relative.startsWith('test/')) continue;
    // Allow third-party author emails inside package-lock.json or bundled vendor libraries
    if (name === 'Personal email address' && (base === 'package-lock.json' || relative === 'server/ui/dashboard.html')) {
      continue;
    }
    const match = text.match(re);
    if (match) {
      errors.push(`${relative}: matches forbidden pattern [${name}] -> ${match[0].slice(0, 60)}`);
    }
  }

  if (usernameRe && usernameRe.test(text)) {
    errors.push(`${relative}: contains local OS username`);
  }
}

if (errors.length > 0) {
  console.error('Release check failed:\n' + errors.map((e) => `  - ${e}`).join('\n'));
  process.exit(1);
}

console.log(JSON.stringify({ ok: true, auditedFiles: files.length }));
