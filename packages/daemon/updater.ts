import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { UpdateStatus } from '../shared/types.ts';
import type { Store } from './db.ts';
import { isCodexHost } from './paths.ts';
import { HttpError } from './sessions.ts';
import { launchFor, runOnce } from './win-proc.ts';

const ANTIGRAVITY_REPO = 'baolei-h/Agent-Handoff-for-Antigravity';
const CODEX_REPO = 'baolei-h/Agent-Handoff-in-Codex-AHC';
const DEFAULT_BRANCH = 'main';
const AUTO_CHECK_INITIAL_DELAY_MS = 5_000;
const AUTO_CHECK_INTERVAL_MS = 6 * 3600 * 1000;
const FETCH_TIMEOUT_MS = 8_000;
const USER_AGENT = 'AHA-Antigravity-Plugin';
const KV_KEY = 'update_prefs';

interface InstallMeta {
  version?: string;
  repo?: string;
  branch?: string;
  sourceDir?: string;
  commit?: string;
  deployedAt?: number;
}

interface UpdatePrefs {
  autoCheck: boolean;
}

export interface UpdaterHooks {
  onStatusChange?: (status: UpdateStatus) => void;
  onRequestRestart?: () => void;
}

function isExistingDir(p: string | undefined): p is string {
  if (!p) return false;
  try {
    return fs.statSync(p).isDirectory();
  } catch {
    return false;
  }
}

function hasGitRepo(dir: string | undefined): boolean {
  if (!isExistingDir(dir)) return false;
  try {
    return fs.existsSync(path.join(dir, '.git'));
  } catch {
    return false;
  }
}

function readLocalGitHead(dir: string | undefined): string | undefined {
  if (!hasGitRepo(dir)) return undefined;
  try {
    const sha = execFileSync('git', ['rev-parse', 'HEAD'], {
      cwd: dir,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
    }).trim();
    return /^[0-9a-f]{7,40}$/i.test(sha) ? sha : undefined;
  } catch {
    return undefined;
  }
}

function loadInstallMeta(): InstallMeta {
  const here = path.dirname(fileURLToPath(import.meta.url));
  const candidates = [
    path.join(here, 'install-meta.json'),
    path.join(here, '..', '..', 'dist', 'install-meta.json'),
    process.env.AHA_PLUGIN_ROOT ? path.join(process.env.AHA_PLUGIN_ROOT, 'dist', 'install-meta.json') : undefined,
    isCodexHost() ? undefined : path.join(os.homedir(), '.gemini', 'config', 'plugins', 'agent-handoff', 'dist', 'install-meta.json'),
  ];
  for (const file of candidates) {
    if (!file) continue;
    try {
      if (fs.existsSync(file)) {
        const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as InstallMeta;
        if (parsed && typeof parsed === 'object') return parsed;
      }
    } catch {
      /* try next candidate */
    }
  }
  return {};
}

function parseSemver(raw: string): { nums: [number, number, number]; pre: string } | null {
  const clean = raw.trim().replace(/^v/i, '');
  const m = clean.match(/^(\d+)\.(\d+)\.(\d+)(?:-(.+))?$/);
  if (!m) return null;
  return {
    nums: [Number(m[1]), Number(m[2]), Number(m[3])],
    pre: m[4] ?? '',
  };
}

/** Returns >0 if a > b, <0 if a < b, 0 if equal. */
export function compareSemver(a: string, b: string): number {
  const pa = parseSemver(a);
  const pb = parseSemver(b);
  if (!pa || !pb) return a.trim().localeCompare(b.trim());
  for (let i = 0; i < 3; i++) {
    if (pa.nums[i] !== pb.nums[i]) return pa.nums[i] - pb.nums[i];
  }
  if (!pa.pre && pb.pre) return 1;
  if (pa.pre && !pb.pre) return -1;
  return pa.pre.localeCompare(pb.pre);
}

async function fetchJsonWithTimeout(url: string, headers: Record<string, string>): Promise<any> {
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), FETCH_TIMEOUT_MS);
  try {
    const res = await fetch(url, { headers, signal: ctl.signal });
    if (!res.ok) {
      throw new Error(`HTTP ${res.status} (${url})`);
    }
    return await res.json();
  } finally {
    clearTimeout(timer);
  }
}

export class Updater {
  private repo: string;
  private branch: string;
  private repoUrl: string;
  private sourceDir?: string;
  private deployedCommit?: string;
  private currentVersion: string;

