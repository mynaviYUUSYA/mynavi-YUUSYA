// ゲームとツール(check-scenario)で共有する純粋ロジック。DOM に触らない。

export const toNum = (v) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
export const asList = (v) => (v == null ? [] : Array.isArray(v) ? v : [v]);

// ---- 条件式 -------------------------------------------------------------
// 対応: フラグ名, !, &&, ||, ( ), 数値, < <= > >= == !=, timeLeft / timeUsed
const TIME_VARS = new Set(['timeLeft', 'timeUsed']);
const UNKNOWN = Symbol('unknown');
const astCache = new Map();

function tokenize(src) {
  const re = /\s*(?:(\d+(?:\.\d+)?)|([\p{L}_][\p{L}\p{N}_]*)|(<=|>=|==|!=|<|>)|(&&|\|\||!|\(|\)))/uy;
  const toks = [];
  let pos = 0;
  while (pos < src.length) {
    re.lastIndex = pos;
    const m = re.exec(src);
    if (!m) {
      if (/^\s*$/.test(src.slice(pos))) break;
      throw new Error(`読めない文字 "${src.slice(pos).trim()[0]}"`);
    }
    pos = re.lastIndex;
    if (m[1]) toks.push({ t: 'num', v: Number(m[1]) });
    else if (m[2]) toks.push({ t: 'id', v: m[2] });
    else if (m[3]) toks.push({ t: 'cmp', v: m[3] });
    else if (m[4]) toks.push({ t: 'op', v: m[4] });
  }
  return toks;
}

export function parseCond(src) {
  const key = String(src);
  if (astCache.has(key)) return astCache.get(key);
  const toks = tokenize(key);
  let i = 0;
  const peek = () => toks[i];
  const orExpr = () => {
    let l = andExpr();
    while (peek()?.v === '||') { i++; l = { op: '||', l, r: andExpr() }; }
    return l;
  };
  const andExpr = () => {
    let l = cmpExpr();
    while (peek()?.v === '&&') { i++; l = { op: '&&', l, r: cmpExpr() }; }
    return l;
  };
  const cmpExpr = () => {
    const l = unary();
    const t = peek();
    if (t?.t === 'cmp') { i++; return { op: t.v, l, r: unary() }; }
    return l;
  };
  const unary = () => {
    const t = peek();
    if (!t) throw new Error('式が途中で終わっています');
    if (t.v === '!') { i++; return { op: '!', x: unary() }; }
    if (t.v === '(') {
      i++;
      const e = orExpr();
      if (peek()?.v !== ')') throw new Error('")" が足りません');
      i++;
      return e;
    }
    if (t.t === 'num') { i++; return { num: t.v }; }
    if (t.t === 'id') { i++; return { id: t.v }; }
    throw new Error(`予期しない "${t.v}"`);
  };
  if (!toks.length) throw new Error('式が空です');
  const ast = orExpr();
  if (i < toks.length) throw new Error(`予期しない "${toks[i].v}"`);
  astCache.set(key, ast);
  return ast;
}

const usesTime = (n) => n.id !== undefined ? TIME_VARS.has(n.id)
  : n.x ? usesTime(n.x) : n.l ? usesTime(n.l) || usesTime(n.r) : false;

function evaluate(n, ctx, opts) {
  if (n.num !== undefined) return n.num;
  if (n.id !== undefined) {
    if (n.id === 'true') return true;
    if (n.id === 'false') return false;
    if (TIME_VARS.has(n.id)) return toNum(ctx[n.id]);
    return ctx.flags?.has(n.id) ?? false;
  }
  const ev = (x) => evaluate(x, ctx, opts);
  switch (n.op) {
    case '!': { const v = ev(n.x); return v === UNKNOWN ? UNKNOWN : !v; }
    case '&&': {
      const a = ev(n.l), b = ev(n.r);
      if (a === false || b === false) return false;
      return a === UNKNOWN || b === UNKNOWN ? UNKNOWN : true;
    }
    case '||': {
      const a = ev(n.l), b = ev(n.r);
      if (a === true || b === true) return true;
      return a === UNKNOWN || b === UNKNOWN ? UNKNOWN : false;
    }
    default: {
      // 静的検証では「時間しだい」の比較を UNKNOWN(=満たせる可能性あり)として扱う
      if (opts.optimisticTime && (usesTime(n.l) || usesTime(n.r))) return UNKNOWN;
      const a = Number(ev(n.l)), b = Number(ev(n.r));
      switch (n.op) {
        case '<': return a < b;
        case '<=': return a <= b;
        case '>': return a > b;
        case '>=': return a >= b;
        case '==': return a === b;
        case '!=': return a !== b;
      }
    }
  }
  return false;
}

/** ctx = { flags: Set, timeLeft, timeUsed }。opts.optimisticTime で時間比較を「真になりうる」扱い */
export function checkCond(expr, ctx, opts = {}) {
  if (expr == null || expr === '') return true;
  const v = evaluate(parseCond(expr), ctx, opts);
  return v === UNKNOWN ? true : Boolean(v);
}

