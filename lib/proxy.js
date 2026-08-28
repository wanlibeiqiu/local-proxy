import http from 'node:http';
import https from 'node:https';
import zlib from 'node:zlib';
import crypto from 'node:crypto';
import { Transform } from 'node:stream';
import { assembleOpenAI, assembleResponses, extractReqMeta } from './sse.js';
import { getOptions, isActiveLocalKey, cleanExpired, resolveModelRoute } from './db.js';
import { joinUrl } from './util.js';
import {
  anthropicToOpenAI, openAIToAnthropic, openaiSseToAnthropicStream,
  anthropicError, anthropicErrorFromUpstream, estimateTokens
} from './anthropic.js';
import { chatToResponses, responsesToChat, responsesSseToChatStream } from './chat2resp.js';

const HARD_BODY_CAP = 20 * 1024 * 1024; // 请求体硬上限 20MB
const UPSTREAM_IDLE_TIMEOUT = 600_000;  // 上游空闲超时（长思考流可能长时间无输出）

function guessClient(ua) {
  const s = String(ua).toLowerCase();
  if (s.includes('cursor')) return 'Cursor';
  if (s.includes('trae') || s.includes('hertz')) return 'Trae';
  if (s.includes('trae')) return 'Trae';
  if (s.includes('zcode')) return 'ZCode';
  if (s.includes('claude-cli') || s.includes('claude-code')) return 'ClaudeCode';
  if (s.includes('curl/')) return 'curl';
  if (s.includes('python')) return 'Python';
  if (s.includes('node')) return 'Node';
  if (!ua) return '未知';
  return ua.slice(0, 40);
}

function maskHeaders(h) {
  const out = {};
  for (const [k, v] of Object.entries(h || {})) {
    if (['authorization', 'x-api-key'].includes(k.toLowerCase())) {
      out[k] = typeof v === 'string' && v.length > 16 ? v.slice(0, 16) + '…(已隐藏)' : '(已隐藏)';
    } else {
      out[k] = v;
    }
  }
  return out;
}

function readBody(req, cap) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => {
      size += c.length;
      if (size > cap) { reject(new Error('请求体超过 20MB 上限')); req.destroy(); return; }
      chunks.push(c);
    });
    req.on('end', () => resolve(Buffer.concat(chunks)));
    req.on('error', reject);
  });
}

function sendError(res, status, message, protocol = 'openai') {
  if (res.headersSent) { try { res.end(); } catch {} return; }
  const body = protocol === 'anthropic'
    ? JSON.stringify(anthropicError(message, status))
    : JSON.stringify({ error: { message, type: 'local_proxy_error', code: status } });
  res.writeHead(status, {
    'content-type': 'application/json',
    'content-length': Buffer.byteLength(body)
  });
  res.end(body);
}

// 收集管道：原样放行 + 拷贝一份（带体积上限）
// onDataEvent：可选。逐个完整 SSE data 载荷回调（跨 chunk 重组装），用于
// 在体积截断的情况下仍能增量提取流末尾的 usage。
function makeCollector(store, capBytes, onDataEvent) {
  let pending = Buffer.alloc(0);
  return new Transform({
    transform(chunk, enc, cb) {
      if (store.size < capBytes) {
        store.chunks.push(chunk);
        store.size += chunk.length;
      } else store.truncated = true;
      if (onDataEvent) {
        pending = Buffer.concat([pending, chunk]);
        let idx;
        while ((idx = pending.indexOf('\n\n')) !== -1) {
          const ev = pending.subarray(0, idx).toString('utf8');
          pending = pending.subarray(idx + 2);
          const data = ev.split('\n').filter(l => l.startsWith('data:')).map(l => l.slice(5).trim()).join('');
          if (data) onDataEvent(data);
        }
        if (pending.length > 1024 * 1024) pending = Buffer.alloc(0); // 防御：异常超长事件丢弃
      }
      cb(null, chunk);
    }
  });
}

