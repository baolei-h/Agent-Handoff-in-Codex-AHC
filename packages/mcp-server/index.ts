import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import {
  CallToolRequestSchema,
  ListResourcesRequestSchema,
  ListToolsRequestSchema,
  ReadResourceRequestSchema,
} from '@modelcontextprotocol/sdk/types.js';
import { daemonInfoPath, isCodexHost, readJson } from '../daemon/paths.ts';
import type { DaemonInfo } from '../daemon/server.ts';
import { APP_VERSION } from '../shared/types.ts';
import { isTaskTool, taskTools } from '../shared/task-tools.ts';
import { isRunTool, runTools } from '../shared/run-types.ts';
import { z } from 'zod';

const VERSION = APP_VERSION;
const codexHost = isCodexHost();
const brand = codexHost ? 'AHC' : 'AHA';
const workbenchTitle = `Agent Handoff (${brand})`;
const handoffTitle = `${brand} Handoff`;
const tasksTitle = `${brand} 子任务`;
const uiBase = `ui://${brand.toLowerCase()}`;
const WORKBENCH_URI = `${uiBase}/workbench.html`;
const AUX_URI = `${uiBase}/aux.html`;
const TASKS_URI = `${uiBase}/tasks.html`;
const MCP_APP_MIME = 'text/html;profile=mcp-app';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = process.env.AHA_PLUGIN_ROOT || path.resolve(HERE, '..');

function resolveExisting(candidates: (string | undefined)[]): string | null {
  for (const c of candidates) {
    if (c && fs.existsSync(c)) return c;
  }
  return null;
}

function daemonScriptPath(): string {
  const found = resolveExisting([
    process.env.AHA_DAEMON_SCRIPT,
    path.join(PLUGIN_ROOT, 'dist', 'daemon.mjs'),
    path.join(HERE, 'daemon.mjs'),
    path.join(PLUGIN_ROOT, 'sidecars', 'aha-daemon', 'daemon.mjs'),
  ]);
  if (!found) {
    throw new Error(`AHA daemon script not found under ${PLUGIN_ROOT}`);
  }
  return found;
}

function uiHtmlPath(view: 'workbench' | 'aux'): string {
  const filename = view === 'workbench' ? 'workbench.html' : 'aux.html';
  const envOverride = view === 'workbench' ? process.env.AHA_WORKBENCH_HTML : process.env.AHA_AUX_HTML;
  const found = resolveExisting([
    envOverride,
    path.join(PLUGIN_ROOT, 'dist', filename),
    path.join(HERE, filename),
  ]);
  if (!found) {
    throw new Error(`UI asset ${filename} not found under ${PLUGIN_ROOT}/dist`);
  }
  return found;
}

async function checkHealth(info: DaemonInfo | null): Promise<boolean> {
  if (!info || !info.port || !info.token) return false;
  const ctl = new AbortController();
  const timer = setTimeout(() => ctl.abort(), 1500);
  try {
    const res = await fetch(`http://127.0.0.1:${info.port}/healthz`, { signal: ctl.signal });
    if (!res.ok) return false;
    const data = (await res.json()) as { ok?: boolean };
    return data?.ok === true;
  } catch {
    return false;
  } finally {
    clearTimeout(timer);
  }
}

let ensureInflight: Promise<DaemonInfo> | null = null;

async function ensureDaemon(): Promise<DaemonInfo> {
  const existing = readJson<DaemonInfo | null>(daemonInfoPath(), null);
  if (await checkHealth(existing)) return existing!;

  if (ensureInflight) return ensureInflight;

  ensureInflight = (async () => {
    const script = daemonScriptPath();
    const child = spawn(process.execPath, [script], {
      detached: true,
      stdio: 'ignore',
      windowsHide: true,
      env: process.env,
    });
    child.unref();

    const deadline = Date.now() + 8000;
    while (Date.now() < deadline) {
      await new Promise((r) => setTimeout(r, 150));
      const info = readJson<DaemonInfo | null>(daemonInfoPath(), null);
      if (await checkHealth(info)) return info!;
    }
    throw new Error('AHA daemon did not become healthy within 8 seconds.');
  })();

  try {
    return await ensureInflight;
  } finally {
    ensureInflight = null;
  }
}