  private latestVersion?: string;
  private latestCommit?: string;
  private latestCommitMessage?: string;
  private releaseNotes?: string;
  private updateAvailable = false;
  private autoCheck = true;
  private lastCheckedAt?: number;
  private checking = false;
  private updating = false;
  private lastError?: string;
  private lastMessage?: string;

  private inflightCheck: Promise<UpdateStatus> | null = null;
  private initialTimer?: NodeJS.Timeout;
  private intervalTimer?: NodeJS.Timeout;

  constructor(
    private readonly store: Store,
    currentVersion: string,
    private readonly hooks: UpdaterHooks = {},
  ) {
    this.currentVersion = currentVersion;
    const meta = loadInstallMeta();
    this.repo = isCodexHost() ? CODEX_REPO
      : typeof meta.repo === 'string' && meta.repo.trim() ? meta.repo.trim() : ANTIGRAVITY_REPO;
    this.branch = typeof meta.branch === 'string' && meta.branch.trim() ? meta.branch.trim() : DEFAULT_BRANCH;
    this.repoUrl = `https://github.com/${this.repo}`;
    this.sourceDir = typeof meta.sourceDir === 'string' && meta.sourceDir.trim() ? meta.sourceDir.trim() : undefined;
    this.deployedCommit =
      (typeof meta.commit === 'string' && meta.commit.trim() ? meta.commit.trim() : undefined) ??
      readLocalGitHead(this.sourceDir);

    const saved = this.store.getKv<Partial<UpdatePrefs>>(KV_KEY, {});
    this.autoCheck = typeof saved?.autoCheck === 'boolean' ? saved.autoCheck : !isCodexHost();
  }

  getStatus(): UpdateStatus {
    const canSelfUpdate = !isCodexHost() && hasGitRepo(this.sourceDir);
    return {
      currentVersion: this.currentVersion,
      ...(this.latestVersion ? { latestVersion: this.latestVersion } : {}),
      ...(this.latestCommit ? { latestCommit: this.latestCommit } : {}),
      ...(this.latestCommitMessage ? { latestCommitMessage: this.latestCommitMessage } : {}),
      ...(this.releaseNotes ? { releaseNotes: this.releaseNotes } : {}),
      updateAvailable: this.updateAvailable,
      autoCheck: this.autoCheck,
      ...(this.lastCheckedAt !== undefined ? { lastCheckedAt: this.lastCheckedAt } : {}),
      checking: this.checking,
      updating: this.updating,
      ...(this.lastError ? { lastError: this.lastError } : {}),
      ...(this.lastMessage ? { lastMessage: this.lastMessage } : {}),
      repoUrl: this.repoUrl,
      canSelfUpdate,
      ...(this.sourceDir ? { sourceDir: this.sourceDir } : {}),
    };
  }

  private emit(): void {
    try {
      this.hooks.onStatusChange?.(this.getStatus());
    } catch {
      /* ignore listener errors */
    }
  }

  setPrefs(prefs: { autoCheck: boolean }): UpdateStatus {
    this.autoCheck = Boolean(prefs.autoCheck);
    this.store.setKv(KV_KEY, { autoCheck: this.autoCheck });
    this.clearTimers();
    if (this.autoCheck) {
      this.scheduleRecurring();
    }
    this.emit();
    return this.getStatus();
  }

  private clearTimers(): void {
    if (this.initialTimer) {
      clearTimeout(this.initialTimer);
      this.initialTimer = undefined;
    }
    if (this.intervalTimer) {
      clearInterval(this.intervalTimer);
      this.intervalTimer = undefined;
    }
  }

  private scheduleRecurring(): void {
    if (this.intervalTimer) return;
    this.intervalTimer = setInterval(() => {
      if (this.autoCheck && !this.updating) {
        void this.check(false);
      }
    }, AUTO_CHECK_INTERVAL_MS);
    this.intervalTimer.unref();
  }

  startAutoCheck(): void {
    this.clearTimers();
    if (!this.autoCheck) return;
    this.initialTimer = setTimeout(() => {
      this.initialTimer = undefined;
      if (this.autoCheck && !this.updating) {
        void this.check(false);
      }
    }, AUTO_CHECK_INITIAL_DELAY_MS);
    this.initialTimer.unref();
    this.scheduleRecurring();
  }

  dispose(): void {
    this.clearTimers();
  }

