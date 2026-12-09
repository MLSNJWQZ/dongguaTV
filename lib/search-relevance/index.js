'use strict';
// 🔎 搜索结果相关度:把资源站顺带返回的不相干片子拦下来(server.js / api/index.js 共用)
//
// 为什么要拦(2026-12 实测):
//   · 有的站不理会 ?wd=,搜什么都回最新的 20 部(最大资源 → 搜「喜人奇妙夜」出来 NBA、女人我最大);
//   · 有的站是全文模糊搜索,简介里沾一个词就算搜到(暴风 / 量子 → 「漫长的阴影」「东邻西舍」);
//   · 有的站把空格 / 逗号当「或者」(金鹰一系 → 搜 the last of us 出来一堆带 the 的)。
// 模糊搜索也有用处(错别字、演员名、拼音),所以不是只留片名对得上的,而是分档:
//   3 对得上:片名 / 别名 / 英文名或拼音 / 分类;一批里 ≥3 部演员或导演就是这个人(= 在搜人)
//   2 像:错一两个字(权利的游戏 → 权力的游戏);个别演员 / 导演同名
//   1 只有简介里提到
//   0 看不出关系
// 3 档马上发;没有 3 档时才依次轮到 2 → 1 → 0(0 档只在拼音 / 英文词时给)。对得上的站不到 3 个时,2 档也一起给。
//
// keywords(kw, ...more)  → 比较用的词(去重、太短的不要)
// levels(items, K)       → 每条的档次
// createGate({ K, send, siteCount?, setTimeout?, clearTimeout? }) → { push(siteKey, items), end() }   流式:send(items) 可能分多次
// filter(list, K)        → 一次性过滤(list 里的条目要有 site_key)
// extra(rawItem)         → 判断要用、但不发给前端的字段,存在条目的 _x 里;strip(item) 去掉它
// fragment(kw)           → 带逗号的片名里最长的一段(「你好，李焕英」→「李焕英」);没有就 ''

