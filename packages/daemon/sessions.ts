import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  AgentDescriptor,
  Bootstrap,
  ImageAttachment,
  ModelPrefs,
  PermissionMode,
  ProcessSettings,
  PushMessage,
  QueuedPrompt,
  SessionRecord,
  SessionStatus,
  StoredEvent,
  StreamEvent,
  UpdateStatus,
} from '../shared/types.ts';
import { MAX_IMAGES_PER_PROMPT } from '../shared/types.ts';
import { AttachmentStore } from './attachments.ts';
import type { Store } from './db.ts';
import type { Discovery } from './discovery.ts';
import { listNativeSessions } from './handoff.ts';
import { isCodexHost } from './paths.ts';
import { parseRawModelAndEffort } from './models.ts';
import type { Runner } from './runners/base.ts';

export interface AgentsUpdatedMessage {
  cursor: number;
  type: 'agents_updated';
  agents: AgentDescriptor[];
}

export interface UpdateStatusMessage {
  cursor: number;
  type: 'update_status';
  update: UpdateStatus;
}

export type BusMessage = PushMessage | AgentsUpdatedMessage | UpdateStatusMessage;

export interface CreateSessionInput {
  cwd: string;
  agentId: string;
  modelId?: string;
  effort?: string;
  permissionMode?: PermissionMode;
  title?: string;
  initialPrompt?: string;
  attachmentIds?: string[];
  sourceNativeConversationId?: string;
}

export interface ChangeModelInput {
  modelId?: string;
  effort?: string;
  cancelPending?: boolean;
}

export interface ChangeModelResult {
  status: 'applied' | 'queued' | 'cleared';
  session: SessionRecord;
}

export type PromptMode = 'auto' | 'queue' | 'interrupt';

export interface SendPromptResult {
  status: 'sent' | 'queued' | 'interrupted';
  session: SessionRecord;
  queuedPrompt?: QueuedPrompt;
}

const VALID_PERMISSIONS = new Set<PermissionMode>(['ask', 'auto-edit', 'yolo']);
const MAX_RING_SIZE = 500;
const MAX_WORKSPACES = 20;
const MAX_RECENTS_PER_AGENT = 12;
const MAX_QUEUED_PROMPTS = 20;
const DEFAULT_IDLE_TIMEOUT_MINUTES = 15;
const IDLE_SWEEP_INTERVAL_MS = 30_000;
const PROCESS_SETTINGS_KV_KEY = 'process_settings';
const MAX_CARRYOVER_TURNS = 6;
const MAX_CARRYOVER_CHARS = 4500;

