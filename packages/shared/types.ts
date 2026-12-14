// Shared protocol types between daemon, MCP server and UI.

export const APP_VERSION = '0.4.5';

export type AgentId = 'claude' | 'codex' | 'codebuddy' | 'hermes' | 'pi' | (string & {});

export type PermissionMode = 'ask' | 'auto-edit' | 'yolo';

export interface AgentLaunchDefaults {
  modelId: string;
  effort?: string;
  permissionMode: PermissionMode;
  allowMcpPermissions: boolean;
}

export interface EffortOption {
  value: string;
  label: string;
  rawModelId?: string;
}

export interface ModelOption {
  id: string;
  name: string;
  description?: string;
  efforts?: EffortOption[];
  defaultEffort?: string;
  effortConfigId?: string;
}

export interface CustomAgentConfig {
  id: string;
  name: string;
  command: string;
  args: string[];
  env?: Record<string, string>;
  defaultPermissionMode?: PermissionMode;
  enabled?: boolean;
}

export interface CustomAgentTestResult {
  ok: boolean;
  agentInfo?: {
    name?: string;
    title?: string;
    version?: string;
  };
  modelCount: number;
  commandCount: number;
  error?: string;
  stderrTail?: string;
}

export interface ModelPrefs {
  favorites: Record<string, string[]>;
  recents: Record<string, string[]>;
}

export interface SlashCommand {
  name: string;
  description?: string;
  hint?: string;
}

export interface AgentDescriptor {
  id: AgentId;
  name: string;
  installed: boolean;
  /** Human-readable launch line (never contains secrets). */
  launch?: string;
  protocol: 'acp' | 'claude-stream';
  version?: string;
  models: ModelOption[];
  defaultModelId?: string;
  launchDefaults?: AgentLaunchDefaults;
  commands: SlashCommand[];
  /** When models were last probed (ms epoch). */
  modelsProbedAt?: number;
  probing?: boolean;
  probeError?: string;
  isCustom?: boolean;
  command?: string;
  args?: string[];
  supportsImages?: boolean;
}

export type SessionStatus = 'starting' | 'ready' | 'running' | 'waiting_approval' | 'error' | 'stopped';

export interface ImageAttachment {
  id: string;
  name: string;
  mimeType: 'image/png' | 'image/jpeg' | 'image/webp' | 'image/gif';
  size: number;
  createdAt: number;
}

export const MAX_IMAGES_PER_PROMPT = 5;
export const MAX_IMAGE_BYTES = 10 * 1024 * 1024;
export const IMAGE_CHUNK_BYTES = 192 * 1024;

export interface QueuedPrompt {
  id: string;
  text: string;
  createdAt: number;
  attachments?: ImageAttachment[];
}

export interface SessionRecord {
  id: string;
  title: string;
  cwd: string;
  agentId: AgentId;
  /** 'default' means "follow the agent / Magpie default". */
  modelId: string;
  effort?: string;
  permissionMode: PermissionMode;
  externalSessionId?: string;
  status: SessionStatus;
  createdAt: number;
  updatedAt: number;
  archived?: boolean;
  sourceNativeConversationId?: string;
  /** Turns on this session are owned by the task scheduler. */
  scheduled?: boolean;
  /** Effective model reported by the agent, for display. */
  effectiveModel?: string;
  effectiveEffort?: string;
  pendingModelId?: string;
  pendingEffort?: string;
  queuedPrompts?: QueuedPrompt[];
  runnerAlive?: boolean;
  hibernatedAt?: number;
  lastError?: string;
  supportsImages?: boolean;
}

export interface ApprovalOption {
  id: string;
  name: string;
  kind?: string;
}

export type StreamEvent =
  | { type: 'turn_start'; turnId: string; text: string; attachments?: ImageAttachment[] }
  | { type: 'text_delta'; text: string }
  | { type: 'thought_delta'; text: string }
  | { type: 'task_progress'; text: string }
  | { type: 'tool_start'; id: string; title: string; kind?: string; input?: unknown }
  | { type: 'tool_update'; id: string; status?: string; title?: string; output?: string }
  | { type: 'approval_request'; id: string; title: string; kind?: string; input?: unknown; options: ApprovalOption[] }
  | { type: 'approval_resolved'; id: string; optionId: string | null; auto?: boolean }
  | { type: 'plan'; entries: { content: string; status?: string; priority?: string }[] }
  | { type: 'commands'; commands: SlashCommand[] }
  | { type: 'status'; status: SessionStatus }
  | { type: 'turn_done'; stopReason?: string }
  | { type: 'error'; message: string }
  | { type: 'info'; message: string };

export interface StoredEvent {
  seq: number;
  ts: number;
  event: StreamEvent;
}

/** Live push envelope (WebSocket / poll). */
export interface LiveEnvelope {
  cursor: number;
  sessionId: string;
  seq: number;
  ts: number;
  event: StreamEvent;
  /** For coalesced text_delta/thought_delta events, character offset within the stored seq row before appending this chunk. */
  offset?: number;
}

export interface SessionPatchEnvelope {
  cursor: number;
  sessionId: string;
  patch: SessionRecord;
  event?: undefined;
}

export type PushMessage = LiveEnvelope | (SessionPatchEnvelope & { seq?: undefined });

export interface NativeSessionInfo {
  conversationId: string;
  title: string;
  hasNativeTitle?: boolean;
  transcriptPath?: string;
  cwd?: string;
  projectName?: string;
  updatedAt: number;
  quotaExhausted?: boolean;
  lastError?: string;
  turns?: number;
}

export interface HandoffBrief {
  conversationId: string;
  cwd: string;
  title: string;
  projectName: string;
  goalSummary: string;
  contextText: string;
  brief: string;
  touchedFiles: string[];
  gitStatus: string;
  turnsIncluded: number;
}

export interface BrowseResult {
  currentPath: string;
  parentPath: string | null;
  breadcrumbs: { label: string; path: string }[];
  dirs: { name: string; path: string }[];
  drives: string[];
  quickLinks: { label: string; path: string }[];
}

export interface FileNode {
  name: string;
  path: string;
  dir: boolean;
  size?: number;
}

export interface GitChange {
  status: string;
  path: string;
}

export interface UpdateStatus {
  currentVersion: string;
  latestVersion?: string;
  latestCommit?: string;
  latestCommitMessage?: string;
  releaseNotes?: string;
  updateAvailable: boolean;
  autoCheck: boolean;
  lastCheckedAt?: number;
  checking: boolean;
  updating: boolean;
  lastError?: string;
  lastMessage?: string;
  repoUrl: string;
  canSelfUpdate: boolean;
  sourceDir?: string;
}

export interface ProcessSettings {
  /** Auto-release idle agent subprocess after this many minutes (0 = disabled, default 15). */
  idleTimeoutMinutes: number;
  /** When waking a hibernated session whose runner does not support native session/load, inject a brief local history summary. */
  injectSummaryOnWake: boolean;
}

export interface Bootstrap {
  agents: AgentDescriptor[];
  sessions: SessionRecord[];
  native: NativeSessionInfo[];
  nativeHost?: 'codex';
  nativeError?: string;
  workspaces: string[];
  defaultCwd: string;
  cursor: number;
  version: string;
  modelPrefs: ModelPrefs;
  customAgents: CustomAgentConfig[];
  drafts: Record<string, string>;
  update: UpdateStatus;
  processSettings: ProcessSettings;
  activeRunnerCount: number;
}
