import React, { useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentDescriptor,
  FileNode,
  ModelPrefs,
  SessionRecord,
  SlashCommand,
  StoredEvent,
} from '../../../shared/types.ts';
import { agentVisual, basenameOf, formatEffortLabel, statusLabel } from '../lib/agents.ts';
import { deriveChatState } from '../lib/chatState.ts';
import { ahaClient } from '../lib/client.ts';
import { renderMarkdown } from '../lib/markdown.ts';
import { ModelPicker } from './ModelPicker.tsx';
import { clipboardImages, useImageDraft } from '../lib/images.ts';
import { ImageAttachments } from './ImageAttachments.tsx';
import { Icon } from './Icon.tsx';

interface ChatViewProps {
  session: SessionRecord;
  agent?: AgentDescriptor;
  events: StoredEvent[];
  modelPrefs: ModelPrefs;
  draft: string;
  onDraftChange: (text: string) => void;
  onToggleFavorite: (agentId: string, modelId: string, favorite: boolean) => Promise<void>;
  onProbeAgent?: (agentId: string) => Promise<void>;
  onSessionPatched?: (session: SessionRecord) => void;
  compact?: boolean;
  rightPaneOpen?: boolean;
  onToggleRightPane?: () => void;
  canUpdateContext?: boolean;
  onSendContextBack?: (summary: string) => Promise<void>;
  onReleaseSession?: (id: string) => Promise<void>;
  onToast: (msg: string) => void;
}

function formatInputPayload(input: unknown): string {
  if (input === undefined || input === null) return '';
  if (typeof input === 'string') return input;
  try {
    return JSON.stringify(input, null, 2);
  } catch {
    return String(input);
  }
}

function statusPillClass(status: string): string {
  const s = status.toLowerCase();
  if (s === 'completed' || s === 'done' || s === 'success' || s === 'ok') return 'aha-pill aha-pill-success';
  if (s === 'failed' || s === 'error' || s === 'denied') return 'aha-pill aha-pill-danger';
  if (s === 'running' || s === 'in_progress' || s === 'pending') return 'aha-pill aha-pill-info';
  return 'aha-pill';
}

