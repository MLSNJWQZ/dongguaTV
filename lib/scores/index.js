'use strict';
// ⭐ 豆瓣评分:只用资源站自带的 vod_douban_score,一次都不问豆瓣(豆瓣按 IP 限速,首页一屏就有上百张卡)。
//
// 实测(2026-12):大约一半资源站带这个字段,但准头不一样 ——
//   · BEST 这几家(同一份底子)和真实豆瓣差 0.1 以内;· 其它家多是几个月前的旧分,差 0.3 左右;
//   · BAD 这几家会乱填(茅台全是 5.0;魔都一系有 1.4 / 3.1 这种),不要。
//
// itemScores(rawList, api) → 和 rawList 一样长的 [{ dbs } | { dbx } | {}]     dbs = 准的,dbx = 旧一点的;整批同一个分 = 默认值,不要
// createScores({ sites, fetchList, load?, save?, log?, now?, setTimeout?, opts? })
//   sites() → [{ key, api }](能按片名搜的 maccms 站)   fetchList(site, 片名) → 原始 list,拉不到抛错
//   load() / save(obj)  整份存取(一个对象,不按条写盘)
// → { get([{ name, year, type }], 谁) → [分 | 0, …](没查过的排队后台查;同一个人 10 分钟最多排 600 部)   learn({ name, year, type }, 分)   size() }

const { split, sameTitle } = require('../related');

const BAD = /maotai|modu|mdzy|ikun|iqiyi|huya|yinghua|360zy|360yy|ukuapi/i;
const BEST = /dytt|xgzy|jjzy|changzhang|czzy/i;
const hostOf = (api) => { try { return new URL(api).host; } catch (e) { return ''; } };
const num = (v) => { const n = Math.round(parseFloat(v) * 10) / 10; return n >= 2 && n < 10 ? n : 0; };
const yearOf = (s) => { const m = /(?:19|20)\d{2}/.exec(String(s == null ? '' : s)); return m ? +m[0] : 0; };

function itemScores(list, api) {
    const h = hostOf(api), none = () => list.map(() => ({}));
    if (!list.length || BAD.test(h)) return none();
    const v = list.map((x) => num(x && x.vod_douban_score)), some = v.filter(Boolean);
    if (some.length >= 5 && some.every((x) => x === some[0])) return none();
    const f = BEST.test(h) ? 'dbs' : 'dbx';
    return v.map((x) => (x ? { [f]: x } : {}));
}

// 旧一点的几家:至少两家差不多、而且没有谁差得太远(差 1 分以上 = 有人填错,不显示);取中位数。网页版 DgScores.of / 电视版 dbsOf 同规则
function agree(l) {
    const a = l.slice().sort((x, y) => x - y), m = a[Math.floor(a.length / 2)];
    return a.length > 1 && a[a.length - 1] - a[0] <= 1.0001 && a.filter((x) => Math.abs(x - m) <= 0.3001).length > 1 ? m : 0;
}

const DEF = Object.freeze({ gapMs: 1200, queueMax: 1200, max: 8000, saveMs: 60e3, tryMax: 2, tryOther: 4, perKey: 600, perKeyMs: 10 * 60e3, okMs: 30 * 864e5, newMs: 3 * 864e5, missMs: 5 * 864e5, newMissMs: 12 * 36e5, badAfter: 3, badMs: 10 * 60e3 });

