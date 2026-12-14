import os from 'node:os';
import path from 'node:path';
import fs from 'node:fs';

export function isCodexHost(): boolean {
  return process.env.AHA_HOST === 'codex';
}

/** Shared data directory used by daemon, MCP server and the Stop hook. */
export function dataDir(): string {
  const d = process.env.AHA_DATA_DIR || (isCodexHost()
    ? path.join(os.homedir(), '.ahc', 'data')
    : path.join(os.homedir(), '.gemini', 'aha-data'));
  fs.mkdirSync(d, { recursive: true });
  return d;
}

export const daemonInfoPath = () => path.join(dataDir(), 'daemon.json');
export const nativeSessionsPath = () => path.join(dataDir(), 'native-sessions.json');
export const dbPath = () => path.join(dataDir(), 'aha.db');
export const modelCachePath = () => path.join(dataDir(), 'model-cache.json');
export const settingsPath = () => path.join(dataDir(), 'settings.json');
export const probeCwd = () => {
  const d = path.join(dataDir(), 'probe-cwd');
  fs.mkdirSync(d, { recursive: true });
  return d;
};

export function antigravityBrainDir(): string {
  return process.env.AHA_BRAIN_DIR || path.join(os.homedir(), '.gemini', 'antigravity', 'brain');
}

export function atomicWriteJson(file: string, data: unknown): void {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
  fs.renameSync(tmp, file);
}

export function readJson<T>(file: string, fallback: T): T {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8')) as T;
  } catch {
    return fallback;
  }
}
