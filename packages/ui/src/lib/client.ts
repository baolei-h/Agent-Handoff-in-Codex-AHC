import {
  App,
  applyDocumentTheme,
  applyHostStyleVariables,
} from '@modelcontextprotocol/ext-apps';
import { z } from 'zod';
import { APP_VERSION } from '../../../shared/types.ts';
import type {
  AgentDescriptor,
  AgentId,
  Bootstrap,
  BrowseResult,
  CustomAgentConfig,
  CustomAgentTestResult,
  FileNode,
  GitChange,
  HandoffBrief,
  ImageAttachment,
  ModelPrefs,
  NativeSessionInfo,
  PermissionMode,
  ProcessSettings,
  PushMessage,
  QueuedPrompt,
  SessionRecord,
  StoredEvent,
  UpdateStatus,
} from '../../../shared/types.ts';

export type { CustomAgentTestResult };

export interface FileContent {
  path: string;
  kind: 'text' | 'image' | 'binary' | 'toolarge';
  text?: string;
  dataUrl?: string;
  size: number;
  ext: string;
}

export interface GitStatusResult {
  isRepo: boolean;
  changes: GitChange[];
  raw: string;
}

export interface CreateSessionInput {
  cwd: string;
  agentId: AgentId;
  modelId: string;
  effort?: string;
  permissionMode: PermissionMode;
  title?: string;
  initialPrompt?: string;
  attachmentIds?: string[];
  sourceNativeConversationId?: string;
}

export interface ChangeSessionModelInput {
  modelId?: string;
  effort?: string;
  cancelPending?: boolean;
}

export interface ChangeSessionModelResult {
  status: 'applied' | 'queued' | 'cleared' | string;
  session: SessionRecord;
}

export interface CustomAgentTestInput {
  command: string;
  args: string[];
  env?: Record<string, string>;
  cwd?: string;
}

export interface BootstrapPayload {
  bootstrap: Bootstrap;
  ws?: { port: number; token: string };
}

export type TransportMode = 'connecting' | 'ws' | 'poll' | 'disconnected';

export interface AgentsUpdatedMessage {
  type: 'agents_updated';
  agents: AgentDescriptor[];
  cursor?: number;
}

export interface UpdateStatusMessage {
  type: 'update_status';
  update: UpdateStatus;
  cursor?: number;
}

export type LiveBusMessage = PushMessage | AgentsUpdatedMessage | UpdateStatusMessage;

export interface ToolHint {
  conversationId?: string;
  sessionId?: string;
  cwd?: string;
  view?: 'workbench' | 'aux' | 'tasks';
  [key: string]: unknown;
}

const ToggleAuxPaneResultSchema = z.looseObject({
  isError: z.boolean().optional(),
});

function extractToolPayload<T>(result: unknown): T {
  const r = result as {
    isError?: boolean;
    structuredContent?: unknown;
    content?: Array<{ type?: string; text?: string }>;
  } | null;

  if (!r || typeof r !== 'object') {
    throw new Error('Empty response from MCP server');
  }

  const firstText = r.content?.find((c) => c?.type === 'text' && typeof c.text === 'string')?.text;
  if (r.isError) {
    throw new Error(firstText || 'MCP tool call failed');
  }

  if (r.structuredContent !== undefined) {
    return r.structuredContent as T;
  }

  if (firstText !== undefined) {
    try {
      return JSON.parse(firstText) as T;
    } catch {
      return firstText as unknown as T;
    }
  }

  return {} as T;
}

function toFileUri(absPath: string): string {
  const normalized = absPath.replace(/\\/g, '/').replace(/^\/+/, '');
  const encoded = normalized
    .split('/')
    .map((seg, idx) => (idx === 0 && /^[a-zA-Z]:$/.test(seg) ? seg : encodeURIComponent(seg)))
    .join('/');
  return `file:///${encoded}`;
}

