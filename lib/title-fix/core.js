'use strict';
// 🔤 搜索纠错核心(纯计算,不碰数据库 / 网络):拿片名库(片名 + 几个站有)找「用户其实想搜的那部」。
//
// 为什么要它:资源站的搜索是 LIKE '%词%',差一个字就什么都搜不到。2026-12 线上搜不到的 334 个词里,能救的主要是:
//   同音字(后会友期 / 海贼玩 / 东城猎凶)、繁体(綜藝玩很大)、数字写法(妖神记第1季 / 斗罗大陆Ⅱ / 辛普森37)、
//   多打或少打字(完美骗子 / 我家那闺女吧 / 汪汪队 恐龙岛)、片名后面带的杂词(再婚皇后韩剧 / 女犯罪史[影视解说|剧情解说|电影解说] / 我们这一家国语)、
//   打的拼音(xihongshi / fenqichanlin / bowugua / 我的有罪zhi)。
//   别的译名(药师少女的独语 → 药屋少女的呢喃)这里不猜,交给「让 AI 找找」。
//
// createFixer(rows, data?) → { suggest(kw) → null | { to, title, how, cost }, size }
//   rows: [{ name, n }]   n = 几个站有这个片名(越多越像大家要找的那部)
//   suggest 只在「这个词在片名库里一部都对不上」时才给;to = 片名库里原样的写法(拿去资源站搜),title = 那部片的全名
//   how: 'same'(繁简 / 数字 / 标点写法不同)、'noise'(去掉后面的杂词)、'fuzzy'(同音字 / 多字少字)、'sound'(整个词读音一样 / 近音)、'pinyin'(打的拼音)
//
// 规则要点(改之前先跑 scripts/title-fix-test.mjs):
//   · 比较前两边都做一样的归一:全角半角 / 大小写 / 繁转简 / 罗马数字 / 「第三季」→「第3季」/「三十七」→「37」,去掉空白标点和零宽字符
//   · 逐字比:同一个字 0,数字写法 0.05,同音 0.3,近音(zh/z、an/ang、n/l…)0.6,别的字 1(两头的字不许);数字对不上不许(第一季 ≠ 第三季);
//     漏打片名里的字 0.65 起(连着漏 0.15 一个),挨着数字的第 / 季 / 部 0.1;查询里多打的字只认语气字 / 重复的字 / 挨着数字的第季部;
//     用户自己打了空格 / 标点的地方,片名中间可以跳过任意多字(汪汪队 恐龙岛 → 汪汪队立大功大电影3：勇闯恐龙岛)
//   · 收不收:总分 ≤ 0.15×字数+0.2,至少一半的字一模一样;整字换掉 8 个字起才许一个(至高利益 ≠ 最高利益);
//     短词只许错一处;3 个字的只认片名开头;从片名中间开始对的第一个字得一模一样
//   · 另一条路「整词同音」(soundAlike):每个字都同音 / 近音、字数一样,同音字再多也收(花椒西施 → 花轿喜事);
//     5 个字以内要对上整个片名或标点隔开的一整段(我的世界 ≠ 我的师姐是大佬)。两条路取差得少的
//   · 同样像的几段取站多的、在片名开头的;返回片名里对上的那一段(天才眼睛 → 天才眼镜,资源站搜它能出天才眼镜狗)

const RAW = require('./data');

// ---------- 读音表 / 繁简表 ----------
let _py = null;
function pyData() {
    if (_py) return _py;
    const readings = new Map();   // 字 → [读音]
    for (const part of RAW.PY.split(';')) {
        const i = part.indexOf(':');
        const syl = part.slice(0, i);
        for (const c of part.slice(i + 1)) {
            const a = readings.get(c);
            if (a) a.push(syl); else readings.set(c, [syl]);
        }
    }
    const t2s = new Map();
    const t = Array.from(RAW.T2S);
    for (let i = 0; i + 1 < t.length; i += 2) t2s.set(t[i], t[i + 1]);
    _py = { readings, t2s };
    return _py;
}

let _syls = null;
const SYLS = () => _syls || (_syls = RAW.PY.split(';').map((p) => p.slice(0, p.indexOf(':'))));
// 近音(和输入法的模糊音一样):zh/ch/sh → z/c/s,n / r → l,f → h,ang/eng/ing/ong → an/en/in/on
const fuzzySyl = (s) => s.replace(/^([zcs])h/, '$1').replace(/^[nr](?=[aeiouv])/, 'l').replace(/^f/, 'h').replace(/ng$/, 'n');