// 增量 usage 提取：兼容 Responses / chat chunk / Anthropic 三种流式形态。
// 直接写 row，即使录制被截断也能拿到流末尾的 usage。
function makeUsageTap(row) {
  return (data) => {
    if (!data || data === '[DONE]') return;
    let j;
    try { j = JSON.parse(data); } catch { return; }
    try {
      if (j.type === 'response.completed' && j.response?.usage) {
        const u = j.response.usage;
        row.prompt_tokens = u.input_tokens ?? row.prompt_tokens;
        row.completion_tokens = u.output_tokens ?? row.completion_tokens;
        row.cached_tokens = u.input_tokens_details?.cached_tokens ?? row.cached_tokens;
        row.cache_write_tokens = u.input_tokens_details?.cache_write_tokens
          ?? u.input_tokens_details?.cache_creation_input_tokens ?? row.cache_write_tokens;
        if (!row.finish_reason) {
          row.finish_reason = (resp_output_has_tools(j.response) ? 'tool_calls' : 'stop');
        }
      } else if (j.object === 'chat.completion.chunk' && j.usage) {
        const u = j.usage;
        row.prompt_tokens = u.prompt_tokens ?? row.prompt_tokens;
        row.completion_tokens = u.completion_tokens ?? row.completion_tokens;
        row.cached_tokens = u.prompt_tokens_details?.cached_tokens ?? row.cached_tokens;
        row.cache_write_tokens = u.prompt_tokens_details?.cache_write_tokens ?? row.cache_write_tokens;
      } else if (j.type === 'message_start' && j.message?.usage) {
        const u = j.message.usage;
        row.prompt_tokens = u.input_tokens ?? row.prompt_tokens;
        row.cached_tokens = u.cache_read_input_tokens ?? row.cached_tokens;
        row.cache_write_tokens = u.cache_creation_input_tokens ?? row.cache_write_tokens;
      } else if (j.type === 'message_delta' && j.usage) {
        row.completion_tokens = j.usage.output_tokens ?? row.completion_tokens;
      }
    } catch { /* 提取失败不影响转发 */ }
  };
}

function resp_output_has_tools(resp) {
  return (resp?.output || []).some(o => o?.type === 'function_call');
}

// 会话键的稳定原料：首条用户消息内容（chat 格式，string 或 parts 数组）
function firstUserText(messages) {
  for (const m of messages) {
    if (m?.role !== 'user') continue;
    const c = m.content;
    if (typeof c === 'string') return c;
    if (Array.isArray(c)) return c.map(p => (typeof p === 'string' ? p : p?.text || '')).join('');
    return '';
  }
  return '';
}

function conversationKey(model, instructions, firstUser) {
  const h = crypto.createHash('sha256');
  h.update('lpk-conv\x00').update(String(model || '')).update('\x00');
  h.update(String(instructions || '')).update('\x00');
  h.update(String(firstUser || '').slice(0, 4000));
  return h.digest('hex').slice(0, 32);
}