function isAgentsUpdated(msg: unknown): msg is AgentsUpdatedMessage {
  return (
    !!msg &&
    typeof msg === 'object' &&
    (msg as { type?: unknown }).type === 'agents_updated' &&
    Array.isArray((msg as { agents?: unknown }).agents)
  );
}

function isUpdateStatus(msg: unknown): msg is UpdateStatusMessage {
  return (
    !!msg &&
    typeof msg === 'object' &&
    (msg as { type?: unknown }).type === 'update_status' &&
    Boolean((msg as { update?: unknown }).update) &&
    typeof (msg as { update?: unknown }).update === 'object'
  );
}

export class AhaClient {
  private app: App;
  private connected = false;
  private disposed = false;

  private ws: WebSocket | null = null;
  private wsInfo: { port: number; token: string } | null = null;
  private wsFailures = 0;
  private wsRetryTimer: number | null = null;

  private pollActive = false;
  private pollInFlight = false;
  private cursor = 0;
  private transport: TransportMode = 'connecting';
  private nativeHost?: Bootstrap['nativeHost'];
  nativeError?: string;

  get nativeHostName(): string {
    return this.nativeHost === 'codex' ? 'Codex' : 'Antigravity';
  }

  get productName(): string {
    return this.nativeHost === 'codex' ? 'AHC' : 'AHA';
  }

  get hasAntigravityEditor(): boolean {
    return this.nativeHost !== 'codex';
  }

  // Antigravity caps callServerTool at 4 in-flight calls per app.
  // Keep 1 slot reserved for single-in-flight aha_events long-polling.
  private apiInFlight = 0;
  private readonly maxConcurrentApi = 3;
  private apiQueue: Array<() => void> = [];

  private pushListeners = new Set<(msg: PushMessage) => void>();
  private agentsListeners = new Set<(agents: AgentDescriptor[]) => void>();
  private updateListeners = new Set<(update: UpdateStatus) => void>();
  private transportListeners = new Set<(mode: TransportMode) => void>();
  private hintListeners = new Set<(hint: ToolHint) => void>();

  constructor() {
    this.app = new App({ name: 'Agent Handoff', version: APP_VERSION }, {});

    // Register all host handlers BEFORE calling app.connect()
    this.app.ontoolinput = (params) => {
      const args = params?.arguments;
      if (args && typeof args === 'object') {
        this.emitHint(args as ToolHint);
      }
    };

    this.app.ontoolresult = (result) => {
      try {
        const sc = (result as { structuredContent?: unknown })?.structuredContent;
        if (sc && typeof sc === 'object') {
          this.emitHint(sc as ToolHint);
        }
      } catch {
        // ignore malformed host hint
      }
    };

    this.app.onhostcontextchanged = (ctx) => {
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.setAttribute('data-theme', ctx.theme);
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    };
  }

  onPush(fn: (msg: PushMessage) => void): () => void {
    this.pushListeners.add(fn);
    return () => this.pushListeners.delete(fn);
  }

  onAgentsUpdated(fn: (agents: AgentDescriptor[]) => void): () => void {
    this.agentsListeners.add(fn);
    return () => this.agentsListeners.delete(fn);
  }

  onUpdateStatus(fn: (update: UpdateStatus) => void): () => void {
    this.updateListeners.add(fn);
    return () => this.updateListeners.delete(fn);
  }

  onTransport(fn: (mode: TransportMode) => void): () => void {
    this.transportListeners.add(fn);
    fn(this.transport);
    return () => this.transportListeners.delete(fn);
  }

  onToolHint(fn: (hint: ToolHint) => void): () => void {
    this.hintListeners.add(fn);
    return () => this.hintListeners.delete(fn);
  }

  private emitHint(hint: ToolHint): void {
    for (const fn of this.hintListeners) fn(hint);
  }

  private setTransport(mode: TransportMode): void {
    if (this.transport === mode) return;
    this.transport = mode;
    for (const fn of this.transportListeners) fn(mode);
  }

