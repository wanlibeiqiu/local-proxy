// OpenAI 兼容响应的解析与拼装：把流式 chunk 拼回完整回答，提取 usage / 工具调用 / 错误

export function assembleOpenAI(rawText, isStream) {
  const out = {
    content: '', reasoning: '', toolCalls: null,
    finishReason: '', usage: null, error: null, events: 0, parsed: false
  };
  if (!isStream) {
    let j;
    try { j = JSON.parse(rawText); } catch { return out; }
    out.parsed = true;
    if (j && j.error) { out.error = j.error; return out; }
    const ch = j?.choices?.[0];
    out.content = ch?.message?.content ?? '';
    if (typeof out.content !== 'string') out.content = JSON.stringify(out.content ?? '');
    out.reasoning = ch?.message?.reasoning_content ?? ch?.message?.reasoning ?? '';
    if (Array.isArray(ch?.message?.tool_calls) && ch.message.tool_calls.length) {
      out.toolCalls = ch.message.tool_calls;
    }
    out.finishReason = ch?.finish_reason ?? '';
    out.usage = j?.usage ?? null;
    return out;
  }

  // SSE: 事件之间以空行分隔
  const toolMap = new Map();
  for (const ev of String(rawText).split(/\r?\n\r?\n/)) {
    for (const line of ev.split(/\r?\n/)) {
      if (!line.startsWith('data:')) continue;
      const data = line.slice(5).trim();
      if (!data || data === '[DONE]') continue;
      let j;
      try { j = JSON.parse(data); } catch { continue; }
      out.parsed = true;
      out.events++;
      if (j.error) { out.error = j.error; continue; }
      if (j.usage) out.usage = j.usage;
      const choice = j.choices?.[0];
      const d = choice?.delta;
      if (d) {
        if (typeof d.content === 'string') out.content += d.content;
        const r = d.reasoning_content ?? d.reasoning;
        if (typeof r === 'string') out.reasoning += r;
        if (Array.isArray(d.tool_calls)) {
          for (const tc of d.tool_calls) {
            const idx = tc.index ?? 0;
            const cur = toolMap.get(idx) ?? { id: '', type: 'function', function: { name: '', arguments: '' } };
            if (tc.id) cur.id = tc.id;
            if (tc.type) cur.type = tc.type;
            if (tc.function?.name) cur.function.name += tc.function.name;
            if (tc.function?.arguments) cur.function.arguments += tc.function.arguments;
            toolMap.set(idx, cur);
          }
        }
      }
      if (choice?.finish_reason) out.finishReason = choice.finish_reason;
    }
  }
  if (toolMap.size) {
    out.toolCalls = [...toolMap.entries()].sort((a, b) => a[0] - b[0]).map(([, v]) => v);
  }
  return out;
}

// Responses API 原生格式（号池 /v1/responses 透传）的拼装：
// 兼容流式事件（response.output_text.delta / response.completed 等）、
// keepalive 注释行与非标准事件（codex.*），提取 usage 与缓存字段
export function assembleResponses(rawText, isStream) {
  const out = { content: '', reasoning: '', usage: null, finishReason: '', parsed: false };
  const readUsage = (u) => {
    if (!u) return;
    out.usage = {
      prompt_tokens: u.input_tokens ?? null,
      completion_tokens: u.output_tokens ?? null,
      cached_tokens: u.input_tokens_details?.cached_tokens ?? null,
      cache_write_tokens: u.input_tokens_details?.cache_write_tokens
        ?? u.input_tokens_details?.cache_creation_input_tokens ?? null
    };
  };
  if (!isStream) {
    let j;
    try { j = JSON.parse(rawText); } catch { return out; }
    out.parsed = true;
    readUsage(j.usage);
    for (const item of j.output || []) {
      if (item?.type === 'message') {
        for (const c of item.content || []) if (c?.type === 'output_text') out.content += c.text || '';
      } else if (item?.type === 'reasoning') {
        for (const s of item.summary || []) if (s?.type === 'summary_text') out.reasoning += s.text || '';
      }
    }
    if (j.incomplete_details?.reason === 'max_output_tokens') out.finishReason = 'length';
    else if (j.status === 'completed') out.finishReason = 'stop';
    return out;
  }
  for (const ev of String(rawText).split(/\r?\n\r?\n/)) {
    const data = ev.split(/\r?\n/).filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
    if (!data) continue;
    let j;
    try { j = JSON.parse(data); } catch { continue; }
    out.parsed = true;
    switch (j.type) {
      case 'response.output_text.delta':
        if (typeof j.delta === 'string') out.content += j.delta;
        break;
      case 'response.reasoning_summary_text.delta':
        if (typeof j.delta === 'string') out.reasoning += j.delta;
        break;
      case 'response.completed':
        readUsage(j.response?.usage);
        break;
      case 'response.failed':
        if (j.response?.incomplete_details?.reason === 'max_output_tokens') out.finishReason = 'length';
        break;
      default:
        break;
    }
  }
  return out;
}

// 从请求体提取调试用的元信息：模型、是否流式、消息数、工具列表
export function extractReqMeta(bodyText) {
  const meta = { model: '', stream: false, messages: 0, tools: [], other: {} };
  let j;
  try { j = JSON.parse(bodyText); } catch { return meta; }
  if (!j || typeof j !== 'object') return meta;
  meta.model = typeof j.model === 'string' ? j.model : '';
  meta.stream = !!j.stream;
  meta.messages = Array.isArray(j.messages) ? j.messages.length : 0;
  if (Array.isArray(j.tools)) {
    meta.tools = j.tools.map(t => t?.function?.name || t?.name || '?').filter(Boolean).slice(0, 50);
  }
  for (const k of ['temperature', 'top_p', 'max_tokens', 'tool_choice', 'reasoning_effort']) {
    if (j[k] !== undefined) meta.other[k] = j[k];
  }
  return meta;
}