function createScores(o) {
    const opts = Object.assign({}, DEF, o.opts || {});
    const now = o.now || Date.now, setT = o.setTimeout || setTimeout, log = o.log || (() => { });
    let mem = new Map();   // key → [分(0 = 查过没有), 到期]
    try {
        const d = o.load && o.load();
        if (d && typeof d === 'object') for (const k of Object.keys(d)) if (Array.isArray(d[k]) && d[k][1] > now()) mem.set(k, d[k]);
    } catch (e) { /* 读不出来就从头来 */ }
    let saveT = null;
    const dirty = () => {
        if (!o.save || saveT) return;
        saveT = setT(() => { saveT = null; try { o.save(Object.fromEntries(mem)); } catch (e) { log('存盘失败:', e.message); } }, opts.saveMs);
        if (saveT && saveT.unref) saveT.unref();
    };
    const put = (k, s, ms) => {
        mem.delete(k);
        if (mem.size >= opts.max) {   // 满了先丢「没有分」的,再丢最早的
            const n = Math.ceil(opts.max / 10), ks = [...mem.keys()];
            ks.filter((x) => !mem.get(x)[0]).concat(ks).slice(0, n).forEach((x) => mem.delete(x));
        }
        mem.set(k, [s, now() + ms]);
        dirty();
    };
    const isNew = (y) => !y || y >= new Date(now()).getFullYear() - 1;
    // 年份差 1 年算同一部(TMDB 按首播地,资源站按上架)
    const keys = (w) => { const s = split(w.name), b = s.base + '#' + s.season + '#' + (w.type === 'movie' ? 'm' : 't') + '#'; return (w.year ? [w.year, w.year - 1, w.year + 1] : [0]).map((y) => b + y); };
    const read = (w) => {
        const ks = keys(w), t = now();
        let miss = false;
        for (let i = 0; i < ks.length; i++) {
            const e = mem.get(ks[i]);
            if (!e || e[1] <= t) continue;
            if (e[0]) return e[0];
            if (!i) miss = true;
        }
        return miss ? 0 : -1;   // -1 = 没查过
    };
    const norm = (w) => ({ name: String((w && w.name) || '').trim().slice(0, 60), year: yearOf(w && w.year), type: w && w.type === 'movie' ? 'movie' : 'tv' });

    const queue = [], queued = new Set(), fails = new Map();   // 站 → { n, until }
    let running = false, turn = 0;
    function candidates() {
        const t = now(), ok = (o.sites() || []).filter((s) => s && s.api && !BAD.test(hostOf(s.api)) && !((fails.get(s.key) || {}).until > t));
        const isBest = (s) => BEST.test(hostOf(s.api));
        // 配了准的站就只问它们(都在歇着就等,不拿旧分凑);一个准的都没配才问别家
        const hasBest = (o.sites() || []).some((s) => s && s.api && isBest(s));
        return { best: hasBest, list: hasBest ? ok.filter(isBest) : ok };
    }
    // 分类名:剧情片 / 喜剧片 / 动漫电影是电影,里面的「剧」「动漫」不算剧
    const kindOf = (t) => (/片$|电影|片\b/.test(t) ? (/纪录|记录/.test(t) ? '' : 'movie') : /剧|综艺|真人秀|动漫|动画|番/.test(t) ? 'tv' : '');
    function pickFrom(list, api, w) {
        const sc = itemScores(list, api);
        let got = 0;
        list.forEach((x, i) => {
            const s = sc[i].dbs || sc[i].dbx;
            if (got || !s || !w.year || !sameTitle(x.vod_name, w.name) || /解说|预告|花絮|短剧/.test(String(x.vod_name) + String(x.type_name || ''))) return;
            const y = yearOf(x.vod_year), kd = kindOf(String(x.type_name || ''));
            if (!y || Math.abs(y - w.year) > 1 || (kd && kd !== w.type)) return;
            got = s;
        });
        return got;
    }
    async function lookup(w) {
        const { best, list: c } = candidates(), others = [];
        let asked = 0;
        for (let i = 0; i < c.length && asked < (best ? opts.tryMax : opts.tryOther); i++) {
            const s = c[(turn + i) % c.length];
            try {
                const list = await o.fetchList(s, w.name);
                asked++;
                fails.delete(s.key);
                const v = pickFrom(Array.isArray(list) ? list : [], s.api, w);
                if (!v) continue;
                if (best) { turn++; return v; }   // 准的站一家就算
                others.push(v);
            } catch (e) {
                const f = fails.get(s.key) || { n: 0, until: 0 };
                f.n++;
                if (f.n >= opts.badAfter) { f.n = 0; f.until = now() + opts.badMs; }
                fails.set(s.key, f);
            }
        }
        turn++;
        if (others.length) return agree(others);
        return asked ? 0 : -1;   // 一个站都没问到:不记
    }
    async function run() {
        if (running) return;
        running = true;
        try {
            while (queue.length) {
                const w = queue.shift(), k = keys(w)[0];
                try {
                    if (read(w) < 0) {
                        const v = await lookup(w);
                        if (v > 0) put(k, v, isNew(w.year) ? opts.newMs : opts.okMs);
                        else if (!v) put(k, 0, isNew(w.year) ? opts.newMissMs : opts.missMs);
                        await new Promise((go) => { const t = setT(go, opts.gapMs); if (t && t.unref) t.unref(); });
                    }
                } finally { queued.delete(k); }
            }
        } finally { running = false; }
    }
    const quota = new Map();   // 谁 → [已排几部, 到点清零]
    function allow(who) {
        if (!who) return true;
        const t = now();
        let q = quota.get(who);
        if (!q || q[1] <= t) { if (quota.size > 5000) quota.clear(); q = [0, t + opts.perKeyMs]; quota.set(who, q); }
        if (q[0] >= opts.perKey) return false;
        q[0]++;
        return true;
    }
    function get(items, who) {
        const out = (items || []).map((it) => {
            const w = norm(it);
            if (!w.year || !/\p{Script=Han}/u.test(w.name) || !split(w.name).base) return 0;   // 资源站按中文名搜;没年份分不清同名的
            const s = read(w);
            if (s >= 0) return s;
            const k = keys(w)[0];
            if (!queued.has(k) && queue.length < opts.queueMax && allow(who)) { queued.add(k); queue.push(w); }
            return 0;
        });
        if (queue.length) run().catch((e) => log(e.message));
        return out;
    }
    // 「相关推荐」顺带拿到的真豆瓣分,比资源站的准,直接记
    function learn(it, score) {
        const w = norm(it), s = num(score);
        if (!s || !split(w.name).base) return;
        const k = keys(w)[0], e = mem.get(k);
        if (e && e[0] === s && e[1] > now() + 864e5) return;
        put(k, s, isNew(w.year) ? 7 * 864e5 : opts.okMs);
    }
    return { get, learn, size: () => mem.size, _queue: queue };
}

module.exports = { createScores, itemScores, agree };