  get canUpdateContext(): boolean {
    if (!this.connected) return false;
    try {
      return Boolean(this.app.getHostCapabilities()?.updateModelContext);
    } catch {
      return false;
    }
  }

  async connectAndBootstrap(): Promise<Bootstrap> {
    if (!this.connected) {
      await this.app.connect();
      this.connected = true;
      const ctx = this.app.getHostContext();
      if (ctx?.theme) {
        applyDocumentTheme(ctx.theme);
        document.documentElement.setAttribute('data-theme', ctx.theme);
      }
      if (ctx?.styles?.variables) {
        applyHostStyleVariables(ctx.styles.variables);
      }
    }

    const res = await this.app.callServerTool({
      name: 'aha_bootstrap',
      arguments: {},
    });
    const payload = extractToolPayload<BootstrapPayload | Bootstrap>(res);

    let bootstrap: Bootstrap;
    if ('bootstrap' in payload && payload.bootstrap) {
      bootstrap = payload.bootstrap;
      this.wsInfo = payload.ws ?? null;
    } else {
      bootstrap = payload as Bootstrap;
      this.wsInfo = null;
    }

    this.nativeHost = bootstrap.nativeHost;
    this.nativeError = bootstrap.nativeError;
    document.title = `${this.productName} — Agent Handoff in ${this.nativeHostName}`;
    this.cursor = Math.max(this.cursor, bootstrap.cursor ?? 0);
    this.startLiveStream();
    return bootstrap;
  }

  private startLiveStream(): void {
    if (this.disposed) return;
    if (this.wsInfo && this.wsInfo.port > 0 && this.wsInfo.token) {
      this.connectWebSocket();
    } else {
      this.startLongPolling();
    }
  }

  private connectWebSocket(): void {
    if (this.disposed || !this.wsInfo) return;
    if (this.ws && (this.ws.readyState === WebSocket.OPEN || this.ws.readyState === WebSocket.CONNECTING)) {
      return;
    }

    const url = `ws://127.0.0.1:${this.wsInfo.port}/ws?token=${encodeURIComponent(this.wsInfo.token)}`;
    let opened = false;

    try {
      const ws = new WebSocket(url);
      this.ws = ws;

      ws.onopen = () => {
        if (this.disposed) {
          ws.close();
          return;
        }
        opened = true;
        this.wsFailures = 0;
        this.pollActive = false;
        this.setTransport('ws');
      };

      ws.onmessage = (ev) => {
        if (this.disposed || typeof ev.data !== 'string') return;
        try {
          const parsed = JSON.parse(ev.data) as LiveBusMessage;
          this.dispatchLiveMessage(parsed);
        } catch {
          // ignore unparseable frames
        }
      };

      ws.onerror = () => {
        // onclose will follow and handle fallback/retry
      };

      ws.onclose = () => {
        if (this.ws === ws) this.ws = null;
        if (this.disposed) return;

        this.wsFailures += 1;
        // If WS never opened (e.g. CSP blocks ws://127.0.0.1) or failed repeatedly, switch to long-polling
        if (!opened || this.wsFailures >= 2) {
          this.startLongPolling();
          return;
        }

        const delay = Math.min(3000, 700 * this.wsFailures);
        this.wsRetryTimer = window.setTimeout(() => {
          this.wsRetryTimer = null;
          this.connectWebSocket();
        }, delay);
      };
    } catch {
      // Synchronous CSP SecurityError -> fall back to long-polling immediately
      this.startLongPolling();
    }
  }

  private startLongPolling(): void {
    if (this.disposed || this.pollActive) return;
    this.pollActive = true;
    this.setTransport('poll');
    void this.pollLoop();
  }

