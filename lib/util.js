// 拼接上游 URL：若 base 的末段与请求路径首段相同（如都以 /v1 开头）则去重
export function joinUrl(base, reqPath) {
  const b = String(base || '').trim().replace(/\/+$/, '');
  const p = reqPath.startsWith('/') ? reqPath : '/' + reqPath;
  const baseSeg = b.split('/').pop();
  const pathSeg = p.slice(1).split('/')[0].split('?')[0];
  if (baseSeg && baseSeg === pathSeg) return b + p.slice(1 + pathSeg.length);
  return b + p;
}
