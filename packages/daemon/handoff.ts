import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { HandoffBrief, NativeSessionInfo } from '../shared/types.ts';
import { listCodexConversations, readCodexConversation } from './codex-conversations.ts';
import { antigravityBrainDir, isCodexHost, nativeSessionsPath, readJson } from './paths.ts';
import { gitStatus } from './workspace.ts';

interface NativeEntry {
  conversationId: string;
  cwd?: string;
  workspacePaths?: string[];
  transcriptPath?: string;
  lastUserInput?: string;
  updatedAt: number;
  quotaExhausted?: boolean;
  lastError?: string;
}

const QUOTA_RE = /quota|resource.?exhausted|rate.?limit|usage limit|too many requests|\b429\b|exceeded/i;
const PROJECT_MARKERS = ['.git', 'package.json', 'pyproject.toml', 'Cargo.toml', 'go.mod'];

export function looksLikeQuotaError(s: string | undefined): boolean {
  return !!s && QUOTA_RE.test(s);
}

function stripWrappers(text: string): string {
  let t = text;
  const m = t.match(/<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/);
  if (m) t = m[1];
  t = t.replace(/<ADDITIONAL_METADATA>[\s\S]*?<\/ADDITIONAL_METADATA>/g, '');
  t = t.replace(/<USER_SETTINGS_CHANGE>[\s\S]*?<\/USER_SETTINGS_CHANGE>/g, '');
  t = t.replace(/<SYSTEM_MESSAGE>[\s\S]*?<\/SYSTEM_MESSAGE>/g, '');
  return t.trim();
}

function clip(s: string, n: number): string {
  s = s.replace(/\r/g, '').trim();
  return s.length > n ? s.slice(0, n) + ' …' : s;
}

