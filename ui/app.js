/* Local Proxy 控制台前端（无框架、无构建） */
'use strict';

const $ = (s, el = document) => el.querySelector(s);
const $$ = (s, el = document) => [...el.querySelectorAll(s)];

const state = {
  list: { q: '', status: '', model: '', client: '', offset: 0, limit: 50, auto: true },
  settings: { editingUpstream: null, lastTest: null },
  info: { proxy_port: 8818 },
  lastMaxId: 0,
  seenAny: false
};

/* ---------------- 基础工具 ---------------- */
async function api(path, opts = {}) {
  const res = await fetch(path, {
    headers: { 'content-type': 'application/json' },
    ...opts,
    body: opts.body ? JSON.stringify(opts.body) : undefined
  });
  const data = await res.json().catch(() => ({}));
  if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);
  return data;
}

function esc(s) {
  return String(s ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
}

function fmtTime(ts) {
  const d = new Date(ts);
  const p = n => String(n).padStart(2, '0');
  return `${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}:${p(d.getSeconds())}`;
}
function fmtDur(ms) {
  if (ms == null) return '-';
  return ms >= 1000 ? (ms / 1000).toFixed(2) + 's' : ms + 'ms';
}
function fmtTok(n) {
  if (n == null) return '-';
  return n >= 10000 ? (n / 1000).toFixed(1) + 'k' : String(n);
}

let toastTimer;
function toast(msg) {
  const t = $('#toast');
  t.textContent = msg;
  t.classList.add('show');
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => t.classList.remove('show'), 2200);
}

async function copyText(text, tip = '已复制') {
  try { await navigator.clipboard.writeText(text); toast(tip); }
  catch {
    const ta = document.createElement('textarea');
    ta.value = text; document.body.appendChild(ta); ta.select();
    document.execCommand('copy'); ta.remove(); toast(tip);
  }
}

/* JSON 语法高亮 */
function jsonHi(raw) {
  const s = typeof raw === 'string' ? raw : JSON.stringify(raw, null, 2);
  let out = '', last = 0, m;
  const re = /"(?:\\.|[^"\\])*"(\s*:)?|-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?|true|false|null/g;
  while ((m = re.exec(s))) {
    out += esc(s.slice(last, m.index));
    if (m[1] !== undefined) {
      out += `<span class="k">${esc(m[0].slice(0, m[0].length - m[1].length))}</span>${esc(m[1])}`;
    } else if (m[0].startsWith('"')) out += `<span class="s">${esc(m[0])}</span>`;
    else if (m[0] === 'true' || m[0] === 'false' || m[0] === 'null') out += `<span class="b">${m[0]}</span>`;
    else out += `<span class="n">${m[0]}</span>`;
    last = m.index + m[0].length;
  }
  return out + esc(s.slice(last));
}

/* 极简 Markdown 渲染（先转义再转换，防注入） */
function mdRender(text) {
  if (!text) return '';
  const parts = String(text).split(/```/);
  let html = '';
  for (let i = 0; i < parts.length; i++) {
    if (i % 2 === 1) {
      html += '<pre><code>' + esc(parts[i].replace(/^\w*\n/, '')) + '</code></pre>';
    } else {
      let t = esc(parts[i]);
      t = t.replace(/^### (.*)$/gm, '<h3>$1</h3>').replace(/^## (.*)$/gm, '<h2>$1</h2>').replace(/^# (.*)$/gm, '<h1>$1</h1>');
      t = t.replace(/\*\*([^*]+)\*\*/g, '<b>$1</b>');
      t = t.replace(/`([^`\n]+)`/g, '<code>$1</code>');
      t = t.replace(/\[([^\]]+)\]\((https?:[^)\s]+)\)/g, '<a href="$2" target="_blank" rel="noopener">$1</a>');
      t = t.replace(/^- (.*)$/gm, '• $1');
      html += t.replace(/\n/g, '<br>');
    }
  }
  return html;
}

/* ---------------- 状态栏 ---------------- */
async function refreshStats() {
  try {
    const s = await api('/api/stats');
    $('#statsbar').innerHTML =
      `<span>今日 <b>${s.today.n}</b> 条</span>` +
      `<span>错误 <b style="color:${s.today.errs ? 'var(--red)' : 'var(--green)'}">${s.today.errs || 0}</b></span>` +
      `<span>Tokens <b>${fmtTok(s.today.pt)}</b> / <b>${fmtTok(s.today.ct)}</b></span>` +
      `<span>缓存命中 <b>${fmtTok(s.today.cct)}</b>${s.today.pt ? ` (<b>${(s.today.cct / (s.today.pt + s.today.cct) * 100).toFixed(0)}%</b>)` : ''}</span>` +
      (s.today.cwt ? `<span>缓存写入 <b>${fmtTok(s.today.cwt)}</b></span>` : '') +
      `<span>总量 <b>${s.total}</b></span>`;
  } catch { /* 静默 */ }
}

