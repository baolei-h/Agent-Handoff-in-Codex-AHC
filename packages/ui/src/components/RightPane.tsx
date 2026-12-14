import React, { useCallback, useEffect, useState } from 'react';
import type { FileNode, GitChange } from '../../../shared/types.ts';
import { formatBytes, joinWinOrPosixPath } from '../lib/agents.ts';
import { ahaClient, type FileContent } from '../lib/client.ts';
import { highlightCode, renderDiffHtml, renderMarkdown } from '../lib/markdown.ts';
import { Icon } from './Icon.tsx';

interface RightPaneProps {
  cwd: string;
  onToast: (msg: string) => void;
}

type RightTab = 'files' | 'changes' | 'preview';

interface PreviewState {
  rel: string;
  mode: 'file' | 'diff';
  mdRendered: boolean;
  file?: FileContent;
  diff?: string;
  loading: boolean;
  error?: string;
}

function gitBadgeClass(status: string): string {
  const s = status.trim().toUpperCase();
  if (s.includes('D')) return 'aha-git-badge aha-git-D';
  if (s.includes('A')) return 'aha-git-badge aha-git-A';
  if (s.includes('M') || s.includes('R')) return 'aha-git-badge aha-git-M';
  return 'aha-git-badge aha-git-Q';
}