  async check(manual = false): Promise<UpdateStatus> {
    if (this.inflightCheck) return this.inflightCheck;

    this.inflightCheck = (async () => {
      this.checking = true;
      if (manual) {
        this.lastError = undefined;
        this.lastMessage = undefined;
      }
      this.emit();

      const rawUrl = `https://raw.githubusercontent.com/${this.repo}/${this.branch}/plugin/plugin.json`;
      const commitUrl = `https://api.github.com/repos/${this.repo}/commits/${this.branch}`;
      const baseHeaders = { 'User-Agent': USER_AGENT };

      const [pluginRes, commitRes] = await Promise.allSettled([
        fetchJsonWithTimeout(rawUrl, baseHeaders),
        fetchJsonWithTimeout(commitUrl, { ...baseHeaders, Accept: 'application/vnd.github+json' }),
      ]);

      let remoteVersion: string | undefined;
      let remoteFullSha: string | undefined;
      let remoteCommitMsg: string | undefined;
      const errors: string[] = [];

      if (pluginRes.status === 'fulfilled' && pluginRes.value && typeof pluginRes.value === 'object') {
        if (typeof pluginRes.value.version === 'string' && pluginRes.value.version.trim()) {
          remoteVersion = pluginRes.value.version.trim();
        }
      } else if (pluginRes.status === 'rejected') {
        errors.push((pluginRes.reason as Error)?.message || String(pluginRes.reason));
      }

      if (commitRes.status === 'fulfilled' && commitRes.value && typeof commitRes.value === 'object') {
        if (typeof commitRes.value.sha === 'string' && commitRes.value.sha.trim()) {
          remoteFullSha = commitRes.value.sha.trim();
        }
        const fullMsg = typeof commitRes.value.commit?.message === 'string' ? commitRes.value.commit.message.trim() : '';
        if (fullMsg) {
          remoteCommitMsg = fullMsg;
        }
      } else if (commitRes.status === 'rejected') {
        errors.push((commitRes.reason as Error)?.message || String(commitRes.reason));
      }

      this.lastCheckedAt = Date.now();
      this.checking = false;

      if (!remoteVersion && !remoteFullSha) {
        this.lastError = `检查更新失败: ${errors[0] || '无法连接到 GitHub'}`;
        this.emit();
        return this.getStatus();
      }

      this.lastError = undefined;
      if (remoteVersion) this.latestVersion = remoteVersion;
      if (remoteFullSha) this.latestCommit = remoteFullSha.slice(0, 7);
      if (remoteCommitMsg) {
        const firstLine = remoteCommitMsg.split(/\r?\n/)[0]?.trim() || remoteCommitMsg;
        this.latestCommitMessage = firstLine;
        this.releaseNotes = remoteCommitMsg;
      }

      let available = false;
      if (remoteVersion) {
        const cmp = compareSemver(remoteVersion, this.currentVersion);
        if (cmp > 0) {
          available = true;
        } else if (cmp === 0 && remoteFullSha && this.deployedCommit) {
          available = remoteFullSha.toLowerCase() !== this.deployedCommit.toLowerCase();
        }
      } else if (remoteFullSha && this.deployedCommit) {
        available = remoteFullSha.toLowerCase() !== this.deployedCommit.toLowerCase();
      }

      this.updateAvailable = available;
      if (manual) {
        this.lastMessage = available
          ? `发现新版本 ${this.latestVersion ? `v${this.latestVersion}` : ''}${this.latestCommit ? ` (${this.latestCommit})` : ''}`.trim()
          : `当前已是最新版本 (v${this.currentVersion})`;
      }

      this.emit();
      return this.getStatus();
    })();

    try {
      return await this.inflightCheck;
    } finally {
      this.inflightCheck = null;
    }
  }

