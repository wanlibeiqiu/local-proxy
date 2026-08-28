import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

const SCHEMA = `
CREATE TABLE IF NOT EXISTS upstreams (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  name TEXT NOT NULL,
  base_url TEXT NOT NULL,
  api_key TEXT NOT NULL DEFAULT '',
  is_default INTEGER NOT NULL DEFAULT 0,
  route_mode TEXT NOT NULL DEFAULT 'auto',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS local_keys (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  key TEXT NOT NULL UNIQUE,
  label TEXT NOT NULL DEFAULT '',
  revoked INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS settings (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS requests (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  client TEXT NOT NULL DEFAULT '',
  user_agent TEXT NOT NULL DEFAULT '',
  method TEXT NOT NULL,
  path TEXT NOT NULL,
  upstream_id INTEGER,
  upstream_url TEXT NOT NULL DEFAULT '',
  model TEXT NOT NULL DEFAULT '',
  status_code INTEGER NOT NULL DEFAULT 0,
  is_stream INTEGER NOT NULL DEFAULT 0,
  ttfb_ms INTEGER,
  total_ms INTEGER,
  prompt_tokens INTEGER,
  completion_tokens INTEGER,
  cached_tokens INTEGER,
  cache_write_tokens INTEGER,
  error TEXT NOT NULL DEFAULT '',
  req_meta TEXT NOT NULL DEFAULT '{}',
  req_headers TEXT NOT NULL DEFAULT '{}',
  req_body TEXT NOT NULL DEFAULT '',
  resp_headers TEXT NOT NULL DEFAULT '{}',
  resp_body TEXT NOT NULL DEFAULT '',
  resp_content TEXT NOT NULL DEFAULT '',
  resp_reasoning TEXT NOT NULL DEFAULT '',
  tool_calls TEXT,
  finish_reason TEXT NOT NULL DEFAULT '',
  req_size INTEGER NOT NULL DEFAULT 0,
  resp_size INTEGER NOT NULL DEFAULT 0,
  truncated INTEGER NOT NULL DEFAULT 0,
  protocol TEXT NOT NULL DEFAULT 'openai',
  real_model TEXT NOT NULL DEFAULT '',
  up_req_body TEXT,
  up_resp_body TEXT
);
CREATE INDEX IF NOT EXISTS idx_requests_ts ON requests(ts DESC);
CREATE INDEX IF NOT EXISTS idx_requests_model ON requests(model);
`;

export const DEFAULT_OPTIONS = {
  capture_enabled: 1,      // 总开关：是否落库
  require_key: 1,          // 客户端必须携带本地 key
  max_log_body_kb: 512,    // 请求/响应单侧最大记录体积
  retention_days: 30,      // 日志保留天数，0 = 永久
  skip_paths: '/v1/models', // 这些路径成功(2xx)时不记录，失败仍记录
  model_map: []            // [{match:'客户端模型名', upstream_id, model:'目标模型'}]
};

export function initDb(dataDir) {
  mkdirSync(dataDir, { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'proxy.db'));
  db.exec('PRAGMA journal_mode = WAL');
  db.exec('PRAGMA synchronous = NORMAL');
  db.exec(SCHEMA);
  // 旧库迁移：补充新列
  const cols = new Set(db.prepare(`PRAGMA table_info(requests)`).all().map(c => c.name));
  const migrations = {
    protocol: `ALTER TABLE requests ADD COLUMN protocol TEXT NOT NULL DEFAULT 'openai'`,
    real_model: `ALTER TABLE requests ADD COLUMN real_model TEXT NOT NULL DEFAULT ''`,
    up_resp_body: `ALTER TABLE requests ADD COLUMN up_resp_body TEXT`,
    cache_write_tokens: `ALTER TABLE requests ADD COLUMN cache_write_tokens INTEGER`
  };
  for (const [col, stmt] of Object.entries(migrations)) {
    if (!cols.has(col)) { try { db.exec(stmt); } catch {} }
  }
  const ucols = new Set(db.prepare(`PRAGMA table_info(upstreams)`).all().map(c => c.name));
  if (!ucols.has('route_mode')) { try { db.exec(`ALTER TABLE upstreams ADD COLUMN route_mode TEXT NOT NULL DEFAULT 'auto'`); } catch {} }

  // 首次运行：写入默认配置 + 生成一把本地 key
  if (!db.prepare(`SELECT value FROM settings WHERE key='options'`).get()) {
    db.prepare(`INSERT INTO settings (key, value) VALUES ('options', ?)`).run(JSON.stringify(DEFAULT_OPTIONS));
  }
  const keyCount = db.prepare(`SELECT COUNT(*) AS n FROM local_keys WHERE revoked=0`).get().n;
  if (keyCount === 0) {
    db.prepare(`INSERT INTO local_keys (key, label, created_at) VALUES (?, ?, ?)`)
      .run(genLocalKey(), '默认', Date.now());
  }
  return db;
}

export function genLocalKey() {
  return 'lpk-' + crypto.randomBytes(24).toString('base64url');
}

export function getOptions(db) {
  const row = db.prepare(`SELECT value FROM settings WHERE key='options'`).get();
  return { ...DEFAULT_OPTIONS, ...JSON.parse(row?.value || '{}') };
}

export function saveOptions(db, patch) {
  const merged = { ...getOptions(db), ...patch };
  if (!Array.isArray(merged.model_map)) merged.model_map = [];
  db.prepare(`INSERT INTO settings (key, value) VALUES ('options', ?)
              ON CONFLICT(key) DO UPDATE SET value=excluded.value`).run(JSON.stringify(merged));
  return merged;
}

export function resolveModelRoute(db, options, model) {
  // 返回 { upstream, realModel }：按 model_map 精确匹配，否则默认上游 + 原模型名
  let upstream = db.prepare(`SELECT * FROM upstreams WHERE is_default=1 ORDER BY id LIMIT 1`).get()
    || db.prepare(`SELECT * FROM upstreams ORDER BY id LIMIT 1`).get();
  let realModel = model || '';
  const hit = (options.model_map || []).find(m => m.match && m.match === model);
  if (hit) {
    if (hit.upstream_id) {
      const u2 = db.prepare('SELECT * FROM upstreams WHERE id=?').get(hit.upstream_id);
      if (u2) upstream = u2;
    }
    if (hit.model) realModel = hit.model;
  }
  return { upstream, realModel };
}

export function isActiveLocalKey(db, key) {
  if (!key) return false;
  return !!db.prepare(`SELECT 1 FROM local_keys WHERE key=? AND revoked=0`).get(key);
}

export function cleanExpired(db, retentionDays) {
  if (!retentionDays || retentionDays <= 0) return 0;
  const cutoff = Date.now() - retentionDays * 86400_000;
  return db.prepare(`DELETE FROM requests WHERE ts < ?`).run(cutoff).changes;
}