async function daemonFetch(
  method: string,
  reqPath: string,
  body?: unknown,
  retry = true,
): Promise<{ ok: boolean; status: number; data: unknown; daemon: DaemonInfo }> {
  const daemon = await ensureDaemon();
  const safeMethod = method.toUpperCase();
  if (!['GET', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(safeMethod)) {
    throw new Error(`Unsupported HTTP method: ${method}`);
  }
  if (!reqPath.startsWith('/api/') && reqPath !== '/healthz') {
    throw new Error(`Invalid daemon API path: ${reqPath}`);
  }

  const url = `http://127.0.0.1:${daemon.port}${reqPath}`;
  const headers: Record<string, string> = {
    Authorization: `Bearer ${daemon.token}`,
  };
  let serialized: string | undefined;
  if (body !== undefined && safeMethod !== 'GET') {
    headers['Content-Type'] = 'application/json';
    serialized = JSON.stringify(body);
  }

  try {
    const res = await fetch(url, { method: safeMethod, headers, body: serialized });
    if (res.status === 401 && retry) {
      return daemonFetch(method, reqPath, body, false);
    }
    const text = await res.text();
    let data: unknown = null;
    try {
      data = text ? JSON.parse(text) : null;
    } catch {
      data = { raw: text };
    }
    return { ok: res.ok, status: res.status, data, daemon };
  } catch (e) {
    if (retry) {
      return daemonFetch(method, reqPath, body, false);
    }
    throw e;
  }
}

function resourceMeta(port?: number) {
  const connectDomains = port && !codexHost ? [`http://127.0.0.1:${port}`, `ws://127.0.0.1:${port}`] : [];
  return {
    ui: {
      prefersBorder: false,
      csp: { connectDomains, resourceDomains: ['data:', 'blob:'] },
    },
  };
}

const server = new Server(
  { name: codexHost ? 'agent-handoff-in-codex' : 'agent-handoff-hub', version: VERSION },
  { capabilities: { tools: {}, resources: {} } },
);
const hasUi = () => {
  const extensions = server.getClientCapabilities()?.extensions;
  return Boolean(extensions?.['io.modelcontextprotocol/ui'] || extensions?.['com.google.antigravity/ui']);
};
const appTools = new Set(['aha_bootstrap', 'aha_api', 'aha_events']);

function appEntry(resourceUri: string, type: 'global' | 'aux_pane', title: string) {
  const standard = { ui: { resourceUri } };
  return codexHost ? standard : {
    ...standard,
    'ui/resourceUri': resourceUri,
    'com.google.antigravity/ui': { entrypoints: [{ type, title }] },
  };
}

server.setRequestHandler(ListResourcesRequestSchema, async () => {
  const info = readJson<DaemonInfo | null>(daemonInfoPath(), null);
  const port = info?.port;
  return {
    resources: [
      {
        uri: WORKBENCH_URI,
        name: `${brand} Workbench`,
        description: 'Multi-agent workbench.',
        mimeType: MCP_APP_MIME,
        _meta: resourceMeta(port),
      },
      {
        uri: AUX_URI,
        name: handoffTitle,
        description: 'Compact native conversation handoff view.',
        mimeType: MCP_APP_MIME,
        _meta: resourceMeta(port),
    },
      { uri: TASKS_URI, name: tasksTitle, mimeType: MCP_APP_MIME, _meta: resourceMeta(port) },
  ],
  };
});

server.setRequestHandler(ReadResourceRequestSchema, async (req) => {
  const uri = req.params.uri;
  if (uri !== WORKBENCH_URI && uri !== AUX_URI && uri !== TASKS_URI) {
    throw new Error(`Unknown resource URI: ${uri}`);
  }
  const daemon = await ensureDaemon();
  const file = uiHtmlPath(uri === WORKBENCH_URI ? 'workbench' : 'aux');
  const source = fs.readFileSync(file, 'utf8');
  const html = uri === TASKS_URI ? source.replace('window.__AHA_VIEW__="aux";', 'window.__AHA_VIEW__="tasks";') : source;
  return {
    contents: [
      {
        uri,
        mimeType: MCP_APP_MIME,
        text: html,
        _meta: resourceMeta(daemon.port),
      },
    ],
  };
});

server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: [
    {
      name: 'open_workbench',
      title: workbenchTitle,
      description:
        `Open the ${brand} multi-agent workbench to run Claude Code, Codex, CodeBuddy, Hermes, and Pi side by side.`,
      inputSchema: {
        type: 'object',
        properties: {
          cwd: { type: 'string', description: 'Optional workspace directory to focus' },
        },
      },
      _meta: appEntry(WORKBENCH_URI, 'global', workbenchTitle),
    },
    {
      name: 'open_handoff_pane',
      title: handoffTitle,
      description:
        `Open ${handoffTitle} to continue a native ${codexHost ? 'Codex' : 'Antigravity'} conversation in another coding agent.`,
      inputSchema: {
        type: 'object',
        properties: {
          conversationId: { type: 'string', description: 'Optional native Antigravity conversation ID' },
          cwd: { type: 'string', description: 'Optional workspace directory' },
        },
      },
      _meta: appEntry(AUX_URI, 'aux_pane', handoffTitle),
    },
    {
      name: 'open_task_panel',
      title: tasksTitle,
      description: codexHost
        ? 'Open the AHC task panel to delegate, track and continue tasks.'
        : 'Primary launcher for /aha. Open the AHA 子任务 side panel in the active Antigravity conversation to dispatch, track and continue tasks.',
      inputSchema: { type: 'object', properties: { conversationId: { type: 'string' }, cwd: { type: 'string' }, taskId: { type: 'string' }, runId: { type: 'string' } } },
      _meta: appEntry(TASKS_URI, 'aux_pane', tasksTitle),
    },
    {
      name: 'aha_bootstrap',
      description: 'App-only bootstrap returning workbench state and optional WebSocket connection info.',
      inputSchema: {
        type: 'object',
        properties: {},
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    {
      name: 'aha_api',
      description: 'App-only proxy for AHA daemon REST API calls.',
      inputSchema: {
        type: 'object',
        properties: {
          method: { type: 'string', enum: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE'] },
          path: { type: 'string' },
          body: {},
        },
        required: ['method', 'path'],
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    {
      name: 'aha_events',
      description: 'App-only long-poll event feed fallback for AHA daemon live updates.',
      inputSchema: {
        type: 'object',
        properties: {
          after: { type: 'number' },
          timeoutMs: { type: 'number' },
        },
        required: ['after'],
      },
      _meta: {
        ui: { visibility: ['app'] },
      },
    },
    ...Object.entries({ ...taskTools, ...runTools }).map(([name, { description, schema }]) => ({
      name,
      description,
      inputSchema: { ...z.toJSONSchema(schema), type: 'object' as const },
    })),
  ].filter(({ name }) => !appTools.has(name) || hasUi()),
}));

server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const args = (req.params.arguments ?? {}) as Record<string, unknown>;

  if (appTools.has(name) && !hasUi()) throw new Error('This operation requires an MCP App host');
  if (name === 'open_task_panel') {
    const hints = Object.fromEntries(['conversationId', 'cwd', 'taskId', 'runId']
      .filter((key) => typeof args[key] === 'string').map((key) => [key, args[key]]));
    return {
      content: [{
        type: 'text',
        text: hasUi()
          ? `${brand} task panel opened.`
          : 'Use aha_list_agents, aha_delegate, aha_task_status and aha_task_result here.' + (codexHost ? '' : ' In PowerShell use aha --help.'),
      }],
      structuredContent: { ...hints, view: 'tasks' },
    };
  }

  if (isTaskTool(name) || isRunTool(name)) {
    // Antigravity sometimes includes its display summary inside lazy tool arguments.
    const { toolSummary: _displaySummary, ...taskArgs } = args;
    const reply = await daemonFetch('POST', `/api/${isRunTool(name) ? 'runs' : 'tasks'}/${name}`, taskArgs);
    const needsRestart = reply.status === 404 && reply.daemon.version !== VERSION;
    const data = needsRestart
      ? { error: `AHA daemon v${reply.daemon.version} does not support task scheduling. Restart it with v${VERSION}.` }
      : reply.data as Record<string, unknown>;
    return {
      content: [{ type: 'text', text: JSON.stringify(data) }],
      structuredContent: data,
      ...(reply.ok ? {} : { isError: true }),
    };
  }

  if (name === 'open_workbench' || name === 'open_handoff_pane') {
    const { data } = await daemonFetch('GET', '/api/bootstrap');
    const boot = (data ?? {}) as {
      agents?: { name: string; installed: boolean }[];
      sessions?: unknown[];
      native?: unknown[];
    };
    const installed = (boot.agents ?? []).filter((a) => a.installed).map((a) => a.name);
    const viewName = name === 'open_workbench' ? 'workbench' : 'handoff pane';
    const summary =
      `${workbenchTitle} ${viewName} is ready. ` +
      `Installed agents (${installed.length}): ${installed.join(', ') || 'none'}. ` +
      `Sessions: ${boot.sessions?.length ?? 0}. Native conversations: ${boot.native?.length ?? 0}.`;

    return {
      content: [{ type: 'text', text: summary }],
      structuredContent: {
        view: name === 'open_workbench' ? 'workbench' : 'aux',
        ...(typeof args.cwd === 'string' ? { cwd: args.cwd } : {}),
        ...(typeof args.conversationId === 'string' ? { conversationId: args.conversationId } : {}),
      },
    };
  }

  if (name === 'aha_bootstrap') {
    const res = await daemonFetch('GET', '/api/bootstrap');
    if (!res.ok) {
      throw new Error(`Daemon bootstrap failed (HTTP ${res.status})`);
    }
    return {
      content: [{ type: 'text', text: `${brand} bootstrap loaded.` }],
      structuredContent: {
        bootstrap: res.data,
        // Keep events on the MCP bridge when the Codex widget cannot access loopback.
        ...(codexHost ? {} : { ws: { port: res.daemon.port, token: res.daemon.wsToken ?? res.daemon.token } }),
      },
    };
  }

  if (name === 'aha_api') {
    const method = typeof args.method === 'string' ? args.method : 'GET';
    const reqPath = typeof args.path === 'string' ? args.path : '';
    const res = await daemonFetch(method, reqPath, args.body);
    return {
      content: [{ type: 'text', text: res.ok ? 'OK' : `HTTP ${res.status}` }],
      structuredContent: {
        ok: res.ok,
        status: res.status,
        data: res.data,
      },
    };
  }

  if (name === 'aha_events') {
    const after = typeof args.after === 'number' && Number.isFinite(args.after) ? Math.max(0, Math.floor(args.after)) : 0;
    const timeoutMs =
      typeof args.timeoutMs === 'number' && Number.isFinite(args.timeoutMs)
        ? Math.max(0, Math.min(25_000, Math.floor(args.timeoutMs)))
        : 12_000;
    const res = await daemonFetch('GET', `/api/events?after=${after}&timeoutMs=${timeoutMs}`);
    const payload = (res.data ?? {}) as { cursor?: number; items?: unknown[] };
    const cursor = typeof payload.cursor === 'number' ? payload.cursor : after;
    const items = Array.isArray(payload.items) ? payload.items : [];
    return {
      content: [{ type: 'text', text: `cursor=${cursor}, items=${items.length}` }],
      structuredContent: { cursor, items },
    };
  }

  throw new Error(`Unknown tool: ${name}`);
});

async function main(): Promise<void> {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

void main().catch((err) => {
  process.stderr.write(`[aha-mcp] fatal error: ${err?.stack || err}\n`);
  process.exit(1);
});
