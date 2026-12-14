import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const mcpPath = fileURLToPath(new URL('../dist/mcp.mjs', import.meta.url));
const codexPath = fileURLToPath(new URL('./fixtures/codex-app-server.mjs', import.meta.url));
const workerPath = fileURLToPath(new URL('./fixtures/task-worker.mjs', import.meta.url));

test('AHC workbench, daemon and simulated ACP agent', { timeout: 45_000 }, async (t) => {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'aha-codex-'));
  const workspace = path.join(root, '项目 workspace');
  const data = path.join(root, 'data');
  const log = path.join(root, 'codex-reads.jsonl');
  await Promise.all([fs.mkdir(data), fs.mkdir(workspace)]);
  await fs.writeFile(path.join(data, 'task-settings.json'), JSON.stringify({ workspaceRoots: [workspace] }));

  // Use only fixture executables and an empty user profile.
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) =>
    !/^(aha_|antigravity_|node_options$|path$|home$|userprofile$|codex_home$)/i.test(key)));
  Object.assign(env, {
    PATH: [path.dirname(process.execPath), process.env.SystemRoot && path.join(process.env.SystemRoot, 'System32')].filter(Boolean).join(path.delimiter),
    HOME: root, USERPROFILE: root, CODEX_HOME: path.join(root, 'codex-home'),
    AHA_HOST: 'codex', AHA_DATA_DIR: data, AHA_PORT: '0', AHA_CODEX_EXECUTABLE: codexPath,
    AHA_FIXTURE_WORKSPACE: workspace, AHA_FIXTURE_CODEX_LOG: log,
  });
  const client = new Client({ name: 'simulated-codex', version: '1.0.0' }, {
    capabilities: { extensions: { 'io.modelcontextprotocol/ui': { mimeTypes: ['text/html;profile=mcp-app'] } } },
  });
  t.after(async () => {
    await client.close();
    const info = await fs.readFile(path.join(data, 'daemon.json'), 'utf8').then(JSON.parse, () => null);
    if (info) {
      try { process.kill(info.pid); } catch (error) { if (error.code !== 'ESRCH') throw error; }
    }
    await fs.rm(root, { recursive: true, force: true, maxRetries: 15, retryDelay: 100 });
  });
  await client.connect(new StdioClientTransport({ command: process.execPath, args: [mcpPath], env }));

  async function call(name, args = {}) {
    const reply = await client.callTool({ name, arguments: args });
    assert.ok(!reply.isError, JSON.stringify(reply.content));
    return reply.structuredContent;
  }
  async function api(route, body, status = 200) {
    const reply = await call('aha_api', {
      method: body === undefined ? 'GET' : 'POST', path: route, ...(body === undefined ? {} : { body }),
    });
    assert.equal(reply.status, status, JSON.stringify(reply.data));
    return reply.data;
  }
  async function until(check, accepts) {
    let value;
    for (let i = 0; i < 45; i++) {
      value = await check();
      if (accepts(value)) return value;
      await sleep(80);
    }
    assert.fail(JSON.stringify(value));
  }
  const threadId = 'codex-fixture-thread';
  const agentId = 'fixture-codex-worker';

  await t.test('standard MCP Apps workbench, task panel and unchanged API bootstrap', async () => {
    const { tools } = await client.listTools();
    for (const [name, uri] of Object.entries({
      open_workbench: 'ui://ahc/workbench.html',
      open_handoff_pane: 'ui://ahc/aux.html',
      open_task_panel: 'ui://ahc/tasks.html',
    })) {
      const tool = tools.find((entry) => entry.name === name);
      assert.match(tool.title, /AHC/);
      assert.equal(tool._meta.ui.resourceUri, uri);
      assert.equal(tool._meta['com.google.antigravity/ui'], undefined);
      const { contents } = await client.readResource({ uri });
      assert.equal(contents[0].mimeType, 'text/html;profile=mcp-app');
      assert.match(contents[0].text, /id="root"/);
    }
    for (const name of ['aha_api', 'aha_bootstrap', 'aha_events']) {
      assert.deepEqual(tools.find((tool) => tool.name === name)._meta.ui.visibility, ['app']);
    }
    assert.equal((await call('open_workbench', { cwd: workspace })).cwd, workspace);
    const { bootstrap, ws } = await call('aha_bootstrap');
    assert.equal(bootstrap.nativeHost, 'codex');
    assert.equal(ws, undefined);
    assert.equal(bootstrap.update.canSelfUpdate, false);
    assert.equal(bootstrap.update.repoUrl, 'https://github.com/baolei-h/Agent-Handoff-in-Codex-AHC');
    assert.deepEqual(bootstrap.native.map(({ conversationId, cwd }) => ({ conversationId, cwd })), [
      { conversationId: threadId, cwd: workspace },
    ]);
    assert.equal(bootstrap.native[0].transcriptPath, undefined);
    assert.equal(bootstrap.nativeError, undefined);
    await api('/api/custom-agents', { id: agentId, name: 'Fixture ACP', command: process.execPath, args: [workerPath] });
  });

  await t.test('delegate, observe, approve and collect the result over MCP', async () => {
    assert.ok((await call('aha_list_agents')).agents.some(({ id }) => id === agentId));
    const task = await call('aha_delegate', {
      requestId: 'codex-delegation', sourceSessionId: threadId, cwd: workspace,
      agentId, prompt: 'test:show-progress test:permission', timeoutMs: 15_000,
    });
    const getStatus = () => call('aha_task_wait', { taskId: task.taskId, waitMs: 150 });
    const pending = await until(getStatus, ({ status }) => status === 'waiting_approval');
    assert.equal(pending.permissionMode, 'ask');
    const progress = await call('aha_task_observe', { taskId: task.taskId });
    assert.ok(progress.events.some(({ type, text }) => type === 'task_progress' && text === 'Fixtures collected.'));
    await api(`/api/sessions/${task.sessionId}/approve`, { approvalId: '1001', optionId: 'approve' });
    await until(getStatus, ({ status }) => status === 'succeeded');
    assert.equal((await call('aha_task_result', { taskId: task.taskId })).result.text, 'AHA_PROGRESS: Fixtures collected.\napproved');
  });

  await t.test('read native history, edit the brief and start a linked Agent session', async () => {
    const { native } = await api('/api/native');
    assert.equal(native[0].title, 'Codex 模拟接力');
    const brief = await api('/api/native/brief', { conversationId: threadId, recent: 2 });
    assert.equal(brief.cwd, workspace);
    assert.match(brief.goalSummary, /模拟最初目标/);
    assert.match(brief.contextText, /^# Codex 对话交接上下文/);
    assert.match(brief.contextText, /请补查 Windows 路径。[\s\S]+下一步验证接力。[\s\S]+模拟失败状态/);
    assert.doesNotMatch(brief.contextText, /private|这轮应超出接力窗口|未执行\.ts/);
    assert.deepEqual(brief.touchedFiles, ['src/调度.ts']);
    const prompt = brief.contextText.replace('下一步验证接力。', '接力预览中的人工修订。') + '\n\n## 接下来请执行\ntest:echo 验证上下文';
    const { session } = await api('/api/sessions', {
      cwd: brief.cwd, agentId, initialPrompt: prompt, sourceNativeConversationId: threadId,
    });
    assert.equal(session.sourceNativeConversationId, threadId);
    const { events } = await until(
      () => api(`/api/sessions/${session.id}/events`),
      (data) => data.events.some(({ event }) => event.type === 'turn_done'),
    );
    assert.equal(events.filter(({ event }) => event.type === 'text_delta').map(({ event }) => event.text).join(''), prompt);
    const readMethods = (await fs.readFile(log, 'utf8')).trim().split('\n').map((line) => JSON.parse(line).method);
    assert.ok(readMethods.every((method) => ['initialize', 'initialized', 'thread/list', 'thread/read', 'thread/turns/list'].includes(method)));
  });

  await t.test('keep the workbench and delegation tools usable when history is unavailable', async () => {
    await fs.writeFile(path.join(workspace, '.codex-offline'), '');
    const { bootstrap } = await call('aha_bootstrap');
    assert.deepEqual(bootstrap.native, []);
    assert.match(bootstrap.nativeError, /模拟会话服务不可用/);
    assert.ok((await call('aha_list_agents')).agents.some(({ id }) => id === agentId));
  });
});