// ---------- 归一 ----------
const ROMAN = { 'Ⅰ': '1', 'Ⅱ': '2', 'Ⅲ': '3', 'Ⅳ': '4', 'Ⅴ': '5', 'Ⅵ': '6', 'Ⅶ': '7', 'Ⅷ': '8', 'Ⅸ': '9', 'Ⅹ': '10', 'Ⅺ': '11', 'Ⅻ': '12' };
const CN_DIGIT = { '零': 0, '〇': 0, '一': 1, '二': 2, '三': 3, '四': 4, '五': 5, '六': 6, '七': 7, '八': 8, '九': 9 };
const NUM_EQ = { '零': '0', '〇': '0', '一': '1', '二': '2', '三': '3', '四': '4', '五': '5', '六': '6', '七': '7', '八': '8', '九': '9', '两': '2' };
// 「三十七」「十二」「一百零五」→ 数字;认不出就原样
function cnNumber(s) {
    let total = 0, cur = 0, seen = false;
    for (const c of s) {
        if (c in CN_DIGIT) { cur = CN_DIGIT[c]; seen = true; }
        else if (c === '十') { total += (cur || 1) * 10; cur = 0; seen = true; }
        else if (c === '百') { total += (cur || 1) * 100; cur = 0; seen = true; }
        else return null;
    }
    return seen ? String(total + cur) : null;
}
const KEEP = /[\p{L}\p{N}]/u;
// 返回 { s: 归一后的字串, at: [每个字在原文里的起点], end: [终点], gap: Set(这个位置前面原文有空白 / 标点) }
// 夹在汉字中间的 ASCII 罗马数字(斗罗大陆II绝世唐门)
const ASCII_ROMAN = { I: '1', II: '2', III: '3', IV: '4', V: '5', VI: '6', VII: '7', VIII: '8', IX: '9', X: '10' };
function prep(raw) {
    const py = pyData();
    const src = String(raw == null ? '' : raw).replace(/(?<=\p{Script=Han})(VIII|VII|VI|IV|IX|III|II|I|V|X)(?=\p{Script=Han}|[\s:：·]|$)/gu, (m) => ASCII_ROMAN[m]);
    const chars = [];   // { c, a, b }
    let gapNext = false;
    const gapAt = [];
    for (let i = 0; i < src.length;) {
        const cp = src.codePointAt(i), w = cp > 0xffff ? 2 : 1;
        let piece = src.slice(i, i + w);
        if (ROMAN[piece]) piece = ROMAN[piece];
        else if (cp >= 0x2170 && cp <= 0x217b) piece = ROMAN[String.fromCodePoint(cp - 0x10)];
        let n = piece;
        try { n = piece.normalize('NFKC'); } catch (e) { /* 原样 */ }
        for (const ch0 of n) {
            const ch = (py.t2s.get(ch0) || ch0).toLowerCase();
            if (!KEEP.test(ch)) { gapNext = true; continue; }
            if (gapNext && chars.length) gapAt.push(chars.length);
            gapNext = false;
            chars.push({ c: ch, a: i, b: i + w });
        }
        i += w;
    }
    // 中文数字:带十 / 百的一串(三十七 / 十二)整串换成数字;「第三季 / 第二部」里的单个数字也换
    const out = [], gapSet = new Set();
    const gapIdx = new Set(gapAt);
    for (let k = 0; k < chars.length;) {
        if (gapIdx.has(k)) gapSet.add(out.length);
        const c = chars[k].c;
        if (c in CN_DIGIT || c === '十' || c === '百') {
            let e = k;
            while (e < chars.length && (chars[e].c in CN_DIGIT || chars[e].c === '十' || chars[e].c === '百') && !(e > k && gapIdx.has(e))) e++;
            const run = chars.slice(k, e).map((x) => x.c).join('');
            const prev = k > 0 ? chars[k - 1].c : '', next = e < chars.length ? chars[e].c : '';
            // 「第四」在词尾 / 空格前也当季数(神探狄仁杰第四)
            const season = prev === '第' && (/^[季部集期章]$/.test(next) || e === chars.length || gapIdx.has(e));
            const val = (run.length >= 2 && /[十百]/.test(run)) || season ? cnNumber(run) : null;
            if (val != null) {
                for (const d of val) out.push({ c: d, a: chars[k].a, b: chars[e - 1].b });
                k = e;
                continue;
            }
        }
        out.push(chars[k]);
        k++;
    }
    return { s: out.map((x) => x.c).join(''), at: out.map((x) => x.a), end: out.map((x) => x.b), gap: gapSet };
}
// 片名索引(lib/title-index)那套简单归一:资源站按原文 LIKE 搜,这一层对得上 = 原词本来就搜得到
const simpleNorm = (s) => { let t = String(s == null ? '' : s); try { t = t.normalize('NFKC'); } catch (e) { /* 原样 */ } return t.toLowerCase().replace(/[\s\p{P}\p{S}\p{Cf}]+/gu, ''); };

