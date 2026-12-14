import React, { useId, useState } from 'react';
import type { AgentDescriptor, AgentLaunchDefaults, ModelPrefs, PermissionMode } from '../../../shared/types.ts';
import { PERMISSION_MODES } from '../lib/agents.ts';
import { ahaClient } from '../lib/client.ts';
import { ModelPicker } from './ModelPicker.tsx';
import { Icon } from './Icon.tsx';

const INITIAL_DEFAULTS: AgentLaunchDefaults = { modelId: 'default', permissionMode: 'ask', allowMcpPermissions: false };

interface Props {
  agent: AgentDescriptor;
  modelPrefs: ModelPrefs;
  onFavorite: (agentId: string, modelId: string, favorite: boolean) => Promise<void>;
  onProbe: (agentId: string) => Promise<void>;
  onSaved: (agents: AgentDescriptor[]) => void;
}

export function AgentDefaultsEditor({ agent, modelPrefs, onFavorite, onProbe, onSaved }: Props) {
  const [draft, setDraft] = useState<AgentLaunchDefaults>();
  const [confirmed, setConfirmed] = useState(false);
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [error, setError] = useState('');
  const saved = agent.launchDefaults ?? INITIAL_DEFAULTS;
  const defaults = draft ?? saved;
  const model = agent.models.find(({ id }) => id === defaults.modelId);
  const permission = PERMISSION_MODES.find(({ value }) => value === defaults.permissionMode);
  const permissionId = useId();
  const confirmYolo = defaults.permissionMode === 'yolo' &&
    (saved.permissionMode !== 'yolo' || (defaults.allowMcpPermissions && !saved.allowMcpPermissions));
  const update = (patch: Partial<AgentLaunchDefaults>) => {
    setDraft({ ...defaults, ...patch });
    setMessage('');
    setError('');
    if ('permissionMode' in patch || 'allowMcpPermissions' in patch) setConfirmed(false);
  };

  const save = async () => {
    setSaving(true);
    setError('');
    try {
      const { agents } = await ahaClient.api<{ agents: AgentDescriptor[] }>(
        'PUT', `/api/agents/${encodeURIComponent(agent.id)}/launch-defaults`, defaults,
      );
      onSaved(agents);
      setDraft(undefined);
      setConfirmed(false);
      setMessage('已保存');
    } catch (cause) {
      setError((cause as Error).message);
    } finally {
      setSaving(false);
    }
  };

  return (
    <details className="aha-defaults-editor">
      <summary>
        <Icon name="chevron" size={13} /><strong>启动默认值</strong>
        <small>
          {saved.modelId === 'default' ? '跟随 Agent / Magpie' : saved.modelId}
          {saved.effort ? ` · ${saved.effort}` : ''} · {PERMISSION_MODES.find(({ value }) => value === saved.permissionMode)?.short}
          {saved.allowMcpPermissions && ' · 已用于自动委派'}
        </small>
      </summary>
      <div className="aha-settings-form aha-defaults-form">
        <div className="aha-defaults-fields">
          <div className="aha-field">
            <span className="aha-label">默认模型</span>
            <ModelPicker agent={agent} modelId={defaults.modelId} effort={defaults.effort} modelPrefs={modelPrefs}
              onToggleFavorite={onFavorite} onProbeAgent={onProbe} disabled={saving} inlineEffort={false}
              onChange={(modelId, effort) => update({ modelId, effort })} />
          </div>
          {!!model?.efforts?.length && <label className="aha-field">
            <span className="aha-label">默认思考强度</span>
            <select className="aha-select" value={defaults.effort ?? ''} disabled={saving}
              onChange={(event) => update({ effort: event.target.value || undefined })}>
              <option value="">跟随模型默认</option>
              {model.efforts.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
          </label>}
          <div className="aha-field">
            <label className="aha-label" htmlFor={permissionId}>默认权限</label>
            <select className="aha-select" id={permissionId} aria-describedby={`${permissionId}-description`}
              value={defaults.permissionMode} disabled={saving}
              onChange={(event) => update({ permissionMode: event.target.value as PermissionMode })}>
              {PERMISSION_MODES.map(({ value, label }) => <option key={value} value={value}>{label}</option>)}
            </select>
            <small id={`${permissionId}-description`} className="aha-settings-description">{permission?.desc}</small>
          </div>
        </div>
        <label className="aha-update-toggle">
          <input type="checkbox" checked={defaults.allowMcpPermissions} disabled={saving}
            onChange={(event) => update({ allowMcpPermissions: event.target.checked })} />
          将此权限用于 {ahaClient.nativeHostName} 自动委派和协作流程
        </label>
        {confirmYolo && <label className="aha-update-toggle">
          <input type="checkbox" checked={confirmed} disabled={saving} onChange={(event) => setConfirmed(event.target.checked)} />
          我确认此 Agent 使用 YOLO 自动批准其工具和命令请求
        </label>}
        {error && <div className="aha-notice error" role="alert">{error}</div>}
        <div className="aha-settings-row">
          <button type="button" className="aha-btn aha-btn-primary aha-btn-sm" disabled={saving || !draft || (confirmYolo && !confirmed)}
            onClick={() => void save()}>{saving ? '保存中…' : '保存启动默认值'}</button>
          <small role="status">{message}</small>
        </div>
      </div>
    </details>
  );
}
