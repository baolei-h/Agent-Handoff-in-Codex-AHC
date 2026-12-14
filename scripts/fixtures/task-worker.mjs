import { randomUUID } from 'node:crypto';
import { createInterface } from 'node:readline';

const input = createInterface({ input: process.stdin });
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\n');
let sessionId;
let permission;
let interrupted;
let cancellingApproval = false;
let prompts = 0;
let currentModel = 'fixture-model-a';
const modelState = () => ({
  models: { currentModelId: currentModel, availableModels: [
    { modelId: 'fixture-model-a', name: 'Fixture A' }, { modelId: 'fixture-model-b', name: 'Fixture B' },
    { modelId: 'fixture-model-b[high]', name: 'Fixture B (High)' },
    { modelId: 'fixture-model-b[low]', name: 'Fixture B (Low)' },
  ] },
});

function update(sessionUpdate, fields) {
  send({ method: 'session/update', params: { sessionId, update: { sessionUpdate, ...fields } } });
}

function answer(id, text, stopReason = 'end_turn') {
  update('agent_thought_chunk', { content: { type: 'text', text: 'private intermediate thought' } });
  update('agent_message_chunk', { content: { type: 'text', text } });
  send({ id, result: { stopReason } });
}

input.on('line', (line) => {
  const { id, method, params, result } = JSON.parse(line);
  switch (method) {
    case 'initialize':
      return send({ id, result: { protocolVersion: 1, agentCapabilities: { loadSession: true } } });
    case 'session/new':
      sessionId = randomUUID();
      return send({ id, result: { sessionId, ...modelState() } });
    case 'session/load':
      sessionId = params.sessionId;
      return send({ id, result: modelState() });
    case 'session/set_model':
      currentModel = params.modelId;
      return send({ id, result: {} });
    case 'session/cancel':
      // Permission resolution may arrive just before cancel. Delay the prompt response so the
      // fixture can detect a client starting the next turn before this one has ended.
      if (interrupted) interrupted.cancelled = true;
      if (permission !== undefined) cancellingApproval = true;
      return;
    case 'session/prompt': {
      if (interrupted) return send({ id, error: { code: -32000, message: 'overlapping prompts in one session' } });
      prompts += 1;
      const text = params.prompt[0].text;
      if (text.includes('test:show-progress')) {
        update('plan', { entries: [{ content: 'Collect fixtures', status: 'in_progress' }] });
        update('tool_call', { toolCallId: 'fixture-live-tool', title: 'Collect', status: 'in_progress', rawInput: 'private tool input' });
        update('tool_call_update', { toolCallId: 'fixture-live-tool', status: 'completed' });
        update('agent_thought_chunk', { content: { type: 'text', text: 'private intermediate thought' } });
        update('agent_message_chunk', { content: { type: 'text', text: 'AHA_PRO' } });
        update('agent_message_chunk', { content: { type: 'text', text: 'GRESS: Fixtures collected.\n' } });
      }
      if (text.includes('test:priority')) return answer(id, `priority ${prompts} in ${sessionId}`);
      if (text.includes('test:review-retry') && text.includes('Review the implementation') && currentModel.split('[')[0] !== 'fixture-model-b') {
        return send({ id, error: { code: -32000, message: 'fixture review failure' } });
      }
      if (text.includes('test:review-retry') && text.includes('Verify the implementation')) {
        return answer(id, /implement: fixture answer/.test(text) && /review: fixture answer/.test(text) ? 'verified dependencies' : 'missing reports');
      }
      if (text.includes('test:fail')) return send({ id, error: { code: -32000, message: 'fixture prompt failure' } });
      if (text.includes('test:limit')) return answer(id, 'partial output', 'max_tokens');
      if (text.includes('test:large')) return answer(id, 'Z'.repeat(70_000));
      if (text.includes('test:exit')) return process.exit(0);
      if (text.includes('test:echo')) return answer(id, text);
      if (text.includes('test:permission')) {
        permission = id;
        return send({ id: 1001, method: 'session/request_permission', params: {
          sessionId, toolCall: { title: 'Fixture tool', kind: text.includes('test:permission-command') ? 'execute' : 'edit', rawInput: 'private tool input' },
          options: [{ optionId: 'approve', kind: 'allow_once', name: 'Allow once' }],
        } });
      }
      return answer(id, `fixture answer ${prompts} in ${sessionId}`);
    }
    default:
      if (id === 1001 && permission !== undefined) {
        const prompt = permission;
        permission = undefined;
        if (result?.outcome?.optionId === 'approve') return answer(prompt, 'approved');
        interrupted = { cancelled: cancellingApproval };
        cancellingApproval = false;
        setTimeout(() => {
          const { cancelled } = interrupted;
          interrupted = undefined;
          if (cancelled) send({ id: prompt, result: { stopReason: 'cancelled' } });
          else answer(prompt, 'denied');
        }, 150);
      }
  }
});
input.on('close', () => process.exit(0));
