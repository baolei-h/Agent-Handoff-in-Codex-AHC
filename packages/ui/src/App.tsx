import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type {
  AgentDescriptor,
  CustomAgentConfig,
  LiveEnvelope,
  ModelPrefs,
  NativeSessionInfo,
  ProcessSettings,
  PushMessage,
  SessionRecord,
  StoredEvent,
  UpdateStatus,
} from '../../shared/types.ts';
import { FolderBrowserModal } from './components/FolderBrowserModal.tsx';
import { SettingsModal } from './components/SettingsModal.tsx';
import { BrandMark } from './components/Icon.tsx';
import { ahaClient, type CreateSessionInput, type TransportMode } from './lib/client.ts';
import { AuxHandoff } from './views/AuxHandoff.tsx';
import { Workbench } from './views/Workbench.tsx';
import { TaskPanel } from './components/TaskPanel.tsx';

function detectInitialView(): 'workbench' | 'aux' | 'tasks' {
  if (window.__AHA_VIEW__ === 'tasks') return 'tasks';
  if (window.__AHA_VIEW__ === 'aux') return 'aux';
  try {
    const q = new URLSearchParams(window.location.search).get('view');
    if (q === 'aux') return 'aux';
  } catch {
    // ignore
  }
  return 'workbench';
}

function mergeEvents(existing: StoredEvent[], incoming: StoredEvent[]): StoredEvent[] {
  if (!incoming.length) return existing;
  const bySeq = new Map<number, StoredEvent>();
  for (const e of existing) bySeq.set(e.seq, e);
  for (const e of incoming) {
    const prev = bySeq.get(e.seq);
    if (
      prev &&
      prev.event.type === e.event.type &&
      (prev.event.type === 'text_delta' || prev.event.type === 'thought_delta') &&
      e.event.type === prev.event.type
    ) {
      if (prev.event.text.length > e.event.text.length) {
        continue;
      }
    }
    bySeq.set(e.seq, e);
  }
  return [...bySeq.values()].sort((a, b) => a.seq - b.seq);
}

function applyLiveEvent(
  existing: StoredEvent[],
  msg: LiveEnvelope,
): { events: StoredEvent[]; needsResync: boolean } {
  const ev = msg.event;
  if (ev.type !== 'text_delta' && ev.type !== 'thought_delta') {
    const bySeq = new Map<number, StoredEvent>();
    for (const e of existing) bySeq.set(e.seq, e);
    bySeq.set(msg.seq, { seq: msg.seq, ts: msg.ts, event: ev });
    return {
      events: [...bySeq.values()].sort((a, b) => a.seq - b.seq),
      needsResync: false,
    };
  }

  const idx = existing.findIndex((e) => e.seq === msg.seq);
  if (idx >= 0) {
    const prev = existing[idx];
    if (prev.event.type === ev.type) {
      const curText = prev.event.text;
      let nextText: string;
      if (typeof msg.offset === 'number') {
        if (msg.offset === curText.length) {
          nextText = curText + ev.text;
        } else if (msg.offset < curText.length) {
          const end = msg.offset + ev.text.length;
          if (end <= curText.length) {
            return { events: existing, needsResync: false };
          }
          nextText = curText + ev.text.slice(curText.length - msg.offset);
        } else {
          return { events: existing, needsResync: true };
        }
      } else {
        nextText = curText + ev.text;
      }
      const next = [...existing];
      next[idx] = { seq: msg.seq, ts: msg.ts, event: { ...ev, text: nextText } };
      return { events: next, needsResync: false };
    }
    const next = [...existing];
    next[idx] = { seq: msg.seq, ts: msg.ts, event: ev };
    return { events: next, needsResync: false };
  }

  if (typeof msg.offset === 'number' && msg.offset > 0) {
    return { events: existing, needsResync: true };
  }

  const next = [...existing, { seq: msg.seq, ts: msg.ts, event: ev }].sort((a, b) => a.seq - b.seq);
  return { events: next, needsResync: false };
}

function upsertSession(list: SessionRecord[], patch: SessionRecord): SessionRecord[] {
  const idx = list.findIndex((s) => s.id === patch.id);
  const next = idx >= 0 ? list.map((s, i) => (i === idx ? patch : s)) : [patch, ...list];
  return next.sort((a, b) => b.updatedAt - a.updatedAt);
}

