import http from 'node:http';
import https from 'node:https';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { getOptions, saveOptions, genLocalKey } from './db.js';
import { joinUrl } from './util.js';
import { assembleOpenAI } from './sse.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const UI_DIR = path.join(__dirname, '..', 'ui');
const MIME = {
  '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.json': 'application/json',
  '.png': 'image/png', '.ico': 'image/x-icon'
};

function json(res, status, data) {
  const body = JSON.stringify(data);
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(body);
}

function readJsonBody(req, cap = 10 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    req.on('data', (c) => { size += c.length; if (size > cap) { reject(new Error('too large')); req.destroy(); return; } chunks.push(c); });
    req.on('end', () => {
      try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); }
      catch (e) { reject(new Error('JSON 解析失败')); }
    });
    req.on('error', reject);
  });
}

// ---------- 诊断包（导出与 AI 诊断共用） ----------
export function buildDiagnosticPackage(row) {
  const meta = JSON.parse(row.req_meta || '{}');
  const L = [];
  L.push(`## 请求元信息`);
  L.push(`- 时间: ${new Date(row.ts).toLocaleString()}`);
  L.push(`- 客户端: ${row.client}  (UA: ${row.user_agent || '无'})`);
  L.push(`- 方法/路径: ${row.method} ${row.path}`);
  L.push(`- 模型: ${row.model || '(未解析)'}   流式: ${row.is_stream ? '是' : '否'}`);
  L.push(`- 状态码: ${row.status_code}   首字延迟: ${row.ttfb_ms ?? '-'}ms   总耗时: ${row.total_ms ?? '-'}ms`);
  L.push(`- Tokens: prompt=${row.prompt_tokens ?? '-'} completion=${row.completion_tokens ?? '-'} 缓存命中=${row.cached_tokens ?? '-'}`);
  L.push(`- 消息条数: ${meta.messages ?? '-'}   请求的工具: ${meta.tools?.length ? meta.tools.join(', ') : '无'}`);
  if (meta.other && Object.keys(meta.other).length) L.push(`- 其他参数: ${JSON.stringify(meta.other)}`);
  if (row.error) L.push(`- **错误**: ${row.error}`);
  L.push(`\n## 请求体\n\`\`\`json\n${row.req_body || '(空)'}\n\`\`\``);
  L.push(`\n## 响应（流式拼装后的完整内容）`);
  if (row.resp_reasoning) L.push(`思考过程:\n\n${row.resp_reasoning.slice(0, 4000)}`);
  L.push((row.resp_content || '(空)').slice(0, 12000));
  if (row.tool_calls) L.push(`\n工具调用:\n\`\`\`json\n${row.tool_calls}\n\`\`\``);
  L.push(`- finish_reason: ${row.finish_reason || '-'}`);
  L.push(`\n## 响应原始返回（前 6000 字符）\n\`\`\`\n${(row.resp_body || '(空)').slice(0, 6000)}\n\`\`\``);
  return L.join('\n');
}

const DIAGNOSE_SYSTEM = '你是资深的大模型 API 集成调试专家。用户会给你一段由本地转发代理捕获的请求/响应记录（客户端是 Cursor/Trae/ZCode 等编码工具，上游是 OpenAI 兼容接口）。请分析是否存在以下问题：流式格式不规范、工具调用(function calling)参数或格式不兼容、prompt 缓存未命中(cached_tokens 为 0 或缺失)、字段缺失或命名不符、错误处理不当、请求结构不符合 OpenAI 规范等。给出：1) 结论：这条请求是否正常；2) 发现的问题（按严重程度排列）；3) 修复建议（区分「改客户端配置」「改代理」「改上游 API」）。用中文，简洁分点。';