  private async pollLoop(): Promise<void> {
    while (this.pollActive && !this.disposed) {
      if (this.pollInFlight) {
        await new Promise((r) => setTimeout(r, 250));
        continue;
      }
      this.pollInFlight = true;
      try {
        const res = await this.app.callServerTool({
          name: 'aha_events',
          arguments: { after: this.cursor, timeoutMs: 12000 },
        });
        const data = extractToolPayload<{ cursor?: number; items?: LiveBusMessage[] }>(res);
        if (typeof data.cursor === 'number' && data.cursor > this.cursor) {
          this.cursor = data.cursor;
        }
        if (Array.isArray(data.items)) {
          for (const item of data.items) {
            this.dispatchLiveMessage(item);
          }
        }
      } catch {
        if (this.disposed || !this.pollActive) break;
        await new Promise((r) => setTimeout(r, 1500));
      } finally {
        this.pollInFlight = false;
      }
    }
  }

  private dispatchLiveMessage(msg: LiveBusMessage): void {
    if (isAgentsUpdated(msg)) {
      if (typeof msg.cursor === 'number' && msg.cursor > this.cursor) {
        this.cursor = msg.cursor;
      }
      for (const fn of this.agentsListeners) fn(msg.agents);
      return;
    }
    if (isUpdateStatus(msg)) {
      if (typeof msg.cursor === 'number' && msg.cursor > this.cursor) {
        this.cursor = msg.cursor;
      }
      for (const fn of this.updateListeners) fn(msg.update);
      return;
    }
    if (msg && typeof msg === 'object' && 'sessionId' in msg) {
      if (typeof msg.cursor === 'number' && msg.cursor > this.cursor) {
        this.cursor = msg.cursor;
      }
      for (const fn of this.pushListeners) fn(msg);
    }
  }

  private async acquireApiSlot(): Promise<void> {
    if (this.apiInFlight < this.maxConcurrentApi) {
      this.apiInFlight += 1;
      return;
    }
    await new Promise<void>((resolve) => {
      this.apiQueue.push(resolve);
    });
    this.apiInFlight += 1;
  }

  private releaseApiSlot(): void {
    this.apiInFlight = Math.max(0, this.apiInFlight - 1);
    const next = this.apiQueue.shift();
    if (next) next();
  }

  async api<T>(
    method: 'GET' | 'POST' | 'PUT' | 'PATCH' | 'DELETE',
    path: string,
    body?: unknown,
  ): Promise<T> {
    await this.acquireApiSlot();
    try {
      const args: Record<string, unknown> = { method, path };
      if (body !== undefined) args.body = body;
      const res = await this.app.callServerTool({
        name: 'aha_api',
        arguments: args,
      });
      const raw = extractToolPayload<unknown>(res);
      if (
        raw &&
        typeof raw === 'object' &&
        'ok' in raw &&
        'status' in raw &&
        'data' in raw
      ) {
        const envelope = raw as { ok: boolean; status: number; data: unknown };
        if (!envelope.ok) {
          const errMsg =
            envelope.data &&
            typeof envelope.data === 'object' &&
            typeof (envelope.data as { error?: unknown }).error === 'string'
              ? (envelope.data as { error: string }).error
              : `HTTP ${envelope.status}`;
          throw new Error(errMsg);
        }
        return envelope.data as T;
      }
      return raw as T;
    } finally {
      this.releaseApiSlot();
    }
  }

  getBootstrap(): Promise<Bootstrap> {
    return this.api<Bootstrap>('GET', '/api/bootstrap');
  }

  async getAgents(): Promise<AgentDescriptor[]> {
    const res = await this.api<{ agents: AgentDescriptor[] }>('GET', '/api/agents');
    return res.agents ?? [];
  }

  probeAgent(id: string): Promise<{ ok: boolean }> {
    return this.api<{ ok: boolean }>('POST', `/api/agents/${encodeURIComponent(id)}/probe`, {});
  }

  async getSessions(): Promise<SessionRecord[]> {
    const res = await this.api<{ sessions: SessionRecord[] }>('GET', '/api/sessions');
    return res.sessions ?? [];
  }

