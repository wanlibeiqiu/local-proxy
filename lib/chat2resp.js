// OpenAI Chat Completions ⇄ Responses API 双向转换（route_mode=responses 的号池对接）
// 覆盖：system/instructions、多轮消息、function tools（含流式分片）、usage 与缓存字段

import { Transform } from 'node:stream';

function contentToText(content) {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    return content.map(c => (typeof c === 'string' ? c : c?.text || '')).join('');
  }
  return content == null ? '' : String(content);
}

// ---------- 请求：Chat → Responses ----------
export function chatToResponses(chat) {
  const out = { model: chat.model, input: [] };
  const instructions = [];
  let callSeq = 0;
  for (const m of chat.messages || []) {
    if (m.role === 'system' || m.role === 'developer') {
      instructions.push(contentToText(m.content));
      continue;
    }
    if (m.role === 'user') {
      out.input.push({ role: 'user', content: [{ type: 'input_text', text: contentToText(m.content) }] });
      continue;
    }
    if (m.role === 'assistant') {
      const text = contentToText(m.content);
      if (text) out.input.push({ role: 'assistant', content: [{ type: 'output_text', text }] });
      for (const tc of m.tool_calls || []) {
        callSeq++;
        out.input.push({
          type: 'function_call',
          call_id: tc.id || `call_${callSeq}`,
          name: tc.function?.name || '',
          arguments: tc.function?.arguments || ''
        });
      }
      continue;
    }
    if (m.role === 'tool') {
      out.input.push({ type: 'function_call_output', call_id: m.tool_call_id || '', output: contentToText(m.content) });
    }
  }
  if (instructions.length) out.instructions = instructions.join('\n\n');
  if (chat.max_tokens) out.max_output_tokens = chat.max_tokens;
  if (chat.max_completion_tokens) out.max_output_tokens = chat.max_completion_tokens;
  if (chat.temperature != null) out.temperature = chat.temperature;
  if (chat.top_p != null) out.top_p = chat.top_p;
  if (chat.stream) out.stream = true;
  if (Array.isArray(chat.tools) && chat.tools.length) {
    out.tools = chat.tools
      .filter(t => t?.type === 'function' || t?.function)
      .map(t => {
        const f = t.function || t;
        return { type: 'function', name: f.name || '', description: f.description || '', parameters: f.parameters || { type: 'object' } };
      });
  }
  if (chat.tool_choice !== undefined) {
    if (typeof chat.tool_choice === 'string') out.tool_choice = chat.tool_choice;
    else if (chat.tool_choice?.function?.name) out.tool_choice = { type: 'function', name: chat.tool_choice.function.name };
  }
  return out;
}

// ---------- 非流式响应：Responses → Chat ----------
export function responsesToChat(resp) {
  if (resp && resp.error && !resp.output) {
    return { error: resp.error.message || JSON.stringify(resp.error) };
  }
  let content = '';
  const toolCalls = [];
  for (const item of resp?.output || []) {
    if (item?.type === 'message') {
      for (const c of item.content || []) {
        if (c?.type === 'output_text') content += c.text || '';
      }
    } else if (item?.type === 'function_call') {
      toolCalls.push({
        id: item.id || item.call_id || 'call_0',
        type: 'function',
        function: { name: item.name || '', arguments: item.arguments || '' }
      });
    }
  }
  const message = { role: 'assistant', content: content || (toolCalls.length ? null : '') };
  if (toolCalls.length) message.tool_calls = toolCalls;
  const u = resp?.usage || {};
  const usage = {
    prompt_tokens: u.input_tokens ?? 0,
    completion_tokens: u.output_tokens ?? 0,
    total_tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0)
  };
  const cached = u.input_tokens_details?.cached_tokens;
  if (cached != null) usage.prompt_tokens_details = { cached_tokens: cached };
  let finish = 'stop';
  if (toolCalls.length) finish = 'tool_calls';
  if (resp?.incomplete_details?.reason === 'max_output_tokens') finish = 'length';
  return {
    id: resp?.id || 'chatcmpl-local',
    object: 'chat.completion',
    created: resp?.created_at ?? Math.floor(Date.now() / 1000),
    model: resp?.model || '',
    choices: [{ index: 0, message, finish_reason: finish }],
    usage
  };
}