// ---- テキスト ------------------------------------------------------------
export function interpolate(s, ctx) {
  return String(s).replace(/\{(\w+)\}/g, (m, k) => {
    if (k === 'timeLeft') return String(Math.max(0, Math.ceil(toNum(ctx.timeLeft))));
    if (k === 'timeUsed') return String(Math.floor(toNum(ctx.timeUsed)));
    return m;
  });
}

/** text は 文字列 か [文字列 | {if, text}] の配列。条件を満たした要素を改行でつなぐ */
export function resolveText(text, ctx, opts = {}) {
  const parts = asList(text)
    .filter((e) => typeof e === 'string' || checkCond(e.if, ctx, opts))
    .map((e) => (typeof e === 'string' ? e : e.text));
  return interpolate(parts.join('\n'), ctx);
}

// ---- シナリオ構造 ----------------------------------------------------------
export const allChoices = (n) => n.choices || [];

/**
 * 選択肢 i が現れる「迷い時間」(秒)。
 * grow = { show: 最初から見えている数, afterSec: 増え始めるまで, everySec: 1つ増える間隔 }
 */
export function growAt(n, i) {
  const gr = n.grow;
  if (!gr) return 0;
  const show = gr.show ?? 2;
  if (i < show) return 0;
  return toNum(gr.afterSec) + (i - show) * toNum(gr.everySec);
}

/** 選択肢が全部出そろう「迷い時間」(秒)。これまでは選べない */
export const growDone = (n) => (n.choices?.length ? growAt(n, n.choices.length - 1) : 0);

// ---- マップ ----------------------------------------------------------------
export const DIRS = { UP: [0, -1], DOWN: [0, 1], LEFT: [-1, 0], RIGHT: [1, 0] };

/** map.json を扱いやすい形に。places は { 場所id: [[x,y],...] } */
export function parseMap(m) {
  const grid = m.grid || [];
  const h = grid.length;
  const w = Math.max(0, ...grid.map((r) => [...r].length));
  const cells = grid.map((r) => [...r]);
  const places = {};
  cells.forEach((row, y) => row.forEach((ch, x) => {
    const p = m.tiles?.[ch]?.place;
    if (p) (places[p] ||= []).push([x, y]);
  }));
  const tileAt = (x, y) => (x < 0 || y < 0 || x >= w || y >= h ? null : m.tiles?.[cells[y][x]] || null);
  const walkable = (x, y) => { const t = tileAt(x, y); return Boolean(t && t.walk && !t.place); };
  return { w, h, cells, places, tileAt, walkable };
}

/** 場所 place のとなりで主人公が立てるマス(下→右→左→上の順に探す) */
export function spawnNear(pm, place) {
  for (const [x, y] of pm.places[place] || []) {
    for (const d of ['DOWN', 'RIGHT', 'LEFT', 'UP']) {
      const [dx, dy] = DIRS[d];
      if (pm.walkable(x + dx, y + dy)) return [x + dx, y + dy];
    }
  }
  return null;
}

/** from のとなりから to に触れるまでの最短歩数。届かなければ null */
export function mapDistance(pm, from, to) {
  const s = spawnNear(pm, from);
  const goal = new Set((pm.places[to] || []).map(([x, y]) => `${x},${y}`));
  if (!s || !goal.size) return null;
  const seen = new Set([`${s[0]},${s[1]}`]);
  let q = [s];
  for (let d = 0; q.length; d++) {
    const nq = [];
    for (const [x, y] of q) {
      for (const [dx, dy] of Object.values(DIRS)) {
        const nx = x + dx, ny = y + dy, k = `${nx},${ny}`;
        if (goal.has(k)) return d + 1;
        if (seen.has(k) || !pm.walkable(nx, ny)) continue;
        seen.add(k);
        nq.push([nx, ny]);
      }
    }
    q = nq;
  }
  return null;
}

/** 時間切れの飛び先: ノードの onTimeUp → 場面(scene)の既定 → シナリオ全体の既定 */
export function timeUpTarget(scn, id) {
  const n = scn.nodes[id] || {};
  return n.onTimeUp || scn.scenes?.[n.scene]?.onTimeUp || scn.defaultTimeUp || null;
}

export function placeOf(scn, id) {
  const n = scn.nodes[id] || {};
  return n.place || scn.scenes?.[n.scene]?.name || id;
}

/** 実際に到達しうるエンディング(選択肢・next・時間切れの飛び先として参照されているもの) */
export function collectibleEndings(scn) {
  const s = new Set();
  const add = (id) => { if (scn.nodes[id]?.ending) s.add(id); };
  for (const [id, n] of Object.entries(scn.nodes)) {
    if (n.ending) continue;
    allChoices(n).forEach((c) => add(c.next));
    add(n.next);
    add(timeUpTarget(scn, id));
  }
  return [...s];
}

export function fmtTime(sec) {
  const s = Math.max(0, Math.ceil(sec));
  return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
}
