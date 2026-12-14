import { once } from 'node:events';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { APP_VERSION, type NativeSessionInfo } from '../shared/types.ts';
import type { HandoffSource, ParsedTranscript } from './handoff.ts';
import { probeCwd } from './paths.ts';
import { killProcessTree, launchFor, spawnHidden } from './win-proc.ts';

type ReadMethod = 'initialize' | 'thread/list' | 'thread/read' | 'thread/turns/list';
type Request = <T>(method: ReadMethod, params: Record<string, unknown>) => Promise<T>;

interface CodexThread {
  id: string;
  name?: string | null;
  preview: string;
  cwd: string;
  updatedAt: number;
}

interface CodexItem {
  type: string;
  text?: string;
  content?: { type: string; text?: string }[];
  status?: string;
  changes?: { path: string }[];
}

interface CodexTurn {
  items: CodexItem[];
  error?: { message?: string } | null;
}

async function withAppServer<T>(read: (request: Request) => Promise<T>): Promise<T> {
  const executable = process.env.AHA_CODEX_EXECUTABLE?.trim() || 'codex';
  const spec = launchFor(executable, ['app-server']);
  if (!spec) throw new Error('找不到 Codex CLI，请检查 PATH 或 AHA_CODEX_EXECUTABLE。');
  const child = spawnHidden(spec, probeCwd(), {}, true);
  const stdin = child.stdin!;
  const lines = createInterface({ input: child.stdout! });
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (error: Error) => void }>();
  let nextId = 0;
  let failure: Error | undefined;
  function fail(error: Error): void {
    failure ??= error;
    for (const waiter of pending.values()) waiter.reject(failure);
    pending.clear();
  }
  child.on('error', (error) => fail(error));
  stdin.on('error', (error) => fail(error));
  child.on('close', (code) => fail(new Error(`Codex App Server 已退出（${code ?? 'signal'}）。`)));
  child.stderr?.resume();
  lines.on('line', (line) => {
    try {
      const message = JSON.parse(line);
      const waiter = pending.get(message?.id);
      if (!waiter) return;
      pending.delete(message.id);
      if (message.error) waiter.reject(new Error(message.error.message || 'Codex App Server 请求失败。'));
      else waiter.resolve(message.result);
    } catch {
      // Unsolicited output has no matching request.
    }
  });
  const timer = setTimeout(() => fail(new Error('读取 Codex 会话超时。')), 10_000);
  const send = (message: Record<string, unknown>) => stdin.write(JSON.stringify(message) + '\n');
  const request: Request = <R>(method: ReadMethod, params: Record<string, unknown>) => new Promise<R>((resolve, reject) => {
    if (failure) return reject(failure);
    const id = ++nextId;
    pending.set(id, { resolve: (value) => resolve(value as R), reject });
    send({ id, method, params });
  });

  try {
    await request('initialize', { clientInfo: { name: 'ahc', title: 'Agent Handoff in Codex', version: APP_VERSION } });
    send({ method: 'initialized', params: {} });
    return await read(request);
  } finally {
    clearTimeout(timer);
    lines.close();
    stdin.end();
    if (child.pid !== undefined && child.exitCode === null && child.signalCode === null) {
      await once(child, 'exit', { signal: AbortSignal.timeout(250) }).catch(() => killProcessTree(child));
    }
  }
}

function nativeInfo(thread: CodexThread): NativeSessionInfo {
  const name = thread.name?.trim();
  const preview = thread.preview.trim().split(/\r?\n/)[0];
  return {
    conversationId: thread.id,
    title: (name || preview || '(空对话)').slice(0, 80),
    hasNativeTitle: Boolean(name),
    cwd: thread.cwd,
    projectName: path.basename(thread.cwd),
    updatedAt: thread.updatedAt * 1000,
  };
}

export function listCodexConversations(limit: number): Promise<NativeSessionInfo[]> {
  return withAppServer(async (request) => {
    const { data } = await request<{ data: CodexThread[] }>('thread/list', {
      limit, sortKey: 'updated_at', modelProviders: [], sourceKinds: ['cli', 'vscode', 'appServer'], useStateDbOnly: true,
    });
    return data.map(nativeInfo);
  });
}

function userText(item: CodexItem): string {
  return (item.content ?? []).filter(({ type }) => type === 'text').map(({ text }) => text).join('\n').trim();
}

function parseTurns(turns: CodexTurn[]): ParsedTranscript {
  const parsed: ParsedTranscript = { users: [], assistants: [], touched: [], allPaths: [], turns: turns.length, errors: [], tools: {} };
  const files = new Set<string>();
  let idx = 0;
  // thread/turns/list returns the newest turn first. Items within each turn are chronological.
  for (const turn of [...turns].reverse()) {
    for (const item of turn.items) {
      idx++;
      if (item.type === 'userMessage') {
        const text = userText(item);
        if (text) parsed.users.push({ idx, text });
      } else if (item.type === 'agentMessage' && item.text?.trim()) {
        parsed.assistants.push({ idx, text: item.text.trim() });
      } else if (item.type === 'fileChange' && item.status === 'completed') {
        for (const { path: file } of item.changes ?? []) {
          if (file) files.add(file);
        }
      }
    }
    if (turn.error?.message) parsed.errors.push(turn.error.message);
  }
  parsed.touched = [...files].slice(-30);
  return parsed;
}

export function readCodexConversation(threadId: string, recent: number): Promise<HandoffSource> {
  return withAppServer(async (request) => {
    const [{ thread }, newest, oldest] = await Promise.all([
      request<{ thread: CodexThread }>('thread/read', { threadId }),
      request<{ data: CodexTurn[] }>('thread/turns/list', {
        threadId, limit: Math.floor(recent), sortDirection: 'desc', itemsView: 'full',
      }),
      request<{ data: CodexTurn[] }>('thread/turns/list', {
        threadId, limit: 1, sortDirection: 'asc', itemsView: 'full',
      }),
    ]);
    const parsed = parseTurns(newest.data);
    const originalGoal = oldest.data[0]?.items.filter(({ type }) => type === 'userMessage').map(userText).find(Boolean)
      || thread.preview.trim() || parsed.users[0]?.text;
    return { info: nativeInfo(thread), parsed, originalGoal };
  });
}