export function createProxyServer(db) {
  const insertStmt = db.prepare(`INSERT INTO requests (
    ts, client, user_agent, method, path, upstream_id, upstream_url, model, real_model,
    status_code, is_stream, ttfb_ms, total_ms, prompt_tokens, completion_tokens,
    cached_tokens, cache_write_tokens, error, req_meta, req_headers, req_body, up_req_body, resp_headers,
    resp_body, up_resp_body, resp_content, resp_reasoning, tool_calls, finish_reason,
    req_size, resp_size, truncated, protocol
  ) VALUES (
    @ts, @client, @user_agent, @method, @path, @upstream_id, @upstream_url, @model, @real_model,
    @status_code, @is_stream, @ttfb_ms, @total_ms, @prompt_tokens, @completion_tokens,
    @cached_tokens, @cache_write_tokens, @error, @req_meta, @req_headers, @req_body, @up_req_body, @resp_headers,
    @resp_body, @up_resp_body, @resp_content, @resp_reasoning, @tool_calls, @finish_reason,
    @req_size, @resp_size, @truncated, @protocol
  )`);

  function persist(row, options) {
    if (!options.capture_enabled) return;
    const skips = String(options.skip_paths || '').split(',').map(s => s.trim()).filter(Boolean);
    const hitSkip = skips.some(p => row.path.split('?')[0].startsWith(p));
    if (hitSkip && row.status_code >= 200 && row.status_code < 300 && !row.error) return;
    try { insertStmt.run(row); } catch (e) { console.error('[proxy] 落库失败:', e.message); }
  }

  const server = http.createServer((req, res) => { handle(req, res).catch(e => {
    console.error('[proxy] 内部错误:', e);
    sendError(res, 500, 'local-proxy 内部错误: ' + e.message);
  }); });
  server.requestTimeout = 0;
  server.headersTimeout = 65_000;
  server.keepAliveTimeout = 75_000;
  return server;

  async function handle(req, res) {
    const start = Date.now();
    const ua = req.headers['user-agent'] || '';
    const row = {
      ts: start, client: guessClient(ua), user_agent: String(ua || ''),
      method: req.method, path: req.url, upstream_id: null, upstream_url: '',
      model: '', real_model: '', status_code: 0, is_stream: 0, ttfb_ms: null, total_ms: null,
      prompt_tokens: null, completion_tokens: null, cached_tokens: null, cache_write_tokens: null,
      error: '', req_meta: '{}',
      req_headers: JSON.stringify(maskHeaders(req.headers)),
      req_body: '', up_req_body: null, resp_headers: '{}',
      resp_body: '', up_resp_body: null, resp_content: '', resp_reasoning: '',
      tool_calls: null, finish_reason: '', req_size: 0, resp_size: 0, truncated: 0,
      protocol: 'openai'
    };
    const options = getOptions(db);

    // 1. 读取请求体（记录 + 原样/转换转发）
    let rawBody;
    try {
      rawBody = await readBody(req, HARD_BODY_CAP);
    } catch (e) {
      sendError(res, 413, e.message, 'openai');
      return;
    }
    row.req_size = rawBody.length;
    const capBytes = Math.max(1, options.max_log_body_kb) * 1024;
    if (rawBody.length > capBytes) {
      row.req_body = rawBody.subarray(0, capBytes).toString('utf8') + '\n…(已截断)';
      row.truncated = 1;
    } else {
      row.req_body = rawBody.toString('utf8');
    }

    // 2. 本地 key 鉴权
    let localKey = '';
    const authz = String(req.headers['authorization'] || '');
    if (authz.toLowerCase().startsWith('bearer ')) localKey = authz.slice(7).trim();
    if (!localKey && req.headers['x-api-key']) localKey = String(req.headers['x-api-key']);
    const pathname = row.path.split('?')[0];
    if (options.require_key && !isActiveLocalKey(db, localKey)) {
      const proto = pathname.startsWith('/v1/messages') ? 'anthropic' : 'openai';
      row.status_code = 401;
      row.protocol = proto;
      row.total_ms = Date.now() - start;
      row.error = '本地 key 缺失或无效';
      persist(row, options);
      sendError(res, 401, 'local-proxy: 本地 key 缺失或无效（Authorization: Bearer lpk-…）', proto);
      return;
    }

    // 3. count_tokens 快速应答（不经上游）
    if (pathname.endsWith('/count_tokens')) {
      const body = JSON.stringify({ input_tokens: estimateTokens(row.req_body) });
      res.writeHead(200, { 'content-type': 'application/json', 'content-length': Buffer.byteLength(body) });
      res.end(body);
      return;
    }
    // 旧版 complete API 不支持
    if (pathname.startsWith('/v1/complete')) {
      sendError(res, 400, 'local-proxy: 不支持旧版 /v1/complete，请使用 /v1/messages', 'anthropic');
      return;
    }

    // 4. 协议识别 + 元信息 + 模型映射
    const protocol = pathname.startsWith('/v1/messages') ? 'anthropic' : 'openai';
    row.protocol = protocol;
    const meta = extractReqMeta(row.req_body);
    row.model = meta.model;
    row.req_meta = JSON.stringify(meta);
    row.is_stream = meta.stream ? 1 : 0;

    const { upstream, realModel } = resolveModelRoute(db, options, meta.model);
    row.real_model = realModel || '';
    if (!upstream) {
      row.status_code = 503;
      row.total_ms = Date.now() - start;
      row.error = '尚未配置上游';
      persist(row, options);
      sendError(res, 503, 'local-proxy: 尚未配置上游，请打开控制台完成配置', protocol);
      return;
    }
    row.upstream_id = upstream.id;
    // 路由模式：
    //   auto      —— Anthropic 客户端转换为 OpenAI chat 打向上游；其余原样透传
    //   responses —— 号池模式：chat 客户端转换为 Responses 打向 /v1/responses；
    //                /v1/messages、/v1/responses 等原样透传（号池原生支持）
    const routeMode = upstream.route_mode === 'responses' ? 'responses' : 'auto';
    const convertChat = routeMode === 'responses' && pathname === '/v1/chat/completions';
    const convertAnthropic = protocol === 'anthropic' && routeMode === 'auto';
    let sendPath;
    if (convertChat) sendPath = '/v1/responses';
    else if (convertAnthropic) sendPath = '/v1/chat/completions';
    else sendPath = req.url;
    const url = joinUrl(upstream.base_url, sendPath);
    row.upstream_url = url;

    // 5. 构造上游请求体：按路由模式转换；模型映射对三种模式都生效
    let sendBody = rawBody;
    try {
      if (convertChat) {
        const j = JSON.parse(row.req_body);
        if (realModel && realModel !== j.model) j.model = realModel;
        const conv = chatToResponses(j);
        // 会话键：model + 系统提示 + 首条用户消息前缀（跨轮稳定）。
        // 无显式身份的客户端（如 Trae 的单条大消息）窗口为 0 时号池拿不到
        // seed，pck 每次随机导致缓存全丢；显式 prompt_cache_key 优先级最高，
        // 注入后号池粘性与账号域 pck 从第一轮即稳定。
        conv.prompt_cache_key = 'conv-' + conversationKey(
          conv.model, conv.instructions || '',
          firstUserText(j.messages || []));
        sendBody = Buffer.from(JSON.stringify(conv));
        row.up_req_body = sendBody.toString('utf8');
      } else if (convertAnthropic) {
        const j = JSON.parse(row.req_body);
        if (realModel && realModel !== j.model) j.model = realModel;
        const conv = anthropicToOpenAI(j);
        sendBody = Buffer.from(JSON.stringify(conv));
        row.up_req_body = sendBody.toString('utf8');
      } else if (realModel && realModel !== meta.model) {
        const j = JSON.parse(row.req_body);
        j.model = realModel;
        sendBody = Buffer.from(JSON.stringify(j));
        row.up_req_body = sendBody.toString('utf8');
      }
    } catch { /* 请求体不可解析时原样转发，让上游给出错误 */ }

    // 6. 上游请求头
    const fwdHeaders = {};
    const drop = new Set(['host', 'connection', 'keep-alive', 'transfer-encoding', 'te',
      'upgrade', 'proxy-connection', 'expect', 'content-length', 'accept-encoding',
      'authorization', 'x-api-key']);
    for (const [k, v] of Object.entries(req.headers)) {
      if (!drop.has(k.toLowerCase())) fwdHeaders[k] = v;
    }
    fwdHeaders['authorization'] = `Bearer ${upstream.api_key}`;
    fwdHeaders['accept-encoding'] = 'identity';
    if (sendBody.length) fwdHeaders['content-length'] = String(sendBody.length);

    // 7. 转发：边转发边双端录制
    const capUp = { chunks: [], size: 0, truncated: false };    // 上游原始返回
    const capDown = { chunks: [], size: 0, truncated: false };  // 下发给客户端的内容
    let status = 0;
    let respHeadersIn = {};
    let upError = '';
    let bufferedConverted = null; // 转换型路由的非流式/错误：缓冲转换后统一发送

    await new Promise((resolve) => {
      let upReq;
      const mod = url.startsWith('https:') ? https : http;
      try {
        upReq = mod.request(url, { method: protocol === 'anthropic' ? 'POST' : req.method, headers: fwdHeaders }, (upRes) => {
          row.ttfb_ms = Date.now() - start;
          status = upRes.statusCode;
          respHeadersIn = upRes.headers;
          row.status_code = status;
          row.resp_headers = JSON.stringify(respHeadersIn);

          const wantsStream = !!meta.stream;
          const isError = status >= 400;

          if (convertChat && !isError && wantsStream) {
            // chat 客户端 + 号池：Responses SSE → Chat SSE 增量转换
            const teeUp = makeCollector(capUp, capBytes, makeUsageTap(row));
            const conv = responsesSseToChatStream(realModel || meta.model);
            const teeDown = makeCollector(capDown, capBytes);
            const outHeaders = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
            try { res.writeHead(status, outHeaders); } catch { /* 客户端已断开 */ }
            upRes.pipe(teeUp).pipe(conv).pipe(teeDown).pipe(res);
            upRes.on('end', resolve);
            upRes.on('error', (e) => { upError = upError || '上游流中断: ' + e.message; resolve(); });
          } else if (convertChat) {
            // chat 客户端 + 号池非流式/错误：整体缓冲后转换发送
            const chunks = [];
            upRes.on('data', (c) => {
              if (capUp.size < capBytes) { capUp.chunks.push(c); capUp.size += c.length; }
              else capUp.truncated = true;
              chunks.push(c);
            });
            upRes.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              if (isError) {
                bufferedConverted = text; // 上游错误 JSON 形态与 chat 兼容，原样透传
              } else {
                try {
                  bufferedConverted = JSON.stringify(responsesToChat(JSON.parse(text)));
                } catch {
                  bufferedConverted = JSON.stringify({ error: { message: '上游返回非 JSON: ' + text.slice(0, 200), type: 'local_proxy_error' } });
                  status = 502; row.status_code = 502;
                  upError = upError || '上游返回非 JSON';
                }
              }
              resolve();
            });
            upRes.on('error', (e) => { upError = upError || '上游流中断: ' + e.message; resolve(); });
          } else if (convertAnthropic && wantsStream && !isError) {
            // Anthropic 流式：OpenAI SSE → Anthropic SSE 增量转换
            const teeUp = makeCollector(capUp, capBytes, makeUsageTap(row));
            const conv = openaiSseToAnthropicStream(realModel || meta.model);
            const teeDown = makeCollector(capDown, capBytes);
            const outHeaders = { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' };
            try { res.writeHead(status, outHeaders); } catch { /* 客户端已断开 */ }
            upRes.pipe(teeUp).pipe(conv).pipe(teeDown).pipe(res);
            upRes.on('end', resolve);
            upRes.on('error', (e) => { upError = upError || '上游流中断: ' + e.message; resolve(); });
          } else if (convertAnthropic) {
            // Anthropic 非流式或错误：整体缓冲后转换发送
            const chunks = [];
            upRes.on('data', (c) => {
              if (capUp.size < capBytes) { capUp.chunks.push(c); capUp.size += c.length; }
              else capUp.truncated = true;
              chunks.push(c);
            });
            upRes.on('end', () => {
              const text = Buffer.concat(chunks).toString('utf8');
              let outBody;
              if (isError) {
                outBody = anthropicErrorFromUpstream(text, status);
              } else {
                try {
                  outBody = JSON.stringify(openAIToAnthropic(JSON.parse(text), row.model || realModel));
                } catch {
                  outBody = anthropicErrorFromUpstream(text, 502);
                  status = 502; row.status_code = 502;
                  upError = upError || '上游返回非 JSON';
                }
              }
              bufferedConverted = outBody;
              resolve();
            });
            upRes.on('error', (e) => { upError = upError || '上游流中断: ' + e.message; resolve(); });
          } else {
            // OpenAI 透传：原样放行
            const teeUp = makeCollector(capUp, capBytes, makeUsageTap(row));
            const outHeaders = {};
            for (const [k, v] of Object.entries(respHeadersIn)) {
              if (['connection', 'keep-alive', 'transfer-encoding'].includes(k.toLowerCase())) continue;
              outHeaders[k] = v;
            }
            try { res.writeHead(status, outHeaders); } catch { /* 客户端已断开 */ }
            upRes.pipe(teeUp).pipe(res);
            upRes.on('end', resolve);
            upRes.on('error', (e) => { upError = upError || '上游流中断: ' + e.message; resolve(); });
          }
        });
      } catch (e) {
        upError = '上游请求构造失败: ' + e.message;
        resolve();
        return;
      }
      upReq.setTimeout(UPSTREAM_IDLE_TIMEOUT, () => upReq.destroy(new Error('上游空闲超时(600s)')));
      upReq.on('error', (e) => { upError = upError || '上游连接失败: ' + e.message; resolve(); });
      res.on('close', () => {
        if (!res.writableEnded && !res.writableFinished) {
          upError = upError || '客户端提前断开';
          try { upReq.destroy(); } catch {}
          resolve();
        }
      });
      upReq.end(sendBody.length ? sendBody : undefined);
    }).catch(() => {});

    row.total_ms = Date.now() - start;
    row.error = upError;

    // Anthropic 缓冲路径：在这里统一发送
    if (bufferedConverted != null && !res.writableEnded && !res.destroyed) {
      const body = Buffer.from(bufferedConverted);
      try {
        res.writeHead(row.status_code, {
          'content-type': 'application/json',
          'content-length': body.length
        });
        res.end(body);
      } catch { /* 客户端已断开 */ }
    }

    // 8. 解析上游录制内容（若上游仍返回压缩内容，解压后再记录）
    let upBuf = Buffer.concat(capUp.chunks);
    const enc = String(respHeadersIn['content-encoding'] || '').toLowerCase();
    try {
      if (enc === 'gzip') upBuf = zlib.gunzipSync(upBuf);
      else if (enc === 'deflate') upBuf = zlib.inflateSync(upBuf);
      else if (enc === 'br') upBuf = zlib.brotliDecompressSync(upBuf);
    } catch { /* 解压失败则按原始字节记录 */ }
    let upText = upBuf.toString('utf8');
    if (capUp.truncated) row.truncated = 1;

    const ct = String(respHeadersIn['content-type'] || '');
    const isStream = !!(row.is_stream || ct.includes('text/event-stream'));

    const dualCapture = convertChat || convertAnthropic; // 转换型路由：客户端与上游内容不同，双端记录
    if (dualCapture) {
      row.resp_body = Buffer.concat(capDown.chunks).toString('utf8'); // 客户端实际收到的事件流
      row.resp_size = capDown.size;
      if (bufferedConverted != null) { // 非流式/错误路径：记录转换后发给客户端的 JSON
        row.resp_body = bufferedConverted;
        row.resp_size = Buffer.byteLength(bufferedConverted);
      }
      row.up_resp_body = upText;       // 上游原始返回
    } else {
      row.resp_size = upBuf.length;
      row.resp_body = upText;
    }

    // 拼装来源：转换型 chat 路由从"下发给客户端的 chat 流"拼装；其余从上游原文拼装
    const asmSource = convertChat ? row.resp_body : upText;
    let asm = assembleOpenAI(asmSource, isStream);
    if (!asm.parsed && asmSource.trimStart().startsWith('{')) {
      asm = assembleOpenAI(asmSource, false);
    }
    // Responses 原生格式透传（号池 /v1/responses 等）：usage 字段名与 chat 不同（input_tokens 等），统一归一化
    if (/input_tokens_details|"type":"response\./.test(asmSource)) {
      const r = assembleResponses(asmSource, isStream);
      if (r.parsed) {
        if (r.usage) asm.usage = r.usage;
        if (!asm.content) asm.content = r.content;
        if (!asm.reasoning) asm.reasoning = r.reasoning;
        if (!asm.finishReason) asm.finishReason = r.finishReason;
      }
    }
    if (asm.error && !row.error) row.error = '上游返回错误: ' + JSON.stringify(asm.error);
    row.status_code = status;
    row.is_stream = isStream ? 1 : 0;
    row.resp_content = asm.content;
    row.resp_reasoning = asm.reasoning;
    row.finish_reason = asm.finishReason || row.finish_reason || '';
    if (asm.toolCalls) row.tool_calls = JSON.stringify(asm.toolCalls);
    const u = asm.usage || {};
    row.prompt_tokens = u.prompt_tokens ?? row.prompt_tokens;
    row.completion_tokens = u.completion_tokens ?? row.completion_tokens;
    row.cached_tokens = u.prompt_tokens_details?.cached_tokens
      ?? u.prompt_cache_hit_tokens
      ?? u.cache_read_input_tokens
      ?? u.cached_tokens ?? row.cached_tokens;
    row.cache_write_tokens = u.cache_write_tokens
      ?? u.prompt_tokens_details?.cache_write_tokens
      ?? u.cache_creation_input_tokens ?? row.cache_write_tokens;

    persist(row, options);

    if (status === 0) {
      sendError(res, 502, `local-proxy: ${upError || '上游无响应'} (${url})`, protocol);
      return;
    }
    if (!res.writableEnded) { try { res.end(); } catch {} }
  }
}

export function startRetentionLoop(db) {
  const run = () => {
    try {
      const { retention_days } = getOptions(db);
      const n = cleanExpired(db, retention_days);
      if (n > 0) console.log(`[retention] 清理过期日志 ${n} 条`);
    } catch (e) { console.error('[retention] 失败:', e.message); }
  };
  return setInterval(run, 3600_000).unref();
}
