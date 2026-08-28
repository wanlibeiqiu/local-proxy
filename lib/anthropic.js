// Anthropic (Messages) ⇄ OpenAI 兼容 协议转换
// 让 ZCode / Claude Code 等 Anthropic 协议客户端直连 OpenAI 兼容上游
import { Transform } from 'node:stream';

// ---------- 请求：Anthropic → OpenAI ----------
export function anthropicToOpenAI(body) {
  const msgs = [];
  const sys = body.system;
  if (sys) {
    const text = typeof sys === 'string' ? sys
      : Array.isArray(sys) ? sys.filter(b => b?.type === 'text').map(b => b.text).join('\n') : '';
    if (text) msgs.push({ role: 'system', content: text });
  }
  for (const m of body.messages || []) {
    const role = m.role === 'assistant' ? 'assistant' : 'user';
    if (typeof m.content === 'string') { msgs.push({ role, content: m.content }); continue; }
    const textParts = [], toolCalls = [], toolResults = [];
    for (const b of (m.content || [])) {
      if (!b || typeof b !== 'object') continue;
      if (b.type === 'text') textParts.push(b.text);
      else if (b.type === 'image') textParts.push('[图片]');
      else if (b.type === 'tool_use') {
        toolCalls.push({ id: b.id || 'call_0', type: 'function', function: { name: b.name || '', arguments: JSON.stringify(b.input ?? {}) } });
      } else if (b.type === 'tool_result') {
        const c = typeof b.content === 'string' ? b.content
          : Array.isArray(b.content) ? b.content.filter(x => x?.type === 'text').map(x => x.text).join('\n') : '';
        toolResults.push({ tool_call_id: b.tool_use_id || '', content: c });
      }
      // thinking / redacted_thinking 不下发
    }
    if (role === 'assistant') {
      const msg = { role, content: textParts.join('') || (toolCalls.length ? null : '') };
      if (toolCalls.length) msg.tool_calls = toolCalls;
      msgs.push(msg);
    } else {
      for (const tr of toolResults) msgs.push({ role: 'tool', tool_call_id: tr.tool_call_id, content: tr.content });
      if (textParts.length) msgs.push({ role: 'user', content: textParts.join('') });
    }
  }

  const out = { model: body.model, messages: msgs };
  if (body.max_tokens) out.max_tokens = body.max_tokens;
  if (body.temperature != null) out.temperature = body.temperature;
  if (body.top_p != null) out.top_p = body.top_p;
  if (Array.isArray(body.stop_sequences) && body.stop_sequences.length) out.stop = body.stop_sequences;
  if (body.stream) out.stream = true;
  if (Array.isArray(body.tools) && body.tools.length) {
    out.tools = body.tools.map(t => ({
      type: 'function',
      function: { name: t.name || '', description: t.description || '', parameters: t.input_schema || { type: 'object' } }
    }));
  }
  if (body.tool_choice) {
    if (body.tool_choice.type === 'auto') out.tool_choice = 'auto';
    else if (body.tool_choice.type === 'any') out.tool_choice = 'required';
    else if (body.tool_choice.type === 'tool' && body.tool_choice.name) {
      out.tool_choice = { type: 'function', function: { name: body.tool_choice.name } };
    }
  }
  return out;
}

// ---------- 非流式响应：OpenAI → Anthropic ----------
const STOP_MAP = { stop: 'end_turn', length: 'max_tokens', tool_calls: 'tool_use', function_call: 'tool_use', content_filter: 'end_turn' };

export function openAIToAnthropic(oai, reqModel) {
  if (oai && oai.error) {
    return { type: 'error', error: { type: 'api_error', message: oai.error.message || JSON.stringify(oai.error) } };
  }
  const ch = oai?.choices?.[0] || {};
  const msg = ch.message || {};
  const content = [];
  if (typeof msg.reasoning_content === 'string' && msg.reasoning_content) {
    content.push({ type: 'thinking', thinking: msg.reasoning_content });
  }
  if (Array.isArray(msg.tool_calls)) {
    for (const tc of msg.tool_calls) {
      let input = {};
      try { input = JSON.parse(tc.function?.arguments || '{}'); } catch {}
      content.push({ type: 'tool_use', id: tc.id || 'toolu_0', name: tc.function?.name || '', input });
    }
  }
  if (typeof msg.content === 'string' && msg.content) content.push({ type: 'text', text: msg.content });
  if (!content.length) content.push({ type: 'text', text: '' });
  const u = oai?.usage || {};
  // OpenAI 自动前缀缓存 → Anthropic 缓存字段：让 ZCode 等客户端能看到命中数
  const cached = u.prompt_tokens_details?.cached_tokens ?? u.prompt_cache_hit_tokens ?? u.cache_read_input_tokens ?? 0;
  return {
    id: oai?.id || 'msg_local', type: 'message', role: 'assistant',
    model: reqModel || oai?.model || '',
    content,
    stop_reason: STOP_MAP[ch.finish_reason] || 'end_turn',
    stop_sequence: null,
    usage: {
      input_tokens: u.prompt_tokens ?? 0,
      output_tokens: u.completion_tokens ?? 0,
      cache_read_input_tokens: cached,
      cache_creation_input_tokens: 0
    }
  };
}

export function anthropicError(message, status = 500) {
  const type = status === 401 || status === 403 ? 'authentication_error'
    : status === 404 ? 'not_found_error'
    : status === 429 ? 'rate_limit_error'
    : status >= 400 && status < 500 ? 'invalid_request_error' : 'api_error';
  return { type: 'error', error: { type, message } };
}