// ---------- 流式响应：Responses SSE → Chat SSE（增量 Transform） ----------
export function responsesSseToChatStream(model) {
  let buf = '';
  let roleSent = false;
  let finishSent = false;
  let finish = 'stop';
  const toolIndex = new Map(); // item_id → chat tool_calls index
  let nextToolIndex = 0;

  const pushChunk = (t, delta, extra = {}) => {
    if (!roleSent) {
      delta = { role: 'assistant', content: '', ...delta };
      roleSent = true;
    }
    t.push(`data: ${JSON.stringify({ id: 'chatcmpl-local', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: model || '', choices: [{ index: 0, delta, finish_reason: null }], ...extra })}\n\n`);
  };

  const handle = (t, j) => {
    if (!j || typeof j !== 'object') return;
    switch (j.type) {
      case 'response.output_text.delta':
        if (j.delta) pushChunk(t, { content: j.delta });
        break;
      case 'response.output_item.added':
        if (j.item?.type === 'function_call') {
          const idx = nextToolIndex++;
          toolIndex.set(j.item.id || '', idx);
          pushChunk(t, { tool_calls: [{ index: idx, id: j.item.id || j.item.call_id || `call_${idx}`, type: 'function', function: { name: j.item.name || '', arguments: '' } }] });
        }
        break;
      case 'response.function_call_arguments.delta': {
        const idx = toolIndex.get(j.item_id || '') ?? Math.max(0, nextToolIndex - 1);
        if (j.delta) pushChunk(t, { tool_calls: [{ index: idx, function: { arguments: j.delta } }] });
        break;
      }
      case 'response.completed': {
        const resp = j.response || {};
        const hasTools = [...toolIndex.values()].length > 0 || (resp.output || []).some(o => o.type === 'function_call');
        if (hasTools) finish = 'tool_calls';
        if (resp.incomplete_details?.reason === 'max_output_tokens') finish = 'length';
        const u = resp.usage || {};
        const usage = {
          prompt_tokens: u.input_tokens ?? 0,
          completion_tokens: u.output_tokens ?? 0,
          total_tokens: (u.input_tokens ?? 0) + (u.output_tokens ?? 0)
        };
        const cached = u.input_tokens_details?.cached_tokens;
        if (cached != null) usage.prompt_tokens_details = { cached_tokens: cached };
        pushChunk(t, {});
        t.push(`data: ${JSON.stringify({ id: 'chatcmpl-local', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: model || '', choices: [{ index: 0, delta: {}, finish_reason: finish }], usage })}\n\n`);
        finishSent = true;
        break;
      }
      case 'response.failed':
      case 'error': {
        const err = j.response?.error || j.error || { message: 'upstream response failed' };
        t.push(`data: ${JSON.stringify({ error: err })}\n\n`);
        break;
      }
      default:
        break;
    }
  };

  return new Transform({
    transform(chunk, enc, cb) {
      buf = (buf + chunk.toString('utf8')).replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = raw.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
        if (!data || data === '[DONE]') continue;
        try { handle(this, JSON.parse(data)); } catch { /* 跳过非法事件 */ }
      }
      cb();
    },
    flush(cb) {
      if (!finishSent) {
        this.push(`data: ${JSON.stringify({ id: 'chatcmpl-local', object: 'chat.completion.chunk', created: Math.floor(Date.now() / 1000), model: model || '', choices: [{ index: 0, delta: {}, finish_reason: finish }] })}\n\n`);
        this.push('data: [DONE]\n\n');
      } else {
        this.push('data: [DONE]\n\n');
      }
      cb();
    }
  });
}