interface ToastState {
  id: number;
  message: string;
  actionLabel?: string;
  onAction?: () => void;
}

const EMPTY_PREFS: ModelPrefs = { favorites: {}, recents: {} };
const DEFAULT_PROCESS_SETTINGS: ProcessSettings = {
  idleTimeoutMinutes: 15,
  injectSummaryOnWake: true,
};

export const App: React.FC = () => {
  const [viewMode, setViewMode] = useState(detectInitialView);
  const [taskHint, setTaskHint] = useState<string>();
  const [runHint, setRunHint] = useState<string>();
  const [bootState, setBootState] = useState<'loading' | 'ready' | 'error'>('loading');
  const [bootError, setBootError] = useState<string>('');

  const [agents, setAgents] = useState<AgentDescriptor[]>([]);
  const [customAgents, setCustomAgents] = useState<CustomAgentConfig[]>([]);
  const [modelPrefs, setModelPrefs] = useState<ModelPrefs>(EMPTY_PREFS);
  const [draftsByKey, setDraftsByKey] = useState<Record<string, string>>({});
  const [sessions, setSessions] = useState<SessionRecord[]>([]);
  const [nativeSessions, setNativeSessions] = useState<NativeSessionInfo[]>([]);
  const [workspaces, setWorkspaces] = useState<string[]>([]);
  const [selectedCwd, setSelectedCwd] = useState<string>('');
  const [activeSessionId, setActiveSessionId] = useState<string | null>(null);
  const [eventsBySession, setEventsBySession] = useState<Record<string, StoredEvent[]>>({});
  const [transport, setTransport] = useState<TransportMode>('connecting');
  const [updateStatus, setUpdateStatus] = useState<UpdateStatus | null>(null);
  const [processSettings, setProcessSettings] = useState<ProcessSettings>(DEFAULT_PROCESS_SETTINGS);
  const [initialConversationId, setInitialConversationId] = useState<string | undefined>(undefined);
  const [toast, setToast] = useState<ToastState | null>(null);

  // Modals
  const [folderBrowserOpen, setFolderBrowserOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Undo-delete tracking (hidden immediately, finalized after 6s or on unload)
  const [pendingDeleteIds, setPendingDeleteIds] = useState<string[]>([]);
  const pendingDeletesRef = useRef(
    new Map<string, { session: SessionRecord; timer: number }>(),
  );

  const loadedSessionsRef = useRef(new Set<string>());
  const resyncingRef = useRef(new Set<string>());
  const toastTimerRef = useRef<number | null>(null);
  const toastSeqRef = useRef(0);

  // Debounced draft persistence timers (400ms per key)
  const draftTimersRef = useRef(new Map<string, number>());
  const dirtyDraftsRef = useRef(new Map<string, string>());

  const showToast = useCallback(
    (
      message: string,
      opts?: { durationMs?: number; actionLabel?: string; onAction?: () => void },
    ) => {
      const id = ++toastSeqRef.current;
      setToast({
        id,
        message,
        actionLabel: opts?.actionLabel,
        onAction: opts?.onAction,
      });
      if (toastTimerRef.current !== null) window.clearTimeout(toastTimerRef.current);
      toastTimerRef.current = window.setTimeout(() => {
        setToast((cur) => (cur?.id === id ? null : cur));
        toastTimerRef.current = null;
      }, opts?.durationMs ?? 3600);
    },
    [],
  );

  const boot = useCallback(async () => {
    setBootState('loading');
    setBootError('');
    try {
      const data = await ahaClient.connectAndBootstrap();
      setAgents(data.agents ?? []);
      setCustomAgents(data.customAgents ?? []);
      setModelPrefs(data.modelPrefs ?? EMPTY_PREFS);
      setDraftsByKey(data.drafts ?? {});
      setSessions([...(data.sessions ?? [])].sort((a, b) => b.updatedAt - a.updatedAt));
      setNativeSessions(data.native ?? []);
      const ws = data.workspaces ?? [];
      setWorkspaces(ws);
      setSelectedCwd((prev) => prev || data.defaultCwd || ws[0] || '');
      setUpdateStatus(data.update ?? null);
      setProcessSettings(data.processSettings ?? DEFAULT_PROCESS_SETTINGS);
      setBootState('ready');
    } catch (err) {
      setBootError(err instanceof Error ? err.message : String(err));
      setBootState('error');
    }
  }, []);

  const resyncSessionEvents = useCallback((sessionId: string) => {
    if (resyncingRef.current.has(sessionId)) return;
    resyncingRef.current.add(sessionId);
    ahaClient
      .getSessionEvents(sessionId, 0)
      .then(({ session, events }) => {
        if (session) setSessions((prev) => upsertSession(prev, session));
        setEventsBySession((prev) => ({
          ...prev,
          [sessionId]: mergeEvents(prev[sessionId] ?? [], events ?? []),
        }));
      })
      .catch(() => {})
      .finally(() => {
        resyncingRef.current.delete(sessionId);
      });
  }, []);

  useEffect(() => {
    const offTransport = ahaClient.onTransport(setTransport);
    const offAgents = ahaClient.onAgentsUpdated((nextAgents) => {
      setAgents(nextAgents);
    });
    const offUpdate = ahaClient.onUpdateStatus((nextUpdate) => {
      setUpdateStatus(nextUpdate);
    });
    const offHint = ahaClient.onToolHint((hint) => {
      if (hint.view === 'aux' || hint.view === 'workbench' || hint.view === 'tasks') {
        setViewMode(hint.view);
      }
      if (hint.view === 'tasks') setTaskHint(typeof hint.taskId === 'string' ? hint.taskId : undefined);
      if (hint.view === 'tasks') setRunHint(typeof hint.runId === 'string' ? hint.runId : undefined);
      if (typeof hint.conversationId === 'string' && hint.conversationId) {
        setInitialConversationId(hint.conversationId);
      }
      if (typeof hint.sessionId === 'string' && hint.sessionId) {
        setActiveSessionId(hint.sessionId);
      }
      if (typeof hint.cwd === 'string' && hint.cwd) {
        setSelectedCwd(hint.cwd);
      }
    });
    const offPush = ahaClient.onPush((msg: PushMessage) => {
      if ('patch' in msg && msg.patch) {
        const patch = msg.patch;
        setSessions((prev) => upsertSession(prev, patch));
        setWorkspaces((prev) => (patch.cwd && !prev.includes(patch.cwd) ? [patch.cwd, ...prev] : prev));
        return;
      }
      if ('event' in msg && msg.event) {
        setEventsBySession((prev) => {
          const applied = applyLiveEvent(prev[msg.sessionId] ?? [], msg);
          if (applied.needsResync) {
            queueMicrotask(() => resyncSessionEvents(msg.sessionId));
          }
          if (applied.events === prev[msg.sessionId]) return prev;
          return {
            ...prev,
            [msg.sessionId]: applied.events,
          };
        });
        if (msg.event.type === 'status') {
          const nextStatus = msg.event.status;
          setSessions((prev) =>
            prev.map((s) => (s.id === msg.sessionId ? { ...s, status: nextStatus, updatedAt: msg.ts } : s)),
          );
        }
      }
    });

    void boot();

    return () => {
      offTransport();
      offAgents();
      offUpdate();
      offHint();
      offPush();
      ahaClient.dispose();
    };
  }, [boot, resyncSessionEvents]);

  // Flush pending undo-deletes and dirty drafts on page unload / unmount
  useEffect(() => {
    const flushAll = () => {
      for (const [id, entry] of pendingDeletesRef.current.entries()) {
        window.clearTimeout(entry.timer);
        void ahaClient.deleteSession(id).catch(() => {});
      }
      pendingDeletesRef.current.clear();

      for (const [key, timer] of draftTimersRef.current.entries()) {
        window.clearTimeout(timer);
        const text = dirtyDraftsRef.current.get(key);
        if (text !== undefined) {
          void ahaClient.saveDraft(key, text).catch(() => {});
        }
      }
      draftTimersRef.current.clear();
      dirtyDraftsRef.current.clear();
    };

    window.addEventListener('beforeunload', flushAll);
    return () => {
      window.removeEventListener('beforeunload', flushAll);
      flushAll();
    };
  }, []);

  // Load historical events when selecting a session for the first time
  useEffect(() => {
    if (!activeSessionId || loadedSessionsRef.current.has(activeSessionId)) return;
    loadedSessionsRef.current.add(activeSessionId);
    let cancelled = false;
    ahaClient
      .getSessionEvents(activeSessionId, 0)
      .then(({ session, events }) => {
        if (cancelled) return;
        if (session) setSessions((prev) => upsertSession(prev, session));
        setEventsBySession((prev) => ({
          ...prev,
          [activeSessionId]: mergeEvents(prev[activeSessionId] ?? [], events ?? []),
        }));
      })
      .catch((err) => {
        loadedSessionsRef.current.delete(activeSessionId);
        if (!cancelled) {
          showToast(`加载会话历史失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      });
    return () => {
      cancelled = true;
    };
  }, [activeSessionId, showToast]);

  const handleDraftChange = useCallback((key: string, text: string) => {
    setDraftsByKey((prev) => {
      if (prev[key] === text) return prev;
      return { ...prev, [key]: text };
    });
    dirtyDraftsRef.current.set(key, text);
    const existing = draftTimersRef.current.get(key);
    if (existing !== undefined) window.clearTimeout(existing);
    const timer = window.setTimeout(() => {
      draftTimersRef.current.delete(key);
      const latest = dirtyDraftsRef.current.get(key) ?? '';
      dirtyDraftsRef.current.delete(key);
      void ahaClient.saveDraft(key, latest).catch(() => {});
    }, 400);
    draftTimersRef.current.set(key, timer);
  }, []);

  const handleSelectCwd = useCallback((cwd: string) => {
    setSelectedCwd(cwd);
    setWorkspaces((prev) => (cwd && !prev.includes(cwd) ? [cwd, ...prev] : prev));
  }, []);

  const handleCreateSession = useCallback(
    async (input: CreateSessionInput) => {
      try {
        const session = await ahaClient.createSession(input);
        loadedSessionsRef.current.add(session.id);
        setSessions((prev) => upsertSession(prev, session));
        setWorkspaces((prev) =>
          session.cwd && !prev.includes(session.cwd) ? [session.cwd, ...prev] : prev,
        );
        setActiveSessionId(session.id);
        if (input.modelId && input.modelId !== 'default') {
          ahaClient
            .recordRecentModel(input.agentId, input.modelId)
            .then((prefs) => setModelPrefs(prefs))
            .catch(() => {});
        }
      } catch (err) {
        showToast(`创建会话失败: ${err instanceof Error ? err.message : String(err)}`);
        throw err;
      }
    },
    [showToast],
  );

  const handleSessionPatched = useCallback((session: SessionRecord) => {
    setSessions((prev) => upsertSession(prev, session));
    const usedModel = session.effectiveModel || session.modelId;
    if (usedModel && usedModel !== 'default') {
      setModelPrefs((prev) => {
        const cur = prev.recents?.[session.agentId] ?? [];
        if (cur[0] === usedModel) return prev;
        const nextList = [usedModel, ...cur.filter((m) => m !== usedModel)].slice(0, 8);
        return {
          ...prev,
          recents: { ...prev.recents, [session.agentId]: nextList },
        };
      });
    }
  }, []);

  const handleUpdateSession = useCallback(
    async (id: string, patch: { title?: string; archived?: boolean }) => {
      try {
        const updated = await ahaClient.updateSession(id, patch);
        setSessions((prev) => upsertSession(prev, updated));
        if (patch.archived === true) {
          setActiveSessionId((cur) => (cur === id ? null : cur));
          showToast(`已归档会话「${updated.title}」`);
        } else if (patch.archived === false) {
          showToast(`已取消归档「${updated.title}」`);
        } else if (patch.title) {
          showToast('会话已重命名');
        }
      } catch (err) {
        showToast(`更新会话失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const finalizeDeleteSession = useCallback(
    async (id: string) => {
      pendingDeletesRef.current.delete(id);
      setPendingDeleteIds((prev) => prev.filter((x) => x !== id));
      try {
        await ahaClient.deleteSession(id);
        setSessions((prev) => prev.filter((s) => s.id !== id));
        setEventsBySession((prev) => {
          const next = { ...prev };
          delete next[id];
          return next;
        });
        loadedSessionsRef.current.delete(id);
      } catch (err) {
        showToast(`删除会话失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const handleRequestDeleteSession = useCallback(
    (session: SessionRecord) => {
      const existing = pendingDeletesRef.current.get(session.id);
      if (existing) window.clearTimeout(existing.timer);

      setPendingDeleteIds((prev) => (prev.includes(session.id) ? prev : [...prev, session.id]));
      setActiveSessionId((prev) => (prev === session.id ? null : prev));

      const timer = window.setTimeout(() => {
        void finalizeDeleteSession(session.id);
      }, 6000);

      pendingDeletesRef.current.set(session.id, { session, timer });

      showToast(`已删除会话「${session.title}」`, {
        durationMs: 6000,
        actionLabel: '撤销',
        onAction: () => {
          const entry = pendingDeletesRef.current.get(session.id);
          if (!entry) return;
          window.clearTimeout(entry.timer);
          pendingDeletesRef.current.delete(session.id);
          setPendingDeleteIds((prev) => prev.filter((x) => x !== session.id));
          showToast(`已撤销删除「${entry.session.title}」`, { durationMs: 2400 });
        },
      });
    },
    [finalizeDeleteSession, showToast],
  );

  const handleToggleFavoriteModel = useCallback(
    async (agentId: string, modelId: string, favorite: boolean) => {
      // Optimistic update
      setModelPrefs((prev) => {
        const cur = prev.favorites?.[agentId] ?? [];
        const nextList = favorite
          ? [modelId, ...cur.filter((m) => m !== modelId)]
          : cur.filter((m) => m !== modelId);
        return {
          ...prev,
          favorites: { ...prev.favorites, [agentId]: nextList },
        };
      });
      try {
        const prefs = await ahaClient.setFavoriteModel(agentId, modelId, favorite);
        setModelPrefs(prefs);
      } catch (err) {
        showToast(`更新模型收藏失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const handleProbeAgent = useCallback(
    async (id: string) => {
      try {
        await ahaClient.probeAgent(id);
        const next = await ahaClient.getAgents();
        setAgents(next);
        showToast(`已触发 ${id} 模型刷新`);
      } catch (err) {
        showToast(`刷新模型失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const handleProbeAllAgents = useCallback(async () => {
    try {
      await ahaClient.probeAgent('all');
      const next = await ahaClient.getAgents();
      setAgents(next);
      showToast('已触发所有已安装 CLI 模型探测');
    } catch (err) {
      showToast(`刷新模型失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [showToast]);

  const handleRefreshNative = useCallback(async () => {
    try {
      const list = await ahaClient.getNativeSessions();
      setNativeSessions(list);
    } catch (err) {
      showToast(`刷新原生对话失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [showToast]);

  const handleSendContextBack = useCallback(
    async (text: string) => {
      const res = await ahaClient.sendContextToHost(text);
      if (res.ok) {
        showToast(`已将结论附加到 ${ahaClient.nativeHostName} 下一条消息的上下文中`);
      } else {
        showToast(res.reason || '发送上下文失败');
      }
    },
    [showToast],
  );

  const handleAgentsAndCustomChanged = useCallback(
    (nextAgents: AgentDescriptor[], nextCustom: CustomAgentConfig[]) => {
      setAgents(nextAgents);
      setCustomAgents(nextCustom);
    },
    [],
  );

  const handleCheckUpdates = useCallback(async () => {
    try {
      const next = await ahaClient.checkForUpdates();
      setUpdateStatus(next);
      if (next.lastError) {
        showToast(`检查更新失败: ${next.lastError}`);
      } else if (next.updateAvailable) {
        const ver = next.latestVersion
          ? `v${next.latestVersion}`
          : next.latestCommit
            ? next.latestCommit.slice(0, 7)
            : '新版本';
        showToast(`发现新版本 ${ver}`);
      } else {
        showToast('当前已是最新版本');
      }
    } catch (err) {
      showToast(`检查更新失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [showToast]);

  const handleToggleAutoUpdate = useCallback(
    async (autoCheck: boolean) => {
      setUpdateStatus((prev) => (prev ? { ...prev, autoCheck } : prev));
      try {
        const next = await ahaClient.setUpdatePrefs(autoCheck);
        setUpdateStatus(next);
        showToast(autoCheck ? '已开启自动检测更新' : '已关闭自动检测更新');
      } catch (err) {
        setUpdateStatus((prev) => (prev ? { ...prev, autoCheck: !autoCheck } : prev));
        showToast(`保存更新设置失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const handleApplyUpdate = useCallback(async () => {
    try {
      const res = await ahaClient.applyUpdate();
      if (res.update) setUpdateStatus(res.update);
      if (res.ok) {
        showToast(res.message || `更新完成，请刷新 MCP 或重新打开 ${ahaClient.productName} 面板以生效`, {
          durationMs: 6000,
        });
      } else {
        showToast(res.message || res.update?.lastError || '更新失败', { durationMs: 5000 });
      }
    } catch (err) {
      showToast(`执行更新失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [showToast]);

  const handleReleaseSession = useCallback(
    async (id: string) => {
      try {
        const res = await ahaClient.releaseSession(id);
        if (res.session) setSessions((prev) => upsertSession(prev, res.session));
        showToast(
          res.released
            ? '已释放后台进程进入休眠，下次发送消息将自动唤醒'
            : '当前无活跃后台进程需要释放',
        );
      } catch (err) {
        showToast(`释放进程失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [showToast],
  );

  const handleReleaseAllIdle = useCallback(async () => {
    try {
      const res = await ahaClient.releaseAllIdleProcesses();
      if (Array.isArray(res.sessions)) {
        setSessions([...res.sessions].sort((a, b) => b.updatedAt - a.updatedAt));
      }
      showToast(
        res.releasedCount > 0
          ? `已释放 ${res.releasedCount} 个空闲 Agent 进程${res.remainingCount > 0 ? `（仍有 ${res.remainingCount} 个活跃）` : ''}`
          : '暂无可释放的空闲 Agent 进程',
      );
    } catch (err) {
      showToast(`释放空闲进程失败: ${err instanceof Error ? err.message : String(err)}`);
    }
  }, [showToast]);

  const handleUpdateProcessSettings = useCallback(
    async (patch: Partial<ProcessSettings>) => {
      const prevSnapshot = processSettings;
      setProcessSettings((cur) => ({ ...cur, ...patch }));
      try {
        const res = await ahaClient.setProcessSettings(patch);
        setProcessSettings(res.processSettings);
        showToast('进程释放设置已保存');
      } catch (err) {
        setProcessSettings(prevSnapshot);
        showToast(`保存进程设置失败: ${err instanceof Error ? err.message : String(err)}`);
      }
    },
    [processSettings, showToast],
  );

  const visibleSessions = useMemo(() => {
    if (pendingDeleteIds.length === 0) return sessions;
    const hidden = new Set(pendingDeleteIds);
    return sessions.filter((s) => !hidden.has(s.id));
  }, [sessions, pendingDeleteIds]);

  const activeRunnerCount = useMemo(
    () => sessions.filter((s) => s.runnerAlive).length,
    [sessions],
  );

  if (bootState === 'loading') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 10,
          color: 'var(--aha-fg-2)',
        }}
      >
        <BrandMark size={36} />
        <div>正在连接 Agent Handoff…</div>
      </div>
    );
  }

  if (bootState === 'error') {
    return (
      <div
        style={{
          width: '100%',
          height: '100%',
          display: 'flex',
          flexDirection: 'column',
          alignItems: 'center',
          justifyContent: 'center',
          gap: 12,
          padding: 24,
          textAlign: 'center',
        }}
      >
        <div style={{ fontWeight: 650, fontSize: 15 }}>无法连接到 Agent Handoff</div>
        <div className="aha-notice error" style={{ maxWidth: 480 }}>
          {bootError}
        </div>
        <button type="button" className="aha-btn aha-btn-primary" onClick={() => void boot()}>
          重试连接
        </button>
      </div>
    );
  }

  const canUpdateContext = ahaClient.canUpdateContext;

  return (
    <>
      {viewMode === 'tasks' ? (
        <TaskPanel agents={agents} sessions={visibleSessions} modelPrefs={modelPrefs} nativeSessions={nativeSessions}
          cwd={selectedCwd} native source={initialConversationId} taskHint={taskHint} runHint={runHint}
          onFavorite={handleToggleFavoriteModel} onProbe={handleProbeAgent} onToast={showToast} />
      ) : viewMode === 'aux' ? (
        <AuxHandoff
          agents={agents}
          sessions={visibleSessions}
          nativeSessions={nativeSessions}
          modelPrefs={modelPrefs}
          draftsByKey={draftsByKey}
          onDraftChange={handleDraftChange}
          selectedCwd={selectedCwd}
          onCwdChange={handleSelectCwd}
          onOpenFolderBrowser={() => setFolderBrowserOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
          updateAvailable={Boolean(updateStatus?.updateAvailable)}
          activeSessionId={activeSessionId}
          onSelectSession={setActiveSessionId}
          eventsBySession={eventsBySession}
          transport={transport}
          canUpdateContext={canUpdateContext}
          initialConversationId={initialConversationId}
          onCreateSession={handleCreateSession}
          onSessionPatched={handleSessionPatched}
          onToggleFavorite={handleToggleFavoriteModel}
          onProbeAgent={handleProbeAgent}
          onRefreshNative={handleRefreshNative}
          onSendContextBack={handleSendContextBack}
          onToast={showToast}
        />
      ) : (
        <Workbench
          agents={agents}
          sessions={visibleSessions}
          nativeSessions={nativeSessions}
          modelPrefs={modelPrefs}
          draftsByKey={draftsByKey}
          onDraftChange={handleDraftChange}
          workspaces={workspaces}
          selectedCwd={selectedCwd}
          onCwdChange={handleSelectCwd}
          onOpenFolderBrowser={() => setFolderBrowserOpen(true)}
          onOpenSettings={() => setSettingsOpen(true)}
          updateAvailable={Boolean(updateStatus?.updateAvailable)}
          activeSessionId={activeSessionId}
          onSelectSession={setActiveSessionId}
          eventsBySession={eventsBySession}
          transport={transport}
          canUpdateContext={canUpdateContext}
          onCreateSession={handleCreateSession}
          onUpdateSession={handleUpdateSession}
          onRequestDeleteSession={handleRequestDeleteSession}
          onSessionPatched={handleSessionPatched}
          onToggleFavorite={handleToggleFavoriteModel}
          onProbeAgent={handleProbeAgent}
          onProbeAllAgents={handleProbeAllAgents}
          onRefreshNative={handleRefreshNative}
          onSendContextBack={handleSendContextBack}
          activeRunnerCount={activeRunnerCount}
          onReleaseSession={handleReleaseSession}
          onReleaseAllIdle={handleReleaseAllIdle}
          onToast={showToast}
        />
      )}

      <FolderBrowserModal
        open={folderBrowserOpen}
        initialPath={selectedCwd}
        onSelect={handleSelectCwd}
        onClose={() => setFolderBrowserOpen(false)}
        onToast={showToast}
      />

      <SettingsModal
        open={settingsOpen}
        agents={agents}
        customAgents={customAgents}
        modelPrefs={modelPrefs}
        selectedCwd={selectedCwd}
        updateStatus={updateStatus}
        processSettings={processSettings}
        activeRunnerCount={activeRunnerCount}
        onClose={() => setSettingsOpen(false)}
        onProbeAgent={handleProbeAgent}
        onProbeAllAgents={handleProbeAllAgents}
        onFavorite={handleToggleFavoriteModel}
        onLaunchDefaultsSaved={setAgents}
        onAgentsAndCustomChanged={handleAgentsAndCustomChanged}
        onCheckUpdates={handleCheckUpdates}
        onToggleAutoUpdate={handleToggleAutoUpdate}
        onApplyUpdate={handleApplyUpdate}
        onUpdateProcessSettings={handleUpdateProcessSettings}
        onReleaseAllIdle={handleReleaseAllIdle}
        onToast={showToast}
      />

      {toast && (
        <div className="aha-toast">
          <span>{toast.message}</span>
          {toast.actionLabel && toast.onAction && (
            <button
              type="button"
              className="aha-btn aha-btn-primary aha-btn-xs"
              onClick={toast.onAction}
            >
              {toast.actionLabel}
            </button>
          )}
        </div>
      )}
    </>
  );
};