  async applyUpdate(): Promise<{ ok: boolean; update: UpdateStatus; message: string }> {
    if (isCodexHost()) throw new HttpError(409, 'Codex 工作台请在源码目录更新并重新构建。');
    if (this.updating) {
      throw new HttpError(409, '正在更新中，请稍候完成。');
    }

    this.updating = true;
    this.lastError = undefined;
    this.lastMessage = '正在检查本地仓库并拉取更新…';
    this.emit();

    try {
      if (!this.sourceDir || !hasGitRepo(this.sourceDir)) {
        const message =
          `未找到本地 Git 源码仓库，无法自动拉取更新。请手动执行：\n` +
          `git clone ${this.repoUrl}.git && cd Agent-Handoff-for-Antigravity && npm install && npm run release\n` +
          `或访问 ${this.repoUrl} 获取最新版本。`;
        this.lastMessage = message;
        this.updating = false;
        this.emit();
        return { ok: false, update: this.getStatus(), message };
      }

      const gitSpec = launchFor('git', ['status', '--porcelain']);
      if (!gitSpec) {
        const message = '未在 PATH 中找到 git，无法执行自动更新。请手动拉取仓库并运行 npm run release。';
        this.lastError = message;
        this.lastMessage = undefined;
        this.updating = false;
        this.emit();
        return { ok: false, update: this.getStatus(), message };
      }

      // 1. Check working tree cleanliness
      const statusRes = await runOnce(gitSpec, this.sourceDir, 15_000);
      if (statusRes.code !== 0) {
        const message = `检查本地仓库状态失败: ${statusRes.out.trim().slice(-300) || `exit ${statusRes.code}`}`;
        this.lastError = message;
        this.lastMessage = undefined;
        this.updating = false;
        this.emit();
        return { ok: false, update: this.getStatus(), message };
      }
      if (statusRes.out.trim().length > 0) {
        const message = '本地源码仓库存在未提交的修改，已取消自动更新以保护本地改动。请先提交或暂存修改后再试。';
        this.lastError = message;
        this.lastMessage = undefined;
        this.updating = false;
        this.emit();
        return { ok: false, update: this.getStatus(), message };
      }

      // 2. Pull latest fast-forward commit
      this.lastMessage = `正在从 origin/${this.branch} 拉取最新代码…`;
      this.emit();
      const pullSpec = launchFor('git', ['pull', '--ff-only', 'origin', this.branch])!;
      const pullRes = await runOnce(pullSpec, this.sourceDir, 60_000);
      if (pullRes.code !== 0) {
        const message = `git pull 失败: ${pullRes.out.trim().slice(-400) || `exit ${pullRes.code}`}`;
        this.lastError = message;
        this.lastMessage = undefined;
        this.updating = false;
        this.emit();
        return { ok: false, update: this.getStatus(), message };
      }

      // 3. Build & deploy plugin via npm run release
      this.lastMessage = '正在构建并部署新版本 (npm run release)…';
      this.emit();
      const npmSpec = launchFor('npm', ['run', 'release']);
      if (!npmSpec) {
        const message = '未在 PATH 中找到 npm，无法自动构建部署。请手动在仓库目录运行 npm run release。';
        this.lastError = message;
        this.lastMessage = undefined;
        this.updating = false;
        this.emit();
        return { ok: false, update: this.getStatus(), message };
      }

      const buildRes = await runOnce(npmSpec, this.sourceDir, 180_000);
      if (buildRes.code !== 0) {
        const message = `构建部署失败 (npm run release): ${buildRes.out.trim().slice(-500) || `exit ${buildRes.code}`}`;
        this.lastError = message;
        this.lastMessage = undefined;
        this.updating = false;
        this.emit();
        return { ok: false, update: this.getStatus(), message };
      }

      // 4. Refresh local version & commit metadata
      try {
        const updatedPluginJson = JSON.parse(
          fs.readFileSync(path.join(this.sourceDir, 'plugin', 'plugin.json'), 'utf8'),
        ) as { version?: string };
        if (typeof updatedPluginJson?.version === 'string' && updatedPluginJson.version.trim()) {
          this.currentVersion = updatedPluginJson.version.trim();
        }
      } catch {
        /* ignore */
      }
      const newHead = readLocalGitHead(this.sourceDir);
      if (newHead) {
        this.deployedCommit = newHead;
        this.latestCommit = newHead.slice(0, 7);
      }

      this.updateAvailable = false;
      this.lastError = undefined;
      this.lastMessage = '已更新并部署，正在重启守护进程，重新打开面板即可使用新版';
      this.updating = false;
      this.emit();

      // Allow HTTP response to flush before graceful daemon exit so sidecar / MCP restarts into new code.
      const restartTimer = setTimeout(() => {
        try {
          this.hooks.onRequestRestart?.();
        } catch {
          process.exit(0);
        }
      }, 1200);
      restartTimer.unref();

      return { ok: true, update: this.getStatus(), message: this.lastMessage };
    } catch (e) {
      const message = `更新过程发生异常: ${(e as Error)?.message || String(e)}`;
      this.lastError = message;
      this.lastMessage = undefined;
      this.updating = false;
      this.emit();
      return { ok: false, update: this.getStatus(), message };
    }
  }
}