const cut = (s, n) => { const t = String(s == null ? '' : s); return t.length > n ? t.slice(0, n) : t; };
const nfkc = (s) => { const t = String(s == null ? '' : s); try { return t.normalize('NFKC'); } catch (e) { return t; } };
const norm = (s) => nfkc(s).toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');
const CJK = /[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u;

function extra(it) {
    const x = {};
    if (it.vod_sub) x.s = cut(it.vod_sub, 160);
    if (it.vod_actor) x.a = cut(it.vod_actor, 200);
    if (it.vod_director) x.d = cut(it.vod_director, 60);
    if (it.vod_en) x.e = cut(it.vod_en, 80);
    return x;
}
function strip(it) {
    if (!it || it._x === undefined) return it;
    const o = Object.assign({}, it);
    delete o._x;
    return o;
}

// 第一个是用户输入的,长短都要;后面的(去掉季数 / 冒号前半截 / 原名 / 中文译名)太短就不要:「Re：从零…」的「Re」会放进来一大堆
function keywords(kw, ...more) {
    const out = [], seen = new Set();
    const add = (w, main) => {
        const raw = nfkc(w).trim(), n = norm(raw);
        if (!n || seen.has(n)) return;
        const cjk = CJK.test(n);
        if (!main && n.length < (cjk ? 2 : 4)) return;
        seen.add(n);
        out.push({ n, cjk, main: !!main });
    };
    add(kw, true);
    for (const m of more) for (const w of Array.isArray(m) ? m : [m]) add(w, false);
    return out;
}

// 最长公共子序列(按字),顺带要求命中的字挤在一起:长片名里东一个西一个凑出来的不算
function similar(n, name) {
    const L = n.length;
    if (L < 4 || name.length < 2) return 0;
    let best = 0;
    const W = L + 2;
    for (let i = 0; i < Math.max(1, name.length - W + 1); i++) {
        const w = name.slice(i, i + W);
        let prev = new Array(w.length + 1).fill(0);
        for (let a = 0; a < L; a++) {
            const row = [0];
            for (let b = 0; b < w.length; b++) row.push(n[a] === w[b] ? prev[b] + 1 : Math.max(prev[b + 1], row[b]));
            prev = row;
        }
        if (prev[w.length] > best) best = prev[w.length];
    }
    return best / L;
}

const words = (s) => nfkc(s).toLowerCase().match(/[a-z0-9]+/g) || [];
const people = (s) => nfkc(s).split(/[,，、\/&|;；]+/).map(norm).filter(Boolean);

// 一条对一个词。'P' = 演员 / 导演是这个人,整批看完再定
function levelOf(it, k) {
    const name = norm(it.vod_name), x = it._x || {}, n = k.n;
    if (!name) return 0;
    if (!k.cjk && n.length <= 3) {   // it / her / 24 / 007:要整个词对上
        return words(it.vod_name).includes(n) || words(x.s).includes(n) ? 3 : 0;
    }
    if (name.includes(n)) return 3;
    if (x.s && norm(x.s).includes(n)) return 3;
    if (!k.cjk && x.e && norm(x.e).includes(n)) return 3;
    if (it.type_name && norm(it.type_name) === n) return 3;
    if (n.length >= 2 && (people(x.a).some((p) => p === n || (k.cjk && n.length >= 3 && p.startsWith(n))) || people(x.d).includes(n))) return 'P';
    if (similar(n, name) >= (k.cjk ? 0.75 : 0.85)) return 2;
    if (n.includes(name) && name.length >= (k.cjk ? 3 : 5) && name.length * 2 >= n.length) return 2;
    if ((k.cjk || n.length >= 4) && it.vod_content && norm(cut(it.vod_content, 2000)).includes(n)) return 1;
    return 0;
}
function levels(items, K) {
    const raw = items.map((it) => {
        let best = 0, person = false;
        for (const k of K) {
            const l = levelOf(it, k);
            if (l === 'P') person = true;
            else if (l > best) best = l;
            if (best === 3) break;
        }
        return best === 3 ? 3 : person ? 'P' : best;
    });
    const many = raw.filter((l) => l === 'P').length >= 3;
    return raw.map((l) => (l === 'P' ? (many ? 3 : 2) : l));
}

// 搜什么都回同一批的站(不理会 ?wd=):整批都看不出关系,而且和它上次(另一个词)回的八成一样 → 不要
const lastZero = new Map();   // siteKey → { q, ids:Set }
function ignoresKeyword(siteKey, q, items) {
    if (items.length < 10) return false;
    const ids = new Set(items.map((i) => String(i.vod_id)));
    const prev = lastZero.get(siteKey);
    if (!prev || prev.q !== q) lastZero.set(siteKey, { q, ids, was: prev && prev.ids });
    const cmp = prev ? (prev.q !== q ? prev.ids : prev.was) : null;
    if (!cmp) return false;
    let same = 0;
    for (const id of ids) if (cmp.has(id)) same++;
    return same >= ids.size * 0.8;
}

const ENOUGH = 3;   // 对得上的站有这么多个,「像」的就不用给了

function createGate(o) {
    const K = o.K, send = o.send;
    const setT = o.setTimeout || setTimeout, clearT = o.clearTimeout || clearTimeout;
    const held = { 2: [], 1: [], 0: [] };
    const names = new Set(), strongSites = new Set();
    const latinOnly = !K.some((k) => k.cjk);
    let sent = 0, open = 3, done = false;   // open:现在几档以上直接放行
    const out = (items) => { if (items.length) { sent += items.length; send(items.map(strip)); } };
    const flush = (lv) => { const a = held[lv]; held[lv] = []; out(a); return a.length; };
    const timers = [
        // 3 秒了还没有一部对得上的:多半是错别字 → 先给像的;6 秒了什么都没有 → 给简介里提到的
        setT(() => { if (!done && !sent && K.length) { open = 2; flush(2); } }, o.similarAfterMs || 3000),
        setT(() => { if (!done && !sent && K.length) { open = 1; flush(2); flush(1); } }, o.mentionAfterMs || 6000)
    ];
    timers.forEach((t) => { if (t && t.unref) t.unref(); });
    function push(siteKey, items) {
        if (done || !items || !items.length) return;
        if (!K.length) return out(items);
        const lv = levels(items, K), now = [];
        const dead = lv.every((l) => l === 0) && ignoresKeyword(siteKey, K[0].n, items);
        items.forEach((it, i) => {
            const l = lv[i], nm = norm(it.vod_name);
            if (l === 3) { names.add(nm); strongSites.add(siteKey); if (open < 3) open = 3; now.push(it); }
            else if (l >= open || names.has(nm)) now.push(it);   // 别的站已经认出是这部(这个站只是没写别名)
            else if (!dead) held[l].push(it);
        });
        out(now);
    }
    function end() {
        if (done) return;
        done = true;
        timers.forEach((t) => clearT(t));
        // 先到的站没写别名,后到的站认出了这部 → 补上
        for (const l of [2, 1, 0]) {
            const a = held[l].filter((it) => names.has(norm(it.vod_name)));
            if (a.length) { held[l] = held[l].filter((it) => !names.has(norm(it.vod_name))); out(a); }
        }
        if (strongSites.size < ENOUGH) flush(2);
        if (!sent) flush(1);
        if (!sent && latinOnly) flush(0);
    }
    return { push, end };
}

function filter(list, K) {
    const by = new Map(), out = [];
    for (const it of list) { if (!by.has(it.site_key)) by.set(it.site_key, []); by.get(it.site_key).push(it); }
    const g = createGate({ K, send: (a) => { out.push(...a); }, setTimeout: () => null, clearTimeout: () => { } });
    for (const [k, a] of by) g.push(k, a);
    g.end();
    return out;
}

// 有的站把逗号当「或者」(搜「你好，李焕英」= 搜「你好」或「李焕英」,最新的 20 部里轮不到它)→ 换成最长的一段再搜
function fragment(kw) {
    const parts = nfkc(kw).split(/[,、]+/).map((s) => s.trim()).filter(Boolean);
    if (parts.length < 2) return '';
    const best = parts.sort((a, b) => norm(b).length - norm(a).length)[0];
    return norm(best).length >= 3 ? best : '';
}

module.exports = { keywords, levels, createGate, filter, extra, strip, fragment, norm, _reset: () => lastZero.clear() };