function cleanUserTitle(raw: string): string {
  let t = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/`([^`]+)`/g, '$1')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\r/g, '');
  const line = t
    .split('\n')
    .map((l) => l.replace(/^[#>*\-\s]+/, '').replace(/\s+/g, ' ').trim())
    .find((l) => l.length > 0);
  return line ? clip(line, 80) : '';
}

function cleanGoalSummary(raw: string, fallbackTitle: string): string {
  const cleaned = raw
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/<[^>]+>/g, ' ')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .filter(Boolean)
    .join(' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!cleaned) return fallbackTitle || '(无明确目标描述)';
  return clip(cleaned, 240);
}

function parseJsonArg(v: unknown): unknown {
  if (typeof v !== 'string') return v;
  try {
    return JSON.parse(v);
  } catch {
    return v;
  }
}

function normalizeCandidatePath(p: string): string {
  let s = p.trim();
  // Clean malformed \\C:\... prefix sometimes seen in tool args
  if (/^\\\\[a-zA-Z]:[\\/]/.test(s)) s = s.slice(2);
  return s;
}

function isDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function inferCwdFromPaths(paths: string[]): string | undefined {
  const home = path.resolve(os.homedir()).toLowerCase();
  const brainRoot = path.resolve(antigravityBrainDir()).toLowerCase();
  let fallbackDir: string | undefined;

  for (let i = paths.length - 1; i >= 0; i--) {
    const raw = normalizeCandidatePath(paths[i]);
    if (!raw || !path.isAbsolute(raw)) continue;
    let startDir: string | undefined;
    try {
      const st = fs.statSync(raw);
      startDir = st.isDirectory() ? path.resolve(raw) : path.dirname(path.resolve(raw));
    } catch {
      const parent = path.dirname(path.resolve(raw));
      if (isDir(parent)) startDir = parent;
    }
    if (!startDir) continue;
    const lowStart = startDir.toLowerCase();
    if (lowStart.startsWith(brainRoot)) continue;

    if (!fallbackDir) fallbackDir = startDir;

    let cur = startDir;
    for (let depth = 0; depth < 6; depth++) {
      if (cur.toLowerCase() === home) break;
      for (const marker of PROJECT_MARKERS) {
        try {
          if (fs.existsSync(path.join(cur, marker))) return cur;
        } catch {
          /* ignore */
        }
      }
      const next = path.dirname(cur);
      if (next === cur) break;
      cur = next;
    }
  }
  return fallbackDir;
}

function readBrainDirTitle(convDir: string): string | undefined {
  for (const metaFile of ['metadata.json', 'conversation.json', 'session.json']) {
    const p = path.join(convDir, metaFile);
    try {
      if (!fs.existsSync(p)) continue;
      const j = JSON.parse(fs.readFileSync(p, 'utf8')) as Record<string, unknown>;
      const t = [j.title, j.name, j.summary].find((x) => typeof x === 'string' && x.trim());
      if (typeof t === 'string' && t.trim()) return clip(t.trim(), 80);
    } catch {
      /* ignore */
    }
  }
  for (const mdFile of ['task.md', 'implementation_plan.md', 'walkthrough.md']) {
    const p = path.join(convDir, mdFile);
    try {
      if (!fs.existsSync(p)) continue;
      const txt = fs.readFileSync(p, 'utf8');
      const m = txt.match(/^#{1,2}\s+(.+)$/m);
      if (m && m[1].trim()) return clip(m[1].trim(), 80);
    } catch {
      /* ignore */
    }
  }
  return undefined;
}

async function fetchNativeTitlesFromLS(): Promise<Map<string, { title?: string; cwd?: string }>> {
  const out = new Map<string, { title?: string; cwd?: string }>();
  const addr = process.env.ANTIGRAVITY_LS_ADDRESS?.trim();
  const csrf = process.env.ANTIGRAVITY_CSRF_TOKEN?.trim();
  if (!addr || !csrf) return out;

  const base = /^https?:\/\//i.test(addr) ? addr.replace(/\/$/, '') : `http://${addr}`;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 1000);
  try {
    const res = await fetch(`${base}/exa.language_server_pb.ConversationService/ListConversations`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'x-codeium-csrf-token': csrf,
      },
      body: JSON.stringify({}),
      signal: ctl.signal,
    });
    if (!res.ok) return out;
    const data = (await res.json()) as any;
    const list = Array.isArray(data?.conversations)
      ? data.conversations
      : Array.isArray(data?.items)
        ? data.items
        : [];
    for (const c of list) {
      if (!c || typeof c !== 'object') continue;
      const id = String(c.id ?? c.conversationId ?? c.cascadeId ?? '').trim();
      const title = String(c.title ?? c.name ?? c.summary ?? '').trim();
      const cwd = String(c.cwd ?? c.workspacePath ?? c.workspaces?.[0] ?? '').trim();
      if (id && (title || cwd)) {
        out.set(id, { title: title || undefined, cwd: cwd || undefined });
      }
    }
  } catch {
    /* silent fallback */
  } finally {
    clearTimeout(timer);
  }
  return out;
}

export interface ParsedTranscript {
  users: { idx: number; text: string }[];
  assistants: { idx: number; text: string }[];
  touched: string[];
  allPaths: string[];
  turns: number;
  errors: string[];
  tools: Record<string, number>;
}

export interface HandoffSource {
  info?: NativeSessionInfo;
  parsed: ParsedTranscript;
  originalGoal?: string;
  fallbackCwd?: string;
  fallbackError?: string;
}