// ---------- 逐字比 ----------
const CJK = /\p{Script=Han}/u;
function makeCharCost() {
    const { readings } = pyData();
    const memo = new Map();
    const fz = new Map();
    // 阿拉伯数字也按读音算同音(星辰变第嗣季 → 第4季)
    const DIGIT_PY = { 0: ['ling'], 1: ['yi'], 2: ['er', 'liang'], 3: ['san'], 4: ['si'], 5: ['wu'], 6: ['liu'], 7: ['qi'], 8: ['ba'], 9: ['jiu'] };
    const readOf = (c) => readings.get(c) || DIGIT_PY[c];
    const isNum = (c) => /\d/.test(c) || c in NUM_EQ;
    const fuzzyOf = (c) => { let f = fz.get(c); if (!f) { f = (readOf(c) || []).map(fuzzySyl); fz.set(c, f); } return f; };
    return function cost(q, t) {
        if (q === t) return 0;
        if (NUM_EQ[q] === t || NUM_EQ[t] === q) return 0.05;
        // 数字对不上 = 不是这一季 / 这一部:不许换(皇家律师 第一季 ≠ 第三季)
        if (isNum(q) && isNum(t)) return Infinity;
        const k = q + t;
        let v = memo.get(k);
        if (v !== undefined) return v;
        v = 1;
        const rq = readOf(q), rt = readOf(t);
        if (rq && rt) {
            if (rq.some((x) => rt.includes(x))) v = 0.3;
            else { const ft = fuzzyOf(t); if (fuzzyOf(q).some((x) => ft.includes(x))) v = 0.6; }
        }
        if (memo.size > 200000) memo.clear();
        memo.set(k, v);
        return v;
    };
}

// ---------- 拼音:一段字母能不能拼成片名里从 j 开始的几个字 ----------
// 打的拼音可以省 g / h(fen = feng、zi = zhi),最后一个字可以只打一半(saibopengk);返回 [{ e: 结束位置, fz: 用了几次省略 }]
function pinyinEnds(run, title, j, last) {
    const { readings } = pyData();
    const out = [];
    const seen = new Set();
    (function go(off, k, fz) {
        if (k > title.length || out.length > 8) return;
        if (off === run.length) { if (k > j) { const key = k + '|' + fz; if (!seen.has(key)) { seen.add(key); out.push({ e: k, fz }); } } return; }
        if (k === title.length) return;
        const rs = readings.get(title[k]);
        if (!rs) return;
        for (const r of rs) {
            const forms = [[r, 0]];
            const f = fuzzySyl(r);
            if (f !== r) forms.push([f, 1]);
            const g = r.replace(/ng$/, 'n'), h = r.replace(/^([zcs])h/, '$1');
            if (g !== r && g !== f) forms.push([g, 1]);
            if (h !== r && h !== f) forms.push([h, 1]);
            for (const [form, c] of forms) {
                if (run.startsWith(form, off)) go(off + form.length, k + 1, fz + c);
                else if (last && off < run.length && form.startsWith(run.slice(off)) && run.length - off >= 1) go(run.length, k + 1, fz + c);
            }
        }
    })(0, j, 0);
    return out;
}

