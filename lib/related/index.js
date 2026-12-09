'use strict';
// 🎯 播放页「相关推荐」:给一部片找类似的片(server.js / api/index.js 共用)。
//
// 来源(2026-12 实测):
//   · 资源站:接口里的「相关影片」字段(vod_rel_vod)25 个站全是空的,用不上。
//   · TMDB /similar 基本不相干;/recommendations 对国产片很差(漫长的季节 → 一串美剧)。
//   · 豆瓣「喜欢这部的人也喜欢」最准(漫长的季节 → 狂飙、隐秘的角落;捕风追影 → 九龙城寨、误判),片名也和资源站一致 → 主来源。
//   豆瓣没有这部 / 还没排到 → 先给 TMDB 推荐(按类型、语言筛过)。
//   海报只用 TMDB 的:豆瓣图床不许别的网站引用。
//   ⚠️ 豆瓣按 IP 限速(实测一分钟 10 来次就回 403)→ 一个一个问、平均隔 10 秒、被拒就停 5 分钟;
//      排不上的先回 TMDB 的(pending),豆瓣的后台拿到了存 14 天,下一个人直接用。
//   ⚠️ 按片名搜编号的接口管得更严(问多了回「要登录」,推荐接口照常)→ 编号先从资源站详情里拿(vod_douban_id,大多数站都有),
//      没有才搜;搜索被拒只停搜索(30 分钟),有编号的照样问。
//
// createRelated({ httpGet, tmdbGet?, cacheGet, cacheSet, titleNames?, log?, now?, sleep?, opts? })
//   httpGet(url, { headers, timeout }) → { status, data }     出错可以抛
//   tmdbGet(path, params) → data | null
//   cacheGet(key) / cacheSet(key, value, ttlSec)
//   titleNames(normBase) → Promise<string[] | null>           片库里含这个词的片名;null = 片库不能用(不筛)
//   detailOf(siteKey, vodId) → 资源站详情 | null              拿豆瓣编号用
// → { find({ name, year, kind, srcs }) → Promise<{ from, items, pending? }> }     srcs = [[站, 编号], …] 正在看的线路,最多看 3 条
//   items: [{ name, q, year, type, sub, score, poster }]      name = 显示的片名,q = 拿去搜索 / 打开的片名,poster = TMDB 的 /xxx.jpg 或 ''

const DEF = Object.freeze({
    max: 18, okTtl: 14 * 86400, missTtl: 86400, posterTtl: 30 * 86400, posterMissTtl: 3 * 86400,
    gapMs: 10e3, queueMax: 40, queueWaitMs: 10 * 60e3, waitMs: 4500, pauseMs: 5 * 60e3, searchPauseMs: 30 * 60e3, idTtl: 30 * 86400, idMissTtl: 86400, timeoutMs: 6000, softMs: 10 * 60e3,
});
const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';