export function parseTranscript(file: string): ParsedTranscript {
  const out: ParsedTranscript = { users: [], assistants: [], touched: [], allPaths: [], turns: 0, errors: [], tools: {} };
  let raw = '';
  try {
    raw = fs.readFileSync(file, 'utf8');
  } catch {
    return out;
  }
  const touched = new Map<string, number>();
  const allPaths: string[] = [];

  for (const line of raw.split(/\r?\n/)) {
    if (!line.trim()) continue;
    let j: any;
    try {
      j = JSON.parse(line);
    } catch {
      continue;
    }
    const idx = Number(j.step_index ?? 0);
    if (j.type === 'USER_INPUT' && typeof j.content === 'string') {
      const t = stripWrappers(j.content);
      if (t) out.users.push({ idx, text: t });
      out.turns++;
    } else if (j.type === 'PLANNER_RESPONSE') {
      const text = [j.content, j.response, j.text].find((x) => typeof x === 'string' && x.trim());
      if (text) out.assistants.push({ idx, text: String(text).trim() });
      for (const tc of j.tool_calls ?? []) {
        const name = String(tc?.name ?? '');
        if (name) out.tools[name] = (out.tools[name] ?? 0) + 1;
        const a = tc?.args ?? {};
        const p = parseJsonArg(
          a.Path ?? a.TargetFile ?? a.path ?? a.AbsolutePath ?? a.DirectoryPath ?? a.SearchPath ?? a.SearchDirectory ?? a.Cwd,
        );
        if (typeof p === 'string' && p.trim()) {
          allPaths.push(p.trim());
          if (/^(write_file|edit_file|replace_file_content|multi_replace_file_content)$/i.test(name)) {
            touched.set(p.trim(), idx);
          }
        }
      }
    }
    const err = [j.error, j.error_message].find((x) => typeof x === 'string' && x);
    if (err) out.errors.push(String(err));
  }
  out.touched = [...touched.keys()].slice(-30);
  out.allPaths = allPaths.slice(-60);
  return out;
}

function readNativeEntries(): Record<string, NativeEntry> {
  return readJson<Record<string, NativeEntry>>(nativeSessionsPath(), {});
}

export function listNativeSessions(limit = 40): Promise<NativeSessionInfo[]> {
  return isCodexHost() ? listCodexConversations(limit) : listAntigravityConversations(limit);
}

async function listAntigravityConversations(limit: number): Promise<NativeSessionInfo[]> {
  const brain = antigravityBrainDir();
  const entries = readNativeEntries();
  const lsMeta = await fetchNativeTitlesFromLS();

  const res: (NativeSessionInfo & { transcriptPath: string })[] = [];
  let dirs: string[] = [];
  try {
    dirs = fs.readdirSync(brain);
  } catch {
    return [];
  }
  for (const id of dirs) {
    const tp = path.join(brain, id, '.system_generated', 'logs', 'transcript.jsonl');
    let st: fs.Stats;
    try {
      st = fs.statSync(tp);
    } catch {
      continue;
    }
    res.push({ conversationId: id, title: '', transcriptPath: tp, updatedAt: st.mtimeMs, turns: 0 });
  }
  res.sort((a, b) => b.updatedAt - a.updatedAt);
  const top = res.slice(0, limit);

  for (const r of top) {
    const e = entries[r.conversationId];
    const ls = lsMeta.get(r.conversationId);
    const parsed = parseTranscript(r.transcriptPath);
    const convDir = path.join(brain, r.conversationId);

    const lsTitle = ls?.title ? clip(ls.title, 80) : undefined;
    const brainTitle = lsTitle ? undefined : readBrainDirTitle(convDir);
    const firstRaw = parsed.users[0]?.text ?? e?.lastUserInput ?? '';
    const userTitle = cleanUserTitle(firstRaw);

    if (lsTitle) {
      r.title = lsTitle;
      r.hasNativeTitle = true;
    } else if (brainTitle) {
      r.title = brainTitle;
      r.hasNativeTitle = true;
    } else if (userTitle) {
      r.title = userTitle;
      r.hasNativeTitle = false;
    } else {
      r.title = '(空对话)';
      r.hasNativeTitle = false;
    }

    r.turns = parsed.turns;
    const rawCwd = ls?.cwd || e?.cwd || e?.workspacePaths?.[0] || inferCwdFromPaths([...parsed.touched, ...parsed.allPaths]);
    if (rawCwd) {
      const cleanedCwd = normalizeCandidatePath(rawCwd);
      r.cwd = cleanedCwd;
      r.projectName = path.basename(cleanedCwd) || cleanedCwd;
    }
    r.quotaExhausted = e?.quotaExhausted || parsed.errors.some(looksLikeQuotaError);
    r.lastError = e?.lastError ?? parsed.errors.at(-1);
  }
  return top;
}