function callUpstreamDiagnose(upstream, model, packageText, timeoutMs = 120_000) {
  return new Promise((resolve) => {
    // 模拟客户端经代理调用的路径（客户端总是请求 /v1/…），复用代理的拼接规则
    const url = joinUrl(upstream.base_url, '/v1/chat/completions');
    const payload = JSON.stringify({
      model,
      messages: [
        { role: 'system', content: DIAGNOSE_SYSTEM },
        { role: 'user', content: packageText }
      ],
      stream: false
    });
    const mod = url.startsWith('https:') ? https : http;
    const req = mod.request(url, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(payload),
        authorization: `Bearer ${upstream.api_key}`
      },
      timeout: timeoutMs
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        try {
          const j = JSON.parse(text);
          if (j.error) return resolve({ ok: false, error: j.error.message || JSON.stringify(j.error) });
          const content = j.choices?.[0]?.message?.content;
          return resolve({ ok: true, analysis: typeof content === 'string' ? content : JSON.stringify(content) });
        } catch {
          resolve({ ok: false, error: '上游返回非 JSON: ' + text.slice(0, 300) });
        }
      });
    });
    req.on('timeout', () => { req.destroy(new Error('诊断请求超时')); });
    req.on('error', (e) => resolve({ ok: false, error: e.message }));
    req.end(payload);
  });
}