function isExistingDir(p: string): boolean {
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function normPathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function defaultTitle(agentName: string, cwd: string, initialPrompt?: string): string {
  const firstLine = (initialPrompt ?? '')
    .replace(/\r/g, '')
    .split('\n')
    .map((l) => l.trim())
    .find(Boolean);
  if (firstLine) return firstLine.length > 64 ? firstLine.slice(0, 64) + ' …' : firstLine;
  return `${agentName} · ${path.basename(cwd) || cwd}`;
}

export class HttpError extends Error {
  constructor(
    public readonly statusCode: number,
    message: string,
  ) {
    super(message);
  }
}

export class SessionManager {
  readonly attachments = new AttachmentStore();
  private cursor = 0;
  private ring: BusMessage[] = [];
  private wsSubscribers = new Set<(msg: BusMessage) => void>();
  private pollWaiters = new Set<() => void>();

  private runners = new Map<string, Runner>();
  private startPromises = new Map<string, Promise<Runner>>();
  private runningTurns = new Set<string>();
  private manualCancelSessions = new Set<string>();
  private cancelVersions = new Map<string, number>();
  private interruptCancelSessions = new Set<string>();
  private lastActivityAt = new Map<string, number>();
  private pendingCarryoverSummary = new Map<string, string>();
  private idleTimer?: NodeJS.Timeout;
  private lastAttachmentSweepAt = 0;
  private disposed = false;

  constructor(
    private readonly store: Store,
    private readonly discovery: Discovery,
  ) {
    // Normalize any sessions left mid-flight from a previous daemon run.
    for (const s of this.store.listSessions()) {
      if (s.status === 'starting' || s.status === 'running' || s.status === 'waiting_approval' || s.runnerAlive) {
        const { runnerAlive: _ignored, ...rest } = s;
        this.store.upsertSession({
          ...rest,
          status: s.status === 'ready' || s.status === 'error' || s.status === 'stopped' ? s.status : 'stopped',
          updatedAt: Date.now(),
        });
      }
    }
    this.startIdleSweepTimer();
  }

  private startIdleSweepTimer(): void {
    if (this.idleTimer) return;
    this.idleTimer = setInterval(() => {
      try {
        const mins = this.getProcessSettings().idleTimeoutMinutes;
        if (mins > 0) {
          this.releaseIdleSessions({ minIdleMs: mins * 60_000, reason: 'idle' });
        }
        if (Date.now() - this.lastAttachmentSweepAt > 60 * 60_000) {
          this.pruneAttachments();
          this.lastAttachmentSweepAt = Date.now();
        }
      } catch {
        /* ignore sweep error */
      }
    }, IDLE_SWEEP_INTERVAL_MS);
    this.idleTimer.unref();
  }

  get currentCursor(): number {
    return this.cursor;
  }

  // ---- live event bus ----

  subscribe(fn: (msg: BusMessage) => void): () => void {
    this.wsSubscribers.add(fn);
    return () => {
      this.wsSubscribers.delete(fn);
    };
  }

  private publish(msg: BusMessage): void {
    this.ring.push(msg);
    if (this.ring.length > MAX_RING_SIZE) {
      this.ring.splice(0, this.ring.length - MAX_RING_SIZE);
    }
    for (const fn of this.wsSubscribers) {
      try {
        fn(msg);
      } catch {
        /* ignore subscriber errors */
      }
    }
    this.wakePollers();
  }

  private wakePollers(): void {
    if (!this.pollWaiters.size) return;
    const waiters = [...this.pollWaiters];
    this.pollWaiters.clear();
    for (const w of waiters) {
      try {
        w();
      } catch {
        /* ignore */
      }
    }
  }

  pollEvents(after: number, timeoutMs = 15_000): Promise<{ cursor: number; items: BusMessage[] }> {
    const safeAfter = Number.isFinite(after) && after >= 0 ? Math.floor(after) : 0;
    const safeTimeout = Math.max(0, Math.min(30_000, Number.isFinite(timeoutMs) ? Math.floor(timeoutMs) : 15_000));
    const immediate = this.ring.filter((m) => m.cursor > safeAfter);
    if (immediate.length > 0 || safeTimeout <= 0) {
      return Promise.resolve({ cursor: this.cursor, items: immediate });
    }
    return new Promise((resolve) => {
      let settled = false;
      const done = () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.pollWaiters.delete(done);
        resolve({ cursor: this.cursor, items: this.ring.filter((m) => m.cursor > safeAfter) });
      };
      const timer = setTimeout(done, safeTimeout);
      this.pollWaiters.add(done);
    });
  }

  broadcastAgentsUpdated(agents: AgentDescriptor[]): void {
    this.cursor += 1;
    this.publish({ cursor: this.cursor, type: 'agents_updated', agents });
  }

  broadcastUpdateStatus(update: UpdateStatus): void {
    this.cursor += 1;
    this.publish({ cursor: this.cursor, type: 'update_status', update });
  }

  private decorateSession(s: SessionRecord): SessionRecord {
    return {
      ...s,
      runnerAlive: Boolean(this.runners.get(s.id)?.alive),
    };
  }

  private emitEvent(sessionId: string, event: StreamEvent): void {
    if (this.disposed) return;
    this.lastActivityAt.set(sessionId, Date.now());
    const { seq, offset } = this.store.appendEvent(sessionId, event);
    const ts = Date.now();
    this.cursor += 1;
    this.publish({ cursor: this.cursor, sessionId, seq, ts, event, ...(offset !== undefined ? { offset } : {}) });
  }

  private updateSession(sessionId: string, patch: Partial<SessionRecord>): SessionRecord | undefined {
    if (this.disposed) return undefined;
    const cur = this.store.getSession(sessionId);
    if (!cur) return undefined;
    const { runnerAlive: _ignoredCur, ...cleanCur } = cur;
    const { runnerAlive: _ignoredPatch, ...cleanPatch } = patch;
    const persisted: SessionRecord = { ...cleanCur, ...cleanPatch, updatedAt: Date.now() };
    this.store.upsertSession(persisted);
    const decorated = this.decorateSession(persisted);
    this.cursor += 1;
    this.publish({ cursor: this.cursor, sessionId, patch: decorated });
    return decorated;
  }

  // ---- workspaces ----

  getWorkspaces(): string[] {
    const saved = this.store.getKv<string[]>('workspaces', []);
    return Array.isArray(saved) ? saved.filter((w) => typeof w === 'string' && w.trim()) : [];
  }

  trackWorkspace(cwd: string): void {
    const resolved = path.resolve(cwd);
    const key = normPathKey(resolved);
    const prev = this.getWorkspaces().filter((w) => normPathKey(w) !== key);
    this.store.setKv('workspaces', [resolved, ...prev].slice(0, MAX_WORKSPACES));
  }

  defaultCwd(): string {
    for (const w of this.getWorkspaces()) {
      if (isExistingDir(w)) return w;
    }
    const cwd = process.cwd();
    if (isExistingDir(cwd)) return cwd;
    return os.homedir();
  }

  // ---- model preferences (favorites & recents) ----

  getModelPrefs(): ModelPrefs {
    const raw = this.store.getKv<Partial<ModelPrefs>>('model_prefs', {});
    const favorites: Record<string, string[]> = {};
    const recents: Record<string, string[]> = {};
    if (raw?.favorites && typeof raw.favorites === 'object') {
      for (const [k, v] of Object.entries(raw.favorites)) {
        if (Array.isArray(v)) favorites[k] = v.filter((x): x is string => typeof x === 'string' && !!x.trim());
      }
    }
    if (raw?.recents && typeof raw.recents === 'object') {
      for (const [k, v] of Object.entries(raw.recents)) {
        if (Array.isArray(v)) recents[k] = v.filter((x): x is string => typeof x === 'string' && !!x.trim());
      }
    }
    return { favorites, recents };
  }

  setFavoriteModel(agentId: string, modelId: string, favorite: boolean): ModelPrefs {
    const aId = agentId.trim();
    const mId = parseRawModelAndEffort(modelId).baseId || modelId.trim();
    if (!aId || !mId || mId === 'default') throw new HttpError(400, 'agentId and valid modelId are required');
    const prefs = this.getModelPrefs();
    const list = (prefs.favorites[aId] ?? []).filter((x) => x !== mId);
    if (favorite) list.unshift(mId);
    prefs.favorites[aId] = list;
    this.store.setKv('model_prefs', prefs);
    return prefs;
  }

  recordRecentModel(agentId: string, modelId: string): ModelPrefs {
    const aId = agentId.trim();
    const mId = parseRawModelAndEffort(modelId).baseId || modelId.trim();
    const prefs = this.getModelPrefs();
    if (!aId || !mId || mId === 'default') return prefs;
    const list = (prefs.recents[aId] ?? []).filter((x) => x !== mId);
    list.unshift(mId);
    prefs.recents[aId] = list.slice(0, MAX_RECENTS_PER_AGENT);
    this.store.setKv('model_prefs', prefs);
    return prefs;
  }

  // ---- drafts ----

  getDrafts(): Record<string, string> {
    const raw = this.store.getKv<Record<string, unknown>>('drafts', {});
    const out: Record<string, string> = {};
    if (raw && typeof raw === 'object' && !Array.isArray(raw)) {
      for (const [k, v] of Object.entries(raw)) {
        if (typeof k === 'string' && k && typeof v === 'string' && v.length > 0) {
          out[k] = v;
        }
      }
    }
    return out;
  }

  setDraft(key: string, text: string): void {
    const cleanKey = key.trim();
    if (!cleanKey) throw new HttpError(400, 'Draft key is required');
    const drafts = this.getDrafts();
    if (!text) {
      delete drafts[cleanKey];
    } else {
      drafts[cleanKey] = text.slice(0, 200_000);
    }
    this.store.setKv('drafts', drafts);
  }

  // ---- process lifecycle settings & read APIs ----

  getProcessSettings(): ProcessSettings {
    const raw = this.store.getKv<Partial<ProcessSettings>>(PROCESS_SETTINGS_KV_KEY, {});
    const rawMins =
      typeof raw?.idleTimeoutMinutes === 'number' && Number.isFinite(raw.idleTimeoutMinutes)
        ? Math.round(raw.idleTimeoutMinutes)
        : DEFAULT_IDLE_TIMEOUT_MINUTES;
    const idleTimeoutMinutes = Math.max(0, Math.min(1440, rawMins));
    const injectSummaryOnWake =
      typeof raw?.injectSummaryOnWake === 'boolean' ? raw.injectSummaryOnWake : true;
    return { idleTimeoutMinutes, injectSummaryOnWake };
  }

  setProcessSettings(patch: Partial<ProcessSettings>): ProcessSettings {
    const cur = this.getProcessSettings();
    const nextMins =
      typeof patch.idleTimeoutMinutes === 'number' && Number.isFinite(patch.idleTimeoutMinutes)
        ? Math.max(0, Math.min(1440, Math.round(patch.idleTimeoutMinutes)))
        : cur.idleTimeoutMinutes;
    const nextInject =
      typeof patch.injectSummaryOnWake === 'boolean'
        ? patch.injectSummaryOnWake
        : cur.injectSummaryOnWake;
    const next: ProcessSettings = {
      idleTimeoutMinutes: nextMins,
      injectSummaryOnWake: nextInject,
    };
    this.store.setKv(PROCESS_SETTINGS_KV_KEY, next);
    return next;
  }

  getActiveRunnerCount(): number {
    let n = 0;
    for (const r of this.runners.values()) {
      if (r.alive) n += 1;
    }
    return n;
  }

  listSessions(): SessionRecord[] {
    return this.store.listSessions().map((s) => this.decorateSession(s));
  }

  getSession(sessionId: string): SessionRecord | undefined {
    const s = this.store.getSession(sessionId);
    return s ? this.decorateSession(s) : undefined;
  }

  getSessionEvents(sessionId: string, after = 0): { session: SessionRecord; events: StoredEvent[] } {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    const safeAfter = Number.isFinite(after) && after >= 0 ? Math.floor(after) : 0;
    return { session: this.decorateSession(session), events: this.store.listEvents(sessionId, safeAfter) };
  }

  async getBootstrap(version: string, update: UpdateStatus): Promise<Bootstrap> {
    const codex = isCodexHost();
    const [agents, nativeState] = await Promise.all([
      this.discovery.list(),
      listNativeSessions().then((native) => ({ native })).catch((error: unknown) => {
        if (!codex) throw error;
        return { native: [], nativeError: error instanceof Error ? error.message : String(error) };
      }),
    ]);
    return {
      agents,
      sessions: this.listSessions(),
      ...nativeState,
      ...(codex ? { nativeHost: 'codex' } : {}),
      workspaces: this.getWorkspaces(),
      defaultCwd: this.defaultCwd(),
      cursor: this.cursor,
      version,
      modelPrefs: this.getModelPrefs(),
      customAgents: this.discovery.listCustomAgentsSanitized(),
      drafts: this.getDrafts(),
      update,
      processSettings: this.getProcessSettings(),
      activeRunnerCount: this.getActiveRunnerCount(),
    };
  }

  getAttachmentDraft(key: string): ImageAttachment[] {
    const drafts = this.store.getKv<Record<string, string[]>>('attachment_drafts', {});
    return (drafts[key] ?? []).flatMap((id) => {
      try {
        return [this.attachments.get(id)];
      } catch {
        return [];
      }
    });
  }

  setAttachmentDraft(key: string, ids: unknown): ImageAttachment[] {
    if (!key || key.length > 200) throw new HttpError(400, '草稿标识无效');
    const attachments = this.attachments.resolve(ids);
    const drafts = this.store.getKv<Record<string, string[]>>('attachment_drafts', {});
    if (attachments.length) drafts[key] = attachments.map((image) => image.id);
    else delete drafts[key];
    this.store.setKv('attachment_drafts', drafts);
    return attachments;
  }

  private pruneAttachments(): void {
    const drafts = this.store.getKv<Record<string, string[]>>('attachment_drafts', {});
    const referenced = new Set(Object.values(drafts).flat());
    for (const session of this.store.listSessions()) {
      for (const prompt of session.queuedPrompts ?? []) {
        for (const image of prompt.attachments ?? []) referenced.add(image.id);
      }
      for (const item of this.store.listEvents(session.id, 0)) {
        if (item.event.type !== 'turn_start') continue;
        for (const image of item.event.attachments ?? []) referenced.add(image.id);
      }
    }
    this.attachments.prune(referenced);
  }

  private buildLocalCarryoverSummary(sessionId: string): string | null {
    const session = this.store.getSession(sessionId);
    if (!session) return null;
    const events = this.store.listEvents(sessionId, 0);
    const turns: Array<{ user: string; assistant: string; tools: string[]; images: ImageAttachment[] }> = [];
    let curTurn: { user: string; assistant: string; tools: string[]; images: ImageAttachment[] } | null = null;

    for (const item of events) {
      const ev = item.event;
      if (ev.type === 'turn_start') {
        if (curTurn && (curTurn.assistant.trim() || curTurn.tools.length > 0)) {
          turns.push(curTurn);
        }
        curTurn = { user: ev.text.trim(), assistant: '', tools: [], images: ev.attachments ?? [] };
      } else if (ev.type === 'text_delta' && curTurn) {
        curTurn.assistant += ev.text;
      } else if (ev.type === 'tool_start' && curTurn) {
        if (curTurn.tools.length < 6 && ev.title) curTurn.tools.push(ev.title);
      } else if (ev.type === 'turn_done' && curTurn) {
        turns.push(curTurn);
        curTurn = null;
      }
    }

    const recent = turns.slice(-MAX_CARRYOVER_TURNS);
    if (!recent.length) return null;

    const clip = (text: string, max: number) => {
      const clean = text.replace(/\s+/g, ' ').trim();
      return clean.length > max ? `${clean.slice(0, max)}…` : clean;
    };

    const lines: string[] = [
      '[AHA 会话唤醒上下文摘要]',
      '此会话此前已休眠释放后台进程，当前 Agent 不支持原生 session/load 恢复。以下为本会话最近的对话记录摘要，请在此上下文基础上继续处理用户的最新指令：',
      `工作目录: ${session.cwd}`,
      '',
    ];

    recent.forEach((t, idx) => {
      lines.push(`${idx + 1}. 用户: ${clip(t.user, 280)}`);
      for (const image of t.images) {
        lines.push(`   图片附件: ${image.name} (${this.attachments.localPath(image.id)})`);
      }
      if (t.tools.length) {
        lines.push(`   调用工具: ${t.tools.join(', ')}`);
      }
      if (t.assistant.trim()) {
        lines.push(`   助手: ${clip(t.assistant, 500)}`);
      }
    });

    lines.push('---', '以下是用户最新消息：');
    const summary = lines.join('\n');
    return summary.length > MAX_CARRYOVER_CHARS ? summary.slice(0, MAX_CARRYOVER_CHARS) : summary;
  }

  // ---- runner lifecycle ----

  private startRunner(sessionId: string): Promise<Runner> {
    if (this.disposed) return Promise.reject(new Error('Daemon is shutting down'));
    const inflight = this.startPromises.get(sessionId);
    if (inflight) return inflight;

    const existing = this.runners.get(sessionId);
    if (existing?.alive) return Promise.resolve(existing);

    const p = (async () => {
      const session = this.store.getSession(sessionId);
      if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);

      this.updateSession(sessionId, { status: 'starting', lastError: undefined });
      this.emitEvent(sessionId, { type: 'status', status: 'starting' });

      let runner!: Runner;
      runner = this.discovery.createRunner(session.agentId, {
        emit: (ev) => {
          if (this.disposed || !this.store.getSession(sessionId)) return;
          if (ev.type === 'error') this.updateSession(sessionId, { lastError: ev.message });
          if (ev.type === 'approval_request') {
            this.updateSession(sessionId, { status: 'waiting_approval' });
            this.emitEvent(sessionId, ev);
            return;
          }
          if (ev.type === 'approval_resolved') {
            this.emitEvent(sessionId, ev);
            const cur = this.store.getSession(sessionId);
            if (cur?.status === 'waiting_approval' && this.runningTurns.has(sessionId)) {
              this.updateSession(sessionId, { status: 'running' });
            }
            return;
          }
          this.emitEvent(sessionId, ev);
        },
        onExternalSessionId: (extId) => {
          this.updateSession(sessionId, { externalSessionId: extId });
        },
        onEffectiveModel: (model, effort) => {
          const parsed = parseRawModelAndEffort(model);
          const nextEffort = effort ?? parsed.effort;
          this.updateSession(sessionId, {
            effectiveModel: parsed.baseId || model,
            ...(nextEffort !== undefined ? { effectiveEffort: nextEffort } : {}),
          });
        },
        onExit: (code, stderrTail) => {
          if (this.disposed) return;
          if (this.runners.get(sessionId) !== runner) return;
          this.runners.delete(sessionId);
          const cur = this.store.getSession(sessionId);
          if (!cur) return;
          const failed = code !== 0 && code !== null;
          const nextStatus: SessionStatus = failed ? 'error' : 'stopped';
          const lastError = failed
            ? stderrTail.trim().slice(-400) || `Agent exited with code ${code}`
            : cur.lastError;
          this.updateSession(sessionId, { status: nextStatus, lastError });
          this.emitEvent(sessionId, { type: 'status', status: nextStatus });
        },
      });

      this.runners.set(sessionId, runner);

      try {
        const hadPriorTurn = this.store.listEvents(sessionId, 0).some((e) => e.event.type === 'turn_done');
        const resolved = this.discovery.resolveModelSelection(session.agentId, session.modelId, session.effort);
        const info = await runner.start({
          cwd: session.cwd,
          modelId: session.modelId,
          rawModelId: resolved.rawModelId,
          effort: resolved.effortValue ?? session.effort,
          effortConfigId: resolved.effortConfigId,
          permissionMode: session.permissionMode,
          scheduled: session.scheduled,
          resumeId: session.externalSessionId,
        });
        if (this.disposed) throw new Error('Daemon is shutting down');

        // Session might have been deleted while starting.
        if (!this.store.getSession(sessionId)) {
          runner.dispose();
          this.runners.delete(sessionId);
          throw new HttpError(404, 'Session was deleted while starting');
        }

        const latest = this.store.getSession(sessionId)!;
        const effectiveEffort = info.currentEffort ?? latest.effectiveEffort;
        this.lastActivityAt.set(sessionId, Date.now());
        this.updateSession(sessionId, {
          externalSessionId: info.externalSessionId ?? latest.externalSessionId,
          supportsImages: info.supportsImages,
          effectiveModel: info.currentModelId ?? latest.effectiveModel,
          ...(effectiveEffort !== undefined ? { effectiveEffort } : {}),
          status: 'ready',
          hibernatedAt: undefined,
          lastError: undefined,
        });
        this.emitEvent(sessionId, { type: 'status', status: 'ready' });
        if (info.commands.length) {
          this.emitEvent(sessionId, { type: 'commands', commands: info.commands });
        }
        if (hadPriorTurn) {
          if (!info.resumed && this.getProcessSettings().injectSummaryOnWake) {
            const summary = this.buildLocalCarryoverSummary(sessionId);
            if (summary) {
              this.pendingCarryoverSummary.set(sessionId, summary);
              this.emitEvent(sessionId, {
                type: 'info',
                message: '后台进程已唤醒（该 Agent 不支持原生 session/load，已自动补注入最近对话摘要）。',
              });
            }
          } else if (info.resumed) {
            this.emitEvent(sessionId, {
              type: 'info',
              message: '后台进程已唤醒并恢复原生会话上下文。',
            });
          }
        }
        return runner;
      } catch (e) {
        if (this.runners.get(sessionId) === runner) {
          this.runners.delete(sessionId);
        }
        const stopped = runner.dispose();
        if (session.scheduled) await stopped;
        throw e;
      }
    })();

    this.startPromises.set(sessionId, p);
    p.finally(() => {
      if (this.startPromises.get(sessionId) === p) {
        this.startPromises.delete(sessionId);
      }
    }).catch(() => undefined);

    return p;
  }

  // ---- model switching ----

  private async applyModelChange(sessionId: string, modelId: string, effort?: string): Promise<SessionRecord> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);

    const resolved = this.discovery.resolveModelSelection(session.agentId, modelId, effort);
    const runner = this.runners.get(sessionId);

    if (runner?.alive) {
      let res: { effectiveModel?: string; effectiveEffort?: string };
      try {
        res = await runner.setModel({
          modelId,
          rawModelId: resolved.rawModelId,
          effort: resolved.effortValue,
          effortConfigId: resolved.effortConfigId,
        });
      } catch (e) {
        throw new HttpError(400, (e as Error).message || String(e));
      }

      const latest = this.store.getSession(sessionId);
      if (!latest) throw new HttpError(404, `Session not found: ${sessionId}`);

      const updated = this.updateSession(sessionId, {
        modelId,
        effort: resolved.effortValue,
        effectiveModel: res.effectiveModel ?? (modelId === 'default' ? latest.effectiveModel : modelId),
        effectiveEffort: res.effectiveEffort ?? resolved.effortValue,
        pendingModelId: undefined,
        pendingEffort: undefined,
      })!;

      if (modelId !== 'default') this.recordRecentModel(session.agentId, modelId);
      const effLabel = updated.effectiveEffort ? ` (${updated.effectiveEffort})` : '';
      this.emitEvent(sessionId, {
        type: 'info',
        message: `Model switched to ${updated.effectiveModel ?? modelId}${effLabel}.`,
      });
      return updated;
    }

    // Runner is stopped / not alive: persist choice for next resume.
    const updated = this.updateSession(sessionId, {
      modelId,
      effort: resolved.effortValue,
      effectiveModel: modelId === 'default' ? undefined : modelId,
      effectiveEffort: resolved.effortValue,
      pendingModelId: undefined,
      pendingEffort: undefined,
    })!;
    if (modelId !== 'default') this.recordRecentModel(session.agentId, modelId);
    const effLabel = resolved.effortValue ? ` (${resolved.effortValue})` : '';
    this.emitEvent(sessionId, {
      type: 'info',
      message: `Model set to ${modelId}${effLabel} (will take effect on next resume).`,
    });
    return updated;
  }

  private async flushPendingModel(sessionId: string): Promise<void> {
    if (this.disposed) return;
    if (this.runningTurns.has(sessionId) || this.startPromises.has(sessionId)) return;
    const latest = this.store.getSession(sessionId);
    if (!latest?.pendingModelId) return;
    const { pendingModelId, pendingEffort } = latest;
    try {
      await this.applyModelChange(sessionId, pendingModelId, pendingEffort);
    } catch (e) {
      if (this.disposed) return;
      const msg = (e as Error).message || String(e);
      if (this.store.getSession(sessionId)) {
        this.updateSession(sessionId, { pendingModelId: undefined, pendingEffort: undefined });
        this.emitEvent(sessionId, {
          type: 'error',
          message: `Queued model switch to "${pendingModelId}" failed: ${msg}`,
        });
      }
    }
  }

  async changeModel(sessionId: string, opts: ChangeModelInput): Promise<ChangeModelResult> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    if (session.scheduled) throw new HttpError(409, 'Scheduled sessions retain their original model selection');

    if (opts.cancelPending) {
      const updated = this.updateSession(sessionId, { pendingModelId: undefined, pendingEffort: undefined })!;
      return { status: 'cleared', session: updated };
    }

    const rawInputModel =
      typeof opts.modelId === 'string' && opts.modelId.trim() ? opts.modelId.trim() : session.modelId;
    const parsed = rawInputModel === 'default' ? { baseId: 'default', effort: undefined } : parseRawModelAndEffort(rawInputModel);
    const baseModelId = parsed.baseId || rawInputModel;
    const requestedEffort =
      typeof opts.effort === 'string' && opts.effort.trim() ? opts.effort.trim() : parsed.effort;

    const busy =
      this.runningTurns.has(sessionId) ||
      this.startPromises.has(sessionId) ||
      session.status === 'running' ||
      session.status === 'starting' ||
      session.status === 'waiting_approval';

    if (busy) {
      const resolved = this.discovery.resolveModelSelection(session.agentId, baseModelId, requestedEffort);
      const updated = this.updateSession(sessionId, {
        pendingModelId: baseModelId,
        pendingEffort: resolved.effortValue ?? requestedEffort,
      })!;
      return { status: 'queued', session: updated };
    }

    const updated = await this.applyModelChange(sessionId, baseModelId, requestedEffort);
    return { status: 'applied', session: updated };
  }

  // ---- mutations ----

  updateSessionMeta(sessionId: string, patch: { title?: string; archived?: boolean }): SessionRecord {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);

    const nextPatch: Partial<SessionRecord> = {};
    if (patch.title !== undefined) {
      const t = typeof patch.title === 'string' ? patch.title.trim() : '';
      if (!t) throw new HttpError(400, 'title cannot be empty');
      nextPatch.title = t.slice(0, 120);
    }
    if (patch.archived !== undefined) {
      nextPatch.archived = Boolean(patch.archived);
    }
    const updated = this.updateSession(sessionId, nextPatch)!;
    if (patch.archived === true) {
      this.releaseSession(sessionId, { reason: 'archive' });
    }
    return this.getSession(sessionId) ?? updated;
  }

  createSession(input: CreateSessionInput, scheduledId?: string): SessionRecord {
    const rawCwd = typeof input.cwd === 'string' ? input.cwd.trim() : '';
    if (!rawCwd) throw new HttpError(400, 'cwd is required');
    const cwd = path.resolve(rawCwd);
    if (!isExistingDir(cwd)) {
      throw new HttpError(400, `Working directory does not exist or is not a directory: ${cwd}`);
    }

    const agentId = typeof input.agentId === 'string' ? input.agentId.trim() : '';
    const def = this.discovery.def(agentId);
    if (!def) throw new HttpError(400, `Unknown agentId: ${agentId}`);
    if (!this.discovery.spec(agentId)) {
      throw new HttpError(400, `Agent "${agentId}" is not installed or not found on PATH.`);
    }

    const launchDefaults = this.discovery.launchDefaults(agentId);
    const legacyPermission = def.defaultPermissionMode && VALID_PERMISSIONS.has(def.defaultPermissionMode)
      ? def.defaultPermissionMode : 'ask';
    const permissionMode: PermissionMode =
      input.permissionMode && VALID_PERMISSIONS.has(input.permissionMode)
        ? input.permissionMode
        : launchDefaults?.permissionMode ?? legacyPermission;

    const explicitModel = typeof input.modelId === 'string' ? input.modelId.trim() : '';
    const rawModelId = explicitModel || launchDefaults?.modelId || 'default';
    const parsedModel = rawModelId === 'default' ? { baseId: 'default', effort: undefined } : parseRawModelAndEffort(rawModelId);
    const modelId = parsedModel.baseId || rawModelId;
    const effort =
      typeof input.effort === 'string' && input.effort.trim() ? input.effort.trim()
        : explicitModel ? parsedModel.effort : launchDefaults?.effort ?? parsedModel.effort;

    const initialPrompt = typeof input.initialPrompt === 'string' ? input.initialPrompt.trim() : '';
    const attachments = this.attachments.resolve(input.attachmentIds);
    const title =
      typeof input.title === 'string' && input.title.trim()
        ? input.title.trim().slice(0, 120)
        : defaultTitle(def.name, cwd, initialPrompt);

    const now = Date.now();
    const rec: SessionRecord = {
      id: scheduledId ?? randomUUID(),
      title,
      cwd,
      agentId,
      modelId,
      ...(effort ? { effort } : {}),
      permissionMode,
      status: scheduledId ? 'stopped' : 'starting',
      createdAt: now,
      updatedAt: now,
      ...(scheduledId ? { scheduled: true } : {}),
      ...(input.sourceNativeConversationId ? { sourceNativeConversationId: input.sourceNativeConversationId } : {}),
    };

    this.store.upsertSession(rec);
    this.trackWorkspace(cwd);
    if (modelId !== 'default') this.recordRecentModel(agentId, modelId);
    this.cursor += 1;
    this.publish({ cursor: this.cursor, sessionId: rec.id, patch: rec });

    if (scheduledId) return rec;
    if (initialPrompt || attachments.length) {
      void this.sendPrompt(rec.id, initialPrompt, 'auto', attachments.map((image) => image.id)).catch((error) => {
        if (this.disposed || !this.store.getSession(rec.id)) return;
        this.emitEvent(rec.id, { type: 'error', message: (error as Error).message });
        this.updateSession(rec.id, { lastError: (error as Error).message });
        this.retainFailedImages(rec.id, initialPrompt, attachments);
      });
    } else {
      void this.startRunner(rec.id)
        .then(() => this.flushPendingModel(rec.id))
        .catch((e) => {
          if (this.disposed) return;
          const msg = (e as Error).message || String(e);
          if (this.store.getSession(rec.id)) {
            this.emitEvent(rec.id, { type: 'error', message: msg });
            this.updateSession(rec.id, { status: 'error', lastError: msg });
            this.emitEvent(rec.id, { type: 'status', status: 'error' });
          }
        });
    }

    return rec;
  }

  private isTurnActive(sessionId: string, session: SessionRecord): boolean {
    return (
      this.runningTurns.has(sessionId) ||
      session.status === 'running' ||
      session.status === 'waiting_approval'
    );
  }

  private startTurn(sessionId: string, promptText: string, attachments: ImageAttachment[] = []): Promise<void> {
    this.runningTurns.add(sessionId);
    this.manualCancelSessions.delete(sessionId);
    const turnId = randomUUID();
    this.emitEvent(sessionId, { type: 'turn_start', turnId, text: promptText, ...(attachments.length ? { attachments } : {}) });

    return (async () => {
      try {
        const runner = await this.startRunner(sessionId);
        if (this.disposed || !this.store.getSession(sessionId)) return;
        if (this.manualCancelSessions.has(sessionId) ||
          (this.store.getSession(sessionId)?.scheduled && this.interruptCancelSessions.has(sessionId))) {
          this.emitEvent(sessionId, { type: 'turn_done', stopReason: 'cancelled' });
          return;
        }

        this.lastActivityAt.set(sessionId, Date.now());
        this.updateSession(sessionId, { status: 'running', lastError: undefined });
        this.emitEvent(sessionId, { type: 'status', status: 'running' });

        const carryover = this.pendingCarryoverSummary.get(sessionId);
        const promptPayload = carryover ? `${carryover}\n${promptText}` : promptText;
        let promptAttachments = attachments;
        if (carryover && this.store.getSession(sessionId)?.supportsImages) {
          const previous = this.store.listEvents(sessionId, 0)
            .filter((item) => item.event.type === 'turn_start' && item.event.turnId !== turnId)
            .slice(-MAX_CARRYOVER_TURNS)
            .flatMap((item) => item.event.type === 'turn_start' ? item.event.attachments ?? [] : []);
          const currentIds = new Set(attachments.map((image) => image.id));
          const unique = new Map([...previous.filter((image) => !currentIds.has(image.id)), ...attachments].map((image) => [image.id, image]));
          promptAttachments = [...unique.values()].slice(-MAX_IMAGES_PER_PROMPT);
        }

        await runner.prompt(promptPayload, promptAttachments.map((image) => this.attachments.image(image.id)));
        if (this.disposed) return;
        if (attachments.length && this.store.getSession(sessionId)?.lastError) {
          this.retainFailedImages(sessionId, promptText, attachments);
        }
        if (carryover && !this.store.getSession(sessionId)?.lastError) this.pendingCarryoverSummary.delete(sessionId);

        if (this.store.getSession(sessionId)) {
          this.lastActivityAt.set(sessionId, Date.now());
          const nextStatus: SessionStatus = runner.alive ? 'ready' : 'stopped';
          this.updateSession(sessionId, { status: nextStatus });
          this.emitEvent(sessionId, { type: 'status', status: nextStatus });
        }
      } catch (e) {
        if (this.disposed) return;
        const msg = (e as Error).message || String(e);
        if (this.store.getSession(sessionId)) {
          if (attachments.length) this.retainFailedImages(sessionId, promptText, attachments);
          this.emitEvent(sessionId, { type: 'error', message: msg });
          this.emitEvent(sessionId, { type: 'turn_done', stopReason: 'error' });
          const r = this.runners.get(sessionId);
          const nextStatus: SessionStatus = r?.alive ? 'ready' : 'error';
          this.updateSession(sessionId, { status: nextStatus, lastError: msg });
          this.emitEvent(sessionId, { type: 'status', status: nextStatus });
        }
      } finally {
        if (this.disposed) return;
        const wasManualCancel = this.manualCancelSessions.delete(sessionId);
        const wasInterruptCancel = this.interruptCancelSessions.delete(sessionId);
        if (wasInterruptCancel && !wasManualCancel) {
          // Allow ACP servers (e.g. codebuddy --acp) to finish tearing down internal abort state after session/cancel.
          await new Promise((r) => setTimeout(r, 750));
        }
        if (this.disposed) return;
        this.runningTurns.delete(sessionId);
        await this.flushPendingModel(sessionId);
        if (!this.disposed && !wasManualCancel && !this.manualCancelSessions.has(sessionId) && this.store.getSession(sessionId)) {
          this.flushNextQueuedPrompt(sessionId);
        }
      }
    })();
  }

  async runScheduledTurn(sessionId: string, prompt: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session?.scheduled) throw new HttpError(404, 'Scheduled session not found');
    if (this.isTurnActive(sessionId, session)) throw new HttpError(409, 'A turn is already running');
    await this.startTurn(sessionId, prompt);
  }

  reportTaskProgress(sessionId: string, text: string): void {
    this.emitEvent(sessionId, { type: 'task_progress', text });
  }

  async prepareScheduledModel(sessionId: string, modelId: string, effort?: string): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session?.scheduled) throw new HttpError(404, 'Scheduled session not found');
    if (this.isTurnActive(sessionId, session)) throw new HttpError(409, 'A turn is already running');
    if (session.modelId !== modelId || session.effort !== effort) {
      await this.applyModelChange(sessionId, modelId, effort);
    }
  }

  async stopScheduledTurn(sessionId: string): Promise<void> {
    this.manualCancelSessions.add(sessionId);
    const runner = this.runners.get(sessionId);
    if (runner) {
      this.runners.delete(sessionId);
      await runner.dispose();
    }
    this.updateSession(sessionId, { status: 'stopped', lastError: undefined });
  }

  private flushNextQueuedPrompt(sessionId: string): void {
    if (this.disposed) return;
    if (this.runningTurns.has(sessionId)) return;
    const latest = this.store.getSession(sessionId);
    if (!latest?.queuedPrompts?.length) return;
    const [next, ...rest] = latest.queuedPrompts;
    this.updateSession(sessionId, { queuedPrompts: rest.length ? rest : undefined });
    this.startTurn(sessionId, next.text, next.attachments);
  }

  private retainFailedImages(sessionId: string, text: string, attachments: ImageAttachment[]): void {
    const session = this.store.getSession(sessionId);
    if (!session) return;
    this.manualCancelSessions.add(sessionId);
    this.updateSession(sessionId, {
      queuedPrompts: [{ id: randomUUID(), text, attachments, createdAt: Date.now() }, ...(session.queuedPrompts ?? [])],
    });
  }

  async sendPrompt(sessionId: string, text: string, mode: PromptMode = 'auto', attachmentIds?: unknown): Promise<SendPromptResult> {
    let session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    if (session.scheduled) throw new HttpError(409, 'Use aha_task_continue for scheduled sessions');
    const promptText = typeof text === 'string' ? text.trim() : '';
    const attachments = this.attachments.resolve(attachmentIds);
    if (!promptText && !attachments.length) throw new HttpError(400, '请输入消息或添加图片');
    if (attachments.length) {
      const cancelVersion = this.cancelVersions.get(sessionId) ?? 0;
      await this.startRunner(sessionId);
      if (this.disposed) throw new Error('Daemon is shutting down');
      if ((this.cancelVersions.get(sessionId) ?? 0) !== cancelVersion) {
        throw new HttpError(409, '发送已取消，图片仍保留在草稿中');
      }
      session = this.store.getSession(sessionId);
      if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
      if (session.supportsImages !== true) throw new HttpError(400, '当前 Agent 未声明图片输入能力，请选择支持图片的 Agent。');
    }

    if (!this.isTurnActive(sessionId, session)) {
      this.startTurn(sessionId, promptText, attachments);
      return {
        status: 'sent',
        session: this.store.getSession(sessionId) ?? session,
      };
    }

    const curQueue = session.queuedPrompts ?? [];
    if (curQueue.length >= MAX_QUEUED_PROMPTS) {
      throw new HttpError(400, `待发送队列已满（最多 ${MAX_QUEUED_PROMPTS} 条），请先处理或清空队列。`);
    }

    const item: QueuedPrompt = {
      id: randomUUID(),
      text: promptText,
      ...(attachments.length ? { attachments } : {}),
      createdAt: Date.now(),
    };

    if (mode === 'interrupt') {
      const updated = this.updateSession(sessionId, { queuedPrompts: [item, ...curQueue] })!;
      this.manualCancelSessions.delete(sessionId);
      await this.cancel(sessionId, { forInterrupt: true });
      if (!this.runningTurns.has(sessionId)) {
        this.flushNextQueuedPrompt(sessionId);
      }
      return {
        status: 'interrupted',
        session: this.store.getSession(sessionId) ?? updated,
        queuedPrompt: item,
      };
    }

    const updated = this.updateSession(sessionId, { queuedPrompts: [...curQueue, item] })!;
    return {
      status: 'queued',
      session: updated,
      queuedPrompt: item,
    };
  }

  removeQueuedPrompt(sessionId: string, promptId: string): SessionRecord {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    const curQueue = session.queuedPrompts ?? [];
    const nextQueue = curQueue.filter((q) => q.id !== promptId);
    if (nextQueue.length === curQueue.length) {
      throw new HttpError(404, `Queued prompt not found: ${promptId}`);
    }
    return this.updateSession(sessionId, {
      queuedPrompts: nextQueue.length ? nextQueue : undefined,
    })!;
  }

  clearQueuedPrompts(sessionId: string): SessionRecord {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    return this.updateSession(sessionId, { queuedPrompts: undefined })!;
  }

  async sendQueuedPromptNow(sessionId: string, promptId: string): Promise<SendPromptResult> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    const curQueue = session.queuedPrompts ?? [];
    const item = curQueue.find((q) => q.id === promptId);
    if (!item) throw new HttpError(404, `Queued prompt not found: ${promptId}`);
    const rest = curQueue.filter((q) => q.id !== promptId);

    if (!this.isTurnActive(sessionId, session)) {
      const updated = this.updateSession(sessionId, { queuedPrompts: rest.length ? rest : undefined })!;
      this.startTurn(sessionId, item.text, item.attachments);
      return {
        status: 'sent',
        session: this.store.getSession(sessionId) ?? updated,
        queuedPrompt: item,
      };
    }

    const updated = this.updateSession(sessionId, { queuedPrompts: [item, ...rest] })!;
    this.manualCancelSessions.delete(sessionId);
    await this.cancel(sessionId, { forInterrupt: true });
    if (!this.runningTurns.has(sessionId)) {
      this.flushNextQueuedPrompt(sessionId);
    }
    return {
      status: 'interrupted',
      session: this.store.getSession(sessionId) ?? updated,
      queuedPrompt: item,
    };
  }

  async cancel(sessionId: string, opts?: { forInterrupt?: boolean }): Promise<void> {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    if (opts?.forInterrupt) {
      this.manualCancelSessions.delete(sessionId);
      this.interruptCancelSessions.add(sessionId);
    } else {
      this.cancelVersions.set(sessionId, (this.cancelVersions.get(sessionId) ?? 0) + 1);
      this.interruptCancelSessions.delete(sessionId);
      this.manualCancelSessions.add(sessionId);
    }
    const runner = this.runners.get(sessionId);
    if (runner?.alive) {
      await runner.cancel();
      this.emitEvent(sessionId, {
        type: 'info',
        message: opts?.forInterrupt ? 'Interrupting current turn for priority message…' : 'Turn cancellation requested.',
      });
    }
  }

  approve(sessionId: string, approvalId: string, optionId: string | null): void {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    if (!approvalId) throw new HttpError(400, 'approvalId is required');
    const runner = this.runners.get(sessionId);
    if (!runner?.alive) throw new HttpError(409, 'Session runner is not active');
    this.lastActivityAt.set(sessionId, Date.now());
    runner.resolveApproval(approvalId, optionId ?? null);
  }

  releaseSession(
    sessionId: string,
    opts?: { reason?: 'manual' | 'idle' | 'archive' },
  ): { released: boolean; session: SessionRecord; activeRunnerCount: number } {
    const session = this.store.getSession(sessionId);
    if (!session) throw new HttpError(404, `Session not found: ${sessionId}`);
    const reason = opts?.reason ?? 'manual';

    const busy =
      this.runningTurns.has(sessionId) ||
      this.startPromises.has(sessionId) ||
      session.status === 'running' ||
      session.status === 'waiting_approval' ||
      (session.queuedPrompts?.length ?? 0) > 0;

    if (busy) {
      if (reason === 'manual') {
        throw new HttpError(409, '该会话正在运行、等待审批或有待发队列，请先停止后再释放进程。');
      }
      return {
        released: false,
        session: this.decorateSession(session),
        activeRunnerCount: this.getActiveRunnerCount(),
      };
    }

    const runner = this.runners.get(sessionId);
    const wasAlive = Boolean(runner?.alive);
    this.runners.delete(sessionId);
    this.lastActivityAt.delete(sessionId);
    this.pendingCarryoverSummary.delete(sessionId);
    if (runner) {
      try {
        runner.dispose();
      } catch {
        /* ignore */
      }
    }

    if (!wasAlive && session.status === 'stopped') {
      return {
        released: false,
        session: this.decorateSession(session),
        activeRunnerCount: this.getActiveRunnerCount(),
      };
    }

    const updated = this.updateSession(sessionId, {
      status: 'stopped',
      hibernatedAt: Date.now(),
    })!;
    this.emitEvent(sessionId, { type: 'status', status: 'stopped' });

    if (wasAlive) {
      const msg =
        reason === 'idle'
          ? `后台进程已因长时间空闲自动休眠释放（${this.getProcessSettings().idleTimeoutMinutes} 分钟），下次发送消息将自动唤醒。`
          : reason === 'archive'
            ? '会话已归档并释放后台进程，下次发送消息将自动唤醒。'
            : '已手动释放后台进程进入休眠，下次发送消息将自动唤醒。';
      this.emitEvent(sessionId, { type: 'info', message: msg });
    }

    return {
      released: wasAlive,
      session: updated,
      activeRunnerCount: this.getActiveRunnerCount(),
    };
  }

  releaseIdleSessions(opts?: {
    minIdleMs?: number;
    reason?: 'idle' | 'manual';
  }): { releasedIds: string[]; releasedCount: number; remainingCount: number } {
    const minIdleMs = Math.max(0, opts?.minIdleMs ?? 0);
    const reason = opts?.reason ?? 'idle';
    const now = Date.now();
    const releasedIds: string[] = [];

    for (const [id, runner] of [...this.runners.entries()]) {
      if (!runner.alive) {
        this.runners.delete(id);
        continue;
      }
      if (this.runningTurns.has(id) || this.startPromises.has(id)) continue;
      const session = this.store.getSession(id);
      if (!session || session.status !== 'ready' || (session.queuedPrompts?.length ?? 0) > 0) {
        continue;
      }
      const last = this.lastActivityAt.get(id) ?? session.updatedAt ?? session.createdAt;
      if (now - last < minIdleMs) continue;
      const res = this.releaseSession(id, { reason });
      if (res.released) releasedIds.push(id);
    }

    return {
      releasedIds,
      releasedCount: releasedIds.length,
      remainingCount: this.getActiveRunnerCount(),
    };
  }

  deleteSession(sessionId: string): void {
    if (this.store.getSession(sessionId)?.scheduled && this.runningTurns.has(sessionId)) {
      throw new HttpError(409, 'Cancel the task before deleting this session');
    }
    const runner = this.runners.get(sessionId);
    if (runner) {
      this.runners.delete(sessionId);
      runner.dispose();
    }
    this.startPromises.delete(sessionId);
    this.runningTurns.delete(sessionId);
    this.manualCancelSessions.delete(sessionId);
    this.cancelVersions.delete(sessionId);
    this.interruptCancelSessions.delete(sessionId);
    this.lastActivityAt.delete(sessionId);
    this.pendingCarryoverSummary.delete(sessionId);
    this.store.deleteSession(sessionId);
    const drafts = this.getDrafts();
    if (sessionId in drafts) {
      delete drafts[sessionId];
      this.store.setKv('drafts', drafts);
    }
    this.setAttachmentDraft(sessionId, []);
  }

  async disposeAll(): Promise<void> {
    this.disposed = true;
    if (this.idleTimer) {
      clearInterval(this.idleTimer);
      this.idleTimer = undefined;
    }
    const stopped: Promise<void>[] = [];
    for (const [id, runner] of this.runners) {
      this.runners.delete(id);
      try {
        stopped.push(runner.dispose());
      } catch {
        /* ignore */
      }
    }
    this.startPromises.clear();
    this.runningTurns.clear();
    this.manualCancelSessions.clear();
    this.cancelVersions.clear();
    this.interruptCancelSessions.clear();
    this.lastActivityAt.clear();
    this.pendingCarryoverSummary.clear();
    this.wakePollers();
    await Promise.allSettled(stopped);
  }
}
