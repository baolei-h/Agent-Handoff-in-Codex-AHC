import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentDescriptor,
  AgentId,
  HandoffBrief,
  ModelPrefs,
  NativeSessionInfo,
  PermissionMode,
} from '../../../shared/types.ts';
import { agentVisual, PERMISSION_MODES } from '../lib/agents.ts';
import { ahaClient, type CreateSessionInput } from '../lib/client.ts';
import { composeHandoffPrompt, HandoffPanel } from './HandoffPanel.tsx';
import { ModelPicker } from './ModelPicker.tsx';
import { clipboardImages, useImageDraft } from '../lib/images.ts';
import { ImageAttachments } from './ImageAttachments.tsx';
import { Icon } from './Icon.tsx';

interface NewSessionViewProps {
  mode: 'new' | 'handoff';
  onModeChange: (m: 'new' | 'handoff') => void;
  agents: AgentDescriptor[];
  modelPrefs: ModelPrefs;
  workspaces: string[];
  selectedCwd: string;
  onCwdChange: (cwd: string) => void;
  onOpenFolderBrowser: () => void;
  nativeSessions: NativeSessionInfo[];
  newPromptDraft: string;
  onNewPromptDraftChange: (text: string) => void;
  handoffNextDraft: string;
  onHandoffNextDraftChange: (text: string) => void;
  onRefreshNative: () => Promise<void>;
  onProbeAgent: (id: string) => Promise<void>;
  onToggleFavorite: (agentId: string, modelId: string, favorite: boolean) => Promise<void>;
  onCreateSession: (input: CreateSessionInput) => Promise<void>;
  onToast: (msg: string) => void;
}

