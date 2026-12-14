import { appendFileSync, existsSync } from 'node:fs';
import path from 'node:path';
import { createInterface } from 'node:readline';

const workspace = process.env.AHA_FIXTURE_WORKSPACE;
const thread = {
  id: 'codex-fixture-thread',
  name: 'Codex 模拟接力',
  preview: '仅用于列表的截断预览',
  cwd: workspace,
  updatedAt: 1797000000,
  path: path.join(workspace, 'private-source.jsonl'),
};
const user = (text) => ({ type: 'userMessage', content: [{ type: 'text', text }] });
const answer = (text) => ({ type: 'agentMessage', text });
const turns = [
  { id: 'turn-1', items: [user('模拟最初目标：修复委派入口'), answer('已确认初始需求。')] },
  { id: 'turn-2', items: [user('这轮应超出接力窗口'), answer('旧消息。')] },
  {
    id: 'turn-3',
    items: [
      user('请补查 Windows 路径。'),
      { type: 'reasoning', content: ['private reasoning'] },
      { type: 'fileChange', status: 'completed', changes: [{ path: 'src/调度.ts', diff: 'private diff payload' }] },
      { type: 'fileChange', status: 'declined', changes: [{ path: '未执行.ts' }] },
      answer('已找到路径差异。'),
    ],
    error: { message: '模拟失败状态' },
  },
  { id: 'turn-4', items: [user('请给出最后建议。'), answer('下一步验证接力。')] },
];

if (process.argv[2] !== 'app-server') process.exit(1);
const input = createInterface({ input: process.stdin });
let initialized = false;
input.on('line', (line) => {
  const { id, method, params = {} } = JSON.parse(line);
  appendFileSync(process.env.AHA_FIXTURE_CODEX_LOG, JSON.stringify({ method, params }) + '\n');
  const reply = (result) => process.stdout.write(JSON.stringify({ id, ...result }) + '\n');
  const error = (message) => reply({ error: { code: -32600, message } });
  if (method === 'initialize') return reply({ result: { userAgent: 'simulated-codex' } });
  if (method === 'initialized') {
    initialized = true;
    return;
  }
  if (!initialized) return error('expected initialized notification');
  if (method === 'thread/list') {
    if (existsSync(path.join(workspace, '.codex-offline'))) return error('模拟会话服务不可用');
    if (!params.useStateDbOnly || !params.sourceKinds?.includes('appServer')) return error('desktop history filter missing');
    return reply({ result: { data: [thread], nextCursor: null } });
  }
  if (params.threadId !== thread.id) return error('unknown fixture thread');
  if (method === 'thread/read') return reply({ result: { thread } });
  if (method === 'thread/turns/list' && params.itemsView === 'full') {
    const ordered = params.sortDirection === 'desc' ? [...turns].reverse() : turns;
    return reply({ result: { data: ordered.slice(0, params.limit), nextCursor: null } });
  }
  return error(`unexpected method ${method}`);
});
