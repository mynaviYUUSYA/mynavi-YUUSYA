import * as E from './engine.js?v=20261217025202';

const qs = new URLSearchParams(location.search);
const STORE_KEY = 'yuusyaNAYAMI.records.v1';

const $ = (s) => document.querySelector(s);
const el = {
  screen: $('#screen'), view: $('#view'),
  gauge: $('#gauge'), lcdState: $('#lcdState'), hole: $('#screenHole'), dpad: $('#dpad'),
};
const esc = (s) => String(s).replace(/[&<>"']/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c]);

const DEFAULTS = {
  timeLimitSec: 180,
  effects: {
    colorChange: { enabled: true, atSec: 60 },
    edgeFlash: { enabled: true, atSec: 10 },
  },
  text: { charsPerSec: 28 },
  input: { repeatDelaySec: 0.32, repeatEverySec: 0.07 },
  endMessage: { lines: ['決めるのって、', 'むずかしいから。'] },
};
const merge = (a, b) => {
  const out = { ...a };
  for (const [k, v] of Object.entries(b || {})) {
    out[k] = v && typeof v === 'object' && !Array.isArray(v) && a[k] && typeof a[k] === 'object' ? merge(a[k], v) : v;
  }
  return out;
};

let config, scn, collectible, mapData, pm;
const tileImg = {}; // 名前 → 読み込めた Image(失敗したら色で塗る)
const rec = loadRecords();
const dbg = { frozen: false, speed: 1, startTime: null }; // 以前のデバッグ用の値(今は固定)

// ゲーム状態
const g = {
  state: 'boot', // title | play | result | message
  paused: false,
  timeLeft: 0, timeUsed: 0,
  flags: new Set(),
  nodeId: null,
  over: false, timedOut: false, newEnding: false, newBest: false,
  hesTotal: 0, hesByPlace: {},
  placesDone: new Set(),
  say: null, // 選んだ選択肢のひとこと。次のノードの文頭に出す
  ui: {},
};
const node = () => scn.nodes[g.nodeId] || {};
const ctx = () => ({ flags: g.flags, timeLeft: g.timeLeft, timeUsed: g.timeUsed });

// 押しっぱなしの方向キー(後から押したものが優先)
const held = [];
const hold = { t: 0, rep: 0 };

// ---------------------------------------------------------------- 記録
function loadRecords() {
  const d = { bestClearSec: null, endings: [], totalHesitationSec: 0, playCount: 0 };
  try {
    const r = JSON.parse(localStorage.getItem(STORE_KEY));
    if (r && typeof r === 'object') return { ...d, ...r, endings: Array.isArray(r.endings) ? r.endings : [] };
  } catch { /* 使えない環境では記録なしで動く */ }
  return d;
}
function saveRecords() {
  try { localStorage.setItem(STORE_KEY, JSON.stringify(rec)); } catch { /* noop */ }
}

// ---------------------------------------------------------------- 起動
async function boot() {
  try {
    const get = (p) => fetch(p, { cache: 'no-cache' }).then((r) => { if (!r.ok) throw new Error(p); return r.json(); });
    const [c, s, m] = await Promise.all([get('data/config.json'), get('data/scenario.json'), get('data/map.json')]);
    config = merge(DEFAULTS, c);
    scn = s;
    mapData = m;
    pm = E.parseMap(m);
  } catch (e) {
    el.view.innerHTML = '<p class="err">データを読み込めませんでした。<br>npm start でサーバーを起動して<br>開いてください。</p>';
    console.error(e);
    return;
  }
  loadTiles();
  if (!scn.nodes[scn.defaultTimeUp]) {
    scn.nodes.__timeup = { scene: 'ending', ending: { title: '時間切れ', type: 'timeup' }, text: '時間切れ。世界は滅びた。' };
    scn.defaultTimeUp = '__timeup';
  }
  collectible = E.collectibleEndings(scn);
  setupInput();
  fitScreen();
  toTitle();
  let last = performance.now();
  const loop = (now) => {
    const dt = Math.min(0.25, (now - last) / 1000);
    last = now;
    tick(dt);
    requestAnimationFrame(loop);
  };
  requestAnimationFrame(loop);
}

/** assets/tiles/<name>.png を読む。無ければ map.json の color で塗る */
function loadTiles() {
  const frames = Object.values(mapData.hero?.frames || {}).flatMap((f) => [f.stand, ...(f.walk || [])]);
  const defs = [...Object.values(mapData.tiles || {}), mapData.hero || {}, ...frames.map((name) => ({ name }))];
  for (const d of defs) {
    if (!d.name || tileImg[d.name] !== undefined) continue;
    tileImg[d.name] = null;
    const img = new Image();
    img.onload = () => { tileImg[d.name] = img; if (g.ui.phase === 'map') drawMap(); };
    img.src = `${mapData.imageDir || 'assets/tiles/'}${d.image || `${d.name}.png`}`;
  }
}

// ---------------------------------------------------------------- 画面遷移
function toTitle() {
  document.body.classList.remove('secret-on', 'ending', 'zoom-out', 'logo-on', 'tagline-split'); // タイマーを戻す・スマホの引きを戻す・一言を消す
  g.state = 'title';
  g.over = false;
  setPaused(false);
  el.view.classList.remove('ask');
  el.screen.classList.add('sky');
  el.view.innerHTML = `
    <div class="title">
      <img class="logo-img" src="assets/logo-title.png" alt="${esc(scn.title || '')}" width="258" height="180">
      <p class="press blink">START</p>
    </div>`;
  showTime(dbg.startTime ?? config.timeLimitSec);
  setLcdState('');
}

// ---------------------------------------------------------------- 画面切り替え(ドット)
/**
 * 画面切り替えの設定。ここを書きかえれば、どの切り替えも変えられる。
 *   type : 'clock'  = 12時から時計回りに埋まる / 'random' = ランダムな順に埋まる
 *          'up'     = 下の段から上へ順に(reverse のときは、下から開けていく) / 'none' = 切り替えなし
 *   jitter: up のとき、段の進み方のばらつき(0 でまっすぐ一段ずつ。0.1 で全体の1割ぶんガタつく)
 *   sec  : 埋まりきるまでの秒数     hold : 埋まってから次の画面に移るまで止める秒数
 *   cell : ドット1つの大きさ(画面のpx。map だけはマップのドット数で、20 = 1マス)
 *   steps: clock のとき、何段階でカクカク進むか
 *   color: 埋める色
 *   reverse: true にすると逆向き。いきなり真っ黒にして次の画面に切りかえ、hold だけ止めてから、ドットが消えて開けていく
 */
const TRANSITIONS = {
  start:   { type: 'clock',  sec: 0.7, hold: 0.12, cell: 14, steps: 24, color: '#000' }, // タイトル → ゲーム開始
  map:     { type: 'random', sec: 0.4, hold: 0.1,  cell: 10,            color: '#000' }, // マップ → 次の場面(マップのマス目にそろう)
  message: { type: 'none',   sec: 0.4, hold: 0.1,  cell: 20,            color: '#000' }, // 結果 → 最後のメッセージ
  logo:    { type: 'up',     sec: 0.5, hold: 0.1,  cell: 20, jitter: 0.1, color: '#000', reverse: true }, // メッセージ → マイナビのロゴ(黒が下から開けていく)
};

/** 各ドットを埋める順番の値(0〜1。小さいものから埋まる) */
function wipeOrder(type, cells, cx, cy, t = {}) {
  if (type === 'up') { // 下の段ほど先に。jitter で段のふちを少しガタつかせる
    const ys = cells.map((d) => d.y);
    const top = Math.min(...ys), bottom = Math.max(...ys);
    const j = t.jitter || 0;
    for (const d of cells) {
      const base = bottom === top ? 1 : (bottom - d.y) / (bottom - top); // 0 = いちばん下
      d.k = Math.min(1, Math.max(0, base * (1 - j) + Math.random() * j)) || 0.0001;
    }
    return;
  }
  if (type === 'clock') {
    for (const d of cells) {
      let a = Math.atan2(d.x + d.size / 2 - cx, -(d.y + d.size / 2 - cy)) / (Math.PI * 2);
      d.k = a < 0 ? a + 1 : a;
    }
  } else { // random: 順番をシャッフル
    const n = cells.length;
    const idx = [...Array(n).keys()];
    for (let i = n - 1; i > 0; i--) { const j = Math.floor(Math.random() * (i + 1)); [idx[i], idx[j]] = [idx[j], idx[i]]; }
    idx.forEach((v, i) => { cells[v].k = (i + 1) / n; });
  }
}
/** 進み具合 p(0〜1)のとき、どこまで埋めるか */
function wipeLimit(t, p) {
  return t.type === 'clock' && t.steps ? Math.ceil(p * t.steps) / t.steps : p;
}

/**
 * 画面全体をドットで埋めてから then() を呼ぶ(埋まったら覆いを外す)。
 * 実際の画素(ゲーム機の縮小率 × 画面の密度)で描くので、ドットはすべて同じ大きさの正方形になる。
 */
function screenWipe(name, then) {
  const t = TRANSITIONS[name];
  if (g.wiping) return;
  if (!t || t.type === 'none') { then(); return; }
  g.wiping = true;
  const W = el.screen.offsetWidth, H = el.screen.offsetHeight;
  const scale = (el.screen.getBoundingClientRect().width / W || 1) * (window.devicePixelRatio || 1);
  const PW = Math.round(W * scale), PH = Math.round(H * scale);
  const cv = document.createElement('canvas');
  cv.className = 'wipe';
  cv.width = PW; cv.height = PH;
  el.screen.appendChild(cv);
  const c = cv.getContext('2d');
  const size = Math.max(1, Math.round(t.cell * scale)); // 1マスの画素数(整数)
  // マス目は中央そろえ。端で切れるマスは上下・左右でほぼ同じ幅になる
  const cols = Math.ceil(PW / size), rows = Math.ceil(PH / size);
  const ox = Math.round((PW - cols * size) / 2), oy = Math.round((PH - rows * size) / 2);
  const cells = [];
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) cells.push({ x: ox + x * size, y: oy + y * size, size });
  wipeOrder(t.type, cells, PW / 2, PH / 2, t);
  c.fillStyle = t.color || '#000';
  if (t.reverse) {
    // 逆向き: まず全部埋めて次の画面へ。hold だけ止めてから、ドットを消して開けていく
    for (const d of cells) c.fillRect(d.x, d.y, size, size);
    then();
    setTimeout(() => {
      const t0 = performance.now();
      const frame = (now) => {
        const p = Math.min(1, (now - t0) / 1000 / t.sec);
        const lim = wipeLimit(t, p);
        for (const d of cells) if (d.k <= lim) c.clearRect(d.x, d.y, size, size);
        if (p < 1) { requestAnimationFrame(frame); return; }
        g.wiping = false;
        cv.remove();
      };
      requestAnimationFrame(frame);
    }, (t.hold || 0) * 1000);
    return;
  }
  const t0 = performance.now();
  const frame = (now) => {
    const p = Math.min(1, (now - t0) / 1000 / t.sec);
    const lim = wipeLimit(t, p);
    for (const d of cells) if (d.k <= lim) c.fillRect(d.x, d.y, size, size);
    if (p < 1) { requestAnimationFrame(frame); return; }
    setTimeout(() => {
      g.wiping = false;
      then();
      cv.remove();
    }, (t.hold || 0) * 1000);
  };
  requestAnimationFrame(frame);
}

function startWithWipe() {
  if (g.state !== 'title') return;
  screenWipe('start', startGame);
}

function startGame() {
  document.body.classList.remove('ending', 'zoom-out', 'logo-on', 'tagline-split');
  el.screen.classList.remove('sky');
  Object.assign(g, {
    state: 'play', paused: false,
    timeLeft: dbg.startTime ?? config.timeLimitSec, timeUsed: 0,
    flags: new Set(), over: false, timedOut: false, newEnding: false, newBest: false,
    hesTotal: 0, hesByPlace: {}, placesDone: new Set(), say: null,
  });
  rec.playCount++;
  saveRecords();
  enterNode(scn.start);
}

/**
 * コマンドを選んだあとの文(選択肢の行き先の画面)の 1 行目に出す注意書き。
 * やめるときは enabled を false に。
 */
const AI_NOTE = { enabled: true, text: '〜準備中のためAIによる代筆〜' };
let choiceResults = null;
function isChoiceResult(id) {
  if (!choiceResults) {
    choiceResults = new Set();
    for (const n of Object.values(scn.nodes)) for (const c of n.choices || []) if (c.next) choiceResults.add(c.next);
  }
  return choiceResults.has(id);
}

function enterNode(id) {
  if (!scn.nodes[id]) {
    console.error(`ノード "${id}" がありません`);
    id = scn.defaultTimeUp;
  }
  g.nodeId = id;
  document.body.classList.remove('secret-on');
  const n = node();
  E.asList(n.set).forEach((f) => g.flags.add(f));
  E.asList(n.unset).forEach((f) => g.flags.delete(f));
  if (n.ending) g.over = true;
  else if (applyTime(n.time)) return;
  setLcdState(n.timer === 'pause' && !n.ending ? '■ STOP' : '');
  if (n.map && !n.ending) { enterMap(n.map); return; }

  const say = g.say;
  g.say = null;
  const body = E.resolveText(n.text, ctx());
  let full = say ? `${say}\n\n${body}` : body;
  if (AI_NOTE.enabled && isChoiceResult(id)) full = `${AI_NOTE.text}\n\n${full}`; // コマンドを選んだあとの文には注意書きを付ける
  g.ui = { phase: 'typing', full, shown: 0, visible: [], cursor: null, hes: 0, seen: new Set() };
  const ask = !n.ending && n.choices?.length > 0;
  const art = ask ? artOf(n) : '';
  el.view.classList.toggle('ask', ask);
  el.view.innerHTML = `
    <div class="banner">${n.ending && g.timedOut ? 'TIME UP' : ''}</div>
    <div class="msg"><span class="msg-text"></span><span class="more">▼</span></div>
    ${ask ? `<div class="stage">
      <div class="art">${art ? `<img src="${esc(art)}" alt="" onerror="this.remove()">` : ''}<span class="art-ph">ILLUSTRATION</span></div>
      <div class="askwrap">
        <div class="ask-tag">どうする？▼</div>
        <div class="choicebox"><ul class="choices"></ul><span class="sc up">▲</span><span class="sc down">▼</span></div>
      </div>
    </div>` : ''}`;
  el.view.querySelector('.banner').hidden = !(n.ending && g.timedOut);
  if (ask) placeArt();
  if (n.ending) onEnding(id, n);
  renderMsg();
}

/**
 * イラストを上に詰める: 背景の色の帯の上端を、会話の枠の下にすき間(6px)をあけて合わせる。
 * 帯より上にはみ出した人物(頭・冠など)は会話の枠の後ろに回る。
 * 帯より下に人物がはみ出す絵では、選択肢の枠の上端を帯の下端に合わせ、はみ出しを枠で隠す。
 */
function placeArt() {
  const img = el.view.querySelector('.art img');
  const msg = el.view.querySelector('.msg');
  const stage = el.view.querySelector('.stage');
  if (!img || !msg || !stage) return;
  const wrap = el.view.querySelector('.askwrap');
  let band = 0, bandEnd = 1; // 画像の高さに対する、帯の上端・下端の位置(0〜1)
  const fit = () => {
    if (!img.naturalWidth) return;
    const h = img.offsetWidth * img.naturalHeight / img.naturalWidth;
    img.style.top = `${-band * h}px`; // 帯の上端 = 会話の枠の下 + 枠どうしと同じすき間
    // 選択肢の枠を「帯の下端 + 上と同じすき間」まで伸ばしておく
    const gap = parseFloat(getComputedStyle(el.view).rowGap) || 0; // 会話の枠と帯のすき間と同じ
    wrap?.style.setProperty('--boxmin', `${Math.max(0, stage.clientHeight - (bandEnd - band) * h - gap)}px`);
  };
  const onLoad = () => {
    // 左端の列で最初に不透明になる行 = 帯の上端
    const c = document.createElement('canvas');
    c.width = 4; c.height = img.naturalHeight;
    const cx = c.getContext('2d');
    cx.drawImage(img, 0, 0, 4, img.naturalHeight, 0, 0, 4, img.naturalHeight);
    const a = cx.getImageData(1, 0, 1, c.height).data;
    let y = 0;
    while (y < c.height && a[y * 4 + 3] < 200) y++;
    let y2 = c.height - 1; // 左端の列で最後に不透明な行 = 帯の下端
    while (y2 > y && a[y2 * 4 + 3] < 200) y2--;
    band = y < c.height ? y / c.height : 0;
    bandEnd = y < c.height ? (y2 + 1) / c.height : 1;
    fit();
  };
  if (img.complete) onLoad(); else img.addEventListener('load', onLoad, { once: true });
  const ro = new ResizeObserver(fit); // 文字が出て会話の枠が伸びても追従
  ro.observe(msg);
  ro.observe(stage);
}

/** 選択画面のイラスト: ノードの art → シーンの art */
function artOf(n) {
  return n.art || scn.scenes?.[n.scene]?.art || '';
}

function onEnding(id, n) {
  const type = n.ending.type || (g.timedOut ? 'timeup' : 'bad');
  updateEffects();
  g.newEnding = !rec.endings.includes(id);
  if (g.newEnding) rec.endings.push(id);
  if (type === 'clear' && (rec.bestClearSec == null || g.timeUsed < rec.bestClearSec)) {
    g.newBest = true;
    rec.bestClearSec = g.timeUsed;
  }
  rec.totalHesitationSec += g.hesTotal;
  saveRecords();
}

function toResult() {
  g.state = 'result';
  const n = node();
  const type = n.ending.type || (g.timedOut ? 'timeup' : 'bad');
  const head = { clear: 'CLEAR!', timeup: 'TIME UP', bad: 'GAME OVER' }[type] || 'GAME OVER';
  el.view.classList.remove('ask');
  el.view.innerHTML = `
    <div class="result">
      <p class="r-head ${type}">${head}</p>
      <p class="r-time"><span>TIME</span>${fmtClear(g.timeUsed)}</p>
      <p class="press blink">▶ A</p>
    </div>`;
}

// ---------------------------------------------------------------- 隠しページ
/**
 * 隠しページ: クリアまでの時間が SECRET.maxSec 秒以内のとき、リザルトの代わりに出す。A でいつも通りメッセージへ進む。
 * やめるときは SECRET.enabled を false にする。
 */
const SECRET = {
  enabled: true,
  maxSec: 15, // この秒数以内にクリアしたら出る(最短はおよそ 13〜14 秒)
  lines: ['決断が早くて', 'かっこいい♡'], // 1行 = 縦書きの1列(右から順に並ぶ)
};
function isSecretClear() {
  const n = node();
  return SECRET.enabled && !g.timedOut && n.ending?.type === 'clear' && g.timeUsed <= SECRET.maxSec;
}
function toSecret() {
  g.state = 'result'; // A を押したら、リザルトと同じくメッセージへ
  document.body.classList.add('secret-on'); // ゲーム機の後ろ(ページの背景)を虹色ギラギラに
  el.view.classList.remove('ask');
  el.view.innerHTML = `
    <div class="secret">
      <p class="secret-text">${SECRET.lines.map((l) => `<span>${esc(l)}</span>`).join('')}</p>
    </div>`;
}

// ---------------------------------------------------------------- 迷いのアニメーション
/**
 * リザルトのあと、メッセージ「決めるのって難しいから。」の前に流すアニメーション。
 * 黒い画面の中央に「どうする？▼」の枠 → 枠の左端の位置はそのままで、中の文がどんどん変わる(枠の幅は文に合わせて伸び縮み)
 * → 最後に「どうする？本当に。」で止まる → メッセージへ。
 * 設定はここだけで変えられる。
 */
const WORRY = {
  first: 'どうする？▼',
  last: 'どうする？\n本当に。', // \n で改行
  blank: 1.0,       // 「どうする？」が出る前の、ただの黒い画面の時間(秒)
  firstDelay: 1.0,  // 最初の「どうする？▼」だけの時間(秒)
  duration: 4.5,    // 文が変わり続ける時間(秒)
  startEvery: 0.22, // 最初は何秒ごとに変わるか
  endEvery: 0.05,   // 最後は何秒ごとに変わるか(だんだん速くなる)
  lastHold: 2.0,    // 最後の「どうする？本当に。」で止まる時間(秒)。終わったらメッセージへ
  zoomAt: 2,        // スマホ: 文が何回目に変わったところから引きにするか
  skippable: false, // true にすると A で飛ばせる
  words: [
    'どうしよう？', 'これで良かったのかな？', 'まあ、行けるか？', 'やるしかないか', '一回相談したいな',
    'ほんとに？', 'もう少し考えたい', 'あとで決める', '今じゃなきゃダメ？', 'みんなはどうしてる？',
    'きっと大丈夫', 'いや、待て', '後悔しそう', '決めた！！', 'やっぱりやめようかな',
    '一回寝よう', '親に聞いてみる', 'なんとかなる', '失敗したらどうしよ', 'もう一回考える',
    '本当に向いてるのかな', 'ほかの道もある', 'とりあえずやってみる', '選ばないのも選択？',
    '間違えたくない', '自分で決めたい', '正解ってある？', '比べてみよう', 'うーん…', 'どっちもいいな',
    '迷ってる時間がもったいない', '流れに任せる', '信じてみる', 'まだ早いか？', 'もう遅い？',
    '誰か決めて', 'よし、行こう', '一歩だけ進む', 'とりあえず保留で', 'あと5分考える', '直感でいくか', '理由を書き出す？',
  ],
  // 速くなった後半に、1 回ずつだけ出す文。rareFrom〜rareTo(変わり続ける時間の割合 0〜1)のどこかでランダムに出る
  rare: ['うゆ', 'うお'],
  rareFrom: 0.6,
  rareTo: 0.95,
};
function toWorry() {
  document.body.classList.remove('secret-on');
  document.body.classList.add('ending'); // ここからタイトルまで: タイマーを隠す(スマホの引きは「どうする？」が出てから)
  g.state = 'worry';
  el.view.classList.remove('ask');
  el.view.innerHTML = `
    <div class="worry">
      <span class="worry-tag">${esc(WORRY.first)}</span>
    </div>`;
  const box = el.view.querySelector('.worry');
  const tag = el.view.querySelector('.worry-tag');
  // 最初の「どうする？▼」が真ん中に来る位置に左端を固定する。長い文は右へ伸び、入りきらなければ折り返す
  const left = Math.round((box.clientWidth - tag.offsetWidth) / 2);
  const top = Math.round((box.clientHeight - tag.offsetHeight) / 2);
  Object.assign(tag.style, { left: `${left}px`, top: `${top}px`, maxWidth: `${box.clientWidth - left - 8}px`, visibility: 'hidden' });
  const t0 = performance.now();
  const end = WORRY.firstDelay + WORRY.duration;
  let next = WORRY.firstDelay, prev = -1, changes = 0;
  const rare = WORRY.rare.map((w) => ({ w, p: WORRY.rareFrom + Math.random() * (WORRY.rareTo - WORRY.rareFrom), done: false }));
  const step = (now) => {
    if (g.state !== 'worry') return; // 途中で別の画面に移ったら止める
    const t = (now - t0) / 1000 - WORRY.blank; // 黒い画面のあいだはマイナス
    if (t < 0) { requestAnimationFrame(step); return; }
    if (tag.style.visibility) {
      tag.style.visibility = ''; // 黒い画面が終わったら、そのまま「どうする？▼」を出す
    }
    if (t >= end + WORRY.lastHold) { toMessage(); return; }
    if (t >= end) { tag.textContent = WORRY.last; requestAnimationFrame(step); return; }
    if (t >= next) {
      const p = (next - WORRY.firstDelay) / WORRY.duration; // 0〜1
      next += WORRY.startEvery * Math.pow(WORRY.endEvery / WORRY.startEvery, p);
      const r = rare.find((x) => !x.done && x.p <= p); // 出す時が来たまれな文
      if (r) { r.done = true; tag.textContent = r.w; prev = -1; }
      else {
        let k; // 同じ文が続かないように
        do { k = Math.floor(Math.random() * WORRY.words.length); } while (k === prev && WORRY.words.length > 1);
        prev = k;
        tag.textContent = WORRY.words[k];
      }
      if (++changes === WORRY.zoomAt) document.body.classList.add('zoom-out'); // スマホ: ここから少しずつ引きにする
    }
    requestAnimationFrame(step);
  };
  requestAnimationFrame(step);
}

/** 最後に必ず出す、プレイヤーへのメッセージ */
/** 「決めるのって、むずかしいから。」を出しておく時間(秒)。過ぎたら自動でロゴへ */
const MESSAGE_AUTO = 2;

function toMessage() {
  document.body.classList.remove('secret-on');
  g.state = 'message';
  g.messageAt = performance.now();
  const m = config.endMessage || {};
  el.view.classList.remove('ask');
  el.view.innerHTML = `
    <div class="final">
      <p class="final-msg">${E.asList(m.lines).map(esc).join('<br>')}</p>
    </div>`;
  // MESSAGE_AUTO 秒後に自動でロゴへ(A を押して先に進んだ場合は何もしない)
  const at = g.messageAt;
  setTimeout(() => {
    if (g.state === 'message' && g.messageAt === at && !g.wiping) screenWipe('logo', toLogo);
  }, MESSAGE_AUTO * 1000);
}

/** メッセージのあとに出すロゴ(マイナビ)。A でタイトルへ */
function toLogo() {
  g.state = 'logo';
  // タイマーの位置に「あなたの決断を、ナビゲーションする」。ロゴへの切り替えが始まると同時にフェードイン
  // (遅らせたいときは秒数を入れる。例: '0.3s')
  document.body.style.setProperty('--tagline-delay', '0s');
  document.body.classList.add('logo-on');
  placeTagline();
  g.messageAt = performance.now();
  el.screen.classList.add('sky');
  el.view.innerHTML = `
    <div class="final">
      <img class="logo-img" src="assets/logo-mynavi.png" alt="マイナビ" width="204" height="84">
    </div>`;
}

// ---------------------------------------------------------------- 時間
const timerRunning = () => g.state === 'play' && !g.paused && !g.over && !dbg.frozen && node().timer !== 'pause';

function tick(dt) {
  if (g.state !== 'play' || g.paused) return;
  const ui = g.ui;
  if (ui.phase === 'typing') {
    ui.shown += dt * config.text.charsPerSec;
    if (ui.shown >= ui.full.length) finishTyping();
    else renderMsg();
  }
  if (timerRunning()) {
    const gdt = dt * dbg.speed;
    g.timeLeft -= gdt;
    g.timeUsed += gdt;
    if (ui.phase === 'choices') {
      ui.hes += gdt;
      g.hesTotal += gdt;
      const place = E.placeOf(scn, g.nodeId);
      g.hesByPlace[place] = (g.hesByPlace[place] || 0) + gdt;
    }
    if (g.timeLeft <= 0) {
      g.timeLeft = 0;
      timeUp();
      return;
    }
  }
  if (ui.phase === 'choices') { refreshVisible(); repeatCursor(dt); }
  if (ui.phase === 'map') tickMap(dt);
  showTime(g.timeLeft);
  updateEffects();
}

/** 時間の増減。0 以下になったらタイムアップへ移り true を返す */
function applyTime(delta) {
  const d = E.toNum(delta);
  if (!d) return false;
  g.timeLeft += d;
  g.timeUsed = Math.max(0, g.timeUsed - d); // 「10秒がすぎた」もかかった時間に入れる
  const pop = document.createElement('div');
  pop.className = `tpop ${d > 0 ? 'plus' : 'minus'}`;
  pop.textContent = `${d > 0 ? '+' : ''}${d}秒`;
  el.screen.appendChild(pop);
  setTimeout(() => pop.remove(), 1400);
  if (g.timeLeft <= 0) {
    g.timeLeft = 0;
    timeUp();
    return true;
  }
  showTime(g.timeLeft);
  return false;
}

function timeUp() {
  if (g.over) return;
  g.timedOut = true;
  g.say = null;
  showTime(0);
  enterNode(E.timeUpTarget(scn, g.nodeId));
}

/** 上のタイマー: 残り時間をゲージで出す(赤 = 残り、黒 = 減った分) */
function showTime(sec) {
  const max = Math.max(config.timeLimitSec, dbg.startTime || 0) || 1;
  const left = Math.min(1, Math.max(0, sec / max));
  el.gauge.style.setProperty('--left', left.toFixed(4));
  const pct = String(Math.round(left * 100));
  if (el.gauge.getAttribute('aria-valuenow') !== pct) el.gauge.setAttribute('aria-valuenow', pct);
}
function setLcdState(s, blink = false) {
  el.lcdState.textContent = s;
  el.lcdState.classList.toggle('blink', blink);
}

// 演出フック: config.effects.<名前> = { enabled, atSec } で ON/OFF としきい値を切り替える
const effectHooks = {
  colorChange: { on: () => document.body.classList.add('fx-warn'), off: () => document.body.classList.remove('fx-warn') },
  edgeFlash: {
    on: () => document.body.classList.add('fx-flash'),
    off: () => document.body.classList.remove('fx-flash'),
  },
};
const fxActive = {};
function updateEffects() {
  for (const [name, hook] of Object.entries(effectHooks)) {
    const c = config.effects[name];
    const want = Boolean(g.state === 'play' && !g.over && c?.enabled && g.timeLeft <= c.atSec);
    if (want !== Boolean(fxActive[name])) {
      fxActive[name] = want;
      want ? hook.on() : hook.off();
    }
  }
}

// ---------------------------------------------------------------- テキストと選択肢
function renderMsg() {
  const ui = g.ui;
  const box = el.view.querySelector('.msg');
  if (!box) return;
  box.querySelector('.msg-text').textContent = ui.full.slice(0, Math.floor(ui.shown));
  box.classList.toggle('wait', ui.phase === 'next' || ui.phase === 'ending');
  box.scrollTop = box.scrollHeight;
}

function finishTyping() {
  const ui = g.ui;
  const n = node();
  ui.shown = ui.full.length;
  if (n.ending) ui.phase = 'ending';
  else if (n.choices?.length) {
    ui.phase = 'choices';
    const cb = el.view.querySelector('.choicebox');
    cb.hidden = false;
    el.view.querySelector('.askwrap')?.classList.add('on'); // 「どうする？」を出す
    refreshVisible(true);
  } else ui.phase = 'next';
  renderMsg();
}

/** 迷い時間に応じて見える選択肢を増やす(条件 if を満たすものだけ) */
function refreshVisible(force) {
  const ui = g.ui;
  const n = node();
  const c = ctx();
  // 最初の grow.show 個(はい・いいえ など)のうち最後の 1 つ(いいえ)を一番下に置き、増える選択肢はその上に足していく
  // 例: はい / いいえ → はい / 増えた… / いいえ
  const list = n.choices || [];
  const show = Math.min(list.length, n.grow ? (n.grow.show ?? 2) : list.length);
  const order = show > 0 && n.grow ? [...list.slice(0, show - 1), ...list.slice(show), list[show - 1]] : list;
  const vis = order.filter((ch) => E.growAt(n, list.indexOf(ch)) <= ui.hes && E.checkCond(ch.if, c));
  // 全部出そろうまでは選べない(カーソルも出さない)
  const ready = ui.hes >= E.growDone(n);
  const same = vis.length === ui.visible.length && vis.every((v, i) => v === ui.visible[i]);
  if (!force && same && ready === ui.ready) return;
  const becameReady = ready && !ui.ready;
  ui.visible = vis;
  ui.ready = ready;
  if (!ready) ui.cursor = null;
  else if (!vis.includes(ui.cursor)) ui.cursor = vis.at(-1) || null; // 出そろったらカーソルは一番下から
  renderChoices();
  const ul = el.view.querySelector('.choices');
  if (ul && !ready) { ul.scrollTop = ul.scrollHeight; updateScrollMarks(); } // 増えていく様子を見せる
  if (ul && becameReady) { ul.scrollTop = ul.scrollHeight; updateScrollMarks(); } // 一番下(カーソルの位置)を見せる
  el.view.querySelector('.choicebox')?.classList.toggle('growing', !ready);
}

function renderChoices() {
  const ui = g.ui;
  const ul = el.view.querySelector('.choices');
  if (!ul) return;
  const c = ctx();
  const first = !ui.seen.size;
  ul.innerHTML = ui.visible.map((ch, i) => {
    const fresh = !first && !ui.seen.has(ch);
    return `<li data-i="${i}" class="${ch === ui.cursor ? 'cur' : ''} ${fresh ? 'fresh' : ''}">${esc(E.interpolate(ch.label, c))}</li>`;
  }).join('');
  ui.visible.forEach((ch) => ui.seen.add(ch));
  keepCursorInView();
}

/** カーソルが枠の外に出たらスクロールして見せる。上下に続きがあれば ▲▼ を出す */
function keepCursorInView() {
  const ul = el.view.querySelector('.choices');
  const box = el.view.querySelector('.choicebox');
  if (!ul || !box) return;
  const ui = g.ui;
  const li = ul.querySelector('li.cur');
  if (li) {
    // 端の項目では枠の余白ごとスクロールしきる
    // 一番上/下の行では枠の余白ごとスクロールしきる
    const items = [...ul.children];
    const top = li.offsetTop <= items[0].offsetTop ? 0 : li.offsetTop;
    const bottom = li.offsetTop >= items.at(-1).offsetTop ? ul.scrollHeight : li.offsetTop + li.offsetHeight;
    if (top < ul.scrollTop) ul.scrollTop = top;
    else if (bottom > ul.scrollTop + ul.clientHeight) ul.scrollTop = bottom - ul.clientHeight;
  }
  updateScrollMarks();
}
function updateScrollMarks() {
  const ul = el.view.querySelector('.choices');
  const box = el.view.querySelector('.choicebox');
  if (!ul || !box) return;
  box.classList.toggle('more-up', ul.scrollTop > 1);
  box.classList.toggle('more-down', ul.scrollTop + ul.clientHeight < ul.scrollHeight - 1);
}

// 選択肢は1列。上下で前後へ
/** 方向キーでカーソルが動く数。← → は少し飛ばして動く(JUMP 個ずつ) */
const CURSOR_JUMP = 3;
const CURSOR_STEP = { UP: -1, DOWN: 1, LEFT: -CURSOR_JUMP, RIGHT: CURSOR_JUMP };

/**
 * カーソルを d 個動かす。端を越えるときは端で止まり、すでに端にいるときは反対側の端へ回り込む
 * (押しっぱなしの連続移動では回り込まない: wrap = false)
 */
function moveCursor(d, wrap = true) {
  const ui = g.ui;
  if (!ui.ready || !ui.visible.length) return;
  const last = ui.visible.length - 1;
  const i = Math.max(0, ui.visible.indexOf(ui.cursor));
  let j = Math.min(last, Math.max(0, i + d));
  if (wrap && j === i) j = d > 0 ? 0 : last; // 一番下で下 → 一番上 / 一番上で上 → 一番下
  if (j === i) return;
  ui.cursor = ui.visible[j];
  renderChoices();
}

/** ↑↓ を押しっぱなしにするとカーソルが連続で動く */
function repeatCursor(dt) {
  const dir = held.at(-1);
  if (!CURSOR_STEP[dir]) return;
  hold.t += dt;
  if (hold.t < config.input.repeatDelaySec) return;
  hold.rep += dt;
  while (hold.rep >= config.input.repeatEverySec) {
    hold.rep -= config.input.repeatEverySec;
    moveCursor(CURSOR_STEP[dir], false);
  }
}

function select(ch) {
  if (g.ui.phase !== 'choices' || !g.ui.ready || !ch) return;
  g.ui.phase = 'done';
  E.asList(ch.set).forEach((f) => g.flags.add(f));
  E.asList(ch.unset).forEach((f) => g.flags.delete(f));
  g.say = ch.say ? E.interpolate(ch.say, ctx()) : null;
  if (applyTime(ch.time)) return;
  enterNode(ch.next);
}

// ---------------------------------------------------------------- マップ
function enterMap(m) {
  if (m.from) g.placesDone.add(m.from);
  const [x, y] = E.spawnNear(pm, m.from) || [0, 0];
  const ts = mapData.tileSize || 16;
  const goal = mapData.places?.[m.to]?.name || m.to;
  g.ui = { phase: 'map', target: m.to, next: m.next, x, y, fx: x, fy: y, tx: x, ty: y, t: 1, face: 'DOWN', toastT: 0, blink: 0 };
  el.view.classList.remove('ask');
  el.view.innerHTML = `
    <div class="field">
      <canvas width="${pm.w * ts}" height="${pm.h * ts}"></canvas>
      <p class="map-goal">▶ ${esc(goal)}へ むかえ</p>
      <p class="map-toast" hidden></p>
    </div>`;
  drawMap();
}

function tryStep(dir, fromHold = false) {
  const ui = g.ui;
  if (ui.phase !== 'map' || ui.wipe) return;
  if (ui.t < 1) { // 歩いている途中に押された分は、着いてから順に進む(2歩まで覚える)
    if (!fromHold && (ui.queue ||= []).length < 2) ui.queue.push(dir);
    return;
  }
  const [dx, dy] = E.DIRS[dir];
  const nx = ui.x + dx, ny = ui.y + dy;
  ui.face = dir;
  const tile = pm.tileAt(nx, ny);
  if (!tile) return; // 画面の外へは出られない
  if (tile.place) {
    if (tile.place === ui.target) { startMove(nx, ny); ui.arrive = true; return; }
    const name = mapData.places?.[tile.place]?.name || tile.place;
    toast(g.placesDone.has(tile.place) ? `${name}には、もう用はない。` : `まだ${name}へ行くときではない…`);
    return;
  }
  if (!pm.walkable(nx, ny)) return;
  startMove(nx, ny);
}
function startMove(nx, ny) {
  const ui = g.ui;
  Object.assign(ui, { fx: ui.x, fy: ui.y, tx: nx, ty: ny, t: 0, steps: (ui.steps || 0) + 1 });
}

function tickMap(dt) {
  const ui = g.ui;
  if (ui.wipe) {
    const t = TRANSITIONS.map;
    ui.wipe.t += dt;
    drawMap();
    if (ui.wipe.t >= (t.sec || 0) + (t.hold || 0)) { ui.phase = 'done'; enterNode(ui.next); }
    return;
  }
  const step = mapData.secPerStep || 0.16;
  if (ui.t < 1) {
    ui.t = Math.min(1, ui.t + dt / step);
    if (ui.t >= 1) {
      ui.x = ui.tx; ui.y = ui.ty;
      if (ui.arrive && !ui.wipe) { // 着いたら、ドットで埋まる切り替えへ
        g.placesDone.add(ui.target);
        if (TRANSITIONS.map?.type === 'none') { ui.phase = 'done'; enterNode(ui.next); return; }
        startMapWipe();
      }
    }
  }
  if (ui.t >= 1) {
    const q = ui.queue?.shift();
    if (q) tryStep(q);
    else if (held.at(-1)) tryStep(held.at(-1), true);
  }
  if (ui.toastT > 0) {
    ui.toastT -= dt;
    if (ui.toastT <= 0) el.view.querySelector('.map-toast')?.setAttribute('hidden', '');
  }
  ui.blink += dt;
  drawMap();
}

/** マップ → 次の画面の切り替え(設定は TRANSITIONS.map)。マップの絵に重ねて描くので、マス目が地形とそろう */
function startMapWipe() {
  const t = TRANSITIONS.map;
  const ts = mapData.tileSize || 16;
  const size = t.cell;
  const cols = Math.ceil(pm.w * ts / size), rows = Math.ceil(pm.h * ts / size);
  const cells = [];
  for (let y = 0; y < rows; y++) for (let x = 0; x < cols; x++) cells.push({ x: x * size, y: y * size, size });
  wipeOrder(t.type, cells, pm.w * ts / 2, pm.h * ts / 2, t);
  g.ui.wipe = { t: 0, cells };
  el.view.querySelector('.map-goal')?.setAttribute('hidden', '');
  el.view.querySelector('.map-toast')?.setAttribute('hidden', '');
}

function toast(text) {
  const p = el.view.querySelector('.map-toast');
  if (!p) return;
  p.textContent = text;
  p.hidden = false;
  g.ui.toastT = 1.6;
}

const MAP_ZOOM = 2; // マップの拡大率(20px のマス → 画面で 40px)

function drawMap() {
  const cv = el.view.querySelector('.field canvas');
  if (!cv) return;
  const ui = g.ui;
  const c = cv.getContext('2d');
  const ts = mapData.tileSize || 16;
  // ドットをくっきり描く: 画面では 1ドット = MAP_ZOOM px に見せる。
  // キャンバスの中身は実際の画素数(ゲーム機の縮小率 × 画面の密度)に近い「整数倍」で描き、
  // ドットの大きさがそろうようにする(最後のわずかな縮小だけ、なめらかに行う)
  const scale = el.screen.getBoundingClientRect().width / el.screen.offsetWidth || 1;
  const n = Math.max(1, Math.round(MAP_ZOOM * scale * (window.devicePixelRatio || 1)));
  const W = pm.w * ts, H = pm.h * ts;
  if (cv.width !== W * n || cv.height !== H * n) {
    cv.width = W * n; cv.height = H * n;
    cv.style.width = `${W * MAP_ZOOM}px`; cv.style.height = `${H * MAP_ZOOM}px`;
  }
  c.setTransform(n, 0, 0, n, 0, 0);
  c.imageSmoothingEnabled = false;
  const paint = (def, x, y) => {
    const img = tileImg[def?.name];
    if (img) c.drawImage(img, x, y, ts, ts);
    else { c.fillStyle = def?.color || '#000'; c.fillRect(x, y, ts, ts); }
  };
  for (let y = 0; y < pm.h; y++) for (let x = 0; x < pm.w; x++) paint(pm.tileAt(x, y), x * ts, y * ts);
  // 目的地に点滅マーカー
  if (Math.floor(ui.blink * 2.5) % 2 === 0) {
    c.fillStyle = '#ffffff';
    for (const [x, y] of pm.places[ui.target] || []) {
      const u = Math.round(ts / 20); // マスの大きさに合わせてマーカーも大きく
      const cx = x * ts + ts / 2, top = y * ts - 6 * u;
      c.beginPath(); c.moveTo(cx - 4 * u, top); c.lineTo(cx + 4 * u, top); c.lineTo(cx, top + 5 * u); c.fill();
    }
  }
  const k = ui.t;
  const hx = (ui.fx + (ui.tx - ui.fx) * k) * ts;
  const hy = (ui.fy + (ui.ty - ui.fy) * k) * ts;
  const hero = mapData.hero || {};
  // 向きと歩き/静止で絵を切りかえる(歩くときは1歩ごとに walk の2枚を交互に)
  const fr = hero.frames?.[ui.face];
  const frameName = fr ? (ui.t < 1 ? fr.walk?.[(ui.steps || 0) % fr.walk.length] : fr.stand) : null;
  const img = (frameName && tileImg[frameName]) || tileImg[hero.name];
  if (img) c.drawImage(img, Math.round(hx), Math.round(hy), ts, ts);
  else { c.fillStyle = hero.color || '#ff0'; c.fillRect(Math.round(hx) + 3, Math.round(hy) + 2, ts - 6, ts - 3); }
  // 切り替え中: マップと同じマス目で、決まった数だけ黒く塗る(マップと一緒に拡大されるので、ずれず同じ大きさ)
  const w = ui.wipe;
  if (w) {
    const t = TRANSITIONS.map;
    const lim = wipeLimit(t, Math.min(1, w.t / t.sec));
    c.fillStyle = t.color || '#000';
    for (const d of w.cells) if (d.k <= lim) c.fillRect(d.x, d.y, d.size, d.size);
  }
}

// ---------------------------------------------------------------- 入力
function setPaused(v) {
  if (v && g.state !== 'play') return;
  if (g.paused === v) return;
  g.paused = v;
  held.length = 0;
  el.screen.classList.toggle('paused', v);
  if (v) setLcdState('PAUSE', true);
  else setLcdState(node().timer === 'pause' && g.state === 'play' && !g.over ? '■ STOP' : '');
}

const isDir = (b) => b in E.DIRS;

function press(btn) {
  if (g.wiping) return; // 画面切り替え中は操作しない
  if (btn === 'START') {
    if (g.state === 'play') setPaused(!g.paused);
    else if (g.state === 'title') startWithWipe();
    return;
  }
  // ポーズ中は、どのボタンでも再開する(押したボタンの操作はしない。押しっぱなしの方向キーも止める)
  if (g.paused) { held.length = 0; setPaused(false); return; }
  if (g.state === 'title') { if (btn === 'A') startWithWipe(); return; }
  if (g.state === 'result') { if (btn === 'A') screenWipe('message', toWorry); return; }
  if (g.state === 'worry') { if (btn === 'A' && WORRY.skippable) toMessage(); return; }
  if (g.state === 'message') { if (btn === 'A' && performance.now() - g.messageAt > 800) screenWipe('logo', toLogo); return; }
  if (g.state === 'logo') { if (btn === 'A' && performance.now() - g.messageAt > 800) toTitle(); return; }
  if (g.state !== 'play') return;
  const ui = g.ui;
  if (ui.phase === 'map') { if (isDir(btn)) tryStep(btn); return; }
  if (ui.phase === 'typing') { if (btn === 'A' || btn === 'B') finishTyping(); return; }
  if (ui.phase === 'choices') {
    if (CURSOR_STEP[btn]) moveCursor(CURSOR_STEP[btn]);
    else if (btn === 'A') select(ui.cursor);
    return;
  }
  if (btn !== 'A' && btn !== 'B') return;
  if (ui.phase === 'next') { ui.phase = 'done'; enterNode(node().next); }
  else if (ui.phase === 'ending') (isSecretClear() ? toSecret() : toResult());
}

function holdDir(btn, on) {
  const i = held.indexOf(btn);
  if (i >= 0) held.splice(i, 1);
  if (on) { held.push(btn); hold.t = 0; hold.rep = 0; }
}

/** ゲーム画面(336×340 固定)を、ゲーム機画像の穴の大きさに合わせて拡大縮小する */
function fitScreen() {
  const fit = () => el.screen.style.setProperty('--k', el.hole.clientWidth / el.screen.offsetWidth);
  new ResizeObserver(fit).observe(el.hole);
  fit();
  placeTimer();
  new ResizeObserver(placeTimer).observe(document.querySelector('.console'));
  addEventListener('resize', placeTimer);
  addEventListener('resize', () => { if (document.body.classList.contains('logo-on')) placeTagline(); });
}

/**
 * PC: 上のタイマーを「ページの上端」と「ゲーム機本体の上のふち」のちょうど真ん中に置く。
 * (スマホは CSS の並びのまま)
 */
/**
 * スマホ: 「あなたの決断を、ナビゲーションする」を、ページの上端とゲーム機本体の上のふちの真ん中より
 * TAGLINE_DOWN px だけ下に置く(ゲーム機は引きになっているので、そのときの位置で測る)。PC はタイマーの位置のまま
 */
const TAGLINE_DOWN = 4;
function placeTagline() {
  const tg = document.querySelector('.tagline');
  if (!tg) return;
  tg.style.top = '';
  if (!matchMedia('(max-width: 520px)').matches) {
    // PC: ゲーム機の左右に分けて出す。ページの幅が足りず左右の文字が切れるときは、上(タイマーの位置)に 1 行で出す
    document.body.classList.add('tagline-split');
    const out = [...document.querySelectorAll('.tagline-side')].some((im) => {
      const r = im.getBoundingClientRect();
      return r.left < 8 || r.right > document.documentElement.clientWidth - 8;
    });
    document.body.classList.toggle('tagline-split', !out);
    return;
  }
  const c = document.querySelector('.console').getBoundingClientRect();
  const bodyTop = c.top + c.height * CONSOLE_BODY_TOP / 742; // 本体の上のふち(画面上の位置)
  const tr = document.querySelector('.timer').getBoundingClientRect();
  tg.style.top = `${bodyTop / 2 + TAGLINE_DOWN - tr.top}px`;
}

const CONSOLE_BODY_TOP = 25; // ゲーム機本体の上のふち(画像の 520 単位。.console の上端から)
function placeTimer() {
  const t = document.querySelector('.timer');
  const con = document.querySelector('.console');
  if (!t || !con) return;
  t.style.transform = '';
  if (matchMedia('(max-width: 520px)').matches) return;
  const r = t.getBoundingClientRect();
  const c = con.getBoundingClientRect();
  const y = window.scrollY; // ページの上端からの位置で計算する
  const bodyTop = c.top + y + c.width * CONSOLE_BODY_TOP / 520;
  const want = (bodyTop - r.height) / 2; // 上の余白 = 下の余白
  t.style.transform = `translateY(${(want - (r.top + y)).toFixed(1)}px)`;
}

/** 十字キー: 押した位置(中心からの向き)で方向を決める。指をすべらせると方向が変わる */
function setupDpad() {
  const pad = el.dpad;
  let cur = null;
  const dirAt = (e) => {
    const r = pad.getBoundingClientRect();
    const dx = e.clientX - (r.left + r.width / 2), dy = e.clientY - (r.top + r.height / 2);
    if (Math.hypot(dx, dy) < r.width * 0.08) return cur; // 真ん中付近は直前の向きのまま
    return Math.abs(dx) > Math.abs(dy) ? (dx > 0 ? 'RIGHT' : 'LEFT') : (dy > 0 ? 'DOWN' : 'UP');
  };
  const set = (dir) => {
    if (dir === cur) return;
    if (cur) holdDir(cur, false);
    cur = dir;
    if (dir) { pad.dataset.dir = dir; holdDir(dir, true); press(dir); } else delete pad.dataset.dir;
  };
  pad.addEventListener('pointerdown', (e) => { e.preventDefault(); pad.setPointerCapture(e.pointerId); set(dirAt(e)); });
  pad.addEventListener('pointermove', (e) => { if (cur) set(dirAt(e)); });
  const end = () => set(null);
  pad.addEventListener('pointerup', end);
  pad.addEventListener('pointercancel', end);
  pad.addEventListener('lostpointercapture', end);
}

/**
 * スマホで、連打や2本指が当たったときに画面が拡大されないようにする。
 * (iPhone の Safari は viewport の user-scalable=no を無視するので、ここで止める)
 */
function preventZoom() {
  const stop = (e) => e.preventDefault();
  // 2本指でつまむ拡大
  document.addEventListener('gesturestart', stop, { passive: false });
  document.addEventListener('gesturechange', stop, { passive: false });
  document.addEventListener('touchmove', (e) => { if (e.touches.length > 1) e.preventDefault(); }, { passive: false });
  // すばやい2回タップでの拡大は、CSS の touch-action: manipulation で止めている(タップ自体は消さない)
  document.addEventListener('dblclick', stop, { passive: false });
}

function setupInput() {
  setupDpad();
  preventZoom();
  const keymap = {
    ArrowUp: 'UP', w: 'UP', ArrowDown: 'DOWN', s: 'DOWN', ArrowLeft: 'LEFT', a: 'LEFT', ArrowRight: 'RIGHT', d: 'RIGHT',
    z: 'A', ' ': 'A', j: 'A', x: 'B', k: 'B',
    Enter: 'START', Escape: 'START', p: 'START',
  };
  const keyOf = (e) => keymap[e.key] || keymap[e.key.toLowerCase?.()];
  window.addEventListener('keydown', (e) => {
    const btn = keyOf(e);
    if (!btn) return;
    e.preventDefault();
    if (e.repeat) return; // 押しっぱなしは held で処理する
    if (isDir(btn)) holdDir(btn, true);
    press(btn);
  });
  window.addEventListener('keyup', (e) => {
    const btn = keyOf(e);
    if (btn && isDir(btn)) holdDir(btn, false);
  });
  window.addEventListener('blur', () => { held.length = 0; });
  document.querySelectorAll('[data-btn]').forEach((b) => {
    const btn = b.dataset.btn;
    b.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      b.classList.add('pressed');
      if (isDir(btn)) holdDir(btn, true);
      press(btn);
    });
    const up = () => { b.classList.remove('pressed'); if (isDir(btn)) holdDir(btn, false); };
    b.addEventListener('pointerup', up);
    b.addEventListener('pointerleave', up);
    b.addEventListener('pointercancel', up);
  });
  // 画面の選択肢を直接タップ/クリックでも選べる
  el.view.addEventListener('click', (e) => {
    const li = e.target.closest('.choices li');
    if (li && g.state === 'play' && !g.paused) { select(g.ui.visible[Number(li.dataset.i)]); return; }
    if (e.target.closest('.choicebox, .field')) return;
    if (!g.paused) press('A');
  });
  el.view.addEventListener('scroll', (e) => { if (e.target.classList?.contains('choices')) updateScrollMarks(); }, true);
  // タブが隠れたら自動ポーズ
  document.addEventListener('visibilitychange', () => { if (document.hidden) setPaused(true); });
}

// ---------------------------------------------------------------- 表示ヘルパ
function fmtClear(sec) {
  const s = Math.max(0, sec);
  return `${Math.floor(s / 60)}:${(s % 60).toFixed(1).padStart(4, '0')}`;
}
function fmtDur(sec) {
  const s = Math.round(sec);
  return s < 60 ? `${s}秒` : `${Math.floor(s / 60)}分${s % 60}秒`;
}

boot();
