import React, { useEffect, useMemo, useState } from 'react';
import { APP_VERSION } from '../../../shared/types.ts';
import type {
  AgentDescriptor,
  CustomAgentConfig,
  ModelPrefs,
  PermissionMode,
  ProcessSettings,
  UpdateStatus,
} from '../../../shared/types.ts';
import { agentVisual, formatRelativeTime, PERMISSION_MODES } from '../lib/agents.ts';
import { ahaClient, type CustomAgentTestResult } from '../lib/client.ts';
import { AgentDefaultsEditor } from './AgentDefaultsEditor.tsx';
import { Icon } from './Icon.tsx';

interface SettingsModalProps {
  open: boolean;
  agents: AgentDescriptor[];
  customAgents: CustomAgentConfig[];
  modelPrefs: ModelPrefs;
  selectedCwd: string;
  updateStatus: UpdateStatus | null;
  processSettings: ProcessSettings;
  activeRunnerCount: number;
  onClose: () => void;
  onProbeAgent: (id: string) => Promise<void>;
  onProbeAllAgents: () => Promise<void>;
  onFavorite: (agentId: string, modelId: string, favorite: boolean) => Promise<void>;
  onLaunchDefaultsSaved: (agents: AgentDescriptor[]) => void;
  onAgentsAndCustomChanged: (agents: AgentDescriptor[], customAgents: CustomAgentConfig[]) => void;
  onCheckUpdates: () => Promise<void>;
  onToggleAutoUpdate: (autoCheck: boolean) => Promise<void>;
  onApplyUpdate: () => Promise<void>;
  onUpdateProcessSettings: (patch: Partial<ProcessSettings>) => Promise<void>;
  onReleaseAllIdle: () => Promise<void>;
  onToast: (msg: string) => void;
}

const DEFAULT_REPO_URL = 'https://github.com/baolei-h/Agent-Handoff-for-Antigravity';

function formatRepoLabel(repoUrl: string): string {
  const cleaned = repoUrl.replace(/^https?:\/\/(www\.)?github\.com\//i, '').replace(/\/+$/, '');
  return cleaned || repoUrl;
}

function formatCheckedTime(ts?: number): string {
  if (!ts) return '尚未检测';
  try {
    const abs = new Date(ts).toLocaleString();
    const rel = formatRelativeTime(ts);
    return rel ? `${abs} (${rel})` : abs;
  } catch {
    return formatRelativeTime(ts) || '刚刚';
  }
}

const BUILTIN_IDS = new Set(['claude', 'codex', 'codebuddy', 'hermes', 'pi']);

function slugifyId(name: string): string {
  return name
    .toLowerCase()
    .trim()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32);
}

function parseArgsLine(raw: string): string[] {
  const args: string[] = [];
  let cur = '';
  let quote: '"' | "'" | null = null;
  for (let i = 0; i < raw.length; i += 1) {
    const ch = raw[i];
    if (quote) {
      if (ch === quote) {
        quote = null;
      } else {
        cur += ch;
      }
    } else if (ch === '"' || ch === "'") {
      quote = ch;
    } else if (/\s/.test(ch)) {
      if (cur) {
        args.push(cur);
        cur = '';
      }
    } else {
      cur += ch;
    }
  }
  if (cur) args.push(cur);
  return args;
}

function formatArgsLine(args: string[]): string {
  return args.map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
}

function parseEnvLines(raw: string): Record<string, string> | undefined {
  const env: Record<string, string> = {};
  for (const line of raw.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq <= 0) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key) env[key] = val;
  }
  return Object.keys(env).length > 0 ? env : undefined;
}

function formatEnvLines(env?: Record<string, string>): string {
  if (!env) return '';
  return Object.entries(env)
    .map(([k, v]) => `${k}=${v}`)
    .join('\n');
}