export const NewSessionView: React.FC<NewSessionViewProps> = ({
  mode,
  onModeChange,
  agents,
  modelPrefs,
  workspaces,
  selectedCwd,
  onCwdChange,
  onOpenFolderBrowser,
  nativeSessions,
  newPromptDraft,
  onNewPromptDraftChange,
  handoffNextDraft,
  onHandoffNextDraftChange,
  onRefreshNative,
  onProbeAgent,
  onToggleFavorite,
  onCreateSession,
  onToast,
}) => {
  const firstInstalled = useMemo(
    () => agents.find((a) => a.installed)?.id ?? agents[0]?.id ?? 'claude',
    [agents],
  );

  const [agentId, setAgentId] = useState<AgentId>(firstInstalled);
  const [modelId, setModelId] = useState<string>('default');
  const [effort, setEffort] = useState<string | undefined>(undefined);
  const [permissionMode, setPermissionMode] = useState<PermissionMode>('ask');
  const [title, setTitle] = useState('');
  const [creating, setCreating] = useState(false);
  const images = useImageDraft(mode === 'new' ? '__new__' : '__handoff_next__');
  const fileInputRef = useRef<HTMLInputElement>(null);

  // Handoff state
  const [selectedNativeId, setSelectedNativeId] = useState<string | null>(null);
  const [briefLoading, setBriefLoading] = useState(false);
  const [briefData, setBriefData] = useState<HandoffBrief | null>(null);
  const [contextText, setContextText] = useState('');

  const promptComposingRef = useRef(false);

  useEffect(() => {
    if (!agents.some((a) => a.id === agentId && a.installed)) {
      const avail = agents.find((a) => a.installed);
      if (avail) setAgentId(avail.id);
    }
  }, [agents, agentId]);

  const currentAgent = useMemo(
    () => agents.find((a) => a.id === agentId),
    [agents, agentId],
  );

  const launchDefaults = currentAgent?.launchDefaults;
  useEffect(() => {
    setModelId(launchDefaults?.modelId ?? 'default');
    setEffort(launchDefaults?.effort);
    setPermissionMode(launchDefaults?.permissionMode ?? 'ask');
  }, [agentId, launchDefaults?.modelId, launchDefaults?.effort, launchDefaults?.permissionMode]);

  const handleSelectNative = async (item: NativeSessionInfo) => {
    setSelectedNativeId(item.conversationId);
    setBriefLoading(true);
    try {
      const brief = await ahaClient.buildNativeBrief({
        conversationId: item.conversationId,
        cwd: item.cwd || selectedCwd || undefined,
      });
      setBriefData(brief);
      setContextText(brief.contextText || brief.brief || '');
      if (brief.cwd) onCwdChange(brief.cwd);
      setTitle(`接力: ${brief.title}`);
    } catch (err) {
      onToast(`生成接力摘要失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setBriefLoading(false);
    }
  };

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (creating || images.busy) return;
    const cwd = selectedCwd.trim();
    if (!cwd) {
      onToast('请先指定有效的工作区路径');
      return;
    }
    if (!currentAgent?.installed) {
      onToast(`所选 Agent (${agentId}) 未安装在 PATH 中`);
      return;
    }

    const initialPrompt =
      mode === 'handoff'
        ? composeHandoffPrompt(contextText, handoffNextDraft)
        : newPromptDraft.trim();

    if (mode === 'handoff' && !initialPrompt) {
      onToast(`请先选择一个 ${ahaClient.nativeHostName} 对话或填写接力内容`);
      return;
    }

    setCreating(true);
    try {
      await onCreateSession({
        cwd,
        agentId,
        modelId,
        effort,
        permissionMode,
        title: title.trim() || undefined,
        initialPrompt: initialPrompt || undefined,
        attachmentIds: images.attachments.map((image) => image.id),
        sourceNativeConversationId: mode === 'handoff' ? selectedNativeId ?? undefined : undefined,
      });
      if (images.attachments.length) void images.clear().catch(() => onToast('会话已创建，图片草稿清理失败'));
      if (mode === 'handoff') {
        onHandoffNextDraftChange('');
      } else {
        onNewPromptDraftChange('');
      }
      setTitle('');
    } finally {
      setCreating(false);
    }
  };

  const visibleNativeCount = useMemo(
    () => nativeSessions.filter((n) => n.turns !== 0).length,
    [nativeSessions],
  );

  return (
    <form
      className="aha-launcher"
      onSubmit={(event) => void handleSubmit(event)}
      onDragOver={(event) => { if (event.dataTransfer.types.includes('Files')) event.preventDefault(); }}
      onDrop={(event) => {
        if (!event.dataTransfer.files.length) return;
        event.preventDefault();
        if (currentAgent?.supportsImages === false) { onToast('当前 Agent 未声明图片输入能力'); return; }
        if (!creating) void images.addFiles(Array.from(event.dataTransfer.files));
      }}
      onPaste={(event) => {
        const files = clipboardImages(event);
        if (!files.length) return;
        event.preventDefault();
        if (currentAgent?.supportsImages === false) { onToast('当前 Agent 未声明图片输入能力'); return; }
        if (!creating) void images.addFiles(files);
      }}
    >
      <div className="aha-launch-heading">
        <h2 className="aha-page-title">{mode === 'handoff' ? `从 ${ahaClient.nativeHostName} 接力` : '新建会话'}</h2>
        <div className="aha-view-tabs" role="group" aria-label="创建方式">
          <button
            type="button"
            aria-pressed={mode === 'new'}
            onClick={() => onModeChange('new')}
          >
            <Icon name="newChat" size={14} />新建会话
          </button>
          <button
            type="button"
            aria-pressed={mode === 'handoff'}
            onClick={() => onModeChange('handoff')}
          >
            <Icon name="handoff" size={14} />接力 ({visibleNativeCount})
          </button>
        </div>
      </div>

      {/* Handoff native conversation picker & collapsible context */}
      {mode === 'handoff' && (
        <HandoffPanel
          nativeSessions={nativeSessions}
          selectedCwd={selectedCwd}
          selectedNativeId={selectedNativeId}
          briefLoading={briefLoading}
          briefData={briefData}
          contextText={contextText}
          onContextTextChange={setContextText}
          nextStep={handoffNextDraft}
          onNextStepChange={onHandoffNextDraftChange}
          onSelectNative={(ns) => void handleSelectNative(ns)}
          onRefreshNative={onRefreshNative}
        />
      )}

      {/* Workspace selector */}
      <div className="aha-field">
        <label className="aha-label" htmlFor="aha-launch-cwd">工作目录</label>
        <div className="aha-field-with-action">
          <input
            className="aha-input aha-mono"
            id="aha-launch-cwd"
            value={selectedCwd}
            onChange={(e) => onCwdChange(e.target.value)}
            placeholder="例如 C:\Users\...\my-project"
            list="aha-recent-workspaces"
          />
          <button
            type="button"
            className="aha-btn"
            onClick={onOpenFolderBrowser}
            title="打开内置目录浏览器选择工作区"
          >
            <Icon name="folder" size={14} />浏览
          </button>
          <datalist id="aha-recent-workspaces">
            {workspaces.map((w) => (
              <option key={w} value={w} />
            ))}
          </datalist>
        </div>
      </div>

      {/* CLI Agent Picker */}
      <div className="aha-field">
        <span className="aha-label">Agent</span>
        <div className="aha-agent-grid" role="group" aria-label="选择 Agent">
          {agents.map((a) => {
            const v = agentVisual(a.id, a.name);
            const selected = a.id === agentId;
            return (
              <button
                key={a.id}
                type="button"
                disabled={!a.installed}
                className="aha-agent-card"
                aria-pressed={selected}
                onClick={() => setAgentId(a.id)}
                title={a.probeError || a.launch || a.name}
              >
                <span className="aha-dot" style={{ background: a.installed ? v.color : 'var(--aha-fg-3)' }} />
                <span className="aha-agent-card-copy">
                  <strong title={a.name}>{a.name}</strong>
                  <small>{a.version || (a.installed ? a.protocol : a.probeError || '未在 PATH 中找到')}</small>
                </span>
                <small className="aha-agent-card-status">
                  {a.installed ? (a.probing ? '探测中' : a.isCustom ? '自定义' : '就绪') : '未安装'}
                </small>
              </button>
            );
          })}
        </div>
      </div>

      {/* Model & Permission Mode */}
      <div className="aha-form-row">
        <div className="aha-field">
          <span className="aha-label">模型与思考强度</span>
          <ModelPicker
            agent={currentAgent}
            modelId={modelId}
            effort={effort}
            modelPrefs={modelPrefs}
            onChange={(nextModel, nextEffort) => {
              setModelId(nextModel);
              setEffort(nextEffort);
            }}
            onToggleFavorite={onToggleFavorite}
            onProbeAgent={onProbeAgent}
            placement="down"
            align="left"
            inlineEffort
          />
          {currentAgent?.defaultModelId && modelId === 'default' && (
            <small className="aha-launch-default">Agent 默认 · {currentAgent.defaultModelId}</small>
          )}
        </div>

        <div className="aha-field">
          <label className="aha-label" htmlFor="aha-launch-permission">权限模式</label>
          <select
            className="aha-select"
            id="aha-launch-permission"
            value={permissionMode}
            onChange={(e) => setPermissionMode(e.target.value as PermissionMode)}
          >
            {PERMISSION_MODES.map((p) => (
              <option key={p.value} value={p.value}>
                {p.label} — {p.desc}
              </option>
            ))}
          </select>
        </div>
      </div>

      <div className="aha-field">
        {mode === 'new' && <label className="aha-label" htmlFor="aha-launch-message">首条消息</label>}
        <div className={mode === 'new' ? 'aha-composer-box aha-launch-composer' : 'aha-launch-finish'}>
          <ImageAttachments attachments={images.attachments} onRemove={creating || images.busy ? undefined : (id) => { void images.remove(id).catch(() => onToast('图片草稿保存失败')); }} />
          {mode === 'new' && <textarea
            className="aha-composer-input"
            id="aha-launch-message"
            rows={3}
            value={newPromptDraft}
            onChange={(e) => onNewPromptDraftChange(e.target.value)}
            onCompositionStart={() => {
              promptComposingRef.current = true;
            }}
            onCompositionEnd={() => {
              promptComposingRef.current = false;
            }}
            onKeyDown={(e) => {
              if (promptComposingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
                return;
              }
              if ((e.ctrlKey || e.metaKey) && e.key === 'Enter') {
                e.preventDefault();
                void handleSubmit(e as unknown as React.FormEvent);
              }
            }}
            placeholder="输入指令，或创建一个空会话…"
          />}
          <div className="aha-launch-actions">
            <div className="aha-new-attachments">
              <input ref={fileInputRef} type="file" accept="image/png,image/jpeg,image/webp,image/gif" multiple hidden onChange={(event) => {
                const files = Array.from(event.target.files ?? []);
                event.target.value = '';
                void images.addFiles(files);
              }} />
              <button type="button" className="aha-btn aha-btn-ghost aha-btn-sm" disabled={creating || images.busy || currentAgent?.supportsImages === false}
                onClick={() => fileInputRef.current?.click()} title={currentAgent?.supportsImages === false ? '当前 Agent 未声明图片输入能力' : '支持选择图片、截图粘贴和拖入'}>
                <Icon name="attachment" />添加图片
              </button>
              {images.uploading && <span className="aha-attachment-status" role="status">正在上传 {images.progress}%</span>}
              {images.error && <span className="aha-attachment-error" role="alert">{images.error}<button type="button" className="aha-btn aha-btn-ghost aha-btn-xs" disabled={images.busy} onClick={() => void images.retry().catch(() => undefined)}>重试保存</button></span>}
            </div>
            <input className="aha-input aha-launch-name" value={title} onChange={(e) => setTitle(e.target.value)}
              aria-label="自定义会话标题" placeholder="会话标题（可选）" />
            <button
              type="button"
              className="aha-btn aha-btn-primary"
              onClick={(event) => void handleSubmit(event)}
              disabled={creating || images.busy || briefLoading || !currentAgent?.installed || (images.attachments.length > 0 && currentAgent.supportsImages === false)}
            >
              {creating ? '正在创建会话…' : mode === 'handoff' ? '新建接力会话并开始' : '创建会话并进入'}
              {!creating && <Icon name="forward" size={14} />}
            </button>
          </div>
        </div>
      </div>
    </form>
  );
};