/* ---------------- 路由 ---------------- */
function route() {
  const h = location.hash || '#/requests';
  if (h.startsWith('#/req/')) return viewDetail(Number(h.slice(6)));
  if (h.startsWith('#/settings')) return viewSettings();
  if (h.startsWith('#/stats')) return viewStats();
  return viewRequests();
}
window.addEventListener('hashchange', route);

function markNav(name) {
  $$('#statsbar, header nav a').forEach(a => a.classList?.remove('active'));
  $(`header nav a[data-nav=${name}]`)?.classList.add('active');
}

/* ---------------- 请求列表 ---------------- */
async function viewRequests() {
  markNav('requests');
  $('#app').innerHTML = `
    <div class="filterbar">
      <input type="search" id="f-q" placeholder="搜索请求/响应内容…" value="${esc(state.list.q)}">
      <select id="f-status">
        <option value="">全部状态</option>
        <option value="ok">仅成功</option>
        <option value="error">仅出错</option>
        <option value="stream">仅流式</option>
        <option value="anthropic">Anthropic 协议</option>
      </select>
      <select id="f-model"><option value="">全部模型</option></select>
      <select id="f-client">
        <option value="">全部客户端</option>
        ${['Cursor', 'Trae', 'ZCode', 'ClaudeCode', 'curl', 'Python', 'Node'].map(c => `<option>${c}</option>`).join('')}
      </select>
      <span class="spacer"></span>
      <label class="check"><input type="checkbox" id="f-auto" ${state.list.auto ? 'checked' : ''}>自动刷新</label>
      <button class="btn small" id="f-refresh">刷新</button>
      <button class="btn small" id="f-jsonl">导出 JSONL</button>
      <button class="btn small danger" id="f-clear">清空记录</button>
    </div>
    <div id="listbox" class="dim">加载中…</div>
    <div class="pager" id="pager"></div>`;

  $('#f-status').value = state.list.status;
  $('#f-client').value = state.list.client;
  const st = await api('/api/stats').catch(() => ({ models: [] }));
  $('#f-model').innerHTML = '<option value="">全部模型</option>' +
    st.models.map(m => `<option value="${esc(m.model)}">${esc(m.model)} (${m.n})</option>`).join('');
  $('#f-model').value = state.list.model;

  let deb;
  $('#f-q').addEventListener('input', e => {
    clearTimeout(deb);
    deb = setTimeout(() => { state.list.q = e.target.value; state.list.offset = 0; loadList(); }, 350);
  });
  for (const [id, key] of [['#f-status', 'status'], ['#f-model', 'model'], ['#f-client', 'client']]) {
    $(id).addEventListener('change', e => { state.list[key] = e.target.value; state.list.offset = 0; loadList(); });
  }
  $('#f-auto').addEventListener('change', e => { state.list.auto = e.target.checked; });
  $('#f-refresh').addEventListener('click', loadList);
  $('#f-jsonl').addEventListener('click', () => window.open('/api/export/jsonl', '_blank'));
  $('#f-clear').addEventListener('click', async () => {
    if (!confirm('确定清空全部请求记录？此操作不可恢复。')) return;
    await api('/api/requests/clear', { method: 'POST' });
    toast('已清空'); loadList(); refreshStats();
  });
  await loadList();
}

