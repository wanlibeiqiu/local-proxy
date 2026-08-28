import { initDb, getOptions } from './lib/db.js';
import { createProxyServer } from './lib/proxy.js';
import { createWebServer } from './lib/web.js';
import { cleanExpired } from './lib/db.js';

const DATA_DIR = process.env.DATA_DIR || new URL('./data/', import.meta.url).pathname;
const PROXY_PORT = Number(process.env.PROXY_PORT || 8818);
const WEB_PORT = Number(process.env.WEB_PORT || 8819);
const BIND = process.env.BIND || '127.0.0.1'; // WSL2 下如 Windows 客户端连不上可改为 0.0.0.0

const db = initDb(DATA_DIR);

// 启动时与每小时清理过期日志
const { retention_days } = getOptions(db);
const cleaned = cleanExpired(db, retention_days);
if (cleaned) console.log(`[retention] 启动清理过期日志 ${cleaned} 条`);
setInterval(() => {
  try { cleanExpired(db, getOptions(db).retention_days); } catch {}
}, 3600_000).unref();

const proxy = createProxyServer(db);
proxy.on('error', portError('转发端口', PROXY_PORT));
proxy.listen(PROXY_PORT, BIND, () => {
  console.log(`[proxy]   转发端口  http://${BIND}:${PROXY_PORT}  → 填入 Cursor/Trae/ZCode 的 API 地址`);
});

const web = createWebServer(db);
web.on('error', portError('控制台端口', WEB_PORT));
web.listen(WEB_PORT, BIND, () => {
  console.log(`[console] 控制台    http://${BIND}:${WEB_PORT}  → 查看请求记录与配置`);
});

function portError(name, port) {
  return (e) => {
    if (e.code === 'EADDRINUSE') {
      console.error(`[启动失败] ${name} ${port} 已被其他程序占用，请换端口，例如：PROXY_PORT=8828 WEB_PORT=8829 npm start`);
      process.exit(1);
    }
    console.error(`[${name}]`, e);
    process.exit(1);
  };
}