async function readAntigravityConversation(conversationId: string): Promise<HandoffSource> {
  const infos = await listAntigravityConversations(200);
  const info = infos.find((i) => i.conversationId === conversationId);
  const tp = info?.transcriptPath ?? path.join(antigravityBrainDir(), conversationId, '.system_generated', 'logs', 'transcript.jsonl');
  const parsed = parseTranscript(tp);
  const entry = readNativeEntries()[conversationId];
  return {
    info,
    parsed,
    originalGoal: parsed.users[0]?.text ?? entry?.lastUserInput,
    fallbackCwd: entry?.cwd,
    fallbackError: entry?.lastError,
  };
}

export async function buildBrief(conversationId: string, cwdOverride?: string, recent = 8): Promise<HandoffBrief> {
  const codex = isCodexHost();
  const { info, parsed, originalGoal, fallbackCwd, fallbackError } = codex
    ? await readCodexConversation(conversationId, recent)
    : await readAntigravityConversation(conversationId);
  const inferredCwd = inferCwdFromPaths([...parsed.touched, ...parsed.allPaths]);
  const cwd = normalizeCandidatePath(cwdOverride || info?.cwd || fallbackCwd || inferredCwd || process.cwd());
  const projectName = path.basename(cwd) || cwd;
  const git = await gitStatus(cwd).catch(() => ({ isRepo: false, changes: [], raw: '' }));

  // Interleave the most recent user/assistant messages in step order.
  const msgs = [
    ...parsed.users.map((u) => ({ ...u, role: '用户' })),
    ...parsed.assistants.map((a) => ({ ...a, role: '助手' })),
  ]
    .sort((a, b) => a.idx - b.idx)
    .slice(-recent * 2);

  const goal = originalGoal ?? '(无原始需求记录)';
  const title = info?.title && info.title !== '(空对话)' ? info.title : cleanUserTitle(goal) || '(空对话)';
  const goalSummary = cleanGoalSummary(goal, title);

  const lines: string[] = [];
  lines.push(`# ${codex ? 'Codex' : 'Antigravity'} 对话交接上下文`);
  lines.push('');
  lines.push(`**项目目录：** \`${cwd}\`（${projectName}）`);
  lines.push('');
  lines.push('## 原始目标');
  lines.push(clip(goal, 2000));
  lines.push('');
  lines.push('## 最近关键对话');
  if (msgs.length) {
    for (const m of msgs) {
      lines.push(`**${m.role}：** ${clip(m.text, 1500)}`, '');
    }
  } else {
    lines.push('（无历史对话消息）', '');
  }
  if (parsed.touched.length) {
    lines.push('## 已涉及文件');
    for (const f of parsed.touched) lines.push(`- ${f}`);
    lines.push('');
  }
  if (git.isRepo) {
    lines.push('## Git 工作区状态');
    lines.push('```');
    lines.push(git.raw || '(工作区干净)');
    lines.push('```');
    lines.push('');
  }
  const lastErr = parsed.errors.at(-1) ?? fallbackError;
  if (lastErr) {
    lines.push('## 最近错误');
    lines.push(clip(lastErr, 400));
    lines.push('');
  }

  const contextText = lines.join('\n').trim();

  return {
    conversationId,
    cwd,
    title,
    projectName,
    goalSummary,
    contextText,
    brief: contextText,
    touchedFiles: parsed.touched,
    gitStatus: git.raw,
    turnsIncluded: msgs.length,
  };
}