async function loadList() {
  const box = $('#listbox');
  if (!box) return;
  const p = new URLSearchParams({
    limit: state.list.limit, offset: state.list.offset,
    q: state.list.q, status: state.list.status,
    model: state.list.model, client: state.list.client
  });
  let data;
  try { data = await api('/api/requests?' + p); } catch (e) { box.textContent = '加载失败: ' + e.message; return; }

  if (!data.rows.length) {
    box.innerHTML = `<div class="empty"><div class="big">🛰️</div>
      还没有捕获到请求<br><span class="dim">先到 <a href="#/settings">设置</a> 配置上游，然后把本地代理地址填进 Cursor / Trae / ZCode</span></div>`;
    $('#pager').innerHTML = '';
    return;
  }
  let freshMax = 0;
  box.innerHTML = `<table class="list">
    <thead><tr><th>时间</th><th>客户端</th><th>模型</th><th>状态</th><th></th><th>首字</th><th>耗时</th><th>Tokens (P/C)</th><th>缓存命中</th><th>说明</th></tr></thead>
    <tbody>${data.rows.map(r => {
      const fresh = state.seenAny && r.id > state.lastMaxId;
      freshMax = Math.max(freshMax, r.id);
      return `<tr data-id="${r.id}" class="${fresh ? 'fresh' : ''}">
      <td class="mono dim">${fmtTime(r.ts)}</td>
      <td><span class="badge client">${esc(r.client)}</span></td>
      <td class="mono">${esc(r.model || '-')}${r.real_model && r.real_model !== r.model ? ` <span class="dim" title="映射后的模型">→ ${esc(r.real_model)}</span>` : ''} ${r.protocol === 'anthropic' ? '<span class="badge proto">A</span>' : ''}</td>
      <td><span class="badge ${r.status_code >= 400 || r.error ? 'err' : 'ok'}">${r.status_code || '-'}</span></td>
      <td>${r.is_stream ? '<span class="badge stream">⚡流</span>' : ''}</td>
      <td class="mono dim">${fmtDur(r.ttfb_ms)}</td>
      <td class="mono dim">${fmtDur(r.total_ms)}</td>
      <td class="mono">${fmtTok(r.prompt_tokens)} / ${fmtTok(r.completion_tokens)}</td>
      <td>${r.cached_tokens != null && r.cached_tokens > 0
        ? `<span class="badge cached" title="缓存命中 tokens">${fmtTok(r.cached_tokens)}</span>${r.cache_write_tokens > 0 ? ` <span class="badge cwritetok" title="缓存写入 tokens">w ${fmtTok(r.cache_write_tokens)}</span>` : ''} <span class="dim mono" title="缓存命中率">${r.prompt_tokens ? (Math.min(100, r.cached_tokens / r.prompt_tokens * 100)).toFixed(0) + '%' : ''}</span>`
        : (r.prompt_tokens ? '<span class="dim">0 (0%)</span>' : '<span class="dim">未报</span>')}</td>
      <td class="errtext">${esc((r.error || '').slice(0, 80))}</td>
    </tr>`;
    }).join('')}</tbody></table>`;
  state.lastMaxId = Math.max(state.lastMaxId, freshMax);
  state.seenAny = true;
  $$('#listbox tbody tr').forEach(tr => tr.addEventListener('click', () => { location.hash = '#/req/' + tr.dataset.id; }));

  const page = Math.floor(state.list.offset / state.list.limit) + 1;
  const pages = Math.max(1, Math.ceil(data.total / state.list.limit));
  $('#pager').innerHTML = `
    <button class="btn small" id="pg-prev" ${state.list.offset <= 0 ? 'disabled' : ''}>上一页</button>
    <span>第 ${page} / ${pages} 页 · 共 ${data.total} 条</span>
    <button class="btn small" id="pg-next" ${state.list.offset + state.list.limit >= data.total ? 'disabled' : ''}>下一页</button>`;
  $('#pg-prev').addEventListener('click', () => { state.list.offset = Math.max(0, state.list.offset - state.list.limit); loadList(); });
  $('#pg-next').addEventListener('click', () => { state.list.offset += state.list.limit; loadList(); });
}

