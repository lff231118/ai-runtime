/**
 * 轻量 JSON 路径取值，支持 `a[0].b[1].c` 形式（数组下标 + 点号嵌套）。
 * 用于 contentFieldPath 配置。
 */

export function getByPath(obj: any, path: string): any {
  if (obj == null || !path) return undefined;

  // 把 "a[0].b[1]" 拆成 token 序列 ["a","0","b","1"]
  const tokens: string[] = [];
  for (const seg of path.split('.')) {
    const parts = seg.split(/\[|\]/).filter((s) => s !== '');
    for (const p of parts) tokens.push(p);
  }

  let cur: any = obj;
  for (const t of tokens) {
    if (cur == null) return undefined;
    if (/^\d+$/.test(t)) {
      cur = Array.isArray(cur) ? cur[Number(t)] : undefined;
    } else {
      cur = cur[t];
    }
  }
  return cur;
}