  async createSession(input: CreateSessionInput): Promise<SessionRecord> {
    const res = await this.api<{ session: SessionRecord }>('POST', '/api/sessions', input);
    return res.session;
  }

  getSessionEvents(id: string, after = 0): Promise<{ session: SessionRecord; events: StoredEvent[] }> {
    return this.api<{ session: SessionRecord; events: StoredEvent[] }>(
      'GET',
      `/api/sessions/${encodeURIComponent(id)}/events?after=${after}`,
    );
  }

  sendPrompt(
    id: string,
    text: string,
    mode: 'auto' | 'queue' | 'interrupt' = 'auto',
    attachmentIds: string[] = [],
  ): Promise<{
    ok: boolean;
    status?: 'sent' | 'queued' | 'interrupted';
    session?: SessionRecord;
    queuedPrompt?: QueuedPrompt;
  }> {
    return this.api('POST', `/api/sessions/${encodeURIComponent(id)}/prompt`, { text, mode, attachmentIds });
  }

  async getAttachmentDraft(key: string): Promise<ImageAttachment[]> {
    const result = await this.api<{ attachments: ImageAttachment[] }>('GET', `/api/attachment-drafts?key=${encodeURIComponent(key)}`);
    return result.attachments;
  }

  async setAttachmentDraft(key: string, attachments: ImageAttachment[]): Promise<void> {
    await this.api('PUT', '/api/attachment-drafts', { key, attachmentIds: attachments.map((image) => image.id) });
  }