/* ---------------- 请求详情 ---------------- */
async function viewDetail(id) {
  markNav('requests');
  const app = $('#app');
  app.innerHTML = '<div class="dim">加载中…</div>';
  let r;
  try { r = await api('/api/requests/' + id); } catch { app.innerHTML = '<div class="empty">记录不存在</div>'; return; }

  const meta = JSON.parse(r.req_meta || '{}');
  let tools = null;
  try { tools = r.tool_calls ? JSON.parse(r.tool_calls) : null; } catch {}

  app.innerHTML = `
    <div class="actions">
      <a class="btn" href="#/requests">← 返回列表</a>
      <button class="btn" id="d-curl">复制为 curl</button>
      <button class="btn" id="d-export">导出诊断包 (.md)</button>
      <button class="btn" id="d-replay">↻ 重放</button>
      <button class="btn primary" id="d-diag">🤖 AI 诊断</button>
      <button class="btn danger" id="d-del">删除</button>
      <span class="inline-note">AI 诊断/重放会真实调用上游</span>
    </div>

    <div class="card">
      <div class="meta-grid">
        <div class="item"><div class="k">状态</div><div class="v"><span class="badge ${r.status_code >= 400 ? 'err' : 'ok'}">${r.status_code}</span> ${r.is_stream ? '<span class="badge stream">⚡流式</span>' : ''} ${r.protocol === 'anthropic' ? '<span class="badge proto">Anthropic 转换</span>' : ''}</div></div>
        <div class="item"><div class="k">模型</div><div class="v">${esc(r.model || '-')}${r.real_model && r.real_model !== r.model ? ` → ${esc(r.real_model)}` : ''}</div></div>
        <div class="item"><div class="k">客户端</div><div class="v">${esc(r.client)}</div></div>
        <div class="item"><div class="k">路径</div><div class="v">${esc(r.method)} ${esc(r.path)}</div></div>
        <div class="item"><div class="k">首字 / 总耗时</div><div class="v">${fmtDur(r.ttfb_ms)} / ${fmtDur(r.total_ms)}</div></div>
        <div class="item"><div class="k">Tokens P / C</div><div class="v">${fmtTok(r.prompt_tokens)} / ${fmtTok(r.completion_tokens)}</div></div>
        <div class="item"><div class="k">缓存命中</div><div class="v">${r.cached_tokens != null ? `<span class="badge ${r.cached_tokens > 0 ? 'cached' : 'err'}">${fmtTok(r.cached_tokens)}</span>` : '未上报'}</div></div>
        <div class="item"><div class="k">缓存写入</div><div class="v">${r.cache_write_tokens != null ? fmtTok(r.cache_write_tokens) : '-'}</div></div>
        <div class="item"><div class="k">缓存命中率</div><div class="v">${hitRate(r)}</div></div>
        <div class="item"><div class="k">finish_reason</div><div class="v">${esc(r.finish_reason || '-')}</div></div>
        <div class="item"><div class="k">时间</div><div class="v">${fmtTime(r.ts)}</div></div>
        <div class="item"><div class="k">体积 (请求/响应)</div><div class="v">${(r.req_size / 1024).toFixed(1)}k / ${(r.resp_size / 1024).toFixed(1)}k${r.truncated ? ' (已截断)' : ''}</div></div>
      </div>
      ${r.error ? `<div class="errtext" style="margin-top:10px">⚠ ${esc(r.error)}</div>` : ''}
    </div>

    <div class="card">
      <h3>请求 <small>${meta.messages ?? '-'} 条消息 · ${meta.tools?.length ? '工具: ' + esc(meta.tools.join(', ')) : '无工具'}</small></h3>
      <details class="headers"><summary>请求头（key 已脱敏）</summary><pre class="block raw json">${jsonHi(r.req_headers)}</pre></details>
      <div class="tabs" id="t-req">
        <button data-t="fmt" class="active">格式化</button><button data-t="raw">原始</button>
        ${r.up_req_body ? '<button data-t="up">发往上游' + (r.protocol === 'anthropic' ? '（已转换）' : '') + '</button>' : ''}
      </div>
      <pre class="block" id="p-req-fmt">${jsonHi(safePretty(r.req_body))}</pre>
      <pre class="block raw" id="p-req-raw" style="display:none">${esc(r.req_body || '(空)')}</pre>
      ${r.up_req_body ? `<pre class="block" id="p-req-up" style="display:none">${jsonHi(safePretty(r.up_req_body))}</pre>` : ''}
    </div>

    <div class="card">
      <h3>响应</h3>
      <details class="headers"><summary>响应头</summary><pre class="block raw json">${jsonHi(r.resp_headers)}</pre></details>
      <div class="tabs" id="t-resp">
        <button data-t="content" class="active">回答内容</button>
        ${r.resp_reasoning ? '<button data-t="reasoning">思考过程</button>' : ''}
        ${tools ? '<button data-t="tools">工具调用</button>' : ''}
        <button data-t="raw">客户端收到的</button>
        ${r.up_resp_body ? '<button data-t="upraw">上游原始返回</button>' : ''}
      </div>
      <div id="p-resp-content"><div class="md">${r.resp_content ? mdRender(r.resp_content) : '<span class="dim">(空)</span>'}</div></div>
      ${r.resp_reasoning ? `<div id="p-resp-reasoning" style="display:none"><div class="md">${mdRender(r.resp_reasoning)}</div></div>` : ''}
      ${tools ? `<div id="p-resp-tools" style="display:none"><pre class="block">${jsonHi(tools)}</pre></div>` : ''}
      <div id="p-resp-raw" style="display:none"><pre class="block raw">${esc(r.resp_body || '(空)')}</pre></div>
      ${r.up_resp_body ? `<div id="p-resp-upraw" style="display:none"><pre class="block raw">${esc(r.up_resp_body)}</pre></div>` : ''}
    </div>

    <div class="card diag-panel" id="replay-panel" style="display:none">
      <h3>↻ 重放结果</h3>
      <div id="replay-body" class="dim"></div>
    </div>

    <div class="card diag-panel" id="diag-panel" style="display:none">
      <h3>🤖 AI 诊断结果 <small>由当前上游模型生成，仅供参考</small></h3>
      <div id="diag-body" class="md dim"></div>
    </div>`;

  // 标签切换
  $('#t-req').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    $$('#t-req button').forEach(x => x.classList.remove('active')); b.classList.add('active');
    for (const t of ['fmt', 'raw', 'up']) {
      const el = $('#p-req-' + t);
      if (el) el.style.display = b.dataset.t === t ? '' : 'none';
    }
  });
  $('#t-resp').addEventListener('click', e => {
    const b = e.target.closest('button'); if (!b) return;
    $$('#t-resp button').forEach(x => x.classList.remove('active')); b.classList.add('active');
    for (const t of ['content', 'reasoning', 'tools', 'raw', 'upraw']) {
      const el = $('#p-resp-' + t);
      if (el) el.style.display = b.dataset.t === t ? '' : 'none';
    }
  });

  // 操作
  $('#d-curl').addEventListener('click', async () => {
    const keys = await api('/api/keys');
    const key = keys.find(k => !k.revoked)?.key || '<你的本地key>';
    const url = `http://127.0.0.1:${state.info.proxy_port}${r.path}`;
    let c = `curl ${url} \\\n  -H "Authorization: Bearer ${key}"`;
    if (r.req_body) c += ` \\\n  -H "Content-Type: application/json" \\\n  -d '${r.req_body.replace(/'/g, `'\\''`)}'`;
    copyText(c, 'curl 已复制（用的是本地 key）');
  });
  $('#d-export').addEventListener('click', () => {
    window.open(`/api/requests/${r.id}/export`, '_blank');
  });
  $('#d-replay').addEventListener('click', async e => {
    const btn = e.currentTarget;
    if (!confirm('用录制时的上游请求体重放一次？将真实调用上游并生成一条「重放」记录。')) return;
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span> 重放中…';
    const panel = $('#replay-panel'), body = $('#replay-body');
    panel.style.display = '';
    body.innerHTML = '正在重放…';
    try {
      const res = await api(`/api/requests/${r.id}/replay`, { method: 'POST' });
      if (res.error) {
        body.innerHTML = `<span class="errtext">重放失败: ${esc(res.error)}</span>`;
      } else {
        body.innerHTML = `已生成新记录 <a href="#/req/${res.id}">#${res.id}</a> · 状态 <span class="badge ${res.status_code >= 400 ? 'err' : 'ok'}">${res.status_code}</span> · 耗时 ${fmtDur(res.total_ms)} ${res.error ? `<span class="errtext">${esc(res.error)}</span>` : ''}`;
      }
    } catch (err) {
      body.innerHTML = `<span class="errtext">重放失败: ${esc(err.message)}</span>`;
    }
    btn.disabled = false;
    btn.textContent = '↻ 重放';
    panel.scrollIntoView?.({ behavior: 'smooth' });
  });
  $('#d-del').addEventListener('click', async () => {
    if (!confirm('删除这条记录？')) return;
    await api('/api/requests/' + r.id, { method: 'DELETE' });
    location.hash = '#/requests';
  });
  $('#d-diag').addEventListener('click', async e => {
    const btn = e.currentTarget;
    btn.disabled = true;
    btn.innerHTML = '<span class="spin"></span> 分析中…';
    const panel = $('#diag-panel'), body = $('#diag-body');
    panel.style.display = '';
    body.innerHTML = '正在把这条请求交给上游模型分析…';
    try {
      const res = await api(`/api/requests/${r.id}/diagnose`, { method: 'POST' });
      body.classList.remove('dim');
      body.innerHTML = mdRender(res.analysis || '(空)');
    } catch (err) {
      body.innerHTML = `<span class="errtext">诊断失败: ${esc(err.message)}</span>`;
    }
    btn.disabled = false;
    btn.textContent = '🤖 AI 诊断';
    panel.scrollIntoView?.({ behavior: 'smooth' });
  });
}