const nfkc = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\p{Cf}+/gu, '').trim();
const nk = (s) => nfkc(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 120);
const CN = { 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
function cnInt(s) {
    if (/^\d+$/.test(s)) return parseInt(s, 10);
    const m = /^([一二两三四五六七八九])?(十)?([一二两三四五六七八九])?$/.exec(s);
    if (!m) return 0;
    return m[2] ? (m[1] ? CN[m[1]] : 1) * 10 + (m[3] ? CN[m[3]] : 0) : (m[3] ? 0 : CN[m[1]] || 0);
}
const ROMAN = { ii: 2, iii: 3, iv: 4, 'Ⅱ': 2 };
const TAIL = /\s*[\[【(（]?\s*(?:国语|粤语|普通话|国粤双语|日语|韩语|英语|台配|中配|原声|中字|未删减|无删减|完整|加长|特别|蓝光|高清|4k|1080p)(?:版|中字|配音)?\s*[\])】）]?$/i;
// 片名 → { base(归一化后、去掉季号), season(没写 = 1), raw(去掉季号、没归一化), clean(只去掉语言 / 画质尾巴) }
function split(name) {
    let s = nfkc(name);
    for (let i = 0; i < 2; i++) { const t = s.replace(TAIL, ''); if (t.trim()) s = t.trim(); }
    const clean = s;
    let m = /^(.+?)[\s:：·._-]*第\s*([0-9一二两三四五六七八九十]{1,3})\s*[季部]$/.exec(s), season = 1;
    if (m && cnInt(m[2])) { season = cnInt(m[2]); s = m[1]; }
    else if ((m = /^(.+?)[\s:：·._-]+(?:season\s*|s)(\d{1,2})$/i.exec(s))) { season = +m[2]; s = m[1]; }
    else if ((m = /^(.*\p{Script=Han}.*?)\s*(\d)$/u.exec(s)) && +m[2] >= 2 && !/\d$/.test(m[1])) { season = +m[2]; s = m[1]; }
    else if ((m = /^(.*\p{Script=Han}.*?)\s*(iii|ii|iv)$/iu.exec(s))) { season = ROMAN[m[2].toLowerCase()]; s = m[1]; }
    s = s.trim();
    return { base: nk(s), season, raw: s, clean };
}
const sameTitle = (a, b) => { const x = split(a), y = split(b); return !!x.base && x.base === y.base && x.season === y.season; };
const hasHan = (s) => /\p{Script=Han}/u.test(String(s || ''));
const yearOf = (s) => { const m = /(?:19|20)\d{2}/.exec(String(s || '')); return m ? +m[0] : 0; };
// 这些不找:竖屏短剧豆瓣基本没有,硬找会找到同名的别的片;解说 / 预告不是正片
const SKIP_RE = /解说|预告|花絮/;

function createRelated(o) {
    const opts = Object.assign({}, DEF, (o && o.opts) || {});
    const log = o.log || (() => { });
    const now = o.now || Date.now;
    const sleep = o.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));

    // ---------- 豆瓣:一个接一个,隔开;被拒绝了就歇一会儿 ----------
    //   平均每 gapMs 一次;最多攒 2 次(没编号的要连问两次:先找编号、再要推荐)
    let pausedUntil = 0, searchPausedUntil = 0, waiting = 0, chain = Promise.resolve(), tokens = 2, tokAt = now();
    const refill = () => { tokens = Math.min(2, tokens + (now() - tokAt) / opts.gapMs); tokAt = now(); return tokens; };
    const fail = (code) => { const e = new Error(code); e.code = code; return e; };
    function douban(path) {
        const isSearch = path.startsWith('search/');
        const paused = () => now() < pausedUntil || (isSearch && now() < searchPausedUntil);
        const refuse = (what) => {
            if (isSearch) searchPausedUntil = now() + opts.searchPauseMs; else pausedUntil = now() + opts.pauseMs;
            log('豆瓣' + (isSearch ? '搜索' : '') + '回 ' + what + ',歇一会儿');
            return fail('refused');
        };
        if (paused()) return Promise.reject(fail('paused'));
        if (waiting >= opts.queueMax) return Promise.reject(fail('busy'));
        waiting++;
        const queued = now();
        const run = chain.then(async () => {
            try {
                if (paused()) throw fail('paused');
                if (now() - queued > opts.queueWaitMs) throw fail('busy');
                if (refill() < 1) { await sleep(Math.ceil((1 - tokens) * opts.gapMs)); refill(); }
                tokens = Math.max(0, tokens - 1);
                let r;
                try {
                    r = await o.httpGet('https://m.douban.com/rexxar/api/v2/' + path, {
                        headers: { 'User-Agent': UA, Referer: 'https://m.douban.com/', Accept: 'application/json' }, timeout: opts.timeoutMs,
                    });
                } catch (e) {
                    const st = e && e.response && e.response.status;
                    if (st === 404) throw fail('notfound');
                    if (st) throw refuse(st);
                    throw fail('net');
                }
                if (r.status === 404) throw fail('notfound');
                if (r.status !== 200 || !r.data || typeof r.data !== 'object') throw refuse(r.status + '(不是数据)');
                return r.data;
            } finally { waiting--; }
        });
        chain = run.catch(() => { });
        return run;
    }

    // 正在看的线路 → 资源站详情里写的豆瓣编号(几条线路里最多的那个);都没写 → ''
    async function siteId(srcs, name) {
        if (!o.detailOf || !Array.isArray(srcs)) return '';
        const ids = await Promise.all(srcs.slice(0, 3).map(async ([site, vid]) => {
            const key = 'reld:1:' + site + ':' + vid;
            const c = o.cacheGet(key);
            if (c) return sameTitle(c.n, name) ? c.id : '';
            let d;
            try { d = await o.detailOf(site, vid); } catch (e) { return ''; }   // 没拉到不记
            if (!d) return '';
            const v = String(d.vod_douban_id || ''), id = /^[1-9]\d{4,9}$/.test(v) ? v : '';
            o.cacheSet(key, { id, n: String(d.vod_name || '').slice(0, 80) }, id ? opts.idTtl : opts.idMissTtl);
            return sameTitle(d.vod_name, name) ? id : '';
        }));
        const n = {};
        let best = '';
        for (const id of ids) if (id) { n[id] = (n[id] || 0) + 1; if (!best || n[id] > n[best]) best = id; }
        return best;
    }
    // 片名(+ 年份)→ 豆瓣编号;认不出 → ''。同名的先看季号、年份、电影还是剧
    async function doubanId(name, year, kind) {
        const me = split(name);
        const d = await douban('search/subjects?q=' + encodeURIComponent(me.clean) + '&type=movie&count=10');
        const items = ((d.subjects && d.subjects.items) || []).filter((i) => i && i.target && (i.target_type === 'movie' || i.target_type === 'tv'))
            .map((i) => ({ id: String(i.target_id || i.target.id || ''), type: i.target_type, title: String(i.target.title || ''), year: yearOf(i.target.year) }))
            .filter((i) => /^\d{4,10}$/.test(i.id) && split(i.title).base === me.base);
        if (!items.length) return '';
        const wantMovie = kind === 'movie', wantTv = kind === 'tv' || kind === 'anime' || kind === 'variety';
        const score = (i) => {
            const gap = year && i.year ? Math.abs(year - i.year) : 0;
            return (split(i.title).season === me.season ? 100 : 0) + ((wantMovie && i.type === 'movie') || (wantTv && i.type === 'tv') ? 40 : 0) - Math.min(gap, 30) * 8;
        };
        items.sort((a, b) => score(b) - score(a));
        const top = items[0];
        // 同名但年份差很多、季号又不是靠它区分的:多半是另一部片,不认
        if (year && top.year && Math.abs(year - top.year) > 2 && split(top.title).season === me.season) return '';
        return top.id;
    }
    async function fromDouban(name, year, kind, given) {
        const id = given || await doubanId(name, year, kind);
        if (!id) return [];
        const list = await douban('subject/' + id + '/recommendations?start=0&count=20&for_mobile=1');
        if (!Array.isArray(list)) return [];
        return list.filter((x) => x && x.title).map((x) => {
            const parts = String(x.card_subtitle || '').split(' / ');
            const v = Number(x.rating && x.rating.value) || 0;
            return { name: String(x.title).trim().slice(0, 60), year: yearOf(parts[0]) || 0, type: x.type === 'tv' ? 'tv' : 'movie', sub: String(parts[2] || '').slice(0, 24), score: v >= 1 ? v : 0, poster: '' };
        });
    }

    // ---------- TMDB ----------
    const tTitle = (x) => nfkc(x && (x.title || x.name));
    const tOrig = (x) => nfkc(x && (x.original_title || x.original_name));
    const tYear = (x) => yearOf(x && (x.release_date || x.first_air_date));
    async function tmdbPick(name, year, type) {
        const s = split(name);
        const movie = type === 'movie';
        // 电影片名结尾的数字是片名的一部分(东北警察故事3);剧的季号 TMDB 不单独成条
        const qName = movie ? s.clean : s.raw;
        const d = await o.tmdbGet('/search/' + (movie ? 'movie' : 'tv'), { query: qName, language: 'zh-CN' });
        const list = ((d && d.results) || []).filter((x) => x && !x.adult);
        const ok = list.filter((x) => movie ? (sameTitle(tTitle(x), name) || sameTitle(tOrig(x), name)) : (split(tTitle(x)).base === s.base || split(tOrig(x)).base === s.base))
            .filter((x) => { const y = tYear(x); return !year || !y || (movie ? Math.abs(y - year) <= 1 : s.season > 1 ? y <= year + 1 : Math.abs(y - year) <= 2); });
        return ok.find((x) => x.poster_path) || ok[0] || null;
    }
    async function poster(it) {
        const key = 'relp:1:' + it.type + ':' + nk(it.name) + ':' + (it.year || '');
        const c = o.cacheGet(key);
        if (c) return c.p || '';
        let hit;
        try { hit = await tmdbPick(it.name, it.year, it.type); } catch (e) { return ''; }   // 没拉到不记,下次再试
        const p = (hit && hit.poster_path) || '';
        o.cacheSet(key, { p }, p ? opts.posterTtl : opts.posterMissTtl);
        return p;
    }
    async function fromTmdb(name, year, kind) {
        if (!o.tmdbGet) return [];
        const order = kind === 'movie' ? ['movie', 'tv'] : kind ? ['tv'] : ['movie', 'tv'];
        let me = null, type = '';
        for (const t of order) { me = await tmdbPick(name, year, t); if (me) { type = t; break; } }
        if (!me) return [];
        const genres = new Set(me.genre_ids || []), lang = me.original_language;
        const overlap = (x) => (x.genre_ids || []).filter((g) => genres.has(g)).length;
        const rec = await o.tmdbGet('/' + type + '/' + me.id + '/recommendations', { language: 'zh-CN' });
        // 它的推荐对非英语片偏得厉害(国产剧 → 一串美剧):只留同语言的;英语片照收热门的
        const good = ((rec && rec.results) || []).filter((x) => x && overlap(x) > 0 && (x.original_language === lang || (lang === 'en' && (x.vote_count || 0) >= 800)));
        // 国产片 TMDB 没什么推荐:再补一批同语言、类型都对得上的热门片
        let more = [];
        if (good.length < 12 && genres.size) {
            const g = [...genres].slice(0, 2).join(',');
            const d = await o.tmdbGet('/discover/' + type, { language: 'zh-CN', with_genres: g, with_original_language: lang, sort_by: 'popularity.desc' });
            more = ((d && d.results) || []).filter((x) => x && Math.abs((tYear(x) || 0) - (tYear(me) || 0)) <= 8);
        }
        const seen = new Set([me.id]), out = [];
        for (const x of good.concat(more)) {
            if (seen.has(x.id) || x.adult || !x.poster_path || !hasHan(tTitle(x))) continue;
            seen.add(x.id);
            out.push({ name: tTitle(x).slice(0, 60), year: tYear(x), type, sub: '', score: 0, poster: x.poster_path });
        }
        return out;
    }

    // ---------- 站里有没有:片库里找得到才给(点了能播);顺便换成资源站的写法(「杀人者的购物中心2」→「…第二季」) ----------
    async function playable(it) {
        if (!o.titleNames) return it.name;
        const s = split(it.name);
        if (!s.base) return '';
        let names;
        try { names = await o.titleNames(s.base); } catch (e) { names = null; }
        if (!names) return it.name;
        const t = nfkc(it.name);
        const same = names.filter((n) => !SKIP_RE.test(n) && sameTitle(n, it.name));
        return same.find((n) => nfkc(n) === t) || same.sort((a, b) => a.length - b.length)[0] || '';   // 没有一模一样的:名字最短的(少带「粤语版」之类)
    }

    // 去掉自己和重复的 → 站里有的 → 配海报
    async function finish(list, name) {
        const me = split(name), seen = new Set([me.base + '#' + me.season]), uniq = [];
        for (const it of list) {
            const s = split(it.name), k = s.base + '#' + s.season;
            if (!s.base || seen.has(k)) continue;
            seen.add(k);
            uniq.push(it);
        }
        const qs = await Promise.all(uniq.map(playable));
        const items = uniq.map((it, i) => Object.assign({ q: qs[i] }, it)).filter((it) => it.q);
        if (o.tmdbGet) await Promise.all(items.map(async (it) => { if (!it.poster) it.poster = await poster(it); }));
        // 没海报的排到后面;有海报的够多就不要了
        const withP = items.filter((it) => it.poster);
        return (withP.length >= 8 ? withP : withP.concat(items.filter((it) => !it.poster))).slice(0, opts.max);
    }
    async function tmdbResult(p) {
        let items = [];
        try { items = await finish(await fromTmdb(p.name, p.year, p.kind), p.name); } catch (e) { /* 没拉到:这次不显示 */ }
        return { from: items.length ? 'tmdb' : '', items };
    }

    const jobs = new Map(), soft = new Map();   // key → 正在问豆瓣;key → { v, until } 先顶着用的 TMDB 结果
    // 问豆瓣并存盘。出错 / 排不上 → null(不存,下次有人打开再问)
    function doubanJob(key, p) {
        if (jobs.has(key)) return jobs.get(key);
        const job = (async () => {
            try {
                const list = await fromDouban(p.name, p.year, p.kind, p.id);
                const items = list.length ? await finish(list, p.name) : [];
                const out = items.length >= 4 ? { from: 'douban', items } : await tmdbResult(p);   // 豆瓣没有这部 / 太少
                o.cacheSet(key, out, out.from === 'douban' ? opts.okTtl : opts.missTtl);
                return out;
            } catch (e) {
                if (e && e.code === 'notfound') { const out = await tmdbResult(p); o.cacheSet(key, out, opts.missTtl); return out; }
                return null;
            } finally { jobs.delete(key); }
        })();
        jobs.set(key, job);
        return job;
    }
    async function find(q) {
        const name = nfkc(q && q.name).slice(0, 80), year = yearOf(q && q.year);
        const kind = /^(movie|tv|anime|variety)$/.test(String(q && q.kind)) ? q.kind : '';
        if (!nk(name) || SKIP_RE.test(name)) return { from: '', items: [] };
        const id = await siteId(q.srcs, name);
        const p = { name, year, kind, id };
        // 带编号的按编号存
        const key = id ? 'rel:3:id:' + id : 'rel:3:' + nk(name) + ':' + (year || '') + ':' + kind;
        const hit = o.cacheGet(key);
        if (hit) return hit;
        const quick = !jobs.size && now() >= pausedUntil && (id || now() >= searchPausedUntil) && refill() >= (id ? 1 : 2);   // 轮得到:等它几秒;要排队:先给 TMDB 的
        const job = doubanJob(key, p);
        if (quick || !o.tmdbGet) {
            const r = await Promise.race([job, sleep(id ? opts.waitMs : opts.waitMs + 1500).then(() => null)]);
            if (r) return r;
        }
        const pending = jobs.has(key);
        let s = soft.get(key);
        if (!s || now() >= s.until) {
            if (soft.size > 500) soft.clear();
            s = { until: now() + opts.softMs, v: await tmdbResult(p) };
            if (s.v.items.length) soft.set(key, s);
        }
        return pending ? Object.assign({ pending: true }, s.v) : s.v;
    }
    return { find, _split: split };
}

module.exports = { createRelated, split, sameTitle };