export const SettingsModal: React.FC<SettingsModalProps> = ({
  open,
  agents,
  customAgents,
  modelPrefs,
  selectedCwd,
  updateStatus,
  processSettings,
  activeRunnerCount,
  onClose,
  onProbeAgent,
  onProbeAllAgents,
  onFavorite,
  onLaunchDefaultsSaved,
  onAgentsAndCustomChanged,
  onCheckUpdates,
  onToggleAutoUpdate,
  onApplyUpdate,
  onUpdateProcessSettings,
  onReleaseAllIdle,
  onToast,
}) => {
  const [tab, setTab] = useState<'custom' | 'builtin' | 'process' | 'update'>('custom');
  const [probingAll, setProbingAll] = useState(false);
  const [checkingUpdate, setCheckingUpdate] = useState(false);
  const [applyingUpdate, setApplyingUpdate] = useState(false);
  const [togglingAutoCheck, setTogglingAutoCheck] = useState(false);
  const [releasingIdle, setReleasingIdle] = useState(false);

  // Form state for add/edit custom ACP agent
  const [editingId, setEditingId] = useState<string | null>(null);
  const [name, setName] = useState('');
  const [id, setId] = useState('');
  const [idTouched, setIdTouched] = useState(false);
  const [command, setCommand] = useState('');
  const [argsText, setArgsText] = useState('--acp');
  const [envText, setEnvText] = useState('');
  const [defaultPermissionMode, setDefaultPermissionMode] = useState<PermissionMode>('ask');

  const [saving, setSaving] = useState(false);
  const [deletingId, setDeletingId] = useState<string | null>(null);
  const [testing, setTesting] = useState(false);
  const [testResult, setTestResult] = useState<CustomAgentTestResult | null>(null);
  const [formError, setFormError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    const onKey = (ev: KeyboardEvent) => {
      if (ev.key === 'Escape') onClose();
    };
    document.addEventListener('keydown', onKey);
    return () => document.removeEventListener('keydown', onKey);
  }, [open, onClose]);

  const builtinAgents = useMemo(
    () => agents.filter((a) => !a.isCustom && BUILTIN_IDS.has(a.id)),
    [agents],
  );

  const agentDescriptorMap = useMemo(() => {
    const map = new Map<string, AgentDescriptor>();
    for (const a of agents) map.set(a.id, a);
    return map;
  }, [agents]);

  if (!open) return null;

  const resetForm = () => {
    setEditingId(null);
    setName('');
    setId('');
    setIdTouched(false);
    setCommand('');
    setArgsText('--acp');
    setEnvText('');
    setDefaultPermissionMode('ask');
    setTestResult(null);
    setFormError(null);
  };

  const loadIntoForm = (cfg: CustomAgentConfig) => {
    setEditingId(cfg.id);
    setName(cfg.name);
    setId(cfg.id);
    setIdTouched(true);
    setCommand(cfg.command);
    setArgsText(formatArgsLine(cfg.args ?? []));
    setEnvText(formatEnvLines(cfg.env));
    setDefaultPermissionMode(cfg.defaultPermissionMode ?? 'ask');
    setTestResult(null);
    setFormError(null);
  };

  const handleNameChange = (val: string) => {
    setName(val);
    if (!editingId && !idTouched) {
      setId(slugifyId(val));
    }
  };

  const handleTest = async () => {
    const cmd = command.trim();
    if (!cmd) {
      setFormError('请先填写启动命令 (Command)');
      return;
    }
    setFormError(null);
    setTestResult(null);
    setTesting(true);
    try {
      const res = await ahaClient.testCustomAgent({
        command: cmd,
        args: parseArgsLine(argsText),
        env: parseEnvLines(envText),
        cwd: selectedCwd || undefined,
      });
      setTestResult(res);
    } catch (err) {
      setTestResult({
        ok: false,
        modelCount: 0,
        commandCount: 0,
        error: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTesting(false);
    }
  };

  const handleSave = async (e: React.FormEvent) => {
    e.preventDefault();
    const cleanName = name.trim();
    const cleanId = (editingId ?? id).trim().toLowerCase();
    const cleanCmd = command.trim();

    if (!cleanName) {
      setFormError('请填写显示名称');
      return;
    }
    if (!cleanId || !/^[a-z0-9][a-z0-9_-]{0,31}$/.test(cleanId)) {
      setFormError('ID 仅支持小写字母、数字、短横线或下划线（1-32 字符）');
      return;
    }
    if (BUILTIN_IDS.has(cleanId)) {
      setFormError(`"${cleanId}" 为内置 CLI 保留 ID，请使用其他名称`);
      return;
    }
    if (!cleanCmd) {
      setFormError('请填写可执行文件名或完整路径');
      return;
    }

    setFormError(null);
    setSaving(true);
    try {
      const cfg: CustomAgentConfig = {
        id: cleanId,
        name: cleanName,
        command: cleanCmd,
        args: parseArgsLine(argsText),
        env: parseEnvLines(envText),
        defaultPermissionMode,
        enabled: true,
      };
      const res = await ahaClient.saveCustomAgent(cfg);
      const nextCustom = editingId
        ? customAgents.map((c) => (c.id === editingId ? res.customAgent : c))
        : [...customAgents.filter((c) => c.id !== res.customAgent.id), res.customAgent];
      onAgentsAndCustomChanged(res.agents, nextCustom);
      onToast(`已保存自定义 ACP Agent: ${cleanName}`);
      resetForm();
    } catch (err) {
      setFormError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleDelete = async (targetId: string) => {
    if (deletingId) return;
    setDeletingId(targetId);
    try {
      const res = await ahaClient.deleteCustomAgent(targetId);
      const nextCustom = customAgents.filter((c) => c.id !== targetId);
      onAgentsAndCustomChanged(res.agents, nextCustom);
      if (editingId === targetId) resetForm();
      onToast(`已删除自定义 Agent: ${targetId}`);
    } catch (err) {
      onToast(`删除失败: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setDeletingId(null);
    }
  };

  const handleProbeAll = async () => {
    setProbingAll(true);
    try {
      await onProbeAllAgents();
    } finally {
      setProbingAll(false);
    }
  };

  const handleCheckUpdateClick = async () => {
    if (checkingUpdate || updateStatus?.checking || applyingUpdate || updateStatus?.updating) return;
    setCheckingUpdate(true);
    try {
      await onCheckUpdates();
    } finally {
      setCheckingUpdate(false);
    }
  };

  const handleToggleAutoCheck = async () => {
    if (togglingAutoCheck) return;
    const current = Boolean(updateStatus?.autoCheck ?? true);
    setTogglingAutoCheck(true);
    try {
      await onToggleAutoUpdate(!current);
    } finally {
      setTogglingAutoCheck(false);
    }
  };

  const handleApplyUpdateClick = async () => {
    if (applyingUpdate || updateStatus?.updating || checkingUpdate || updateStatus?.checking) return;
    setApplyingUpdate(true);
    try {
      await onApplyUpdate();
    } finally {
      setApplyingUpdate(false);
    }
  };

  const handleOpenRepo = async (url: string) => {
    const res = await ahaClient.openExternalLink(url);
    if (!res.ok) {
      onToast(res.reason || `请手动访问：${url}`);
    }
  };

  const updateAvailable = Boolean(updateStatus?.updateAvailable);
  const isChecking = Boolean(checkingUpdate || updateStatus?.checking);
  const isUpdating = Boolean(applyingUpdate || updateStatus?.updating);
  const repoUrl = updateStatus?.repoUrl || DEFAULT_REPO_URL;
  const repoLabel = formatRepoLabel(repoUrl);
  const currentVersion = updateStatus?.currentVersion || APP_VERSION;
  const canSelfUpdate = updateStatus ? updateStatus.canSelfUpdate : true;

  const handleReleaseIdleClick = async () => {
    if (releasingIdle) return;
    setReleasingIdle(true);
    try {
      await onReleaseAllIdle();
    } finally {
      setReleasingIdle(false);
    }
  };

  return (
    <div
      className="aha-modal-backdrop"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="aha-modal aha-modal-lg aha-settings-modal" role="dialog" aria-modal="true" aria-labelledby="aha-settings-title">
        <div className="aha-modal-head aha-settings-head">
          <h2 id="aha-settings-title"><Icon name="settings" size={19} />Agent 与连接设置</h2>
          <button type="button" className="aha-btn aha-btn-ghost aha-btn-sm" aria-label="关闭设置" onClick={onClose}>
            <Icon name="close" />
          </button>
        </div>
        <div className="aha-view-tabs aha-settings-tabs" role="group" aria-label="设置分类">
          <button type="button" aria-pressed={tab === 'custom'} onClick={() => setTab('custom')}>
            <Icon name="delegate" size={15} />自定义 ACP ({customAgents.length})
          </button>
          <button type="button" aria-pressed={tab === 'builtin'} onClick={() => setTab('builtin')}>
            <Icon name="terminal" size={15} />内置 CLI ({builtinAgents.filter((a) => a.installed).length}/{builtinAgents.length})
          </button>
          <button type="button" aria-pressed={tab === 'process'} onClick={() => setTab('process')}
            title="后台 Agent 进程空闲自动释放与唤醒策略">
            <Icon name="clock" size={15} />进程{activeRunnerCount > 0 ? ` (${activeRunnerCount})` : ''}
          </button>
          <button type="button" aria-pressed={tab === 'update'} onClick={() => setTab('update')}
            title={updateAvailable ? '发现新版本，点击查看更新' : '检查与管理插件更新'}>
            <Icon name="refresh" size={15} />更新
            {updateAvailable && <span className="aha-update-dot inline" aria-label="发现新版本" />}
          </button>
        </div>

        <div className="aha-modal-body">
          {tab === 'update' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="aha-settings-card aha-update-card">
                <div className="aha-update-card-head">
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8, flexWrap: 'wrap' }}>
                    <span style={{ fontWeight: 650, fontSize: 13.5 }}>
                      Agent Handoff in {ahaClient.nativeHostName} ({ahaClient.productName})
                    </span>
                    <span className="aha-pill aha-mono">v{currentVersion}</span>
                    {isUpdating ? (
                      <span className="aha-pill aha-pill-info">
                        <span className="aha-spinner" aria-hidden="true" />
                        正在更新…
                      </span>
                    ) : isChecking ? (
                      <span className="aha-pill aha-pill-info">
                        <span className="aha-spinner" aria-hidden="true" />
                        检查更新中…
                      </span>
                    ) : updateAvailable ? (
                      <span className="aha-pill aha-pill-warning">
                        发现新版本
                        {updateStatus?.latestVersion ? ` v${updateStatus.latestVersion}` : ''}
                      </span>
                    ) : updateStatus?.lastCheckedAt ? (
                      <span className="aha-pill aha-pill-success">已是最新</span>
                    ) : (
                      <span className="aha-pill">未检测</span>
                    )}
                  </div>
                </div>

                <div className="aha-update-meta-grid">
                  <div className="aha-update-meta-row">
                    <span className="aha-update-meta-label">当前版本</span>
                    <span className="aha-mono">v{currentVersion}</span>
                  </div>
                  <div className="aha-update-meta-row">
                    <span className="aha-update-meta-label">仓库地址</span>
                    <button
                      type="button"
                      className="aha-update-link aha-mono"
                      onClick={() => void handleOpenRepo(repoUrl)}
                      title={repoUrl}
                    >
                      {repoLabel} <Icon name="external" size={12} />
                    </button>
                  </div>
                  <div className="aha-update-meta-row">
                    <span className="aha-update-meta-label">最新检测状态</span>
                    <span>
                      {isUpdating ? (
                        '正在拉取代码、构建并重新部署插件…'
                      ) : isChecking ? (
                        '正在连接 GitHub 检查最新版本…'
                      ) : updateAvailable ? (
                        <>
                          <strong style={{ color: 'var(--aha-warning)' }}>发现新版本</strong>
                          {updateStatus?.latestVersion && (
                            <span className="aha-mono" style={{ marginLeft: 6 }}>
                              v{updateStatus.latestVersion}
                            </span>
                          )}
                          {updateStatus?.latestCommit && (
                            <span className="aha-mono" style={{ marginLeft: 6, color: 'var(--aha-fg-3)' }}>
                              ({updateStatus.latestCommit.slice(0, 7)})
                            </span>
                          )}
                          {updateStatus?.latestCommitMessage && (
                            <span style={{ marginLeft: 6, color: 'var(--aha-fg-2)' }}>
                              — {updateStatus.latestCommitMessage}
                            </span>
                          )}
                        </>
                      ) : updateStatus?.lastCheckedAt ? (
                        <>
                          <span style={{ color: 'var(--aha-success)', fontWeight: 550 }}>已是最新版本</span>
                          {updateStatus.latestCommit && (
                            <span className="aha-mono" style={{ marginLeft: 6, color: 'var(--aha-fg-3)' }}>
                              ({updateStatus.latestCommit.slice(0, 7)})
                            </span>
                          )}
                        </>
                      ) : (
                        <span style={{ color: 'var(--aha-fg-3)' }}>尚未执行检测，点击下方「检查更新」</span>
                      )}
                    </span>
                  </div>
                  <div className="aha-update-meta-row">
                    <span className="aha-update-meta-label">上次检测时间</span>
                    <span style={{ color: 'var(--aha-fg-2)' }}>
                      {formatCheckedTime(updateStatus?.lastCheckedAt)}
                    </span>
                  </div>
                  {updateStatus?.sourceDir && (
                    <div className="aha-update-meta-row">
                      <span className="aha-update-meta-label">本地源码目录</span>
                      <span className="aha-mono" style={{ color: 'var(--aha-fg-3)', wordBreak: 'break-all' }}>
                        {updateStatus.sourceDir}
                      </span>
                    </div>
                  )}
                </div>

                {updateStatus?.releaseNotes && (
                  <div className="aha-update-notes">
                    <div className="aha-label" style={{ marginBottom: 4 }}>
                      更新说明
                    </div>
                    <pre className="aha-update-notes-pre">{updateStatus.releaseNotes}</pre>
                  </div>
                )}
              </div>

              <div className="aha-settings-card">
                <label className="aha-update-toggle">
                  <input
                    type="checkbox"
                    checked={Boolean(updateStatus?.autoCheck ?? true)}
                    disabled={togglingAutoCheck || !updateStatus}
                    onChange={() => void handleToggleAutoCheck()}
                  />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontWeight: 550, fontSize: 12.5 }}>
                      自动检测更新（启动时及定期检查 GitHub 仓库）
                    </span>
                    <span style={{ fontSize: 11.5, color: 'var(--aha-fg-3)' }}>
                      仅在后台只读查询最新版本信息，不会在未经确认的情况下自动覆写文件。
                    </span>
                  </div>
                </label>
              </div>

              {updateStatus?.lastError && (
                <div className="aha-notice error" style={{ fontSize: 12 }}>
                  <div style={{ fontWeight: 600, marginBottom: 2 }}>更新异常</div>
                  <div>{updateStatus.lastError}</div>
                </div>
              )}

              {updateStatus?.lastMessage && !updateStatus?.lastError && (
                <div className="aha-notice success" style={{ fontSize: 12 }}>
                  <div style={{ fontWeight: 600, marginBottom: 2 }}>{updateStatus.lastMessage}</div>
                  <div style={{ fontSize: 11.5, opacity: 0.92 }}>
                    更新完成后，请在 {ahaClient.nativeHostName} 中刷新 MCP Server 或重新打开 {ahaClient.productName} 面板。
                  </div>
                </div>
              )}

              {updateStatus && !canSelfUpdate && (
                <div className="aha-notice" style={{ fontSize: 12 }}>
                  {ahaClient.hasAntigravityEditor
                    ? '当前环境未检测到可原地更新的本地 Git 源码目录，暂不支持一键自动更新。请点击上方 GitHub 仓库链接获取最新版本并重新部署。'
                    : '请在源码目录重新构建 Codex 工作台，然后刷新 MCP Server。'}
                </div>
              )}

              <div className="aha-update-actions">
                <button
                  type="button"
                  className="aha-btn aha-btn-sm"
                  disabled={isChecking || isUpdating}
                  onClick={() => void handleCheckUpdateClick()}
                >
                  {isChecking ? (
                    <>
                      <span className="aha-spinner" aria-hidden="true" />
                      检查中…
                    </>
                  ) : (
                    <><Icon name="search" size={14} />检查更新</>
                  )}
                </button>
                <button
                  type="button"
                  className={`aha-btn aha-btn-sm ${updateAvailable ? 'aha-btn-primary' : ''}`}
                  disabled={isChecking || isUpdating || !canSelfUpdate}
                  onClick={() => void handleApplyUpdateClick()}
                  title={
                    !canSelfUpdate
                      ? '当前安装不支持一键原地更新'
                      : '拉取最新代码、重新构建并部署到 Antigravity 插件目录'
                  }
                >
                  {isUpdating ? (
                    <>
                      <span className="aha-spinner" aria-hidden="true" />
                      正在更新…
                    </>
                  ) : (
                    <><Icon name="refresh" size={14} />立即手动更新</>
                  )}
                </button>
                <span style={{ fontSize: 11.5, color: 'var(--aha-fg-3)', marginLeft: 'auto' }}>
                  更新完成后请刷新 MCP / 重开 {ahaClient.productName} 面板
                </span>
              </div>
            </div>
          ) : tab === 'process' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 12 }}>
              <div className="aha-settings-card" style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                  <div style={{ display: 'flex', alignItems: 'center', gap: 8 }}>
                    <span style={{ fontWeight: 600, fontSize: 13 }}>当前活跃后台 Agent 进程</span>
                    <span className={`aha-pill ${activeRunnerCount > 0 ? 'aha-pill-info' : ''}`}>
                      {activeRunnerCount} 个
                    </span>
                  </div>
                  <span style={{ fontSize: 11.5, color: 'var(--aha-fg-3)' }}>
                    仅空闲就绪（ready）且无排队任务的会话会被释放；运行中或等待审批的会话不会被中断。归档会话会自动释放空闲进程。
                  </span>
                </div>
                <button
                  type="button"
                  className="aha-btn aha-btn-sm"
                  disabled={releasingIdle || activeRunnerCount === 0}
                  onClick={() => void handleReleaseIdleClick()}
                >
                  <Icon name="moon" size={14} />{releasingIdle ? '释放中…' : '释放全部空闲进程'}
                </button>
              </div>

              <div className="aha-settings-card" style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
                <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: 12, flexWrap: 'wrap' }}>
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <label htmlFor="aha-idle-timeout" style={{ fontWeight: 550, fontSize: 12.5 }}>空闲自动休眠释放时长</label>
                    <span style={{ fontSize: 11.5, color: 'var(--aha-fg-3)' }}>
                      超过该时长无新消息或事件活动的会话，将自动释放底层子进程，下次发消息时自动唤醒。
                    </span>
                  </div>
                  <select
                    className="aha-select"
                    id="aha-idle-timeout"
                    value={String(processSettings.idleTimeoutMinutes)}
                    onChange={(e) => {
                      const val = Number(e.target.value);
                      if (Number.isFinite(val)) {
                        void onUpdateProcessSettings({ idleTimeoutMinutes: val });
                      }
                    }}
                    style={{ width: 150, fontSize: 12 }}
                  >
                    <option value="0">关闭自动释放</option>
                    <option value="5">5 分钟</option>
                    <option value="15">15 分钟（默认）</option>
                    <option value="30">30 分钟</option>
                    <option value="60">60 分钟</option>
                    <option value="120">120 分钟</option>
                  </select>
                </div>

                <label className="aha-update-toggle" style={{ paddingTop: 6, borderTop: '1px solid var(--aha-border)' }}>
                  <input
                    type="checkbox"
                    checked={Boolean(processSettings.injectSummaryOnWake)}
                    onChange={(e) =>
                      void onUpdateProcessSettings({ injectSummaryOnWake: e.target.checked })
                    }
                  />
                  <div style={{ display: 'flex', flexDirection: 'column', gap: 2 }}>
                    <span style={{ fontWeight: 550, fontSize: 12.5 }}>
                      唤醒时自动补注入本地对话摘要（当 Agent 不支持 session/load 时）
                    </span>
                    <span style={{ fontSize: 11.5, color: 'var(--aha-fg-3)' }}>
                      Claude Code 与支持原生 session/load 的 ACP Agent 会直接恢复原生上下文；不支持的 ACP Agent 唤醒时会自动附带最近几轮摘要。
                    </span>
                  </div>
                </label>
              </div>
            </div>
          ) : tab === 'builtin' ? (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 10 }}>
              <div className="aha-settings-row">
                <span className="aha-settings-description">
                  探测本地 CLI。启动默认值保存在 AHA 中。
                </span>
                <button
                  type="button"
                  className="aha-btn aha-btn-ghost aha-btn-sm"
                  disabled={probingAll}
                  onClick={() => void handleProbeAll()}
                >
                  <Icon name="refresh" size={15} />{probingAll ? '探测中…' : '全部重新探测'}
                </button>
              </div>

              <div className="aha-settings-list">
                {builtinAgents.map((a) => {
                  const v = agentVisual(a.id, a.name);
                  const modelCount = a.models.filter((m) => m.id !== 'default').length;
                  return (
                    <div key={a.id} className="aha-settings-card aha-settings-agent">
                      <div className="aha-settings-row">
                        <div className="aha-settings-agent-name">
                          <span
                            className="aha-dot"
                            style={{ background: a.installed ? v.color : 'var(--aha-fg-3)' }}
                          />
                          <strong>{a.name}</strong>
                          <span className={`aha-settings-state ${a.installed && !a.probing ? 'ready' : ''}`}>
                            {a.installed ? (a.probing ? '探测中…' : '已安装') : '未安装'}
                          </span>
                        </div>
                        {a.installed && (
                          <button
                            type="button"
                            className="aha-btn aha-btn-ghost aha-btn-xs"
                            disabled={a.probing}
                            onClick={() => void onProbeAgent(a.id)}
                          >
                            <Icon name="refresh" size={14} />{a.probing ? '探测中…' : '刷新'}
                          </button>
                        )}
                      </div>
                      <div className="aha-settings-agent-meta">
                        <span className="aha-mono">{a.id} · {a.protocol}</span>
                        {a.version && <span>{a.version}</span>}
                        {a.installed && <span>{modelCount} 个基础模型</span>}
                        {a.installed && a.commands.length > 0 && <span>{a.commands.length} 个斜杠命令</span>}
                        {a.launch && <span className="aha-mono">{a.launch}</span>}
                      </div>
                      {a.probeError && (
                        <div className="aha-notice error" style={{ fontSize: 11.5, padding: '5px 8px' }}>
                          {a.probeError}
                        </div>
                      )}
                      <AgentDefaultsEditor agent={a} modelPrefs={modelPrefs} onFavorite={onFavorite} onProbe={onProbeAgent}
                        onSaved={onLaunchDefaultsSaved} />
                    </div>
                  );
                })}
              </div>
            </div>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: 14 }}>
              {/* Existing Custom Agents */}
              <div style={{ display: 'flex', flexDirection: 'column', gap: 6 }}>
                <div className="aha-settings-row">
                  <span className="aha-label">已配置的自定义 ACP Agents ({customAgents.length})</span>
                  {editingId && (
                    <button
                      type="button"
                      className="aha-btn aha-btn-ghost aha-btn-xs"
                      onClick={resetForm}
                    >
                      <Icon name="newChat" size={14} />新增自定义 Agent
                    </button>
                  )}
                </div>

                {customAgents.length === 0 ? (
                  <div className="aha-notice" style={{ fontSize: 12 }}>
                    尚未添加自定义 ACP Agent。你可以在下方配置任意支持 Agent Client Protocol (stdio) 的 CLI 工具。
                  </div>
                ) : (
                  <div className="aha-settings-list">
                    {customAgents.map((cfg) => {
                      const desc = agentDescriptorMap.get(cfg.id);
                      const v = agentVisual(cfg.id, cfg.name);
                      const modelCount = (desc?.models ?? []).filter((m) => m.id !== 'default').length;
                      return (
                        <div
                          key={cfg.id}
                          className={`aha-settings-card aha-settings-agent ${editingId === cfg.id ? 'active' : ''}`}
                        >
                          <div className="aha-settings-row">
                            <div className="aha-settings-agent-name">
                              <span className="aha-dot" style={{ background: v.color }} />
                              <strong>{cfg.name}</strong>
                              <span className="aha-settings-state aha-mono">{cfg.id}</span>
                              {desc?.installed && (
                                <span className="aha-settings-state ready">
                                  {modelCount} 个模型
                                </span>
                              )}
                            </div>
                            <div className="aha-settings-row-actions">
                              <button
                                type="button"
                                className="aha-btn aha-btn-ghost aha-btn-xs"
                                onClick={() => loadIntoForm(cfg)}
                              >
                                <Icon name="edit" size={13} />编辑
                              </button>
                              <button
                                type="button"
                                className="aha-btn aha-btn-danger aha-btn-xs"
                                disabled={deletingId === cfg.id}
                                onClick={() => void handleDelete(cfg.id)}
                              >
                                <Icon name="trash" size={13} />{deletingId === cfg.id ? '删除中…' : '删除'}
                              </button>
                            </div>
                          </div>
                          <div className="aha-settings-agent-meta aha-mono">
                            {cfg.command} {(cfg.args ?? []).join(' ')}
                          </div>
                          {desc && <AgentDefaultsEditor agent={desc} modelPrefs={modelPrefs} onFavorite={onFavorite}
                            onProbe={onProbeAgent} onSaved={onLaunchDefaultsSaved} />}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>

              {/* Add / Edit Custom Agent Form */}
              <form className="aha-settings-form" onSubmit={(e) => void handleSave(e)}>
                <div className="aha-settings-row">
                  <strong>{editingId ? `编辑自定义 Agent · ${editingId}` : '添加自定义 ACP Agent'}</strong>
                  {editingId && (
                    <button
                      type="button"
                      className="aha-btn aha-btn-ghost aha-btn-xs"
                      onClick={resetForm}
                    >
                      取消编辑
                    </button>
                  )}
                </div>

                <div className="aha-form-row">
                  <div className="aha-field">
                    <label className="aha-label" htmlFor="aha-custom-agent-name">显示名称 (Display Name)</label>
                    <input
                      className="aha-input"
                      id="aha-custom-agent-name"
                      value={name}
                      onChange={(e) => handleNameChange(e.target.value)}
                      placeholder="例如：My ACP Agent"
                    />
                  </div>
                  <div className="aha-field">
                    <label className="aha-label" htmlFor="aha-custom-agent-id">唯一 ID (自动生成)</label>
                    <input
                      className="aha-input aha-mono"
                      id="aha-custom-agent-id"
                      value={id}
                      disabled={Boolean(editingId)}
                      onChange={(e) => {
                        setIdTouched(true);
                        setId(e.target.value);
                      }}
                      placeholder="例如：my-acp-agent"
                    />
                  </div>
                </div>

                <div className="aha-form-row">
                  <div className="aha-field">
                    <label className="aha-label" htmlFor="aha-custom-agent-command">可执行命令或路径 (Command)</label>
                    <input
                      className="aha-input aha-mono"
                      id="aha-custom-agent-command"
                      value={command}
                      onChange={(e) => setCommand(e.target.value)}
                      placeholder="例如：opencode 或 C:\tools\agent.exe"
                    />
                  </div>
                  <div className="aha-field">
                    <label className="aha-label" htmlFor="aha-custom-agent-args">启动参数 (Args，空格分隔)</label>
                    <input
                      className="aha-input aha-mono"
                      id="aha-custom-agent-args"
                      value={argsText}
                      onChange={(e) => setArgsText(e.target.value)}
                      placeholder="例如：acp 或 --acp --stdio"
                    />
                  </div>
                </div>

                <div className="aha-form-row">
                  <div className="aha-field">
                    <label className="aha-label" htmlFor="aha-custom-agent-env">额外环境变量 (可选，每行 KEY=VALUE)</label>
                    <textarea
                      className="aha-textarea aha-mono"
                      id="aha-custom-agent-env"
                      rows={3}
                      value={envText}
                      onChange={(e) => setEnvText(e.target.value)}
                      placeholder={'FOO=bar\nCUSTOM_ENDPOINT=http://127.0.0.1:8080'}
                      style={{ fontSize: 11.5 }}
                    />
                    <span style={{ fontSize: 11, color: 'var(--aha-fg-3)' }}>
                      仅注入该自定义进程，绝不修改 Magpie 或本地 CLI 配置，也不会通过 /api/agents 暴露。
                    </span>
                  </div>

                  <div className="aha-field">
                    <label className="aha-label" htmlFor="aha-custom-agent-permission">普通会话权限（未配置启动默认值时）</label>
                    <select
                      className="aha-select"
                      id="aha-custom-agent-permission"
                      value={defaultPermissionMode}
                      onChange={(e) => setDefaultPermissionMode(e.target.value as PermissionMode)}
                    >
                      {PERMISSION_MODES.map((p) => (
                        <option key={p.value} value={p.value}>
                          {p.label}
                        </option>
                      ))}
                    </select>
                  </div>
                </div>

                {formError && <div className="aha-notice error">{formError}</div>}

                {testResult && (
                  <div className={`aha-notice ${testResult.ok ? 'success' : 'error'}`}>
                    {testResult.ok ? (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 3 }}>
                        <div style={{ fontWeight: 600 }}>
                          <Icon name="check" size={14} /> ACP 握手成功
                          {testResult.agentInfo?.name
                            ? ` — ${testResult.agentInfo.name}${
                                testResult.agentInfo.version ? ` (${testResult.agentInfo.version})` : ''
                              }`
                            : ''}
                        </div>
                        <div style={{ fontSize: 11.5 }}>
                          检测到 {testResult.modelCount ?? 0} 个模型，{testResult.commandCount ?? 0} 个斜杠命令。
                        </div>
                      </div>
                    ) : (
                      <div style={{ display: 'flex', flexDirection: 'column', gap: 4 }}>
                        <div style={{ fontWeight: 600 }}>
                          <Icon name="alert" size={14} /> ACP 连接测试失败 · {testResult.error || '未知错误'}
                        </div>
                        {testResult.stderrTail && (
                          <pre className="aha-tool-pre" style={{ maxHeight: 110, marginTop: 2 }}>
                            {testResult.stderrTail}
                          </pre>
                        )}
                      </div>
                    )}
                  </div>
                )}

                <div className="aha-settings-row">
                  <button
                    type="button"
                    className="aha-btn aha-btn-sm"
                    disabled={testing || !command.trim()}
                    onClick={() => void handleTest()}
                  >
                    <Icon name="terminal" size={14} />{testing ? '正在测试 ACP 握手…' : '测试 ACP 连接'}
                  </button>
                  <button
                    type="submit"
                    className="aha-btn aha-btn-primary aha-btn-sm"
                    disabled={saving}
                  >
                    {saving ? '保存中…' : editingId ? '保存修改' : '保存自定义 Agent'}
                  </button>
                </div>
              </form>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