function safePretty(s) {
  try { return JSON.stringify(JSON.parse(s), null, 2); } catch { return s || '(空)'; }
}

/* ---------------- 统计仪表盘 ---------------- */
function chart24h(hours) {
  const W = 900, H = 190, padL = 30, padR = 10, padT = 12, padB = 24;
  const max = Math.max(1, ...hours.map(h => h.n));
  const bw = (W - padL - padR) / hours.length;
  const plotH = H - padT - padB;
  let svg = `<svg class="chart" viewBox="0 0 ${W} ${H}">`;
  // 纵向网格
  for (let g = 1; g <= 3; g++) {
    const y = padT + plotH - plotH * g / 4;
    svg += `<line x1="${padL}" y1="${y}" x2="${W - padR}" y2="${y}" stroke="#eaeef2"/><text x="${padL - 4}" y="${y + 4}" font-size="10" fill="#59636e" text-anchor="end">${Math.round(max * g / 4)}</text>`;
  }
  hours.forEach((h, i) => {
    const bh = plotH * h.n / max;
    const x = padL + i * bw + 2;
    const y = H - padB - bh;
    const eh = h.n ? bh * h.errs / h.n : 0;
    const d = new Date(h.bucket);
    svg += `<rect x="${x}" y="${y}" width="${Math.max(bw - 3, 1)}" height="${Math.max(bh, 0)}" fill="#0969da" opacity="0.75" rx="2"><title>${d.toLocaleString()} · ${h.n} 条（错误 ${h.errs}）· P ${h.pt} / C ${h.ct} tok</title></rect>`;
    if (h.errs) svg += `<rect x="${x}" y="${y}" width="${Math.max(bw - 3, 1)}" height="${eh}" fill="#cf222e" rx="2"/>`;
    if (i % 4 === 0) svg += `<text x="${x + (bw - 3) / 2}" y="${H - 8}" font-size="10" fill="#59636e" text-anchor="middle">${String(d.getHours()).padStart(2, '0')}:00</text>`;
  });
  svg += `<line x1="${padL}" y1="${H - padB}" x2="${W - padR}" y2="${H - padB}" stroke="#d0d7de"/>`;
  svg += '</svg>';
  return svg;
}

function hitRate(r) {
  if (r.prompt_tokens == null || !r.prompt_tokens) return r.cached_tokens > 0 ? '100%' : '-';
  const pct = Math.min(100, r.cached_tokens / r.prompt_tokens * 100);
  return `<span style="color:${pct >= 50 ? 'var(--green)' : pct > 0 ? 'var(--yellow)' : 'var(--red)'}">${pct.toFixed(0)}%</span>`;
}

function hbarRow(label, value, valText) {
  return `<div class="hbar">
    <span class="lbl" title="${esc(label)}">${esc(label || '-')}</span>
    <span class="track"><span class="fill" style="width:${Math.min(100, value)}%"></span></span>
    <span class="val">${esc(valText)}</span>
  </div>`;
}