// ---------- 对齐:查询词整段对上片名里的一段(片名前后多出来的不算) ----------
// units: [{ c } | { p: 拼音串, last }],gap: Set(这个单元前面用户打了空格 / 标点 → 片名可以跳过任意多字)
// 返回 { cost, a, b, strong, subs, ins } 或 null
//   · 查询词里多打的字只认:语气字(吧 / 的 / 之…,5 个字起)、和前一个字重复(库洛米米)、挨着数字的第 / 季 / 部 —— 别的字不许当多打的扔掉,
//     否则「满星之日」会被改成「满之日」、「韩国限制」改成「韩国制」
//   · 第一个和最后一个字不许整字换掉(两头都对不上的不算像)
const SOUND_Q = /^[\p{Script=Han}\d]+$/u;   // 整词同音只认汉字(和数字)
const GAP_OPEN = 0.5, GAP_EXT = 0.15, SEASON_CH = /^[第季部]$/, DIGIT = /^\d$/, FILLER = /^[的之了吧啊呢呀哦嘛么]$/;
function align(units, gap, title, cc, limit) {
    const m = units.length, n = title.length;
    const INF = 1e9;
    const z = { strong: 0, subs: 0, ins: 0, del: 0, dev: 0 };
    const row = () => ({ v: new Array(n + 1).fill(INF), s: new Array(n + 1).fill(0), t: new Array(n + 1).fill(null) });
    // 状态:M = 这一步对上(或换字 / 拼音),D = 这一步是多打的字
    let M = row(), D = row();
    for (let j = 0; j <= n; j++) { M.v[j] = 0; M.s[j] = j; M.t[j] = z; }   // 片名前面多出来的不算
    for (let i = 0; i < m; i++) {
        const u = units[i], edge = i === 0 || i === m - 1;
        // 上一个单元结束在 j 的最好状态
        const B = row();
        for (let j = 0; j <= n; j++) {
            if (M.v[j] <= D.v[j]) { B.v[j] = M.v[j]; B.s[j] = M.s[j]; B.t[j] = M.t[j]; }
            else { B.v[j] = D.v[j]; B.s[j] = D.s[j]; B.t[j] = D.t[j]; }
        }
        if (i > 0) {
            if (gap.has(i)) {
                // 用户打了空格的地方:片名中间随便跳
                for (let j = 1; j <= n; j++) if (B.v[j - 1] < B.v[j]) { B.v[j] = B.v[j - 1]; B.s[j] = B.s[j - 1]; B.t[j] = B.t[j - 1]; }
            } else {
                // 漏打片名里的字:开一段 0.5+0.15,接着漏每字 0.15;第 / 季 / 部 / 集 每个 0.1 且不算一次漏打
                let gv = INF, gs = 0, gt = null;
                for (let j = 1; j <= n; j++) {
                    // 第 / 季 / 部 只在挨着数字时算季数(次第花开的「第」不是)
                    const sea = SEASON_CH.test(title[j - 1]) && (DIGIT.test(title[j] || '') || DIGIT.test(title[j - 2] || ''));
                    const open = B.v[j - 1] + (sea ? 0.1 : GAP_OPEN + GAP_EXT);
                    const ext = gv + (sea ? 0.1 : GAP_EXT);
                    if (open <= ext) { gv = open; gs = B.s[j - 1]; const t = B.t[j - 1] || z; gt = sea ? t : { strong: t.strong, subs: t.subs, ins: t.ins + 1, del: t.del, dev: t.dev + 1 }; }
                    else gv = ext;
                    if (gv < B.v[j]) { B.v[j] = gv; B.s[j] = gs; B.t[j] = gt; }
                }
            }
        }
        const nM = row(), nD = row();
        if (u.p != null) {
            for (let j = 0; j < n; j++) {
                if (B.v[j] >= INF) continue;
                for (const r of pinyinEnds(u.p, title, j, u.last)) {
                    const v = B.v[j] + r.fz * 0.15;
                    if (v < nM.v[r.e]) { const t = B.t[j] || z; nM.v[r.e] = v; nM.s[r.e] = i === 0 ? j : B.s[j]; nM.t[r.e] = { strong: t.strong + (r.e - j), subs: t.subs, ins: t.ins, del: t.del, dev: t.dev + (r.fz ? 1 : 0) }; }
                }
            }
        } else {
            for (let j = 1; j <= n; j++) {
                if (B.v[j - 1] >= INF) continue;
                const c = cc(u.c, title[j - 1]);
                if (c >= 1 && edge) continue;
                if (i === 0 && j > 1 && c > 0.05) continue;   // 从片名中间开始对的:第一个字得一模一样(仔仔历险记 ≠ 青蛙王子历险记)
                const v = B.v[j - 1] + c;
                if (v < nM.v[j]) { const t = B.t[j - 1] || z; nM.v[j] = v; nM.s[j] = i === 0 ? j - 1 : B.s[j - 1]; nM.t[j] = { strong: t.strong + (c <= 0.05 ? 1 : 0), subs: t.subs + (c >= 1 ? 1 : 0), ins: t.ins, del: t.del, dev: t.dev + (c > 0.05 ? 1 : 0) }; }
            }
            // 多打的字(不是第一个字)
            const sea = SEASON_CH.test(u.c) && ((units[i + 1] && DIGIT.test(units[i + 1].c || '')) || (units[i - 1] && DIGIT.test(units[i - 1].c || '')));
            const extra = i === 0 ? null : sea ? 0.1 : (m >= 5 && (FILLER.test(u.c) || u.c === (units[i - 1] && units[i - 1].c))) ? 0.5 : null;
            if (extra != null) {
                for (let j = 0; j <= n; j++) {
                    if (B.v[j] >= INF) continue;
                    const v = B.v[j] + extra;
                    if (v < nD.v[j]) { const t = B.t[j] || z; nD.v[j] = v; nD.s[j] = B.s[j]; nD.t[j] = extra < 0.5 ? t : { strong: t.strong, subs: t.subs, ins: t.ins, del: t.del + 1, dev: t.dev + 1 }; }
                }
            }
        }
        M = nM; D = nD;
        let lo = INF;
        for (let j = 0; j <= n; j++) { if (M.v[j] < lo) lo = M.v[j]; if (D.v[j] < lo) lo = D.v[j]; }
        if (lo > limit) return null;
    }
    let bc = INF, bj = -1, src = 0, st = null;
    for (let j = 1; j <= n; j++) {
        if (M.v[j] < bc) { bc = M.v[j]; bj = j; src = M.s[j]; st = M.t[j]; }
        if (D.v[j] < bc) { bc = D.v[j]; bj = j; src = D.s[j]; st = D.t[j]; }
    }
    if (bj < 0 || bc > limit || src >= bj || !st) return null;
    return { cost: Math.round(bc * 100) / 100, a: src, b: bj, strong: st.strong, subs: st.subs, ins: st.ins, del: st.del, dev: st.dev };
}

