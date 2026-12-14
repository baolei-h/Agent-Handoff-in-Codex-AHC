import React, { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import type { AgentDescriptor, ModelPrefs, NativeSessionInfo, PermissionMode, SessionRecord, StoredEvent, StreamEvent } from '../../../shared/types.ts';
import type { ManagedTask, TaskActivity, TaskMessage, TaskModel, TaskResult, TaskStatus, TaskSummary } from '../../../daemon/task-types.ts';
import { ahaClient } from '../lib/client.ts';
import { ModelPicker } from './ModelPicker.tsx';
import type { RunInput, RunNode, RunRole, RunView } from '../../../shared/run-types.ts';
import { BrandMark, Icon } from './Icon.tsx';

interface Props {
  agents: AgentDescriptor[];
  sessions: SessionRecord[];
  modelPrefs: ModelPrefs;
  nativeSessions: NativeSessionInfo[];
  cwd: string;
  source?: string;
  native?: boolean;
  compose?: boolean;
  taskHint?: string;
  runHint?: string;
  listHost?: HTMLElement | null;
  headerActions?: React.ReactNode;
  onListNavigate?: () => void;
  onFavorite: (agentId: string, modelId: string, favorite: boolean) => Promise<void>;
  onProbe: (agentId: string) => Promise<void>;
  onToast: (message: string) => void;
}

type TaskPage = {
  tasks: ManagedTask[];
  nextCursor: number | null;
  settings: { workspaceRoots: string[]; maxConcurrent: number; settingsError?: string };
};

const labels: Record<TaskStatus, string> = {
  queued: '排队', running: '运行中', waiting_approval: '待审批', cancelling: '正在取消',
  succeeded: '成功', failed: '失败', cancelled: '已取消', timed_out: '超时', interrupted: '已中断',
};
const roles: Record<RunRole, string> = { analysis: '分析', summary: '汇总', implement: '实现', review: '审查', verify: '验证' };
const stateLabel = (value: string) => labels[value as TaskStatus] ?? ({ pending: '等待依赖', blocked: '依赖失败' }[value] || value);
const messageLabels: Record<TaskMessage['status'], string> = {
  queued: '待发送', interrupting: '等待当前轮中断', sending: '处理中', processed: '已处理',
  withdrawn: '已撤回', not_sent: '未发送', incomplete: '处理未完成',
};
const activityLabels: Record<string, string> = {
  pending: '等待中', starting: '启动中', running: '运行中', waiting_approval: '待审批', ready: '等待下一轮',
  stopped: '已停止', error: '出错', in_progress: '进行中', completed: '已完成', failed: '失败',
  cancelled: '已中断', canceled: '已中断', end_turn: '已完成', success: '已完成',
};
type Approval = Extract<StreamEvent, { type: 'approval_request' }>;

const statusIcons: Record<string, React.ComponentProps<typeof Icon>['name']> = {
  queued: 'clock', running: 'play', waiting_approval: 'shield', cancelling: 'stop',
  succeeded: 'check', failed: 'alert', timed_out: 'clock', interrupted: 'stop', blocked: 'alert',
};

function TaskStatusIcon({ status }: { status: string }) {
  return <span className="aha-task-status-icon" data-status={status}><Icon name={statusIcons[status] ?? 'circle'} /></span>;
}

function nodeLabel(node: RunNode) {
  return node.role === 'analysis' ? `分析 ${node.id.split('-').at(-1)}` : roles[node.role];
}

function RunProgress({ run, taskId }: { run: RunView; taskId?: string }) {
  if (run.kind === 'parallel') {
    const analyses = run.nodes.filter(({ role }) => role === 'analysis');
    const completed = analyses.filter(({ status }) => status === 'succeeded').length;
    const summary = run.nodes.find(({ role }) => role === 'summary');
    return <div className="aha-run-progress" role="group" aria-label="协作进度">
      <span><Icon name="delegate" />分析 {completed}/{analyses.length}</span>
      {summary && <span><TaskStatusIcon status={summary.status} />汇总 · {stateLabel(summary.status)}</span>}
    </div>;
  }
  return <ol className="aha-run-steps" aria-label="协作进度">
    {run.nodes.map((node) => {
      const current = taskId ? node.taskId === taskId
        : ['queued', 'running', 'waiting_approval', 'cancelling'].includes(node.status);
      return <li key={node.id} aria-current={current ? 'step' : undefined}>
        <div className="aha-run-step">
          <TaskStatusIcon status={node.status} />
          <span><strong>{nodeLabel(node)}</strong><small>{stateLabel(node.status)}</small></span>
        </div>
      </li>;
    })}
  </ol>;
}

function activityText(event: StreamEvent, toolTitles: ReadonlyMap<string, string>): string {
  switch (event.type) {
    case 'turn_start': return '开始处理消息';
    case 'turn_done': return `本轮结束 · ${activityLabels[event.stopReason ?? ''] ?? event.stopReason ?? 'Agent 未报告原因'}`;
    case 'status': return activityLabels[event.status] ?? event.status;
    case 'tool_start': return `工具 · ${event.title}`;
    case 'tool_update': return `工具 · ${event.title ?? toolTitles.get(event.id) ?? event.id}${event.status ? ` · ${activityLabels[event.status] ?? event.status}` : ''}`;
    case 'plan': return event.entries.map(({ content, status }) => `${content}${status ? ` · ${activityLabels[status] ?? status}` : ''}`).join('\n');
    case 'task_progress': return event.text;
    case 'approval_request': return `待审批 · ${event.title}`;
    case 'approval_resolved': return '审批已处理';
    case 'error': return event.message;
    default: return '';
  }
}

function inWorkspace(root: string, cwd: string): boolean {
  const normalize = (value: string) => {
    const clean = value.replaceAll('\\', '/').replace(/\/+$/, '');
    return /^[a-z]:|^\/\//i.test(clean) ? clean.toLowerCase() : clean;
  };
  const parent = normalize(root);
  const child = normalize(cwd);
  return child === parent || child.startsWith(parent + '/');
}

async function taskCall<T>(name: string, body: unknown): Promise<T> {
  return ahaClient.api('POST', `/api/tasks/${name}`, body);
}

export function TaskPanel({ agents, sessions, modelPrefs, nativeSessions, cwd, source, native, compose,
  taskHint, runHint, listHost, headerActions, onListNavigate, onFavorite, onProbe, onToast }: Props) {
  const [page, setPage] = useState<TaskPage>();
  const [history, setHistory] = useState<ManagedTask[]>([]);
  const [cursor, setCursor] = useState<number | null>();
  const [selected, setSelected] = useState(taskHint ?? '');
  const [creating, setCreating] = useState(compose ?? (!taskHint && !runHint));
  const [tab, setTab] = useState<'current' | 'history'>('current');
  const [runs, setRuns] = useState<RunView[]>([]);
  const [runId, setRunId] = useState(runHint ?? '');
  const [mode, setMode] = useState<'single' | RunInput['kind']>('single');
  const [workers, setWorkers] = useState(3);
  const [reviewer, setReviewer] = useState('');
  const [verifier, setVerifier] = useState('');
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [focusedTask, setFocusedTask] = useState<ManagedTask>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const [workspace, setWorkspace] = useState(cwd);
  const [nativeId, setNativeId] = useState(source ?? '');
  const [agentId, setAgentId] = useState('');
  const [modelOverride, setModelOverride] = useState<TaskModel>();
  const [permissionOverride, setPermissionOverride] = useState<PermissionMode>();
  const [parent, setParent] = useState<string>();
  const [prompt, setPrompt] = useState('');
  const [follow, setFollow] = useState('');
  const [requestId, setRequestId] = useState(() => crypto.randomUUID());
  const [followId, setFollowId] = useState(() => crypto.randomUUID());
  const catalog = agents.filter((agent) => agent.installed);
  const agent = catalog.find((item) => item.id === agentId) ?? catalog[0];
  const launchDefaults = agent?.launchDefaults;
  const modelSelection = modelOverride ?? launchDefaults;
  const rows = [...page?.tasks ?? [], ...history.filter((item) => !page?.tasks.some((task) => task.taskId === item.taskId))];
  const task = rows.find((item) => item.taskId === selected) ?? (focusedTask?.taskId === selected ? focusedTask : undefined);
  const run = runs.find((item) => item.runId === runId);
  const linkedRun = task ? runs.find((item) => item.nodes.some((node) => node.taskId === task.taskId)) : undefined;
  const linkedNode = linkedRun?.nodes.find((node) => node.taskId === task?.taskId);
  const inRun = new Set(runs.flatMap((item) => item.nodes.map((node) => node.taskId)));
  const scope = native ? nativeId : source;
  const scoped = (item: { cwd: string; sourceSessionId: string }) =>
    (!cwd || native || inWorkspace(cwd, item.cwd)) && (!scope || item.sourceSessionId === scope);
  const groupRows = runs.filter((item) => scoped(item) &&
    (tab === 'history' ? ['succeeded', 'failed', 'cancelled'].includes(item.status)
      : ['running', 'cancelling'].includes(item.status) || item.runId === runId));
  const taskRows = rows.filter((item) => !inRun.has(item.taskId) &&
    (tab === 'history' ? item.latestForSession && Boolean(item.finishedAt)
      : scoped(item) && !item.archived && (!item.finishedAt || item.taskId === selected)));
  const session = sessions.find((item) => item.id === task?.sessionId);
  const taskAgent = agents.find((item) => item.id === task?.agentId);
  const done = Boolean(task?.finishedAt);
  const allowed = page?.settings.workspaceRoots.some((root) => inWorkspace(root, workspace));
  const [events, setEvents] = useState<StoredEvent[]>([]);
  const [detail, setDetail] = useState<TaskActivity>();
  const [approvals, setApprovals] = useState<Approval[]>([]);
  const [activityError, setActivityError] = useState('');
  const [result, setResult] = useState<TaskResult | null>(null);

  const refresh = async () => {
    const [tasks, groups] = await Promise.all([
      ahaClient.api<TaskPage>('GET', '/api/tasks'),
      ahaClient.api<{ runs: RunView[] }>('GET', '/api/runs'),
    ]);
    setPage(tasks);
    setRuns(groups.runs);
    setError('');
  };
  useEffect(() => {
    let live = true;
    let timer: number;
    const poll = async () => {
      try {
        const [data, groups] = await Promise.all([
          ahaClient.api<TaskPage>('GET', '/api/tasks'),
          ahaClient.api<{ runs: RunView[] }>('GET', '/api/runs'),
        ]);
        if (live) { setPage(data); setRuns(groups.runs); setError(''); }
      } catch (e) { if (live) setError((e as Error).message); }
      if (live) timer = window.setTimeout(poll, 1500);
    };
    void poll();
    return () => { live = false; clearTimeout(timer); };
  }, []);

  useEffect(() => { if (taskHint) { setSelected(taskHint); setCreating(false); } }, [taskHint]);
  useEffect(() => { if (runHint) { setRunId(runHint); setSelected(''); setCreating(false); } }, [runHint]);
  useEffect(() => {
    if (!selected || rows.some((item) => item.taskId === selected)) return;
    let live = true;
    void taskCall<TaskSummary>('aha_task_status', { taskId: selected })
      .then((item) => { if (live) setFocusedTask({ ...item, latestForSession: false }); }).catch(() => undefined);
    return () => { live = false; };
  }, [selected, page]);
  useEffect(() => { if (compose) setCreating(true); }, [compose, source]);
  useEffect(() => { setWorkspace(cwd); }, [cwd]);
  useEffect(() => { if (source) setNativeId(source); }, [source]);
  useEffect(() => {
    setConfirmDelete(false);
    setFollow('');
    setFollowId(crypto.randomUUID());
  }, [selected]);
  useEffect(() => {
    setEvents([]);
    setDetail(undefined);
    setApprovals([]);
    setActivityError('');
    setResult(null);
    if (!task) return;
    const { taskId, sessionId } = task;
    let live = true;
    let loading = false;
    let ended = false;
    let after = 0;
    let timer: number;
    let expedited = false;
    const pending = new Map<string, Approval>();
    const schedule = (delay: number) => {
      if (expedited && delay > 0) return;
      clearTimeout(timer);
      expedited = delay <= 150;
      if (live && !ended) timer = window.setTimeout(() => {
        expedited = false;
        void load();
      }, delay);
    };
    const load = async () => {
      if (loading || !live || ended) return;
      loading = true;
      let delay = 1200;
      try {
        const data = await taskCall<TaskActivity>('activity', { taskId, after });
        if (!live) return;
        after = data.nextCursor;
        setDetail(data);
        setActivityError('');
        if (data.events.length) {
          setEvents((old) => [...old, ...data.events].slice(-100));
          for (const { event } of data.events) {
            if (event.type === 'approval_request') pending.set(event.id, event);
            if (event.type === 'approval_resolved') pending.delete(event.id);
          }
        }
        setApprovals(data.task.finishedAt ? [] : [...pending.values()]);
        if (data.hasMore) {
          delay = 0;
        } else if (data.task.finishedAt) {
          let offset: number | null = 0;
          let combined: TaskResult | null = null;
          while (offset !== null && live) {
            const data: { result: (TaskResult & { nextOffset: number | null }) | null } =
              await taskCall('aha_task_result', { taskId, offset });
            if (!data.result) break;
            const previous = combined as TaskResult | null;
            combined = { ...data.result, text: (previous?.text ?? '') + data.result.text };
            offset = data.result.nextOffset;
          }
          if (live) setResult(combined);
          ended = true;
        }
      } catch (e) {
        if (live) setActivityError((e as Error).message);
      } finally {
        loading = false;
        schedule(delay);
      }
    };
    const unsubscribe = ahaClient.onPush((message) => {
      if (message.sessionId === sessionId && !loading) schedule(150);
    });
    void load();
    return () => { live = false; clearTimeout(timer); unsubscribe(); };
  }, [task?.taskId, task?.sessionId]);

  const action = async (run: () => Promise<unknown>) => {
    setBusy(true);
    try { await run(); await refresh(); } catch (e) { onToast((e as Error).message); }
    finally { setBusy(false); }
  };

  const toolTitles = new Map(events.flatMap(({ event }) => event.type === 'tool_start' ? [[event.id, event.title] as const] : []));
  const output = result?.text || detail?.preview;
  const sendFollow = (interrupt: boolean) => {
    if (!task || !follow.trim() || busy) return;
    void action(async () => {
      const input = { taskId: task.taskId, requestId: followId, prompt: follow };
      if (!done) {
        await taskCall('message', { ...input, mode: interrupt ? 'interrupt' : 'queue' });
      } else {
        const next = await taskCall<TaskSummary>('continue', input);
        setSelected(next.taskId);
      }
      setFollow('');
      setFollowId(crypto.randomUUID());
    });
  };
  const selectRun = (id: string) => { setRunId(id); setSelected(''); setCreating(false); };
  const selectTask = (id: string) => { setSelected(id); setCreating(false); };
  const canInterrupt = task && !done && task.status !== 'queued';
  const sendDisabled = busy || !follow.trim();
  const interruptDisabled = sendDisabled || detail?.messages.some(({ status }) => status === 'interrupting');
  const list = (
    <div className="aha-task-list">
      <div className="aha-view-tabs" role="group" aria-label="任务范围">
        <button type="button" aria-pressed={tab === 'current'} onClick={() => setTab('current')}>当前运行</button>
        <button type="button" aria-pressed={tab === 'history'} onClick={() => setTab('history')}>历史会话</button>
      </div>
      <div className="aha-task-rows">
        {groupRows.map((item) => {
          const status = item.status === 'running' && item.nodes.some((node) => node.pendingApprovals > 0)
            ? 'waiting_approval' : item.status;
          const completed = item.nodes.filter((node) => node.status === 'succeeded').length;
          return (
            <button className="aha-task-row" type="button" key={item.runId} title={item.title}
              aria-current={!creating && (linkedRun ?? run)?.runId === item.runId ? 'true' : undefined}
              onClick={() => { selectRun(item.runId); onListNavigate?.(); }}>
              <TaskStatusIcon status={status} />
              <span className="aha-task-row-copy">
                <strong>{item.title || (item.kind === 'parallel' ? '分析与汇总' : '实现 → 审查 → 验证')}</strong>
                <small>{stateLabel(status)} · {completed}/{item.nodes.length} 节点</small>
              </span>
            </button>
          );
        })}
        {taskRows.map((item) => (
          <button key={item.taskId} title={`${item.cwd}\n来源 ${item.sourceSessionId}`} type="button"
            className="aha-task-row" aria-current={selected === item.taskId && !creating ? 'true' : undefined}
            onClick={() => { setRunId(''); selectTask(item.taskId); onListNavigate?.(); }}>
            <TaskStatusIcon status={item.status} />
            <span className="aha-task-row-copy">
              <strong>{agents.find((a) => a.id === item.agentId)?.name ?? item.agentId} · {item.effectiveModel ?? item.modelId}</strong>
              <small>{item.archived ? '已归档 · ' : ''}{labels[item.status]} · {item.taskId.slice(0, 8)}{item.pendingApprovals ? ` · ${item.pendingApprovals} 项待审` : ''}</small>
            </span>
          </button>
        ))}
        {tab === 'history' && (cursor ?? (cursor === undefined ? page?.nextCursor : null)) && <button className="aha-btn aha-btn-ghost aha-btn-sm" onClick={() => void action(async () => {
          const data = await ahaClient.api<TaskPage>('GET', `/api/tasks?before=${cursor ?? page?.nextCursor}`);
          setHistory((old) => [...old, ...data.tasks]);
          setCursor(data.nextCursor);
        })}>更多任务</button>}
        {page && !taskRows.length && !groupRows.length && <small className="aha-task-empty">{tab === 'current' ? '当前没有子任务运行' : '暂无历史会话'}</small>}
      </div>
    </div>
  );

  return (
    <section className="aha-task-panel" aria-label="子任务">
      <header className="aha-task-header">
        <div className="aha-task-breadcrumb">
          {native && <BrandMark size={22} />}
          <span>子任务</span>
          {!creating && (linkedRun || run) && <>
            <Icon name="chevron" size={12} />
            {linkedRun ? <button type="button" className="aha-btn aha-btn-ghost aha-btn-sm"
              aria-label="返回协作运行" onClick={() => selectRun(linkedRun.runId)}>协作运行</button> : <span>协作运行</span>}
          </>}
        </div>
        {native && <button type="button" className="aha-btn aha-btn-ghost aha-btn-sm"
          onClick={() => { setParent(undefined); setCreating(true); }}><Icon name="delegate" />委派任务</button>}
        {headerActions}
      </header>
      {listHost ? createPortal(list, listHost) : native ? list : null}
      <div className="aha-task-scroll">
      {error && <div className="aha-task-form"><div className="aha-notice error" role="alert">{error}</div></div>}
      {creating ? (
        <form className="aha-task-form" onSubmit={(e) => {
          e.preventDefault();
          if (!agent || !allowed) return;
          void action(async () => {
            if (mode !== 'single' && !parent) {
              const item = { agentId: agent.id, ...modelOverride, permissionMode: permissionOverride };
              const common = { requestId, cwd: workspace, sourceSessionId: (native ? nativeId : source) || (native ? 'native:unlinked' : 'workbench'), prompt };
              const spec: RunInput = mode === 'parallel'
                ? { ...common, kind: 'parallel', analysts: Array.from({ length: workers }, () => item), summary: { agentId: reviewer || agent.id } }
                : { ...common, kind: 'pipeline', implement: item, review: { agentId: reviewer || agent.id }, verify: { agentId: verifier || agent.id } };
              const created = await ahaClient.api<RunView>('POST', '/api/runs/start', spec);
              setRequestId(crypto.randomUUID()); setPrompt(''); setTab('current'); selectRun(created.runId);
              return;
            }
            const next = await taskCall<TaskSummary>('delegate', {
              requestId, agentId: agent.id, cwd: workspace, ...modelOverride, permissionMode: permissionOverride,
              parentTaskId: parent,
              sourceSessionId: parent ? undefined : native ? nativeId || 'native:unlinked' : source || 'workbench', prompt,
            });
            setPrompt(''); setRequestId(crypto.randomUUID()); setRunId(''); setTab('current'); selectTask(next.taskId);
          });
        }}>
          <h2 className="aha-task-title">委派任务</h2>
          {!parent && <label>流程<select className="aha-input" value={mode} onChange={(e) => {
            setMode(e.target.value as typeof mode); setRequestId(crypto.randomUUID());
          }}><option value="single">单个任务</option><option value="parallel">并行分析后汇总</option><option value="pipeline">实现 → 审查 → 验证</option></select></label>}
          {parent && <small>从任务 {parent.slice(0, 8)} 在新会话续跑</small>}
          {native && <label>来源会话<select className="aha-input" value={nativeId}
            onChange={(e) => setNativeId(e.target.value)}>
            <option value="">未指定</option>
            {nativeId && !nativeSessions.some((item) => item.conversationId === nativeId) && <option value={nativeId}>{nativeId}</option>}
            {nativeSessions.map((item) => <option key={item.conversationId} value={item.conversationId}>{item.title || item.conversationId}</option>)}
          </select></label>}
          <label>工作目录<input className="aha-input" required value={workspace} onChange={(e) => setWorkspace(e.target.value)} /></label>
          {page && !allowed && <div className="aha-notice">
            {page.settings.settingsError ?? '此目录尚未加入调度白名单。'}
            <button className="aha-btn aha-btn-sm" type="button" disabled={busy || !workspace.trim()}
              onClick={() => void action(async () => {
                await taskCall('workspace', { cwd: workspace });
              })}>允许此目录</button>
          </div>}
          <label>Agent<select className="aha-input" value={agent?.id ?? ''} onChange={(e) => {
            setAgentId(e.target.value); setModelOverride(undefined); setPermissionOverride(undefined);
          }}>{catalog.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
          <ModelPicker agent={agent} modelId={modelSelection?.modelId ?? 'default'} effort={modelSelection?.effort}
            modelPrefs={modelPrefs} onToggleFavorite={onFavorite} onProbeAgent={onProbe}
            onChange={(modelId, effort) => setModelOverride({ modelId, effort })} />
          {mode === 'parallel' && !parent && <label>分析任务数<input className="aha-input" type="number" min={2}
            value={workers} onChange={(e) => setWorkers(Number(e.target.value))} /></label>}
          {mode !== 'single' && !parent && <label>{mode === 'parallel' ? '汇总 Agent' : '审查 Agent'}<select className="aha-input" value={reviewer} onChange={(e) => setReviewer(e.target.value)}>
            <option value="">跟随首个 Agent</option>{catalog.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>}
          {mode === 'pipeline' && !parent && <label>验证 Agent<select className="aha-input" value={verifier} onChange={(e) => setVerifier(e.target.value)}>
            <option value="">跟随实现 Agent</option>{catalog.map((item) => <option key={item.id} value={item.id}>{item.name}</option>)}
          </select></label>}
          {mode !== 'single' && !parent && <small>其余节点使用各自 Agent 的启动默认值。{mode === 'parallel' && '并行分析从 Git 跟踪文件创建独立副本。'}</small>}
          <label>权限模式<select className="aha-input" value={permissionOverride ?? ''}
            onChange={(e) => setPermissionOverride((e.target.value || undefined) as PermissionMode | undefined)}>
            <option value="">跟随启动默认值 · {launchDefaults?.permissionMode ?? 'ask'}</option>
            <option value="ask">Ask · 需要审批时询问</option>
            <option value="auto-edit">Auto Edit · 自动批准编辑</option>
            <option value="yolo">YOLO · 自动批准子 Agent 工具请求</option>
          </select></label>
          <label>任务与必要上下文<textarea className="aha-input" rows={6} required value={prompt}
            onChange={(e) => { setPrompt(e.target.value); setRequestId(crypto.randomUUID()); }} /></label>
          <button className="aha-btn aha-btn-primary" disabled={busy || !agent || !allowed || !prompt.trim()}>派发任务</button>
        </form>
      ) : task ? (
        <div className="aha-task-form aha-task-detail">
          <div className="aha-task-heading">
            <h2 className="aha-task-title">{linkedRun?.title || taskAgent?.name || task.agentId}</h2>
            {!done && <button type="button" className="aha-btn aha-btn-ghost aha-btn-sm"
              disabled={busy || task.status === 'cancelling'}
              onClick={() => void action(async () => { await taskCall('aha_task_cancel', { taskId: task.taskId }); })}>
              <Icon name="stop" size={14} />取消任务
            </button>}
          </div>
          {linkedRun && <RunProgress run={linkedRun} taskId={task.taskId} />}
          <div className="aha-task-meta">
            <span className="aha-task-state">
              <TaskStatusIcon status={task.status} />
              {linkedNode && <span>{nodeLabel(linkedNode)} · {taskAgent?.name ?? task.agentId}</span>}
              <strong>{labels[task.status]}</strong>
            </span>
            <small>{task.permissionMode}{task.startedAt ? ` · ${Math.round(((task.finishedAt ?? Date.now()) - task.startedAt) / 1000)} 秒` : ''}</small>
          </div>
          <div className="aha-task-config">
            {task.latestForSession && <div className="aha-task-model">
              <span>{task.status === 'queued' ? '本轮模型' : '下一轮模型'}</span>
              <ModelPicker agent={taskAgent} modelPrefs={modelPrefs}
                modelId={task.nextModel?.modelId ?? task.modelId} effort={task.nextModel ? task.nextModel.effort : task.effort}
                onToggleFavorite={onFavorite} onProbeAgent={onProbe} disabled={busy}
                onChange={(model, level) => action(async () => { await ahaClient.api('PATCH', '/api/tasks/model', { taskId: task.taskId, modelId: model, effort: level }); })} />
            </div>}
            <details className="aha-task-facts">
              <summary><Icon name="chevron" size={12} />任务信息</summary>
              <dl>
                <dt>所选模型</dt><dd>{task.modelId}{task.effort ? ` · ${task.effort}` : ''}</dd>
                <dt>实际模型</dt><dd>{task.effectiveModel ?? (!done ? session?.effectiveModel : undefined) ?? '等待 Agent 上报'}{task.effectiveEffort ? ` · ${task.effectiveEffort}` : ''}</dd>
                <dt>工作目录</dt><dd>{task.cwd}</dd>
                <dt>来源会话</dt><dd>{task.sourceSessionId}</dd>
                <dt>任务 ID</dt><dd>{task.taskId}</dd>
              </dl>
            </details>
          </div>
          {((task.modelId !== 'default' && task.effectiveModel && task.effectiveModel !== task.modelId) ||
            (task.effort && task.effectiveEffort && task.effectiveEffort !== task.effort)) &&
            <div className="aha-notice">Agent 上报的模型或思考强度与所选配置不同。</div>}
          {approvals.map((approval) => (
            <section className="aha-task-approval" key={approval.id} aria-label="待审批">
              <div className="aha-task-approval-title">
                <Icon name="shield" size={18} /><strong>{approval.title}</strong>
              </div>
              {approval.input !== undefined && <pre>{typeof approval.input === 'string' ? approval.input : JSON.stringify(approval.input, null, 2)}</pre>}
              <div className="aha-task-actions">
                <button type="button" className="aha-btn aha-btn-ghost aha-btn-sm" disabled={busy}
                  onClick={() => void action(() => ahaClient.approveAction(task.sessionId, approval.id, null))}>拒绝</button>
                {approval.options.map((option) => <button type="button" key={option.id} disabled={busy}
                  className={`aha-btn aha-btn-sm ${option.kind === 'allow_once' ? 'aha-btn-primary' : ''}`}
                  onClick={() => void action(() => ahaClient.approveAction(task.sessionId, approval.id, option.id))}>{option.name}</button>)}
              </div>
            </section>
          ))}
          {done && task.latestForSession && <div className="aha-task-actions">
            <button type="button" className="aha-btn aha-btn-ghost aha-btn-sm" disabled={busy} onClick={() => void action(async () => {
              await taskCall('session', { sessionId: task.sessionId, action: task.archived ? 'restore' : 'archive' });
              setHistory([]); setCursor(undefined); setTab(task.archived ? 'current' : 'history');
            })}><Icon name="archive" size={14} />{task.archived ? '取消归档' : '归档会话'}</button>
            <button type="button" className={`aha-btn aha-btn-sm ${confirmDelete ? 'aha-btn-danger' : 'aha-btn-ghost'}`} disabled={busy} onClick={() => {
              if (!confirmDelete) { setConfirmDelete(true); return; }
              void action(async () => {
                await taskCall('session', { sessionId: task.sessionId, action: 'delete' });
                setHistory([]); setCursor(undefined); setSelected('');
              });
            }}><Icon name="trash" size={14} />{confirmDelete ? '确认删除会话' : '删除会话'}</button>
          </div>}
          {result?.error && <div className="aha-notice error">{result.error}</div>}
          {done && result?.error && <button className="aha-btn aha-btn-sm" onClick={() => {
            setParent(task.taskId);
            setWorkspace(task.cwd);
            setAgentId(task.agentId);
            setModelOverride(task.nextModel ?? { modelId: task.modelId, effort: task.effort });
            setPermissionOverride(undefined);
            setPrompt('');
            setRequestId(crypto.randomUUID());
            setCreating(true);
          }}>在新会话续跑</button>}
          {detail?.messages.length ? <section className="aha-task-queue">
            <h3><Icon name="message" size={15} />补充指令记录</h3>
            <ul>{detail.messages.map((message) => (
              <li key={message.messageId}>
                <span><small>{messageLabels[message.status]}</small><span className="aha-task-message">{message.text}</span></span>
                {message.status === 'queued' && <button type="button" className="aha-btn aha-btn-ghost aha-btn-sm" disabled={busy}
                  onClick={() => void action(() => taskCall('aha_task_withdraw', { taskId: task.taskId, messageId: message.messageId }))}>撤回</button>}
              </li>
            ))}</ul>
          </section> : null}
          {activityError && <div className="aha-notice error" role="alert">{activityError}</div>}
          {events.length > 0 && <details open={!done} className="aha-task-activity">
            <summary><Icon name="chevron" size={13} />活动与阶段汇报</summary>
            <ul>{[...events].reverse().map(({ seq, ts, event }) => (
              <li key={seq}>
                <time dateTime={new Date(ts).toISOString()}>{new Date(ts).toLocaleTimeString(undefined, { hour: '2-digit', minute: '2-digit', hour12: false })}</time>
                <div>
                  {event.type === 'task_progress' && <small>阶段汇报</small>}
                  {event.type === 'plan' && <small>执行计划</small>}
                  {activityText(event, toolTitles)}
                </div>
              </li>
            ))}</ul>
          </details>}
          {output && <pre className="aha-task-output">{output}</pre>}
          {result?.truncated && <small>结果已达到显示上限</small>}
          {native && result?.text && ahaClient.canUpdateContext && <button className="aha-btn aha-btn-sm"
            onClick={() => void action(async () => {
              const sent = await ahaClient.sendContextToHost(result.text);
              if (!sent.ok) throw new Error(sent.reason);
            })}>发送结论到原生对话</button>}
        </div>
      ) : run ? (
        <div className="aha-task-form aha-task-detail">
          <div className="aha-task-heading">
            <h2 className="aha-task-title">{run.title || (run.kind === 'parallel' ? '并行分析后汇总' : '实现 → 审查 → 验证')}</h2>
            {run.status === 'running' && <button type="button" className="aha-btn aha-btn-ghost aha-btn-sm" disabled={busy}
              onClick={() => void action(() => ahaClient.api('POST', '/api/runs/aha_run_cancel', { runId: run.runId }))}>
              <Icon name="stop" size={14} />取消整组
            </button>}
          </div>
          <RunProgress run={run} />
          <div className="aha-task-meta">
            <span className="aha-task-state"><TaskStatusIcon status={run.status} /><strong>{stateLabel(run.status)}</strong></span>
            <small>{run.kind === 'parallel' ? '并行分析后汇总' : '实现 → 审查 → 验证'}</small>
          </div>
          {run.nodes.map((node) => (
            <section className="aha-run-node" key={node.id}>
              <h3><TaskStatusIcon status={node.status} />{nodeLabel(node)} · {agents.find((item) => item.id === node.agentId)?.name ?? node.agentId}
                <small>{stateLabel(node.status)}</small>
              </h3>
              <small>{node.dependsOn.length ? `依赖 ${node.dependsOn.map((id) => id.startsWith('analyst-') ? id.replace('analyst-', '分析 ') : roles[id as RunRole]).join('、')}` : '无依赖'} · 第 {node.attempt} 次{node.pendingApprovals > 0 ? ` · ${node.pendingApprovals} 项待审批` : ''}</small>
              <small>所选 {node.modelId ?? 'default'}{node.effort ? ` · ${node.effort}` : ''} · {node.permissionMode ?? 'ask'}
                {node.effectiveModel && ` · 实际 ${node.effectiveModel}${node.effectiveEffort ? ` · ${node.effectiveEffort}` : ''}`}</small>
              {node.error && <span className="aha-notice error">{node.error}</span>}
              {node.result && <pre>{node.result}</pre>}
              <div className="aha-task-actions">
                {node.taskId && <button type="button" className={`aha-btn aha-btn-sm ${node.pendingApprovals ? 'aha-btn-primary' : 'aha-btn-ghost'}`} onClick={() => selectTask(node.taskId!)}>
                  <Icon name={node.pendingApprovals ? 'shield' : 'chevron'} size={14} />{node.pendingApprovals ? '处理审批' : '查看任务'}
                </button>}
                {['failed', 'timed_out', 'interrupted'].includes(node.status) && !['cancelled', 'cancelling'].includes(run.status) &&
                  <button className="aha-btn aha-btn-sm" disabled={busy} onClick={() => void action(() =>
                    ahaClient.api('POST', '/api/runs/retry', { runId: run.runId, nodeId: node.id }))}>单独重试</button>}
              </div>
            </section>
          ))}
        </div>
      ) : <p className="aha-task-placeholder">选择当前协作运行、历史会话，或委派新任务。</p>}
      </div>
      {!creating && task && (done ? task.latestForSession && Boolean(session) : task.status !== 'cancelling') &&
        <div className="aha-task-composer-wrap">
          <form className="aha-task-composer" onSubmit={(e) => { e.preventDefault(); sendFollow(false); }}>
            <textarea rows={2} required value={follow} maxLength={32768} disabled={busy}
              aria-label={done ? '续接消息' : '补充指令'}
              placeholder={done ? '续接消息…' : '补充指令…'}
              onChange={(e) => { setFollow(e.target.value); setFollowId(crypto.randomUUID()); }} />
            <div className="aha-task-composer-actions">
              {canInterrupt && <>
                <button type="button" className="aha-btn aha-btn-ghost aha-task-interrupt" disabled={interruptDisabled}
                  title="请求结束当前轮，再在同一会话发送"
                  onClick={() => sendFollow(true)}>中断并发送</button>
                <details className="aha-task-send-options"
                  onBlur={(e) => { if (!e.currentTarget.contains(e.relatedTarget)) e.currentTarget.open = false; }}
                  onKeyDown={(e) => {
                    if (e.key === 'Escape' && e.currentTarget.open) {
                      e.currentTarget.open = false;
                      e.currentTarget.querySelector('summary')?.focus();
                      e.stopPropagation();
                    }
                  }}>
                  <summary className="aha-btn aha-btn-ghost" aria-label="发送选项" title="发送选项"><Icon name="down" /></summary>
                  <button type="button" className="aha-btn aha-btn-ghost" disabled={interruptDisabled}
                    onClick={(e) => {
                      const menu = e.currentTarget.closest('details');
                      if (menu) {
                        menu.open = false;
                        menu.querySelector('summary')?.focus();
                      }
                      sendFollow(true);
                    }}>中断并发送</button>
                </details>
              </>}
              <button type="submit" className="aha-btn aha-btn-primary" disabled={sendDisabled}
                title={done ? undefined : '当前轮结束后在同一会话发送'}>
                <Icon name="arrow" size={14} />{done ? '继续会话' : '排队发送'}
              </button>
            </div>
          </form>
        </div>}
    </section>
  );
}