async function viewStats() {
  markNav('stats');
  const app = $('#app');
  app.innerHTML = '<div class="dim">加载中…</div>';
  let d;
  try { d = await api('/api/stats/chart'); } catch (e) { app.innerHTML = `<div class="empty">加载失败: ${esc(e.message)}</div>`; return; }
  const t24 = d.hours.reduce((s, h) => s + h.n, 0);
  const e24 = d.hours.reduce((s, h) => s + h.errs, 0);
  const pt = d.hours.reduce((s, h) => s + h.pt, 0);
  const ct = d.hours.reduce((s, h) => s + h.ct, 0);
  const maxModelTok = Math.max(1, ...d.models.map(m => m.cct + m.pt));
  const maxClientN = Math.max(1, ...d.clients.map(c => c.n));
  app.innerHTML = `
    <div class="card">
      <h3>近 24 小时请求 <small>共 ${t24} 条 · 错误 ${e24} · Tokens ${fmtTok(pt)} / ${fmtTok(ct)}（蓝=成功，红=错误，悬停看详情）</small></h3>
      ${chart24h(d.hours)}
    </div>
    <div class="chart-cards two">
      <div class="card">
        <h3>模型用量（7 天）</h3>
        ${d.models.length ? d.models.map(m => hbarRow(m.model, (m.cct + m.pt) / maxModelTok * 100, `${m.n} 次 · 命中率 ${m.cct + m.pt ? (m.cct / (m.cct + m.pt) * 100).toFixed(0) + '%' : '-'} · 输入 ${fmtTok(m.cct + m.pt)} tok`)).join('') : '<span class="dim">暂无数据</span>'}
      </div>
      <div class="card">
        <h3>客户端分布（7 天）</h3>
        ${d.clients.length ? d.clients.map(c => hbarRow(c.client, c.n / maxClientN * 100, `${c.n} 次 · ${fmtTok(c.pt + c.ct)} tok`)).join('') : '<span class="dim">暂无数据</span>'}
      </div>
    </div>`;
}