// 片名后面常带的杂词(用户从别处复制来的 / 自己加的):去掉以后再找
const NOISE_TAIL = /(?:(?:19|20)\d\d|影视解说|剧情解说|电影解说|解说|预告片?|花絮|加更版|加长版|沉浸版|纯享版|未删减版?|完整版|ai版|tv版|动态漫画?|国语版?|粤语版?|普通话版?|国粤双语|中字|中文字幕|字幕|高清|蓝光|1080p|4k|hd|韩剧|日剧|美剧|泰剧|英剧|港剧|台剧|国产剧|电视剧|大电影|电影|动画片|动漫|全集)$/i;
const NOISE_HEAD = /^(?:动态漫画?|版本(?:日常)?|电影|电视剧)/;
function stripNoise(s) {
    let t = s, prev;
    do { prev = t; t = t.replace(NOISE_TAIL, ''); } while (t !== prev && t.length >= 2);
    t = t.replace(NOISE_HEAD, '');
    return t;
}

function createFixer(rows) {
    const py = pyData();
    const names = [], deep = [], pop = [];
    const seenDeep = new Map();
    for (const r of rows || []) {
        const name = String(r && r.name || '').trim();
        if (!name || name.length > 80) continue;
        if (/解说/.test(name) || /解说/.test(String(r.t || ''))) continue;   // 「XX【影视解说】」是解说视频,不是那部片
        const d = prep(name).s;
        if (d.length < 2) continue;
        const n = Math.max(1, Math.min(60, Number(r.n) || 1));
        const k = seenDeep.get(d);
        if (k != null) { if (n > pop[k]) { pop[k] = n; names[k] = name; } continue; }
        seenDeep.set(d, names.length);
        names.push(name); deep.push(d); pop.push(n);
    }
    const N = names.length;
    // 一整串查子串:'\n' 隔开
    const simpleJoined = '\n' + names.map(simpleNorm).join('\n') + '\n';
    const deepJoined = '\n' + deep.join('\n') + '\n';
    const deepOff = new Uint32Array(N + 1);
    { let o = 1; for (let i = 0; i < N; i++) { deepOff[i] = o; o += deep[i].length + 1; } deepOff[N] = o; }
    const titleAt = (pos) => { let lo = 0, hi = N - 1; while (lo < hi) { const mid = (lo + hi + 1) >> 1; if (deepOff[mid] <= pos) lo = mid; else hi = mid - 1; } return lo; };
    // 倒排:字 → 片名下标(Int32Array 省内存)
    const post = new Map();
    {
        const tmp = new Map();
        for (let i = 0; i < N; i++) for (const ch of new Set(deep[i])) { const x = tmp.get(ch); if (x) x.push(i); else tmp.set(ch, [i]); }
        for (const [ch, x] of tmp) post.set(ch, Int32Array.from(x));
    }
    // 拼音入口:读音(近音形式) → 片名下标 * 128 + 位置(只给打拼音的词用)
    const pyPost = new Map();
    {
        const tmp = new Map();
        for (let i = 0; i < N; i++) {
            const t = deep[i];
            for (let j = 0; j < t.length && j < 127; j++) {
                const rs = py.readings.get(t[j]);
                if (!rs) continue;
                for (const syl of new Set(rs.map(fuzzySyl))) { const x = tmp.get(syl); if (x) x.push(i * 128 + j); else tmp.set(syl, [i * 128 + j]); }
            }
        }
        for (const [k, x] of tmp) pyPost.set(k, Int32Array.from(x));
    }
    const cc = makeCharCost();

    // 第 i 部片名、归一后 [a, b) 那一段对应的原文
    function rawSpan(i, a, b) {
        const p = prep(names[i]);
        if (!p.s.length) return names[i];
        // 停在「第37」上的,把后面的「季 / 部」带上(辛普森37 → 辛普森一家 第三十七季)
        if (b < p.s.length && /\d/.test(p.s[b - 1] || '') && /[季部]/.test(p.s[b])) b++;
        const ra = p.at[Math.max(0, Math.min(a, p.at.length - 1))], rb = p.end[Math.max(0, Math.min(b - 1, p.end.length - 1))];
        return names[i].slice(ra, rb).trim();
    }
    // 含这个归一串的片名里,站最多的那部(一样多取短的)
    function bestContaining(d) {
        let pos = deepJoined.indexOf(d), best = -1, seen = 0;
        while (pos >= 0 && seen < 400) {
            const i = titleAt(pos);
            if (best < 0 || pop[i] > pop[best] || (pop[i] === pop[best] && deep[i].length < deep[best].length)) best = i;
            pos = deepJoined.indexOf(d, deepOff[i] + deep[i].length);
            seen++;
        }
        return best < 0 ? null : { i: best, a: deepJoined.indexOf(d, deepOff[best]) - deepOff[best] };
    }
    function supportOf(d) {
        let pos = deepJoined.indexOf(d), sum = 0, head = 0, seen = 0;
        while (pos >= 0 && seen < 200) {
            const i = titleAt(pos);
            sum += pop[i];
            if (pos === deepOff[i]) head += pop[i];
            pos = deepJoined.indexOf(d, deepOff[i] + deep[i].length); seen++;
        }
        return { sum, head };
    }
    const limitOf = (m) => (m < 3 ? -1 : Math.min(2.2, 0.15 * m + 0.2));
    // 同样像的几段:站多的、在片名开头的优先(分数 = 差多少 − 0.12 × ln(1 + 站数) − 0.12 × ln(1 + 开头就是它的片名的站数))
    function pickBest(bySpan) {
        let best = null;
        for (const v of bySpan.values()) {
            const sp = supportOf(v.span);
            v.sup = sp.sum;
            v.score = v.cost - 0.12 * Math.log(1 + sp.sum) - 0.12 * Math.log(1 + sp.head);
            if (!best || v.score < best.score) best = v;
        }
        return best;
    }

    // 纯拼音(xihongshi / fenqichanlin / bowugua):片名里任意位置开始、连着几个字拼得出来
    function pinyinOnly(run) {
        const keys = new Set();
        for (const syl of SYLS()) {
            const forms = [syl, fuzzySyl(syl), syl.replace(/ng$/, 'n'), syl.replace(/^([zcs])h/, '$1')];
            if (forms.some((x) => run.startsWith(x))) keys.add(fuzzySyl(syl));
        }
        const bySpan = new Map();
        for (const k of keys) {
            const x = pyPost.get(k);
            if (!x) continue;
            for (const v of x) {
                const i = v >> 7, j = v & 127, t = deep[i];
                for (const r of pinyinEnds(run, t, j, true)) {
                    if (r.e - j < 2) continue;
                    const span = t.slice(j, r.e), cost = r.fz * 0.15;
                    if (cost > 0.5 || !CJK.test(span)) continue;
                    const cur = bySpan.get(span);
                    if (!cur || cost < cur.cost || (cost === cur.cost && pop[i] > pop[cur.i])) bySpan.set(span, { cost, i, a: j, b: r.e, span });
                }
            }
        }
        if (!bySpan.size) return null;
        const best = pickBest(bySpan);
        return { to: rawSpan(best.i, best.a, best.b), title: names[best.i], how: 'pinyin', cost: Math.round(best.cost * 100) / 100 };
    }

    function fuzzy(qs, gap) {
        // 单元:连续的拉丁字母 = 一段拼音,其余一个字一个单元
        const units = [], ugap = new Set();
        let cjk = 0;
        for (let k = 0; k < qs.length;) {
            if (gap.has(k) && units.length) ugap.add(units.length);
            if (/[a-z]/.test(qs[k])) {
                let e = k;
                while (e < qs.length && /[a-z]/.test(qs[e]) && !(e > k && gap.has(e))) e++;
                units.push({ p: qs.slice(k, e) });
                k = e;
            } else { units.push({ c: qs[k] }); if (CJK.test(qs[k])) cjk++; k++; }
        }
        if (!units.length) return null;
        units[units.length - 1].last = units[units.length - 1].p != null;
        const pyUnits = units.filter((u) => u.p != null);
        if (pyUnits.length === units.length) return null;   // 纯拼音另走 pinyinOnly
        if (cjk < 2 || pyUnits.some((u) => u.p.length < 2)) return null;
        // 长度按字算;拼音段按 3 个字母一个字估
        const m = units.reduce((sum, u) => sum + (u.p != null ? Math.max(1, Math.round(u.p.length / 3)) : 1), 0);
        const limit = limitOf(m);
        if (limit < 0) return null;
        const qc = units.filter((u) => u.c != null).map((u) => u.c);
        const chars = [...new Set(qc)];
        const need = Math.max(1, Math.ceil(chars.length / 2));
        const cnt = new Uint8Array(N), cand = [];
        for (const ch of chars) { const x = post.get(ch); if (!x) continue; for (const i of x) { if (++cnt[i] === need) cand.push(i); } }
        const bySpan = new Map();
        for (const i of cand) {
            const t = deep[i];
            const r = align(units, ugap, t, cc, limit);
            if (!r) continue;
            if (r.strong < Math.ceil(qc.length / 2)) continue;
            if (r.subs > (m <= 7 ? 0 : m <= 10 ? 1 : 2)) continue;   // 整字换掉:8 个字起才许一个(大梁第一纨绔 ≠ 大明第一纨绔)
            if (r.ins > (m < 6 ? 1 : 2) || r.del > (m < 8 ? 1 : 2)) continue;
            if (r.dev > (m <= 4 ? 1 : m <= 6 ? 2 : 3)) continue;     // 短词只许错一处(比赛开始 ≠ 逼我退赛开始)
            if (m === 3 && r.a !== 0) continue;   // 三个字的:只认片名开头(海贼玩 → 海贼王)
            const span = t.slice(r.a, r.b);
            const cur = bySpan.get(span);
            if (!cur || r.cost < cur.cost || (r.cost === cur.cost && pop[i] > pop[cur.i])) bySpan.set(span, { cost: r.cost, i, a: r.a, b: r.b, span });
        }
        if (!bySpan.size) return null;
        const best = pickBest(bySpan);
        return { to: rawSpan(best.i, best.a, best.b), title: names[best.i], how: 'fuzzy', cost: best.cost };
    }

    // 整词同音(花椒西施 → 花轿喜事、华娇喜事 → 花轿喜事):每个字都和片名里连着的那几个字同音 / 近音,一个字都没换掉、没多没少。
    //   逐字比那条路把每个同音字算「错一处」(短词只许错一处、一半的字要一模一样),三个同音字就不收了 —— 整词读音一样是很强的信号,单独认
    //   · 近音(zh/z、n/l、an/ang…)4 个字以内最多 1 个、再长最多 2 个;至少一个字一模一样,总分 ≤ 0.3 ×(字数 − 1)
    //   · 数字只认一模一样(鲨人警儿 ≠ 杀人鲸2);从片名中间开始的要 4 个字起、第一个字一模一样(地心世界 ≠ 外婆的新世界)
    //   · 5 个字以内的要对上整个片名或片名里用标点隔开的一整段(后面只许跟季数 / 年份 / 国语这种杂词):
    //     常见词同音的太多(我的世界 ≠ 我的师姐是大佬、两界倒爷 ≠ 两届倒爷我靠吞噬成武圣)
    function soundAlike(qs) {
        const m = qs.length;
        if (m < 3 || m > 40 || !SOUND_Q.test(qs)) return null;
        // 入口:读音最少见的那个汉字(拼音倒排里位置最少),只看它对得上的位置
        let k0 = -1, list = null, size = Infinity;
        for (let k = 0; k < m; k++) {
            const rs = py.readings.get(qs[k]);
            if (!rs) continue;
            const ls = [...new Set(rs.map(fuzzySyl))].map((s) => pyPost.get(s)).filter(Boolean);
            const n = ls.reduce((sum, x) => sum + x.length, 0);
            if (n < size) { size = n; k0 = k; list = ls; }
        }
        if (k0 < 0) return null;
        const maxFz = m <= 4 ? 1 : 2;
        const seen = new Set(), bySpan = new Map();
        for (const x of list) {
            for (const v of x) {
                const i = v >> 7, a = (v & 127) - k0;
                if (a < 0 || (a > 0 && m < 4) || (m === 3 && a !== 0)) continue;
                const t = deep[i];
                if (a + m > t.length) continue;
                const key = i * 128 + a;
                if (seen.has(key)) continue;
                seen.add(key);
                let cost = 0, exact = 0, fz = 0, okAll = true;
                for (let p = 0; p < m; p++) {
                    const c = cc(qs[p], t[a + p]);
                    if (c > 0.6 || (c > 0.05 && (DIGIT.test(qs[p]) || DIGIT.test(t[a + p])))) { okAll = false; break; }
                    if (c <= 0.05) exact++;
                    else if (c > 0.3) fz++;
                    else if (p === 0 && a > 0) { okAll = false; break; }
                    cost += c;
                }
                if (!okAll || fz > maxFz || exact === m || exact < 1 || cost > 0.3 * (m - 1) + 1e-9) continue;
                if (a > 0 && cc(qs[0], t[a]) > 0.05) continue;
                if (m <= 5 && !wholeSegment(i, a, a + m)) continue;
                cost = Math.round(cost * 100) / 100;
                const span = t.slice(a, a + m);
                const cur = bySpan.get(span);
                if (!cur || cost < cur.cost || (cost === cur.cost && pop[i] > pop[cur.i])) bySpan.set(span, { cost, i, a, b: a + m, span });
            }
        }
        if (!bySpan.size) return null;
        const best = pickBest(bySpan);
        return { to: rawSpan(best.i, best.a, best.b), title: names[best.i], how: 'sound', cost: best.cost };
    }
    // 归一后 [a, b) 是不是整个片名、或者片名里用标点 / 空格隔开的一整段(后面只跟季数 / 年份 / 国语这种杂词也算)
    function wholeSegment(i, a, b) {
        const p = prep(names[i]);
        if (a > 0 && !p.gap.has(a)) return false;
        if (b >= p.s.length || p.gap.has(b)) return true;
        const rest = p.s.slice(b);
        return /^(?:第?\d+[季部]?)$/.test(rest) || stripNoise(rest) === '';
    }
    // 逐字比 / 整词同音 两条路取差得少的
    function fuzzyOrSound(qs, gap) {
        const r = fuzzy(qs, gap), s = soundAlike(qs);
        return s && (!r || s.cost < r.cost) ? s : r;
    }

    // 一个写法:① 换个写法就对上 ② 去掉杂词对上 ③ 同音 / 多字少字 / 拼音
    function one(raw) {
        const q = prep(raw);
        if (q.s.length < 2) return null;
        if (deepJoined.includes(q.s)) {
            const b = bestContaining(q.s);
            if (b) return { to: rawSpan(b.i, b.a, b.a + q.s.length), title: names[b.i], how: 'same', cost: 0 };
        }
        const sq = stripNoise(q.s);
        if (sq !== q.s && sq.length >= 2 && (sq.length >= 3 || CJK.test(sq)) && deepJoined.includes(sq)) {
            const b = bestContaining(sq);
            if (b) return { to: rawSpan(b.i, b.a, b.a + sq.length), title: names[b.i], how: 'noise', cost: 0.2 };
        }
        if (/^[a-z]+$/.test(q.s)) {
            // 纯拼音:至少 5 个字母;原文全大写(SILO)或像英文单词的不当拼音
            if (q.s.length < 5 || /[A-Z]{2}/.test(raw)) return null;
            return pinyinOnly(q.s);
        }
        let r = fuzzyOrSound(q.s, q.gap);
        if (!r && sq !== q.s && sq.length >= 3) { r = fuzzyOrSound(sq, new Set([...q.gap].filter((x) => x < sq.length))); if (r) r.cost += 0.2; }
        if (!r && q.gap.size >= 1 && q.gap.size <= 2) {
            // 两三个词换了顺序(恐龙 汪汪队)
            const cuts = [0, ...[...q.gap].sort((x, y) => x - y), q.s.length];
            const parts = [];
            for (let k = 0; k + 1 < cuts.length; k++) parts.push(q.s.slice(cuts[k], cuts[k + 1]));
            const perms = parts.length === 2 ? [[parts[1], parts[0]]]
                : [[parts[0], parts[2], parts[1]], [parts[1], parts[0], parts[2]], [parts[1], parts[2], parts[0]], [parts[2], parts[0], parts[1]], [parts[2], parts[1], parts[0]]];
            for (const p of perms) {
                const g = new Set();
                let o = 0;
                for (let k = 0; k < p.length - 1; k++) { o += p[k].length; g.add(o); }
                r = fuzzy(p.join(''), g);
                if (r) { r.cost += 0.1; break; }
            }
        }
        return r;
    }

    // suggest(kw, variants):variants = 服务器本来就会一起搜的写法(去掉季数 / 冒号前半截 / 括号…)
    //   任何一个写法在片名库里对得上 → 不纠(本来就搜得到);否则每个写法都试,取差得最少的
    function suggest(kw, variants) {
        const raw = String(kw == null ? '' : kw).trim().replace(/^#+/, '');
        if (!raw || raw.length > 60 || !N) return null;
        const forms = [];
        for (const f of [raw].concat(Array.isArray(variants) ? variants : [])) {
            const t = String(f == null ? '' : f).trim().replace(/^#+/, '');
            if (t && t.length <= 60 && !forms.includes(t)) forms.push(t);
        }
        for (const f of forms) { const sn = simpleNorm(f); if (sn.length >= 2 && simpleJoined.includes(sn)) return null; }
        // 拿来纠的:原词 + 和原词差不多长的变体(去掉末尾数字 / 季数;冒号前半截这种太短的不纠,「诸天万界游」会纠成别的剧)
        const L0 = simpleNorm(raw).length;
        const tries = forms.filter((f, k) => k === 0 || simpleNorm(f).length >= 0.6 * L0);
        // 中英混在一起(世界上最糟糕的人 Verdens verste menneske / 我的有罪zhi):再试一下只留中文那段
        if (/[a-z]{3,}/i.test(raw) && CJK.test(raw)) {
            const seg = (raw.match(/[\p{Script=Han}\d：:·！!？?，,]+/gu) || []).sort((x, y) => y.length - x.length)[0];
            if (seg && simpleNorm(seg).length >= 4 && !tries.includes(seg)) tries.push(seg);
        }
        let best = null;
        tries.forEach((f, k) => {
            const r = one(f);
            if (!r || !r.to) return;
            if (k > 0) r.cost = Math.round((r.cost + 0.05) * 100) / 100;
            if (!best || r.cost < best.cost) best = r;
        });
        if (!best || forms.some((f) => simpleNorm(f) === simpleNorm(best.to))) return null;
        return best;
    }
    return { suggest, size: N };
}

module.exports = { createFixer, prep, simpleNorm, stripNoise, fuzzySyl };