// ---------- Web 服务 ----------
export function createWebServer(db) {
  const server = http.createServer((req, res) => {
    route(req, res).catch(e => json(res, 500, { error: e.message }));
  });
  server.requestTimeout = 0;
  return server;

  async function route(req, res) {
    const u = new URL(req.url, 'http://localhost');
    const p = u.pathname;

    // ---- API ----
    if (p.startsWith('/api/')) {
      if (req.method === 'GET' && p === '/api/info') {
        return json(res, 200, {
          proxy_port: Number(process.env.PROXY_PORT || 8818),
          web_port: Number(process.env.WEB_PORT || 8819)
        });
      }
      if (req.method === 'GET' && p === '/api/stats') return json(res, 200, getStats());
      if (req.method === 'GET' && p === '/api/stats/chart') return json(res, 200, getChartData());
      if (req.method === 'GET' && p === '/api/export/jsonl') {
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'content-disposition': 'attachment; filename="local-proxy-logs.jsonl"'
        });
        const rows = db.prepare('SELECT * FROM requests ORDER BY id').all();
        for (const r of rows) res.write(JSON.stringify(r) + '\n');
        return res.end();
      }
      if (req.method === 'GET' && p === '/api/requests') return json(res, 200, listRequests(u.searchParams));
      let m;
      if ((m = p.match(/^\/api\/requests\/(\d+)$/))) {
        const id = Number(m[1]);
        if (req.method === 'GET') {
          const row = db.prepare('SELECT * FROM requests WHERE id=?').get(id);
          return row ? json(res, 200, row) : json(res, 404, { error: 'not found' });
        }
        if (req.method === 'DELETE') {
          db.prepare('DELETE FROM requests WHERE id=?').run(id);
          return json(res, 200, { ok: true });
        }
      }
      if (req.method === 'GET' && (m = p.match(/^\/api\/requests\/(\d+)\/export$/))) {
        const row = db.prepare('SELECT * FROM requests WHERE id=?').get(Number(m[1]));
        if (!row) return json(res, 404, { error: 'not found' });
        const md = buildDiagnosticPackage(row);
        res.writeHead(200, {
          'content-type': 'text/markdown; charset=utf-8',
          'content-disposition': `attachment; filename="diag-${m[1]}.md"`
        });
        return res.end(md);
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/requests\/(\d+)\/diagnose$/))) {
        const row = db.prepare('SELECT * FROM requests WHERE id=?').get(Number(m[1]));
        if (!row) return json(res, 404, { error: 'not found' });
        const upstream = db.prepare('SELECT * FROM upstreams WHERE is_default=1 ORDER BY id LIMIT 1').get()
          || db.prepare('SELECT * FROM upstreams ORDER BY id LIMIT 1').get();
        if (!upstream) return json(res, 400, { error: '尚未配置上游，无法进行 AI 诊断' });
        const options = getOptions(db);
        const model = options.diagnose_model || row.model;
        if (!model) return json(res, 400, { error: '无法确定诊断用模型，请在设置中配置 diagnose_model' });
        const result = await callUpstreamDiagnose(upstream, model, buildDiagnosticPackage(row));
        return json(res, result.ok ? 200 : 502, result);
      }
      if (req.method === 'POST' && p === '/api/requests/clear') {
        const n = db.prepare('DELETE FROM requests').run().changes;
        return json(res, 200, { cleared: n });
      }
      if (req.method === 'POST' && (m = p.match(/^\/api\/requests\/(\d+)\/replay$/))) {
        return json(res, 200, await replayRequest(Number(m[1])));
      }

      // ---- 配置：上游 ----
      if (p === '/api/upstreams') {
        if (req.method === 'GET') {
          const rows = db.prepare('SELECT * FROM upstreams ORDER BY is_default DESC, id').all()
            .map(maskKey);
          return json(res, 200, rows);
        }
        if (req.method === 'POST') {
          const b = await readJsonBody(req);
          if (!b.base_url) return json(res, 400, { error: 'base_url 必填' });
          if (b.is_default) db.prepare('UPDATE upstreams SET is_default=0').run();
          const routeMode = b.route_mode === 'responses' ? 'responses' : 'auto';
          const r = db.prepare('INSERT INTO upstreams (name, base_url, api_key, is_default, route_mode, created_at) VALUES (?,?,?,?,?,?)')
            .run(b.name || '上游', b.base_url, b.api_key || '', b.is_default ? 1 : 0, routeMode, Date.now());
          return json(res, 200, maskKey(db.prepare('SELECT * FROM upstreams WHERE id=?').get(r.lastInsertRowid)));
        }
      }
      if ((m = p.match(/^\/api\/upstreams\/(\d+)$/))) {
        const id = Number(m[1]);
        if (req.method === 'PUT') {
          const b = await readJsonBody(req);
          const old = db.prepare('SELECT * FROM upstreams WHERE id=?').get(id);
          if (!old) return json(res, 404, { error: 'not found' });
          if (b.is_default) db.prepare('UPDATE upstreams SET is_default=0').run();
          const routeMode = b.route_mode === 'responses' || b.route_mode === 'auto' ? b.route_mode : old.route_mode;
          db.prepare('UPDATE upstreams SET name=?, base_url=?, api_key=?, is_default=?, route_mode=? WHERE id=?')
            .run(b.name ?? old.name, b.base_url ?? old.base_url,
              b.api_key ? b.api_key : old.api_key, // 留空 = 不修改
              b.is_default !== undefined ? (b.is_default ? 1 : 0) : old.is_default,
              routeMode, id);
          return json(res, 200, maskKey(db.prepare('SELECT * FROM upstreams WHERE id=?').get(id)));
        }
        if (req.method === 'DELETE') {
          db.prepare('DELETE FROM upstreams WHERE id=?').run(id);
          return json(res, 200, { ok: true });
        }
      }
      if (req.method === 'POST' && p === '/api/upstreams/test') {
        const b = await readJsonBody(req);
        let base = b.base_url, key = b.api_key || '';
        if (b.id) { // 已保存的上游：用存储的 key（GET 返回的是占位符，不能用作 key）
          const u = db.prepare('SELECT * FROM upstreams WHERE id=?').get(Number(b.id));
          if (u) { base = u.base_url; key = u.api_key; }
        }
        if (!base) return json(res, 400, { error: 'base_url 必填' });
        const t0 = Date.now();
        const r = await testUpstream(base, key);
        return json(res, 200, { ...r, ms: Date.now() - t0 });
      }

      // ---- 配置：本地 key ----
      if (p === '/api/keys') {
        if (req.method === 'GET') return json(res, 200, db.prepare('SELECT * FROM local_keys ORDER BY revoked, id').all());
        if (req.method === 'POST') {
          const b = await readJsonBody(req);
          const key = genLocalKey();
          db.prepare('INSERT INTO local_keys (key, label, created_at) VALUES (?,?,?)').run(key, b.label || '', Date.now());
          return json(res, 200, db.prepare('SELECT * FROM local_keys WHERE key=?').get(key));
        }
      }
      if (req.method === 'DELETE' && (m = p.match(/^\/api\/keys\/(\d+)$/))) {
        db.prepare('UPDATE local_keys SET revoked=1 WHERE id=?').run(Number(m[1]));
        return json(res, 200, { ok: true });
      }

      // ---- 配置：选项 ----
      if (p === '/api/options') {
        if (req.method === 'GET') return json(res, 200, getOptions(db));
        if (req.method === 'PUT') {
          const b = await readJsonBody(req);
          const patch = {};
          for (const k of ['capture_enabled', 'require_key', 'max_log_body_kb', 'retention_days', 'skip_paths', 'diagnose_model', 'model_map']) {
            if (b[k] !== undefined) patch[k] = b[k];
          }
          return json(res, 200, saveOptions(db, patch));
        }
      }
      return json(res, 404, { error: 'unknown api' });
    }

    // ---- 静态文件 ----
    if (req.method !== 'GET') return json(res, 404, { error: 'not found' });
    let file = p === '/' ? '/index.html' : p;
    const full = path.normalize(path.join(UI_DIR, file));
    if (!full.startsWith(UI_DIR)) return json(res, 403, { error: 'forbidden' });
    try {
      const data = fs.readFileSync(full);
      res.writeHead(200, { 'content-type': MIME[path.extname(full)] || 'application/octet-stream' });
      res.end(data);
    } catch {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('404 Not Found');
    }
  }

  function maskKey(u) {
    return { ...u, api_key_masked: u.api_key ? u.api_key.slice(0, 6) + '…' + u.api_key.slice(-4) : '', api_key: u.api_key ? '(已保存，留空则不修改)' : '' };
  }

  function getStats() {
    const dayAgo = Date.now() - 86400_000;
    const today = db.prepare(`SELECT COUNT(*) n,
        COALESCE(SUM(prompt_tokens),0) pt, COALESCE(SUM(completion_tokens),0) ct,
        COALESCE(SUM(cached_tokens),0) cct, COALESCE(SUM(cache_write_tokens),0) cwt,
        SUM(CASE WHEN status_code>=400 OR error!='' THEN 1 ELSE 0 END) errs
      FROM requests WHERE ts > ?`).get(dayAgo);
    const models = db.prepare(`SELECT model, COUNT(*) n FROM requests
      WHERE ts > ? AND model != '' GROUP BY model ORDER BY n DESC LIMIT 5`).all(dayAgo);
    const total = db.prepare('SELECT COUNT(*) n FROM requests').get().n;
    return { today, models, total };
  }

  function listRequests(sp) {
    const limit = Math.min(Number(sp.get('limit')) || 50, 200);
    const offset = Number(sp.get('offset')) || 0;
    const where = [];
    const params = [];
    const q = sp.get('q');
    if (q) { where.push('(req_body LIKE ? OR resp_content LIKE ? OR path LIKE ?)'); params.push(`%${q}%`, `%${q}%`, `%${q}%`); }
    const status = sp.get('status');
    if (status === 'error') where.push('(status_code >= 400 OR error != \'\')');
    if (status === 'ok') where.push('status_code < 400 AND error = \'\'');
    if (status === 'stream') where.push('is_stream = 1');
    if (status === 'anthropic') where.push('protocol = \'anthropic\'');
    const model = sp.get('model');
    if (model) { where.push('model = ?'); params.push(model); }
    const client = sp.get('client');
    if (client) { where.push('client = ?'); params.push(client); }
    const W = where.length ? 'WHERE ' + where.join(' AND ') : '';
    const total = db.prepare(`SELECT COUNT(*) n FROM requests ${W}`).get(...params).n;
    const rows = db.prepare(`SELECT id, ts, client, method, path, model, real_model, protocol, status_code, is_stream,
        ttfb_ms, total_ms, prompt_tokens, completion_tokens, cached_tokens, cache_write_tokens, error, finish_reason
      FROM requests ${W} ORDER BY id DESC LIMIT ? OFFSET ?`).all(...params, limit, offset);
    return { rows, total };
  }

  function getChartData() {
    const dayAgo = Date.now() - 86400_000;
    const weekAgo = Date.now() - 7 * 86400_000;
    const rows = db.prepare(`SELECT (ts/3600000)*3600000 AS bucket, COUNT(*) n,
        SUM(CASE WHEN status_code >= 400 OR error != '' THEN 1 ELSE 0 END) errs,
        COALESCE(SUM(prompt_tokens),0) pt, COALESCE(SUM(completion_tokens),0) ct
      FROM requests WHERE ts > ? GROUP BY bucket`).all(dayAgo);
    const byBucket = new Map(rows.map(r => [Number(r.bucket), r]));
    const hours = [];
    for (let i = 23; i >= 0; i--) {
      const b = Math.floor((Date.now() - i * 3600_000) / 3600_000) * 3600_000;
      const r = byBucket.get(b);
      hours.push({ bucket: b, n: r?.n || 0, errs: r?.errs || 0, pt: r?.pt || 0, ct: r?.ct || 0 });
    }
    const models = db.prepare(`SELECT model, COUNT(*) n,
        COALESCE(SUM(prompt_tokens),0) pt, COALESCE(SUM(completion_tokens),0) ct,
        COALESCE(SUM(cached_tokens),0) cct, COALESCE(SUM(cache_write_tokens),0) cwt
      FROM requests WHERE ts > ? AND model != '' GROUP BY model ORDER BY n DESC LIMIT 8`).all(weekAgo);
    const clients = db.prepare(`SELECT client, COUNT(*) n,
        COALESCE(SUM(prompt_tokens),0) pt, COALESCE(SUM(completion_tokens),0) ct
      FROM requests WHERE ts > ? GROUP BY client ORDER BY n DESC LIMIT 8`).all(weekAgo);
    return { hours, models, clients };
  }

  // 请求重放：用录制时的上游请求体重发一次，落库为「重放」记录
  async function replayRequest(id) {
    const row = db.prepare('SELECT * FROM requests WHERE id=?').get(id);
    if (!row) return { error: '记录不存在' };
    if (!row.upstream_url) return { error: '该记录没有上游地址，无法重放' };
    const upstream = (row.upstream_id && db.prepare('SELECT * FROM upstreams WHERE id=?').get(row.upstream_id))
      || db.prepare('SELECT * FROM upstreams WHERE is_default=1 ORDER BY id LIMIT 1').get()
      || db.prepare('SELECT * FROM upstreams ORDER BY id LIMIT 1').get();
    if (!upstream) return { error: '尚未配置上游，无法重放' };
    const body = row.up_req_body || row.req_body;
    if (!body) return { error: '该记录没有请求体，无法重放' };

    const start = Date.now();
    const result = await new Promise((resolve) => {
      const mod = row.upstream_url.startsWith('https:') ? https : http;
      const payload = Buffer.from(body, 'utf8');
      const req = mod.request(row.upstream_url, {
        method: 'POST', timeout: 120_000,
        headers: { 'content-type': 'application/json', 'content-length': payload.length, authorization: `Bearer ${upstream.api_key}` }
      }, (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolve({ status: res.statusCode, text: Buffer.concat(chunks).toString('utf8'), ms: Date.now() - start }));
      });
      req.on('timeout', () => req.destroy(new Error('重放请求超时(120s)')));
      req.on('error', (e) => resolve({ status: 0, error: e.message, ms: Date.now() - start }));
      req.end(payload);
    });

    const meta = JSON.parse(row.req_meta || '{}');
    let asm = { content: '', reasoning: '', toolCalls: null, finishReason: '', usage: null, error: null };
    if (result.text) asm = assemble(result.text, meta.stream);
    const insert = db.prepare(`INSERT INTO requests (
      ts, client, user_agent, method, path, upstream_id, upstream_url, model, real_model,
      status_code, is_stream, ttfb_ms, total_ms, prompt_tokens, completion_tokens,
      cached_tokens, error, req_meta, req_headers, req_body, up_req_body, resp_headers,
      resp_body, up_resp_body, resp_content, resp_reasoning, tool_calls, finish_reason,
      req_size, resp_size, truncated, protocol
    ) VALUES (@ts, @client, @user_agent, @method, @path, @upstream_id, @upstream_url, @model, @real_model,
      @status_code, @is_stream, @ttfb_ms, @total_ms, @prompt_tokens, @completion_tokens,
      @cached_tokens, @error, @req_meta, @req_headers, @req_body, @up_req_body, @resp_headers,
      @resp_body, @up_resp_body, @resp_content, @resp_reasoning, @tool_calls, @finish_reason,
      @req_size, @resp_size, @truncated, @protocol)`);
    const nr = {
      ts: start, client: '重放', user_agent: 'local-proxy/replay', method: row.method, path: row.path,
      upstream_id: upstream.id, upstream_url: row.upstream_url, model: row.model, real_model: row.real_model,
      status_code: result.status, is_stream: 0, ttfb_ms: null, total_ms: result.ms,
      prompt_tokens: asm.usage?.prompt_tokens ?? null, completion_tokens: asm.usage?.completion_tokens ?? null,
      cached_tokens: asm.usage?.prompt_tokens_details?.cached_tokens ?? null,
      error: result.error || (asm.error ? '上游返回错误: ' + JSON.stringify(asm.error) : ''),
      req_meta: row.req_meta, req_headers: '{}', req_body: row.req_body, up_req_body: row.up_req_body,
      resp_headers: '{}', resp_body: result.text.slice(0, 512 * 1024), up_resp_body: null,
      resp_content: asm.content, resp_reasoning: asm.reasoning,
      tool_calls: asm.toolCalls ? JSON.stringify(asm.toolCalls) : null,
      finish_reason: asm.finishReason || '', req_size: Buffer.byteLength(body), resp_size: Buffer.byteLength(result.text || ''),
      truncated: 0, protocol: row.protocol
    };
    const r = insert.run(nr);
    return { id: Number(r.lastInsertRowid), status_code: result.status, total_ms: result.ms, error: nr.error };
  }

  function assemble(text, isStream) {
    // 重放不做真流式，直接按整段解析（SSE 也一次性拼装）
    try {
      return assembleOpenAI(text, isStream);
    } catch {
      return { content: '', reasoning: '', toolCalls: null, finishReason: '', usage: null, error: null };
    }
  }

  function testUpstream(base, key) {
    return new Promise((resolve) => {
      const url = joinUrl(base, '/v1/models');
      const mod = url.startsWith('https:') ? https : http;
      const req = mod.request(url, {
        method: 'GET', timeout: 15000,
        headers: key ? { authorization: `Bearer ${key}` } : {}
      }, (res) => {
        const chunks = [];
        res.on('data', c => chunks.push(c));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          let count = null, models = [];
          try {
            const j = JSON.parse(text);
            const list = j.data || j.models || [];
            count = Array.isArray(list) ? list.length : null;
            if (Array.isArray(list)) models = list.map(x => x.id || x.name || '').filter(Boolean).slice(0, 50);
          } catch {}
          resolve({ ok: res.statusCode >= 200 && res.statusCode < 300, status: res.statusCode, modelCount: count, models, body: text.slice(0, 400) });
        });
      });
      req.on('timeout', () => req.destroy(new Error('连接超时(15s)')));
      req.on('error', (e) => resolve({ ok: false, status: 0, error: e.message }));
      req.end();
    });
  }
}