function extractThoughtPreview(steps: { text: string }[]): string {
  for (let i = steps.length - 1; i >= 0; i -= 1) {
    const lines = steps[i].text.split(/\r?\n/);
    for (const line of lines) {
      const cleaned = line
        .trim()
        .replace(/^[#>*`_-]+\s*/, '')
        .replace(/[*_`]+/g, '')
        .trim();
      if (cleaned) return cleaned;
    }
  }
  return '';
}

export const ChatView: React.FC<ChatViewProps> = ({
  session,
  agent,
  events,
  modelPrefs,
  draft,
  onDraftChange,
  onToggleFavorite,
  onProbeAgent,
  onSessionPatched,
  compact = false,
  rightPaneOpen,
  onToggleRightPane,
  canUpdateContext = false,
  onSendContextBack,
  onReleaseSession,
  onToast,
}) => {
  const [sending, setSending] = useState(false);
  const [cancelling, setCancelling] = useState(false);
  const [approvingId, setApprovingId] = useState<string | null>(null);
  const [sendingBack, setSendingBack] = useState(false);
  const [queueBusyId, setQueueBusyId] = useState<string | null>(null);
  const images = useImageDraft(session.id);
  const fileInputRef = useRef<HTMLInputElement>(null);
  const supportsImages = session.supportsImages ?? agent?.supportsImages;
  const hasMessage = Boolean(draft.trim() || images.attachments.length);

  // In-session model switching state
  const [switchingModel, setSwitchingModel] = useState(false);
  const [modelSwitchError, setModelSwitchError] = useState<string | null>(null);
  const [modelPickerOpen, setModelPickerOpen] = useState(false);

  // @file & /command autocomplete state
  const [fileCache, setFileCache] = useState<Record<string, FileNode[]>>({});
  const [popupIndex, setPopupIndex] = useState(0);
  const [popupDismissed, setPopupDismissed] = useState(false);

  const timelineRef = useRef<HTMLDivElement | null>(null);
  const stickToBottomRef = useRef(true);
  const inputRef = useRef<HTMLTextAreaElement | null>(null);
  const composingRef = useRef(false);

  // Reset transient notices when switching sessions
  useEffect(() => {
    setModelSwitchError(null);
    setModelPickerOpen(false);
    setPopupDismissed(false);
    setQueueBusyId(null);
    stickToBottomRef.current = true;
  }, [session.id]);

  const derived = useMemo(() => deriveChatState(events), [events]);
  const visual = agentVisual(session.agentId, agent?.name);

  const allCommands = useMemo<SlashCommand[]>(() => {
    const map = new Map<string, SlashCommand>();
    for (const c of agent?.commands ?? []) map.set(c.name, c);
    for (const c of derived.commands) map.set(c.name, c);
    return [...map.values()];
  }, [agent?.commands, derived.commands]);

  // Smart auto-scroll
  useEffect(() => {
    const el = timelineRef.current;
    if (!el || !stickToBottomRef.current) return;
    el.scrollTop = el.scrollHeight;
  }, [events.length, derived.items.length, derived.lastAssistantText.length]);

  const handleScroll = () => {
    const el = timelineRef.current;
    if (!el) return;
    const distance = el.scrollHeight - el.scrollTop - el.clientHeight;
    stickToBottomRef.current = distance < 72;
  };

  const scrollToPendingApproval = () => {
    const root = timelineRef.current;
    if (!root) return;
    const card = root.querySelector<HTMLElement>('[data-pending-approval="true"]');
    if (card) {
      card.scrollIntoView({ behavior: 'smooth', block: 'center' });
    }
  };

  // Detect @file or /command trigger in draft
  const trigger = useMemo(() => {
    if (popupDismissed) return null;
    const slashMatch = draft.match(/^\/([^\s]*)$/);
    if (slashMatch) {
      return { kind: 'slash' as const, query: slashMatch[1].toLowerCase(), start: 0 };
    }
    const atMatch = draft.match(/(^|\s)@([^\s@]*)$/);
    if (atMatch) {
      const token = atMatch[2];
      const start = draft.length - token.length - 1;
      const lastSlash = token.lastIndexOf('/');
      const dir = lastSlash >= 0 ? token.slice(0, lastSlash) : '';
      const filter = lastSlash >= 0 ? token.slice(lastSlash + 1).toLowerCase() : token.toLowerCase();
      return { kind: 'file' as const, dir, filter, start };
    }
    return null;
  }, [draft, popupDismissed]);

  // Fetch directory entries on demand for @file picker
  useEffect(() => {
    if (!trigger || trigger.kind !== 'file') return;
    const cacheKey = `${session.cwd}::${trigger.dir}`;
    if (fileCache[cacheKey]) return;
    let cancelled = false;
    ahaClient
      .listDir(session.cwd, trigger.dir)
      .then((nodes) => {
        if (!cancelled) {
          setFileCache((prev) => ({ ...prev, [cacheKey]: nodes }));
        }
      })
      .catch(() => {
        if (!cancelled) {
          setFileCache((prev) => ({ ...prev, [cacheKey]: [] }));
        }
      });
    return () => {
      cancelled = true;
    };
  }, [trigger, session.cwd, fileCache]);

  const popupItems = useMemo(() => {
    if (!trigger) return [];
    if (trigger.kind === 'slash') {
      return allCommands
        .filter((c) => c.name.toLowerCase().includes(trigger.query))
        .slice(0, 12)
        .map((c) => ({
          id: `cmd-${c.name}`,
          icon: 'terminal' as const,
          label: `/${c.name}`,
          meta: c.description || c.hint || '',
          insert: `/${c.name} `,
          keepOpen: false,
        }));
    }
    const cacheKey = `${session.cwd}::${trigger.dir}`;
    const nodes = fileCache[cacheKey] ?? [];
    return nodes
      .filter((n) => n.name.toLowerCase().includes(trigger.filter))
      .slice(0, 15)
      .map((n) => ({
        id: `file-${n.path}`,
        icon: n.dir ? 'folder' as const : 'file' as const,
        label: n.dir ? `${n.path}/` : n.path,
        meta: n.dir ? 'dir' : '',
        insert: n.dir ? `@${n.path}/` : `@${n.path} `,
        keepOpen: n.dir,
      }));
  }, [trigger, allCommands, fileCache, session.cwd]);

  useEffect(() => {
    setPopupIndex(0);
  }, [popupItems.length, trigger?.kind]);

  const applyPopupItem = (item: { insert: string; keepOpen: boolean }) => {
    if (!trigger) return;
    const next = draft.slice(0, trigger.start) + item.insert;
    onDraftChange(next);
    if (!item.keepOpen) setPopupDismissed(false);
    inputRef.current?.focus();
  };

  const isWaitingApproval =
    session.status === 'waiting_approval' || derived.pendingApprovals > 0;
  const isRunningOrStarting = session.status === 'running' || session.status === 'starting';
  const isActiveTurn = isRunningOrStarting || isWaitingApproval;
  const queuedPrompts = session.queuedPrompts ?? [];

  const handleSend = async (mode: 'auto' | 'queue' | 'interrupt' = 'auto') => {
    const text = draft.trim();
    if (!hasMessage || sending || images.busy) return;
    const attachments = images.attachments;
    setSending(true);
    onDraftChange('');
    setPopupDismissed(false);
    stickToBottomRef.current = true;
    try {
      const res = await ahaClient.sendPrompt(session.id, text, mode, attachments.map((image) => image.id));
      if (res.session) onSessionPatched?.(res.session);
      if (attachments.length) void images.clear().catch(() => onToast('消息已发送，图片草稿清理失败，可手动移除'));
      if (res.status === 'queued') {
        onToast('已加入待发队列，当前轮次完成后自动发送');
      } else if (res.status === 'interrupted') {
        onToast('正在中断当前轮次并立即插队发送…');
      }
    } catch (err) {
      onDraftChange(text);
      onToast(`发送失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setSending(false);
    }
  };

  const handleSendQueuedNow = async (promptId: string) => {
    if (queueBusyId) return;
    setQueueBusyId(promptId);
    try {
      const res = await ahaClient.sendQueuedPromptNow(session.id, promptId);
      if (res.session) onSessionPatched?.(res.session);
      onToast(
        res.status === 'interrupted'
          ? '正在中断当前轮次并立即发送该消息…'
          : '已立即发送该排队消息',
      );
    } catch (err) {
      onToast(`插队发送失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setQueueBusyId(null);
    }
  };

  const handleEditQueued = async (item: { id: string; text: string }) => {
    if (queueBusyId) return;
    setQueueBusyId(item.id);
    try {
      const res = await ahaClient.removeQueuedPrompt(session.id, item.id);
      if (res.session) onSessionPatched?.(res.session);
      onDraftChange(draft.trim() ? `${item.text}\n${draft}` : item.text);
      inputRef.current?.focus();
    } catch (err) {
      onToast(`退回编辑失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setQueueBusyId(null);
    }
  };

  const handleRemoveQueued = async (promptId: string) => {
    if (queueBusyId) return;
    setQueueBusyId(promptId);
    try {
      const res = await ahaClient.removeQueuedPrompt(session.id, promptId);
      if (res.session) onSessionPatched?.(res.session);
    } catch (err) {
      onToast(`移除排队消息失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setQueueBusyId(null);
    }
  };

  const handleClearQueue = async () => {
    if (queueBusyId) return;
    setQueueBusyId('__all__');
    try {
      const res = await ahaClient.clearQueuedPrompts(session.id);
      if (res.session) onSessionPatched?.(res.session);
    } catch (err) {
      onToast(`清空队列失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setQueueBusyId(null);
    }
  };

  const handleCancel = async () => {
    if (cancelling) return;
    setCancelling(true);
    try {
      await ahaClient.cancelSession(session.id);
    } catch (err) {
      onToast(`取消失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setCancelling(false);
    }
  };

  const handleApprove = async (approvalId: string, optionId: string | null) => {
    if (approvingId) return;
    setApprovingId(approvalId);
    try {
      await ahaClient.approveAction(session.id, approvalId, optionId);
    } catch (err) {
      onToast(`审批提交失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setApprovingId(null);
    }
  };

  const handleModelChange = async (nextModelId: string, nextEffort?: string) => {
    if (switchingModel) return;
    setSwitchingModel(true);
    setModelSwitchError(null);
    try {
      const res = await ahaClient.changeSessionModel(session.id, {
        modelId: nextModelId,
        effort: nextEffort,
      });
      if (res.session) {
        onSessionPatched?.(res.session);
      }
      if (res.status === 'queued') {
        const targetName =
          nextModelId === 'default'
            ? '默认模型'
            : agent?.models.find((m) => m.id === nextModelId)?.name || nextModelId;
        const eff = nextEffort ? ` (${formatEffortLabel(nextEffort)})` : '';
        onToast(`已预约下一轮使用 ${targetName}${eff}`);
      } else {
        onToast('模型切换已生效');
      }
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      setModelSwitchError(`模型切换失败（已保留原模型）：${msg}`);
      onToast(`切换模型失败: ${msg}`);
    } finally {
      setSwitchingModel(false);
    }
  };

  const handleCancelPendingModel = async () => {
    if (switchingModel) return;
    setSwitchingModel(true);
    setModelSwitchError(null);
    try {
      const res = await ahaClient.changeSessionModel(session.id, { cancelPending: true });
      if (res.session) onSessionPatched?.(res.session);
      onToast('已取消下一轮模型切换预约');
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      onToast(`取消预约失败: ${msg}`);
    } finally {
      setSwitchingModel(false);
    }
  };

  const handleSendBack = async () => {
    if (!onSendContextBack || sendingBack) return;
    const summaryText =
      derived.lastAssistantText.trim() ||
      `[AHA ${visual.label} 会话 "${session.title}"] 暂无助手文本输出。`;
    const payload = [
      `## 来自 AHA (${visual.label} · ${session.effectiveModel || session.modelId}) 的接力结论`,
      `**工作目录:** \`${session.cwd}\``,
      '',
      summaryText,
    ].join('\n');
    setSendingBack(true);
    try {
      await onSendContextBack(payload);
    } finally {
      setSendingBack(false);
    }
  };

  const handleKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    // Chinese / CJK IME composition safety
    if (composingRef.current || e.nativeEvent.isComposing || e.keyCode === 229) {
      return;
    }

    if (popupItems.length > 0 && trigger) {
      if (e.key === 'ArrowDown') {
        e.preventDefault();
        setPopupIndex((i) => (i + 1) % popupItems.length);
        return;
      }
      if (e.key === 'ArrowUp') {
        e.preventDefault();
        setPopupIndex((i) => (i - 1 + popupItems.length) % popupItems.length);
        return;
      }
      if (e.key === 'Enter' || e.key === 'Tab') {
        e.preventDefault();
        applyPopupItem(popupItems[popupIndex] ?? popupItems[0]);
        return;
      }
      if (e.key === 'Escape') {
        e.preventDefault();
        setPopupDismissed(true);
        return;
      }
    }
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      if ((e.ctrlKey || e.metaKey) && isActiveTurn) {
        void handleSend('interrupt');
      } else {
        void handleSend('auto');
      }
    }
  };

  const activeEffectiveModel = session.effectiveModel || (session.modelId === 'default' ? '' : session.modelId);
  const activeEffectiveEffort = session.effectiveEffort ?? session.effort;
  const headerModelText = useMemo(() => {
    if (switchingModel) return '切换中…';
    const base =
      agent?.models.find((m) => m.id === (activeEffectiveModel || session.modelId))?.name ||
      activeEffectiveModel ||
      'Follow default';
    return activeEffectiveEffort
      ? `${base} · ${formatEffortLabel(activeEffectiveEffort)}`
      : base;
  }, [switchingModel, agent?.models, activeEffectiveModel, session.modelId, activeEffectiveEffort]);

  const pendingModelLabel = useMemo(() => {
    if (!session.pendingModelId) return '';
    const base =
      session.pendingModelId === 'default'
        ? '跟随默认'
        : agent?.models.find((m) => m.id === session.pendingModelId)?.name || session.pendingModelId;
    return session.pendingEffort
      ? `${base} (${formatEffortLabel(session.pendingEffort)})`
      : base;
  }, [session.pendingModelId, session.pendingEffort, agent?.models]);

  return (
    <div className={`aha-chat ${compact ? 'compact' : ''}`}>
      {/* Header */}
      <div className="aha-chat-header">
        <div className="aha-chat-header-info">
          <span className="aha-chat-agent-mark" aria-hidden="true">
            <Icon name="message" size={17} />
          </span>
          <div className="aha-chat-title-wrap">
            <div className="aha-chat-title" title={session.title}>
              {session.title}
            </div>
            <div className="aha-chat-sub">
              <span className="aha-chat-agent-name" title={visual.label}>{visual.label}</span>
              <span className="aha-inline-icon"><span className={`aha-dot aha-dot-${session.status}`} />{statusLabel(session.status)}</span>
              <button
                type="button"
                className="aha-header-model-pill"
                aria-expanded={modelPickerOpen}
                onClick={() => setModelPickerOpen((o) => !o)}
                title="点击切换模型或思考强度（运行中支持预约下一轮切换）"
              >
                {switchingModel && <span className="aha-spinner" aria-hidden="true" />}
                <span>{headerModelText}</span>
                <Icon name="down" size={12} />
              </button>
              <span className="aha-inline-icon" title="权限模式"><Icon name="shield" size={12} />{session.permissionMode}</span>
              {!compact && (
                <span className="aha-chat-workspace" title={session.cwd}>{basenameOf(session.cwd)}</span>
              )}
            </div>
          </div>
        </div>

        <div className="aha-chat-header-actions">
          {isActiveTurn && (
            <button
              type="button"
              className="aha-btn aha-btn-danger aha-btn-sm"
              onClick={handleCancel}
              disabled={cancelling}
            >
              <Icon name="stop" size={14} />{cancelling ? '停止中…' : '停止'}
            </button>
          )}
          {onReleaseSession && session.runnerAlive && !isActiveTurn && (
            <button
              type="button"
              className="aha-btn aha-btn-ghost aha-btn-sm"
              onClick={() => void onReleaseSession(session.id)}
              title="手动释放该会话后台进程以节省内存，下次发消息自动唤醒"
            >
              <Icon name="moon" size={14} />休眠
            </button>
          )}
          {onSendContextBack && canUpdateContext && (
            <button
              type="button"
              className="aha-btn aha-btn-ghost aha-btn-sm"
              onClick={handleSendBack}
              disabled={sendingBack || !derived.lastAssistantText}
              title={`将本会话最新结论附加到 ${ahaClient.nativeHostName} 下一条消息的上下文中`}
            >
              <Icon name="handoff" size={15} />{sendingBack ? '发送中…' : `把结论发回 ${ahaClient.nativeHostName}`}
            </button>
          )}
          {onToggleRightPane && (
            <button
              type="button"
              className="aha-btn aha-btn-ghost aha-btn-sm"
              aria-expanded={rightPaneOpen}
              onClick={onToggleRightPane}
              title={rightPaneOpen ? '收起右侧工作区面板' : '展开右侧工作区面板'}
            >
              <Icon name="panel" />{rightPaneOpen ? '隐藏文件' : '文件 / Diff'}
            </button>
          )}
        </div>
      </div>

      {/* Timeline */}
      <div
        ref={timelineRef}
        onScroll={handleScroll}
        className={`aha-timeline ${compact ? 'compact' : ''}`}
      >
        {derived.items.length === 0 && (
          <div className="aha-chat-empty">
            <Icon name="message" size={21} />
            <strong>{session.status === 'starting' ? `正在启动 ${visual.label}…` : `与 ${visual.label} 对话`}</strong>
            {session.status !== 'starting' && <span>输入指令，或用 @ 引用文件、用 / 调用命令。</span>}
          </div>
        )}

        {derived.items.map((item) => {
          if (item.kind === 'user') {
            return (
              <div key={item.key} className="aha-msg-user">
                <ImageAttachments attachments={item.attachments ?? []} />
                {item.text && <div>{item.text}</div>}
                {!!item.attachments?.length && (
                  <button type="button" className="aha-btn aha-btn-ghost aha-btn-xs aha-image-reuse" disabled={sending || images.busy} onClick={() => void images.restore(item.attachments!).catch(() => onToast('图片草稿保存失败，请重试'))}>再次附加</button>
                )}
              </div>
            );
          }

          if (item.kind === 'assistant') {
            return (
              <div
                key={item.key}
                className="aha-msg-assistant aha-md"
                dangerouslySetInnerHTML={{ __html: renderMarkdown(item.text) }}
              />
            );
          }

          if (item.kind === 'thought_group') {
            const preview = extractThoughtPreview(item.steps);
            return (
              <details key={item.key} className="aha-thought">
                <summary className="aha-thought-summary">
                  <span className="aha-inline-icon"><Icon name="thought" size={14} />思考过程</span>
                  <span className="aha-thought-meta">
                    {item.steps.length > 1
                      ? `${item.steps.length} 步 · ${item.totalChars} 字符`
                      : `${item.totalChars} 字符`}
                  </span>
                  {preview && <span className="aha-thought-preview">{preview}</span>}
                </summary>
                <div className="aha-thought-body">
                  {item.steps.map((step, idx) => (
                    <div key={idx} className="aha-thought-step">
                      {item.steps.length > 1 && (
                        <div className="aha-thought-step-head">步骤 {idx + 1}</div>
                      )}
                      <div
                        className="aha-md"
                        dangerouslySetInnerHTML={{ __html: renderMarkdown(step.text) }}
                      />
                    </div>
                  ))}
                </div>
              </details>
            );
          }

          if (item.kind === 'tool') {
            const inputText = formatInputPayload(item.input);
            return (
              <details key={item.key} className="aha-tool-card">
                <summary>
                  <Icon name="tool" size={14} />
                  <span className="aha-tool-title" title={item.title}>
                    {item.title}
                  </span>
                  {item.toolKind && <span className="aha-pill">{item.toolKind}</span>}
                  <span className={statusPillClass(item.status)}>{item.status}</span>
                </summary>
                <div className="aha-tool-body">
                  {inputText && (
                    <div>
                      <div className="aha-label" style={{ marginBottom: 3 }}>
                        输入
                      </div>
                      <pre className="aha-tool-pre">{inputText}</pre>
                    </div>
                  )}
                  {item.output && (
                    <div>
                      <div className="aha-label" style={{ marginBottom: 3 }}>
                        输出
                      </div>
                      <pre className="aha-tool-pre">{item.output}</pre>
                    </div>
                  )}
                </div>
              </details>
            );
          }

          if (item.kind === 'approval') {
            const inputText = formatInputPayload(item.input);
            const resolvedOption = item.resolved
              ? item.options.find((o) => o.id === item.resolved?.optionId)?.name ??
                (item.resolved.optionId === null ? '已拒绝 / 取消' : item.resolved.optionId)
              : null;

            return (
              <div
                key={item.key}
                data-pending-approval={item.resolved ? undefined : 'true'}
                className={`aha-approval-card ${item.resolved ? 'resolved' : ''}`}
              >
                <div className="aha-approval-head">
                  <span className="aha-approval-title">
                    <Icon name={item.resolved ? 'check' : 'shield'} size={17} />{item.title}
                  </span>
                  {item.resolved ? (
                    <span className={item.resolved.optionId ? 'aha-pill aha-pill-success' : 'aha-pill aha-pill-danger'}>
                      {resolvedOption}
                      {item.resolved.auto ? ' (自动)' : ''}
                    </span>
                  ) : (
                    <span className="aha-approval-status">待审批</span>
                  )}
                </div>

                {inputText && <pre className="aha-tool-pre">{inputText}</pre>}

                {!item.resolved && (
                  <div className="aha-approval-actions">
                    {item.options.map((opt) => {
                      const isReject = /reject|deny|cancel/i.test(opt.kind || opt.id || opt.name);
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          className={`aha-btn aha-btn-sm ${isReject ? 'aha-btn-danger' : 'aha-btn-primary'}`}
                          disabled={approvingId === item.id}
                          onClick={() => void handleApprove(item.id, opt.id)}
                        >
                          {opt.name}
                        </button>
                      );
                    })}
                    <button
                      type="button"
                      className="aha-btn aha-btn-danger aha-btn-sm"
                      disabled={approvingId === item.id}
                      onClick={() => void handleApprove(item.id, null)}
                    >
                      拒绝 / 取消
                    </button>
                  </div>
                )}
              </div>
            );
          }

          if (item.kind === 'plan') {
            return (
            <div key={item.key} className="aha-plan-card">
                <div className="aha-label aha-inline-icon"><Icon name="delegate" size={14} />执行计划</div>
                {item.entries.map((entry, idx) => (
                  <div key={idx} className="aha-plan-item" data-status={entry.status}
                    aria-label={`${entry.status === 'completed' ? '已完成' : entry.status === 'in_progress' ? '进行中' : '待执行'} · ${entry.content}`}>
                    <Icon name={entry.status === 'completed' ? 'check' : entry.status === 'in_progress' ? 'play' : 'circle'} size={14} />
                    <span>{entry.content}</span>
                  </div>
                ))}
              </div>
            );
          }

          return (
            <div
              key={item.key}
              className={`aha-notice aha-chat-notice ${item.level === 'error' ? 'error' : ''}`}
            >
              <Icon name="alert" size={15} />
              {item.message}
            </div>
          );
        })}

        {session.lastError && derived.items.every((i) => i.kind !== 'notice' || i.message !== session.lastError) && (
          <div className="aha-notice aha-chat-notice error"><Icon name="alert" size={15} />{session.lastError}</div>
        )}
      </div>

      {/* Composer */}
      <div className={`aha-composer-wrap ${compact ? 'compact' : ''}`}>
        {trigger && popupItems.length > 0 && (
          <div className="aha-popup" role="listbox">
            {popupItems.map((item, idx) => (
              <button
                key={item.id}
                type="button"
                className={`aha-popup-item ${idx === popupIndex ? 'selected' : ''}`}
                onMouseDown={(e) => {
                  e.preventDefault();
                  applyPopupItem(item);
                }}
              >
                <span className="aha-inline-icon aha-mono"><Icon name={item.icon} size={14} />{item.label}</span>
                {item.meta && (
                  <span style={{ color: 'var(--aha-fg-3)', fontSize: 11, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', maxWidth: 220 }}>
                    {item.meta}
                  </span>
                )}
              </button>
            ))}
          </div>
        )}

        {/* Waiting-approval amber banner */}
        {isWaitingApproval && (
          <div className="aha-approval-banner">
            <span className="aha-inline-icon"><Icon name="shield" size={15} />等待权限确认</span>
            <button
              type="button"
              className="aha-btn aha-btn-xs"
              onClick={scrollToPendingApproval}
            >
              跳至审批<Icon name="arrow" size={13} />
            </button>
          </div>
        )}

        {/* Queued model switch banner */}
        {session.pendingModelId && (
          <div className="aha-pending-model-banner">
            <span className="aha-inline-icon"><Icon name="clock" size={15} />下一轮使用 {pendingModelLabel}</span>
            <button
              type="button"
              className="aha-btn aha-btn-ghost aha-btn-xs"
              disabled={switchingModel}
              onClick={() => void handleCancelPendingModel()}
              title="取消预约的模型切换"
              aria-label="取消预约的模型切换"
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        )}

        {/* Queued mid-turn prompts panel */}
        {queuedPrompts.length > 0 && (
          <div className="aha-queue-panel">
            <div className="aha-queue-head">
              <span className="aha-inline-icon"><Icon name="clock" size={14} />待发送队列 ({queuedPrompts.length})</span>
              {queuedPrompts.length > 1 && (
                <button
                  type="button"
                  className="aha-btn aha-btn-ghost aha-btn-xs"
                  disabled={queueBusyId !== null}
                  onClick={() => void handleClearQueue()}
                >
                  清空
                </button>
              )}
            </div>
            <div className="aha-queue-list">
              {queuedPrompts.map((item, idx) => (
                <div key={item.id} className="aha-queue-item">
                  <span className="aha-queue-index">#{idx + 1}</span>
                  <span className="aha-queue-text" title={item.text}>
                    {item.text || '图片消息'}
                    {!!item.attachments?.length && <span className="aha-queue-image-count"> · {item.attachments.length} 张图片</span>}
                  </span>
                  <div className="aha-queue-actions">
                    <button
                      type="button"
                      className="aha-btn aha-btn-xs"
                      disabled={queueBusyId !== null}
                      onClick={() => void handleSendQueuedNow(item.id)}
                      title={isActiveTurn ? '中断当前轮次并立即发送此条' : '立即发送此条'}
                    >
                      {isActiveTurn ? <><Icon name="forward" size={13} />插队</> : '发送'}
                    </button>
                    <button
                      type="button"
                      className="aha-btn aha-btn-ghost aha-btn-xs"
                      disabled={queueBusyId !== null}
                      onClick={() => void handleEditQueued(item)}
                      title="退回到输入框编辑"
                    >
                      编辑
                    </button>
                    <button
                      type="button"
                      className="aha-btn aha-btn-ghost aha-btn-xs"
                      disabled={queueBusyId !== null}
                      onClick={() => void handleRemoveQueued(item.id)}
                      title="移除此条排队消息"
                    >
                      <Icon name="close" size={14} />
                    </button>
                  </div>
                </div>
              ))}
            </div>
          </div>
        )}

        {/* Inline model switch error notice */}
        {modelSwitchError && (
          <div
            className="aha-notice error"
            style={{
              marginBottom: 6,
              padding: '5px 9px',
              display: 'flex',
              alignItems: 'center',
              justifyContent: 'space-between',
              gap: 8,
            }}
          >
            <span>{modelSwitchError}</span>
            <button
              type="button"
              className="aha-btn aha-btn-ghost aha-btn-xs"
              aria-label="关闭模型切换提示"
              onClick={() => setModelSwitchError(null)}
            >
              <Icon name="close" size={14} />
            </button>
          </div>
        )}

        <div
          className="aha-composer-box"
          onDragOver={(event) => {
            if (event.dataTransfer.types.includes('Files')) event.preventDefault();
          }}
          onDrop={(event) => {
            if (!event.dataTransfer.files.length) return;
            event.preventDefault();
            if (supportsImages === false) { onToast('当前 Agent 未声明图片输入能力'); return; }
            if (sending) return;
            void images.addFiles(Array.from(event.dataTransfer.files));
          }}
          onPaste={(event) => {
            const files = clipboardImages(event);
            if (!files.length) return;
            event.preventDefault();
            if (supportsImages === false) { onToast('当前 Agent 未声明图片输入能力'); return; }
            if (!sending) void images.addFiles(files);
          }}
        >
          <ImageAttachments attachments={images.attachments} onRemove={sending || images.busy ? undefined : (id) => { void images.remove(id).catch(() => onToast('图片草稿保存失败，请重试')); }} />
          {images.uploading && <div className="aha-attachment-status" role="status">正在上传图片 {images.progress}%</div>}
          {images.error && <div className="aha-attachment-error" role="alert">{images.error}<button type="button" className="aha-btn aha-btn-ghost aha-btn-xs" disabled={images.busy} onClick={() => void images.retry().catch(() => undefined)}>重试保存</button></div>}
          <textarea
            ref={inputRef}
            className="aha-composer-input"
            aria-label="输入指令"
            rows={compact ? 2 : 3}
            value={draft}
            placeholder={
              isWaitingApproval
                ? '等待上方权限确认… Enter 可排队下一条，Ctrl+Enter 取消当前并插队'
                : isRunningOrStarting
                  ? `${visual.label} 正在处理当前轮次… Enter 排队发送，Ctrl+Enter 立即插队`
                  : '输入指令… Enter 发送，Shift+Enter 换行，@ 引用文件，/ 斜杠命令'
            }
            onChange={(e) => {
              onDraftChange(e.target.value);
              setPopupDismissed(false);
            }}
            onCompositionStart={() => {
              composingRef.current = true;
            }}
            onCompositionEnd={() => {
              composingRef.current = false;
            }}
            onKeyDown={handleKeyDown}
          />
          <div className="aha-composer-bar">
            <div className="aha-composer-left">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/gif"
                multiple
                hidden
                onChange={(event) => {
                  const files = Array.from(event.target.files ?? []);
                  event.target.value = '';
                  void images.addFiles(files);
                }}
              />
              <button
                type="button"
                className="aha-btn aha-btn-ghost aha-attachment-button"
                aria-label="添加图片"
                title={supportsImages === false ? '当前 Agent 未声明图片输入能力' : '添加图片，也可粘贴截图或拖入图片'}
                disabled={sending || images.busy || supportsImages === false}
                onClick={() => fileInputRef.current?.click()}
              ><Icon name="attachment" size={18} /></button>
              <ModelPicker
                agent={agent}
                modelId={session.modelId}
                effort={session.effort}
                effectiveModel={session.effectiveModel}
                effectiveEffort={session.effectiveEffort}
                modelPrefs={modelPrefs}
                onChange={handleModelChange}
                onToggleFavorite={onToggleFavorite}
                onProbeAgent={onProbeAgent}
                busy={switchingModel}
                compact
                placement="up"
                align="left"
                inlineEffort={!compact}
                open={modelPickerOpen}
                onOpenChange={setModelPickerOpen}
              />
              {!compact && (
                <div className="aha-composer-hints">
                  <span>@文件</span>
                  {allCommands.length > 0 && <span>/命令 ({allCommands.length})</span>}
                </div>
              )}
            </div>
            <div className="aha-composer-actions">
              {isActiveTurn ? (
                <>
                  <button
                    type="button"
                    className="aha-btn aha-btn-danger aha-btn-sm"
                    onClick={handleCancel}
                    disabled={cancelling}
                  >
                    <Icon name="stop" size={14} />{cancelling ? '停止中…' : isWaitingApproval ? '停止' : '停止生成'}
                  </button>
                  {hasMessage && (
                    <>
                      <button
                        type="button"
                        className="aha-btn aha-btn-sm"
                        onClick={() => void handleSend('queue')}
                        disabled={sending || images.busy}
                        title="当前轮次完成后自动发送 (Enter)"
                      >
                        <Icon name="clock" size={14} />{sending ? '处理中…' : '排队'}
                      </button>
                      <button
                        type="button"
                        className="aha-btn aha-btn-primary aha-btn-sm"
                        onClick={() => void handleSend('interrupt')}
                        disabled={sending || images.busy}
                        title="中断当前轮次并立即发送 (Ctrl+Enter)"
                      >
                        插队
                      </button>
                    </>
                  )}
                </>
              ) : (
                <button
                  type="button"
                  className="aha-btn aha-btn-primary aha-btn-sm"
                  onClick={() => void handleSend('auto')}
                  disabled={sending || images.busy || !hasMessage}
                >
                  {sending ? '发送中…' : <><Icon name="arrow" size={16} />发送</>}
                </button>
              )}
            </div>
          </div>
        </div>
      </div>
    </div>
  );
};