// 上游返回体（JSON 文本）→ Anthropic 错误响应文本
export function anthropicErrorFromUpstream(upstreamText, status) {
  let msg = `upstream ${status}`;
  let j = null;
  try { j = JSON.parse(upstreamText); } catch {}
  if (j?.error) msg = j.error.message || JSON.stringify(j.error);
  else if (typeof j?.detail === 'string') msg = j.detail;
  return JSON.stringify(anthropicError(msg, status));
}

// ---------- 流式响应：OpenAI SSE → Anthropic SSE（增量 Transform） ----------
export function openaiSseToAnthropicStream(model) {
  let buf = '';
  let started = false, blockIndex = -1, currentType = null;
  const toolBlocks = new Map(); // openai tool index → anthropic block index
  let stopReason = 'end_turn', inputTokens = null, outputTokens = 0, cachedTokens = null, sawError = false;

  const push = (t, obj) => t.push(`event: ${obj.type}\ndata: ${JSON.stringify(obj)}\n\n`);

  function startMsg(t) {
    if (started) return;
    started = true;
    push(t, { type: 'message_start', message: {
      id: 'msg_' + Date.now().toString(36), type: 'message', role: 'assistant', model: model || '',
      content: [], stop_reason: null, stop_sequence: null,
      usage: { input_tokens: inputTokens ?? 0, output_tokens: 0, cache_read_input_tokens: cachedTokens ?? 0, cache_creation_input_tokens: 0 }
    } });
  }
  function ensureBlock(t, type) {
    if (currentType === type) return;
    closeBlock(t);
    blockIndex++;
    currentType = type;
    push(t, { type: 'content_block_start', index: blockIndex,
      content_block: type === 'text' ? { type: 'text', text: '' } : { type: 'thinking', thinking: '' } });
  }
  function closeBlock(t) {
    if (!currentType) return;
    push(t, { type: 'content_block_stop', index: blockIndex });
    currentType = null;
  }

  function handle(t, j) {
    if (!j || typeof j !== 'object') return;
    if (j.error) {
      sawError = true;
      push(t, anthropicError(j.error.message || 'upstream error', 502));
      return;
    }
    if (j.usage) {
      inputTokens = j.usage.prompt_tokens ?? inputTokens;
      outputTokens = j.usage.completion_tokens ?? outputTokens;
      cachedTokens = j.usage.prompt_tokens_details?.cached_tokens
        ?? j.usage.prompt_cache_hit_tokens
        ?? j.usage.cache_read_input_tokens ?? cachedTokens;
    }
    const choice = j.choices?.[0];
    if (!choice) return;
    startMsg(t);
    const d = choice.delta;
    if (d) {
      const r = d.reasoning_content ?? d.reasoning;
      if (typeof r === 'string' && r) {
        ensureBlock(t, 'thinking');
        t.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: blockIndex, delta: { type: 'thinking_delta', thinking: r } })}\n\n`);
      }
      if (typeof d.content === 'string' && d.content) {
        ensureBlock(t, 'text');
        t.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: blockIndex, delta: { type: 'text_delta', text: d.content } })}\n\n`);
      }
      if (Array.isArray(d.tool_calls)) {
        for (const tc of d.tool_calls) {
          const ti = tc.index ?? 0;
          if (!toolBlocks.has(ti)) {
            closeBlock(t);
            blockIndex++;
            toolBlocks.set(ti, blockIndex);
            currentType = 'tool_use';
            push(t, { type: 'content_block_start', index: blockIndex,
              content_block: { type: 'tool_use', id: tc.id || 'toolu_' + ti, name: tc.function?.name || '', input: {} } });
          }
          if (tc.function?.arguments) {
            t.push(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: toolBlocks.get(ti), delta: { type: 'input_json_delta', partial_json: tc.function.arguments } })}\n\n`);
          }
        }
      }
    }
    if (choice.finish_reason) stopReason = STOP_MAP[choice.finish_reason] || 'end_turn';
  }

  return new Transform({
    transform(chunk, enc, cb) {
      buf = (buf + chunk.toString('utf8')).replace(/\r\n/g, '\n');
      let idx;
      while ((idx = buf.indexOf('\n\n')) !== -1) {
        const raw = buf.slice(0, idx);
        buf = buf.slice(idx + 2);
        const data = raw.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
        if (!data || data === '[DONE]') continue;
        try { handle(this, JSON.parse(data)); } catch { /* 非法 chunk 跳过 */ }
      }
      cb();
    },
    flush(cb) {
      startMsg(this);
      closeBlock(this);
      if (!sawError) {
        this.push(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: stopReason, stop_sequence: null }, usage: { output_tokens: outputTokens || 0, cache_read_input_tokens: cachedTokens ?? 0, input_tokens: inputTokens ?? 0 } })}\n\n`);
        this.push(`event: message_stop\ndata: {"type":"message_stop"}\n\n`);
      }
      cb();
    }
  });
}

// 粗略 token 估算（count_tokens 兜底）
export function estimateTokens(bodyText) {
  let n = bodyText.length;
  try {
    const j = JSON.parse(bodyText);
    n = JSON.stringify([j.system || '', j.messages || [], j.tools || []]).length;
  } catch {}
  return Math.max(1, Math.ceil(n / 3.5));
}