export const RightPane: React.FC<RightPaneProps> = ({ cwd, onToast }) => {
  const [tab, setTab] = useState<RightTab>('files');
  const [dirMap, setDirMap] = useState<Record<string, FileNode[]>>({});
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [loadingDir, setLoadingDir] = useState<Record<string, boolean>>({});
  const [fsError, setFsError] = useState<string | null>(null);

  const [gitLoading, setGitLoading] = useState(false);
  const [isGitRepo, setIsGitRepo] = useState(true);
  const [changes, setChanges] = useState<GitChange[]>([]);

  const [preview, setPreview] = useState<PreviewState | null>(null);

  const loadDir = useCallback(
    async (rel: string) => {
      if (!cwd) return;
      setLoadingDir((prev) => ({ ...prev, [rel]: true }));
      try {
        const nodes = await ahaClient.listDir(cwd, rel);
        setDirMap((prev) => ({ ...prev, [rel]: nodes }));
        setFsError(null);
      } catch (err) {
        if (rel === '') {
          setFsError(err instanceof Error ? err.message : String(err));
        } else {
          onToast(`读取目录失败: ${err instanceof Error ? err.message : String(err)}`);
        }
      } finally {
        setLoadingDir((prev) => ({ ...prev, [rel]: false }));
      }
    },
    [cwd, onToast],
  );

  const loadGit = useCallback(async () => {
    if (!cwd) return;
    setGitLoading(true);
    try {
      const res = await ahaClient.gitStatus(cwd);
      setIsGitRepo(res.isRepo);
      setChanges(res.changes);
    } catch {
      setIsGitRepo(false);
      setChanges([]);
    } finally {
      setGitLoading(false);
    }
  }, [cwd]);

  useEffect(() => {
    setDirMap({});
    setExpanded({});
    setPreview(null);
    if (!cwd) return;
    void loadDir('');
    void loadGit();
  }, [cwd, loadDir, loadGit]);

  const toggleFolder = (rel: string) => {
    const next = !expanded[rel];
    setExpanded((prev) => ({ ...prev, [rel]: next }));
    if (next && !dirMap[rel]) {
      void loadDir(rel);
    }
  };

  const openFilePreview = async (rel: string) => {
    setTab('preview');
    setPreview({ rel, mode: 'file', mdRendered: true, loading: true });
    try {
      const file = await ahaClient.readFile(cwd, rel);
      setPreview({ rel, mode: 'file', mdRendered: true, file, loading: false });
    } catch (err) {
      setPreview({
        rel,
        mode: 'file',
        mdRendered: true,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const openDiffPreview = async (rel: string) => {
    setTab('preview');
    setPreview({ rel, mode: 'diff', mdRendered: true, loading: true });
    try {
      const diff = await ahaClient.gitDiff(cwd, rel);
      setPreview({ rel, mode: 'diff', mdRendered: true, diff, loading: false });
    } catch (err) {
      setPreview({
        rel,
        mode: 'diff',
        mdRendered: true,
        loading: false,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  };

  const handleOpenInAntigravity = async (rel: string) => {
    const absPath = joinWinOrPosixPath(cwd, rel);
    const res = await ahaClient.openInAntigravity(absPath);
    if (res.ok) {
      onToast(`已在 Antigravity 中打开 ${rel}`);
    } else {
      onToast(res.reason || `无法打开 ${rel}`);
    }
  };

  const renderTree = (rel: string, depth: number): React.ReactNode => {
    const nodes = dirMap[rel] ?? [];
    return nodes.map((node) => {
      const isOpen = !!expanded[node.path];
      const isSelected = preview?.rel === node.path;
      return (
        <React.Fragment key={node.path}>
          <button
            type="button"
            className={`aha-tree-row ${isSelected ? 'active' : ''}`}
            style={{ paddingInlineStart: 8 + depth * 14 }}
            aria-expanded={node.dir ? isOpen : undefined}
            aria-current={isSelected ? 'true' : undefined}
            onClick={() => (node.dir ? toggleFolder(node.path) : void openFilePreview(node.path))}
          >
            <span className="aha-tree-twist" aria-hidden="true">
              {node.dir && <Icon name={isOpen ? 'down' : 'chevron'} size={12} />}
            </span>
            <Icon name={node.dir ? 'folder' : 'file'} size={15} />
            <span className="aha-tree-name" title={node.path}>{node.name}</span>
            {!node.dir && node.size !== undefined && (
              <small className="aha-tree-size">{formatBytes(node.size)}</small>
            )}
          </button>
          {node.dir && isOpen && (
            loadingDir[node.path] ? (
              <div style={{ paddingLeft: 26 + depth * 14, fontSize: 11, color: 'var(--aha-fg-3)' }}>
                加载中…
              </div>
            ) : (
              renderTree(node.path, depth + 1)
            )
          )}
        </React.Fragment>
      );
    });
  };

  const isMarkdown = preview?.file?.ext === '.md' || preview?.file?.ext === '.markdown';

  return (
    <aside className="aha-right" aria-label="文件与 Diff">
      <div className="aha-right-head">
        <h2><Icon name="panel" size={15} />文件与 Diff</h2>
        <button
          type="button"
          className="aha-btn aha-btn-ghost aha-btn-xs"
          onClick={() => {
            void loadDir('');
            void loadGit();
          }}
          title="刷新文件和 Git 状态"
          aria-label="刷新文件和 Git 状态"
        >
          <Icon name="refresh" size={15} />
        </button>
      </div>
      <div className="aha-view-tabs aha-right-tabs" role="group" aria-label="文件面板视图">
        <button type="button" aria-pressed={tab === 'files'} onClick={() => setTab('files')}>文件</button>
        <button type="button" aria-pressed={tab === 'changes'} onClick={() => setTab('changes')}>
          变更{changes.length > 0 ? ` (${changes.length})` : ''}
        </button>
        <button type="button" aria-pressed={tab === 'preview'} onClick={() => setTab('preview')}>预览</button>
      </div>

      {tab === 'files' && (
        <div className="aha-right-body">
          {!cwd ? (
            <div className="aha-right-placeholder">未选择工作区目录</div>
          ) : fsError ? (
            <div className="aha-notice error">{fsError}</div>
          ) : loadingDir[''] && !dirMap[''] ? (
            <div className="aha-right-placeholder">加载目录中…</div>
          ) : (dirMap[''] ?? []).length === 0 ? (
            <div className="aha-right-placeholder">目录为空</div>
          ) : (
            renderTree('', 0)
          )}
        </div>
      )}

      {tab === 'changes' && (
        <div className="aha-right-body">
          {gitLoading ? (
            <div className="aha-right-placeholder">检查 Git 变更中…</div>
          ) : !isGitRepo ? (
            <div className="aha-right-placeholder">当前目录不是 Git 仓库。</div>
          ) : changes.length === 0 ? (
            <div className="aha-right-placeholder">工作区干净，暂无未提交改动。</div>
          ) : (
            <div className="aha-change-list">
              {changes.map((c) => (
                <div
                  key={`${c.status}-${c.path}`}
                  className="aha-change-row"
                >
                  <button
                    type="button"
                    className={`aha-tree-row ${preview?.rel === c.path && preview.mode === 'diff' ? 'active' : ''}`}
                    aria-current={preview?.rel === c.path && preview.mode === 'diff' ? 'true' : undefined}
                    onClick={() => void openDiffPreview(c.path)}
                    title={`查看 Diff: ${c.path}`}
                  >
                    <span className={gitBadgeClass(c.status)}>{c.status}</span>
                    <span className="aha-tree-name">{c.path}</span>
                  </button>
                  {ahaClient.hasAntigravityEditor && <button
                    type="button"
                    className="aha-btn aha-btn-ghost aha-btn-xs"
                    onClick={() => void handleOpenInAntigravity(c.path)}
                    title="在 Antigravity 打开"
                    aria-label={`在 Antigravity 打开 ${c.path}`}
                  >
                    <Icon name="external" size={14} />
                  </button>}
                </div>
              ))}
            </div>
          )}
        </div>
      )}

      {tab === 'preview' && (
        <div className="aha-file-preview">
          {!preview ? (
            <div className="aha-right-placeholder">
              从「文件」或「变更」中选择要预览的文件。
            </div>
          ) : (
            <>
              <div className="aha-preview-bar">
                <div className="aha-preview-name">
                  <Icon name={preview.mode === 'diff' ? 'diff' : 'file'} size={15} />
                  <span title={preview.rel}>{preview.rel}</span>
                </div>
                <div className="aha-preview-actions">
                  {preview.mode === 'diff' ? (
                    <button
                      type="button"
                      className="aha-btn aha-btn-ghost aha-btn-xs"
                      onClick={() => void openFilePreview(preview.rel)}
                    >
                      全文
                    </button>
                  ) : (
                    <>
                      {isMarkdown && (
                        <button
                          type="button"
                          className="aha-btn aha-btn-ghost aha-btn-xs"
                          onClick={() =>
                            setPreview((p) => (p ? { ...p, mdRendered: !p.mdRendered } : p))
                          }
                        >
                          {preview.mdRendered ? '原文' : '渲染预览'}
                        </button>
                      )}
                      {isGitRepo && (
                        <button
                          type="button"
                          className="aha-btn aha-btn-ghost aha-btn-xs"
                          onClick={() => void openDiffPreview(preview.rel)}
                        >
                          Diff
                        </button>
                      )}
                    </>
                  )}
                  {ahaClient.hasAntigravityEditor && <button
                    type="button"
                    className="aha-btn aha-btn-ghost aha-btn-xs"
                    onClick={() => void handleOpenInAntigravity(preview.rel)}
                  >
                    <Icon name="external" size={14} />在 Antigravity 打开
                  </button>}
                </div>
              </div>

              <div className="aha-right-body aha-file-preview-content">
                {preview.loading ? (
                  <div style={{ padding: 14, color: 'var(--aha-fg-3)' }}>加载中…</div>
                ) : preview.error ? (
                  <div style={{ padding: 10 }}>
                    <div className="aha-notice error">{preview.error}</div>
                  </div>
                ) : preview.mode === 'diff' ? (
                  <div
                    className="aha-diff"
                    dangerouslySetInnerHTML={{ __html: renderDiffHtml(preview.diff ?? '') }}
                  />
                ) : preview.file?.kind === 'image' && preview.file.dataUrl ? (
                  <div style={{ padding: 14, textAlign: 'center' }}>
                    <img
                      src={preview.file.dataUrl}
                      alt={preview.rel}
                      style={{ maxWidth: '100%', borderRadius: 6, border: '1px solid var(--aha-border)' }}
                    />
                  </div>
                ) : preview.file?.kind === 'binary' ? (
                  <div style={{ padding: 14, color: 'var(--aha-fg-3)' }}>
                    二进制文件（{formatBytes(preview.file.size)}），无法以文本预览。
                  </div>
                ) : preview.file?.kind === 'toolarge' ? (
                  <div style={{ padding: 14, color: 'var(--aha-fg-3)' }}>
                    文件过大（{formatBytes(preview.file.size)}），超出在线预览限制。
                  </div>
                ) : isMarkdown && preview.mdRendered ? (
                  <div
                    className="aha-md"
                    style={{ padding: 14 }}
                    dangerouslySetInnerHTML={{ __html: renderMarkdown(preview.file?.text ?? '') }}
                  />
                ) : (
                  <pre className="aha-preview-code">
                    <code
                      className="hljs"
                      dangerouslySetInnerHTML={{
                        __html: highlightCode(preview.file?.text ?? '', preview.file?.ext),
                      }}
                    />
                  </pre>
                )}
              </div>
            </>
          )}
        </div>
      )}
    </aside>
  );
};