  removeQueuedPrompt(id: string, promptId: string): Promise<{ ok: boolean; session: SessionRecord }> {
    return this.api<{ ok: boolean; session: SessionRecord }>(
      'DELETE',
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(promptId)}`,
    );
  }

  clearQueuedPrompts(id: string): Promise<{ ok: boolean; session: SessionRecord }> {
    return this.api<{ ok: boolean; session: SessionRecord }>(
      'DELETE',
      `/api/sessions/${encodeURIComponent(id)}/queue`,
    );
  }

  sendQueuedPromptNow(
    id: string,
    promptId: string,
  ): Promise<{ ok: boolean; status: 'sent' | 'interrupted'; session: SessionRecord; queuedPrompt?: QueuedPrompt }> {
    return this.api(
      'POST',
      `/api/sessions/${encodeURIComponent(id)}/queue/${encodeURIComponent(promptId)}/send-now`,
      {},
    );
  }

  releaseSession(
    id: string,
  ): Promise<{ ok: boolean; released: boolean; session: SessionRecord; activeRunnerCount: number }> {
    return this.api('POST', `/api/sessions/${encodeURIComponent(id)}/release`, {});
  }

  releaseAllIdleProcesses(): Promise<{
    ok: boolean;
    releasedIds: string[];
    releasedCount: number;
    remainingCount: number;
    sessions: SessionRecord[];
  }> {
    return this.api('POST', '/api/processes/release-idle', {});
  }

  getProcessSettings(): Promise<{ processSettings: ProcessSettings; activeRunnerCount: number }> {
    return this.api('GET', '/api/settings/process');
  }

  setProcessSettings(
    patch: Partial<ProcessSettings>,
  ): Promise<{ processSettings: ProcessSettings; activeRunnerCount: number }> {
    return this.api('POST', '/api/settings/process', patch);
  }

  cancelSession(id: string): Promise<{ ok: boolean }> {
    return this.api<{ ok: boolean }>('POST', `/api/sessions/${encodeURIComponent(id)}/cancel`, {});
  }

  approveAction(id: string, approvalId: string, optionId: string | null): Promise<{ ok: boolean }> {
    return this.api<{ ok: boolean }>('POST', `/api/sessions/${encodeURIComponent(id)}/approve`, {
      approvalId,
      optionId,
    });
  }

  deleteSession(id: string): Promise<{ ok: boolean }> {
    return this.api<{ ok: boolean }>('DELETE', `/api/sessions/${encodeURIComponent(id)}`);
  }

  async updateSession(
    id: string,
    patch: { title?: string; archived?: boolean },
  ): Promise<SessionRecord> {
    const res = await this.api<{ session: SessionRecord }>(
      'PATCH',
      `/api/sessions/${encodeURIComponent(id)}`,
      patch,
    );
    return res.session;
  }

  changeSessionModel(
    id: string,
    body: ChangeSessionModelInput,
  ): Promise<ChangeSessionModelResult> {
    return this.api<ChangeSessionModelResult>(
      'POST',
      `/api/sessions/${encodeURIComponent(id)}/model`,
      body,
    );
  }

  async setFavoriteModel(
    agentId: string,
    modelId: string,
    favorite: boolean,
  ): Promise<ModelPrefs> {
    const res = await this.api<{ modelPrefs: ModelPrefs }>('POST', '/api/model-prefs/favorite', {
      agentId,
      modelId,
      favorite,
    });
    return res.modelPrefs;
  }

  async recordRecentModel(agentId: string, modelId: string): Promise<ModelPrefs> {
    const res = await this.api<{ modelPrefs: ModelPrefs }>('POST', '/api/model-prefs/recent', {
      agentId,
      modelId,
    });
    return res.modelPrefs;
  }

  async getDrafts(): Promise<Record<string, string>> {
    const res = await this.api<{ drafts: Record<string, string> }>('GET', '/api/drafts');
    return res.drafts ?? {};
  }

  saveDraft(key: string, text: string): Promise<{ ok: boolean }> {
    return this.api<{ ok: boolean }>('PUT', '/api/drafts', { key, text });
  }

  async listCustomAgents(): Promise<CustomAgentConfig[]> {
    const res = await this.api<{ customAgents: CustomAgentConfig[] }>('GET', '/api/custom-agents');
    return res.customAgents ?? [];
  }

  saveCustomAgent(
    cfg: CustomAgentConfig,
  ): Promise<{ customAgent: CustomAgentConfig; agents: AgentDescriptor[] }> {
    return this.api<{ customAgent: CustomAgentConfig; agents: AgentDescriptor[] }>(
      'POST',
      '/api/custom-agents',
      cfg,
    );
  }

  deleteCustomAgent(id: string): Promise<{ ok: boolean; agents: AgentDescriptor[] }> {
    return this.api<{ ok: boolean; agents: AgentDescriptor[] }>(
      'DELETE',
      `/api/custom-agents/${encodeURIComponent(id)}`,
    );
  }

  testCustomAgent(cfg: CustomAgentTestInput): Promise<CustomAgentTestResult> {
    return this.api<CustomAgentTestResult>('POST', '/api/custom-agents/test', cfg);
  }

  browseDir(path?: string): Promise<BrowseResult> {
    const q = path ? `?${new URLSearchParams({ path }).toString()}` : '';
    return this.api<BrowseResult>('GET', `/api/fs/browse${q}`);
  }

  async makeDir(parentPath: string, name: string): Promise<string> {
    const res = await this.api<{ path: string }>('POST', '/api/fs/mkdir', {
      parentPath,
      name,
    });
    return res.path;
  }

  async getNativeSessions(): Promise<NativeSessionInfo[]> {
    const res = await this.api<{ native: NativeSessionInfo[] }>('GET', '/api/native');
    return res.native ?? [];
  }

  buildNativeBrief(input: { conversationId: string; cwd?: string; recent?: number }): Promise<HandoffBrief> {
    return this.api<HandoffBrief>('POST', '/api/native/brief', input);
  }

  async listDir(cwd: string, rel = ''): Promise<FileNode[]> {
    const q = new URLSearchParams({ cwd, rel });
    const res = await this.api<{ nodes: FileNode[] }>('GET', `/api/fs/list?${q.toString()}`);
    return res.nodes ?? [];
  }

  readFile(cwd: string, rel: string): Promise<FileContent> {
    const q = new URLSearchParams({ cwd, rel });
    return this.api<FileContent>('GET', `/api/fs/file?${q.toString()}`);
  }

  gitStatus(cwd: string): Promise<GitStatusResult> {
    const q = new URLSearchParams({ cwd });
    return this.api<GitStatusResult>('GET', `/api/git/status?${q.toString()}`);
  }

  async gitDiff(cwd: string, rel: string): Promise<string> {
    const q = new URLSearchParams({ cwd, rel });
    const res = await this.api<{ diff: string }>('GET', `/api/git/diff?${q.toString()}`);
    return res.diff ?? '';
  }

  async getUpdateStatus(): Promise<UpdateStatus> {
    const res = await this.api<{ update: UpdateStatus }>('GET', '/api/update/status');
    return res.update;
  }

  async checkForUpdates(): Promise<UpdateStatus> {
    const res = await this.api<{ update: UpdateStatus }>('POST', '/api/update/check', {});
    return res.update;
  }

  async setUpdatePrefs(autoCheck: boolean): Promise<UpdateStatus> {
    const res = await this.api<{ update: UpdateStatus }>('POST', '/api/update/prefs', {
      autoCheck,
    });
    return res.update;
  }

  applyUpdate(): Promise<{ ok: boolean; update: UpdateStatus; message: string }> {
    return this.api<{ ok: boolean; update: UpdateStatus; message: string }>(
      'POST',
      '/api/update/apply',
      {},
    );
  }

  async openExternalLink(url: string): Promise<{ ok: boolean; reason?: string }> {
    if (this.connected) {
      try {
        if (this.app.getHostCapabilities()?.openLinks) {
          const res = await this.app.openLink({ url });
          if (!res?.isError) return { ok: true };
        }
      } catch {
        // fall back to window.open below
      }
    }
    try {
      const win = window.open(url, '_blank', 'noopener,noreferrer');
      if (win) return { ok: true };
    } catch {
      // ignore sandbox/popup restrictions
    }
    return { ok: false, reason: `无法直接打开浏览器，请手动访问：${url}` };
  }

  async openInAntigravity(absPath: string): Promise<{ ok: boolean; reason?: string }> {
    if (!this.connected) return { ok: false, reason: 'Not connected to Antigravity host' };
    try {
      const uri = toFileUri(absPath);
      const res = await this.app.request(
        {
          method: 'com.google.antigravity/toggle-aux-pane',
          params: { tabType: 'fileView', uri },
        },
        ToggleAuxPaneResultSchema,
      );
      if (res?.isError) {
        return { ok: false, reason: '当前视图不支持侧栏打开文件（例如全局页面），请复制路径或在对话侧栏打开。' };
      }
      return { ok: true };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg.includes('-32601') || /method not found/i.test(msg)) {
        return { ok: false, reason: '当前宿主不支持 toggle-aux-pane 扩展方法。' };
      }
      return { ok: false, reason: msg };
    }
  }

  async sendContextToHost(text: string): Promise<{ ok: boolean; reason?: string }> {
    if (!this.canUpdateContext) {
      return { ok: false, reason: `当前视图无法向 ${this.nativeHostName} 附加上下文。` };
    }
    try {
      await this.app.updateModelContext({
        content: [{ type: 'text', text }],
      });
      return { ok: true };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  }

  dispose(): void {
    this.disposed = true;
    this.pollActive = false;
    if (this.wsRetryTimer !== null) {
      window.clearTimeout(this.wsRetryTimer);
      this.wsRetryTimer = null;
    }
    if (this.ws) {
      try {
        this.ws.close();
      } catch {
        // ignore
      }
      this.ws = null;
    }
    this.setTransport('disconnected');
  }
}

export const ahaClient = new AhaClient();