/* ---------------- 设置页 ---------------- */
async function viewSettings() {
  markNav('settings');
  const app = $('#app');
  app.innerHTML = '<div class="dim">加载中…</div>';
  const [ups, keys, options] = await Promise.all([
    api('/api/upstreams'), api('/api/keys'), api('/api/options')
  ]);
  const S = state.settings;
  const editing = S.editingUpstream ? ups.find(u => u.id === S.editingUpstream) : null;
  const activeKey = keys.find(k => !k.revoked);
  const proxyBase = `http://127.0.0.1:${state.info.proxy_port}/v1`;

  app.innerHTML = `
    <div class="card">
      <h3>接入配置 <small>把下面两项填进 Cursor / Trae / ZCode</small></h3>
      <div class="guide">
        <div class="row">① API 地址（Base URL）：<code id="g-url">${proxyBase}</code>
          <button class="btn small" id="g-copy-url">复制</button></div>
        <div class="row">② API Key（本地密钥）：<code id="g-key">${activeKey ? esc(activeKey.key) : '（未生成）'}</code>
          <button class="btn small" id="g-copy-key">复制</button>
          <select id="g-key-sel" style="padding:2px 6px">${keys.filter(k => !k.revoked).map(k => `<option value="${esc(k.key)}">${esc(k.label || k.key.slice(0, 12) + '…')}</option>`).join('')}</select></div>
        <div class="row dim" style="margin-top:8px">
          Cursor: 设置 → Models → OpenAI API Key 填本地密钥，勾选 Override OpenAI Base URL，填上面地址，并关闭默认模型只保留自定义模型<br>
          Trae: 模型 → 添加模型 → 供应商选 OpenAI 兼容，地址与密钥同上<br>
          ZCode / Claude Code: 设 ANTHROPIC_BASE_URL=http://127.0.0.1:${state.info.proxy_port}、ANTHROPIC_AUTH_TOKEN=本地密钥（代理自动把 Anthropic 协议转换成 OpenAI 兼容格式）；或直接按 OpenAI 兼容方式接入<br>
          ⚠ Cursor 的 Tab 补全走其私有协议，无法代理；Chat / Composer 可用。
        </div>
      </div>
    </div>

    <div class="card">
      <h3>上游 API <small>OpenAI 兼容端点</small></h3>
      <div id="up-list">
        ${ups.map(u => `<div class="up-card">
          <span class="name">${esc(u.name)} ${u.is_default ? '<span class="def">默认</span>' : ''}</span>
          <span class="url">${esc(u.base_url)} · key: ${esc(u.api_key_masked || '无')}${u.route_mode === 'responses' ? ' · <b>Responses 号池模式</b>' : ''}</span>
          <button class="btn small" data-test="${u.id}">测试</button>
          <button class="btn small" data-edit="${u.id}">编辑</button>
          <button class="btn small danger" data-del="${u.id}">删除</button>
        </div>`).join('') || '<div class="dim">尚未配置上游</div>'}
      </div>
      <div class="form-grid" style="margin-top:14px">
        <label>${editing ? '编辑上游 #' + editing.id : '新增上游'}</label>
        <span class="inline-note" id="up-editing">${editing ? '<button class="btn small" id="up-cancel">取消编辑</button>' : ''}</span>
        <label>名称</label><input type="text" id="up-name" value="${esc(editing?.name || '')}" placeholder="my-api">
        <label>Base URL</label><input type="text" id="up-base" value="${esc(editing?.base_url || '')}" placeholder="https://api.example.com/v1">
        <label>API Key</label><input type="password" id="up-key" value="" placeholder="${editing ? '留空则保持不变' : 'sk-…'}">
        <label>路由模式</label>
        <select id="up-mode">
          <option value="auto" ${editing?.route_mode !== 'responses' ? 'selected' : ''}>auto · 标准 OpenAI 上游（Anthropic 客户端自动转换）</option>
          <option value="responses" ${editing?.route_mode === 'responses' ? 'selected' : ''}>responses · 号池/Codex（chat 自动转 Responses，messages 透传）</option>
        </select>
        <label>设为默认</label><input type="checkbox" id="up-default" ${editing?.is_default ? 'checked' : (!ups.length ? 'checked' : '')}>
        <span></span><button class="btn primary" id="up-save">${editing ? '保存修改' : '添加上游'}</button>
      </div>
      <div class="inline-note" id="up-test-result"></div>
    </div>

    <div class="card">
      <h3>模型映射 <small>客户端请求的模型名 → 指定上游与真实模型（精确匹配；未命中走默认上游）</small></h3>
      <div id="map-rows"></div>
      <div style="margin-top:6px">
        <button class="btn small" id="map-add">+ 添加映射</button>
        <button class="btn primary small" id="map-save">保存映射</button>
        <span class="inline-note" style="margin-left:8px">例：Cursor 请求 gpt-4o → 转发到某上游的 deepseek-v5</span>
      </div>
    </div>

    <div class="card">
      <h3>本地密钥 <small>给客户端用的 key，真实上游 key 不暴露给工具</small></h3>
      <table class="list" style="margin-bottom:10px"><tbody>
        ${keys.map(k => `<tr>
          <td class="mono keyrow" style="${k.revoked ? 'text-decoration:line-through;color:var(--fg2)' : ''}">${esc(k.key)}</td>
          <td class="dim">${esc(k.label || '')}</td>
          <td class="dim">${k.revoked ? '已吊销' : '生效中'}</td>
          <td>${k.revoked ? '' : `<button class="btn small" data-copykey="${esc(k.key)}">复制</button>
          <button class="btn small danger" data-revoke="${k.id}">吊销</button>`}</td>
        </tr>`).join('')}
      </tbody></table>
      <button class="btn" id="key-new">+ 生成新密钥</button>
    </div>

    <div class="card">
      <h3>捕获选项</h3>
      <div class="form-grid">
        <label>启用捕获</label><span><input type="checkbox" id="op-cap" ${options.capture_enabled ? 'checked' : ''}> <span class="inline-note">关闭后仅转发不记录</span></span>
        <label>强制本地 key</label><span><input type="checkbox" id="op-key" ${options.require_key ? 'checked' : ''}> <span class="inline-note">客户端必须携带上面生成的本地密钥</span></span>
        <label>单侧记录上限</label><span><input type="number" id="op-max" value="${options.max_log_body_kb}" style="width:120px"> KB（超出截断）</span>
        <label>日志保留天数</label><span><input type="number" id="op-ret" value="${options.retention_days}" style="width:120px"> 天（0 = 永久）</span>
        <label>跳过路径</label><input type="text" id="op-skip" value="${esc(options.skip_paths)}"> <span class="inline-note" style="grid-column:2">逗号分隔，命中且成功的请求不记录（失败仍记录）</span></span>
        <label>AI 诊断模型</label><input type="text" id="op-diag" value="${esc(options.diagnose_model || '')}" placeholder="留空 = 用请求里的模型">
      </div>
      <button class="btn primary" id="op-save">保存选项</button>
    </div>`;

  // 接入配置
  $('#g-copy-url').addEventListener('click', () => copyText(proxyBase, 'API 地址已复制'));
  $('#g-copy-key').addEventListener('click', () => copyText($('#g-key').textContent, '本地密钥已复制'));
  $('#g-key-sel').addEventListener('change', e => { $('#g-key').textContent = e.target.value; });

  // 上游操作
  $$('#up-list [data-edit]').forEach(b => b.addEventListener('click', () => { S.editingUpstream = Number(b.dataset.edit); viewSettings(); }));
  $$('#up-list [data-del]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('删除该上游？')) return;
    await api('/api/upstreams/' + b.dataset.del, { method: 'DELETE' }); S.editingUpstream = null; viewSettings();
  }));
  $$('#up-list [data-test]').forEach(b => b.addEventListener('click', async () => {
    const u = ups.find(x => x.id === Number(b.dataset.test));
    const out = $('#up-test-result');
    out.innerHTML = '<span class="spin"></span> 测试中…';
    const r = await api('/api/upstreams/test', { method: 'POST', body: { id: u.id, base_url: u.base_url } }).catch(e => ({ ok: false, error: e.message }));
    if (r.ok) {
      out.innerHTML = `<span style="color:var(--green)">✔ ${esc(u.name)} 连通 (${r.status}，${r.ms}ms，${r.modelCount ?? '?'} 个模型)</span>`
        + (r.models?.length ? `<div style="margin-top:6px">可用模型：${r.models.map(m => `<code style="background:var(--bg3);padding:1px 6px;border-radius:4px;margin:0 4px 4px 0;display:inline-block">${esc(m)}</code>`).join('')}
           <button class="btn small" id="up-copy-models">复制模型名</button></div>` : '');
      $('#up-copy-models')?.addEventListener('click', () => copyText((r.models || []).join('\n'), '模型名已复制（换行分隔）'));
    } else {
      out.innerHTML = `<span class="errtext">✘ ${esc(u.name)} 失败: ${esc(r.error || r.status || '未知')} ${r.body ? '· ' + esc(r.body.slice(0, 120)) : ''}</span>`;
    }
  }));
  $('#up-cancel')?.addEventListener('click', () => { S.editingUpstream = null; viewSettings(); });
  $('#up-save').addEventListener('click', async () => {
    const body = {
      name: $('#up-name').value.trim() || '上游',
      base_url: $('#up-base').value.trim(),
      api_key: $('#up-key').value.trim(),
      is_default: $('#up-default').checked,
      route_mode: $('#up-mode').value
    };
    if (!body.base_url) return toast('Base URL 必填');
    if (editing) await api('/api/upstreams/' + editing.id, { method: 'PUT', body });
    else await api('/api/upstreams', { method: 'POST', body });
    S.editingUpstream = null;
    toast('已保存');
    viewSettings();
  });

  // 模型映射编辑
  function renderMapRows() {
    const maps = getOptionsCache.model_map || [];
    $('#map-rows').innerHTML = maps.map((m, i) => `
      <div class="map-row" data-i="${i}">
        <input type="text" class="m-match" placeholder="客户端模型名，如 gpt-4o" value="${esc(m.match || '')}">
        <select class="m-up">${ups.map(u => `<option value="${u.id}" ${m.upstream_id === u.id ? 'selected' : ''}>${esc(u.name)}</option>`).join('') || '<option value="">（无上游）</option>'}</select>
        <input type="text" class="m-model" placeholder="真实模型名，如 deepseek-v5" value="${esc(m.model || '')}">
        <button class="btn small danger" data-mapdel="${i}">删除</button>
      </div>`).join('') || '<div class="dim" style="margin-bottom:6px">暂无映射</div>';
    $$('#map-rows [data-mapdel]').forEach(b => b.addEventListener('click', () => {
      getOptionsCache.model_map.splice(Number(b.dataset.mapdel), 1);
      renderMapRows();
    }));
  }
  const getOptionsCache = options;
  if (!Array.isArray(getOptionsCache.model_map)) getOptionsCache.model_map = [];
  renderMapRows();
  $('#map-add').addEventListener('click', () => {
    getOptionsCache.model_map.push({ match: '', upstream_id: ups[0]?.id ?? null, model: '' });
    renderMapRows();
    $('#map-rows .m-match')?.focus();
  });
  $('#map-save').addEventListener('click', async () => {
    const model_map = $$('#map-rows .map-row').map(el => ({
      match: $('.m-match', el).value.trim(),
      upstream_id: Number($('.m-up', el).value) || null,
      model: $('.m-model', el).value.trim()
    })).filter(m => m.match);
    await api('/api/options', { method: 'PUT', body: { model_map } });
    toast(`已保存 ${model_map.length} 条模型映射`);
    viewSettings();
  });

  // 密钥操作
  $('#key-new').addEventListener('click', async () => {
    const label = prompt('密钥备注（如 cursor-笔记本）', '') || '';
    await api('/api/keys', { method: 'POST', body: { label } });
    viewSettings();
  });
  $$('[data-copykey]').forEach(b => b.addEventListener('click', () => copyText(b.dataset.copykey, '密钥已复制')));
  $$('[data-revoke]').forEach(b => b.addEventListener('click', async () => {
    if (!confirm('吊销后使用该密钥的客户端将立即 401，确定？')) return;
    await api('/api/keys/' + b.dataset.revoke, { method: 'DELETE' });
    viewSettings();
  }));

  // 选项保存
  $('#op-save').addEventListener('click', async () => {
    await api('/api/options', {
      method: 'PUT',
      body: {
        capture_enabled: $('#op-cap').checked ? 1 : 0,
        require_key: $('#op-key').checked ? 1 : 0,
        max_log_body_kb: Number($('#op-max').value) || 512,
        retention_days: Number($('#op-ret').value) || 0,
        skip_paths: $('#op-skip').value,
        diagnose_model: $('#op-diag').value.trim()
      }
    });
    toast('选项已保存');
  });
}

/* ---------------- 启动 ---------------- */
async function boot() {
  try { state.info = await api('/api/info'); } catch {}
  await refreshStats();
  await route();
  setInterval(() => {
    if (document.hidden) return;
    if ((location.hash || '#/requests') === '#/requests' || location.hash === '') {
      if (state.list.auto) { loadList(); refreshStats(); }
    }
  }, 3000);
  setInterval(refreshStats, 10000);
}
boot();
