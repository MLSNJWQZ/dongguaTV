'use strict';
// 🎬 豆瓣片单 → 热门片单的条目(lib/hot-playlists 的后台「从豆瓣导入」和 scripts/hot-playlists-seed.mjs 共用)。
//   只按编号拿(m.douban.com/rexxar 的豆列 / 榜单接口,不用登录;按片名搜索才会 403 need_login,这里不搜)。
//   一页 50 部、页与页之间隔 gapMs;被拒(403 / 418 / 429)就停,不重试、不绕。
//   豆瓣图床不许外链(418)→ 海报一律不要,之后按片名配 TMDB 的。

const UA = 'Mozilla/5.0 (iPhone; CPU iPhone OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1';
const HEADERS = { 'User-Agent': UA, Referer: 'https://m.douban.com/', Accept: 'application/json' };
const API = 'https://m.douban.com/rexxar/api/v2/';
const CTRL_RE = /[\u0000-\u001f\u007f]/g;
const clean = (v, n) => String(v == null ? '' : v).replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, n);

// 链接 → { kind:'doulist'|'collection', id };认不出 → null
//   www.douban.com/doulist/240962/、m.douban.com/doulist/240962、m.douban.com/subject_collection/movie_top250、纯数字(当豆列)
function parseUrl(u) {
    const s = String(u || '').trim();
    if (/^\d{3,12}$/.test(s)) return { kind: 'doulist', id: s };
    let m = /^https?:\/\/(?:www\.|m\.)?douban\.com\/(?:doulist)\/(\d{3,12})(?:[/?#]|$)/i.exec(s);
    if (m) return { kind: 'doulist', id: m[1] };
    m = /^https?:\/\/(?:m\.)?douban\.com\/subject_collection\/([A-Za-z0-9_]{2,40})(?:[/?#]|$)/i.exec(s);
    if (m) return { kind: 'collection', id: m[1] };
    return null;
}

// 「1994 / 美国 / 剧情 犯罪 / 导演 / 主演」→ { y, reg, gen }
function parseSub(sub) {
    const p = String(sub || '').split(' / ').map((x) => x.trim());
    const y = /^(19|20)\d{2}$/.test(p[0]) ? p[0] : '';
    return { y, reg: y ? (p[1] || '') : '', gen: y ? (p[2] || '') : '' };
}

// 豆列 / 榜单里的一条 → { t, y, ty, db, s, reg, gen };不是影视(书、小组帖)/ 没片名 → null
function itemOf(x) {
    if (!x || typeof x !== 'object') return null;
    const type = String(x.type || x.subtype || '');
    if (type !== 'movie' && type !== 'tv') return null;
    const t = clean(x.title, 100);
    if (!t) return null;
    const db = String(x.target_id || x.id || '');
    const sub = parseSub(x.subtitle || x.card_subtitle);
    const s = Number(x.rating && x.rating.value);
    const o = { t, ty: type };
    if (sub.y) o.y = sub.y;
    if (/^\d{4,12}$/.test(db)) o.db = db;
    if (s > 0 && s <= 10) o.s = Math.round(s * 10) / 10;
    if (sub.reg) o.reg = sub.reg;
    if (sub.gen) o.gen = sub.gen;
    return o;
}

// 拉一个豆列 / 榜单:{ title, desc, total, items };出错抛 Error(code = 'refused' | 'http' | 'empty')
//   deps: { httpGet(url, { headers, timeout }) → { status, data }, sleep?, gapMs?, max? }
async function fetchList(ref, deps) {
    const max = Math.max(1, Math.min(1000, Number(deps.max) || 100));
    const gap = deps.gapMs == null ? 2500 : deps.gapMs;
    const sleep = deps.sleep || ((ms) => new Promise((r) => setTimeout(r, ms)));
    const err = (code, msg) => { const e = new Error(msg || code); e.code = code; return e; };
    const get = async (path) => {
        let r;
        try { r = await deps.httpGet(API + path, { headers: HEADERS, timeout: 10000 }); }
        catch (e) { const st = e && e.response && e.response.status; if (st) r = e.response; else throw err('http', '连不上豆瓣:' + (e && e.message || e)); }
        if (r.status === 403 || r.status === 418 || r.status === 429) throw err('refused', '豆瓣拒绝了(' + r.status + '),过一会儿再试');
        if (r.status === 404) throw err('empty', '豆瓣上找不到这个片单');
        if (r.status !== 200 || !r.data || typeof r.data !== 'object') throw err('http', '豆瓣回了 ' + r.status);
        return r.data;
    };
    const base = ref.kind === 'collection' ? 'subject_collection/' + encodeURIComponent(ref.id) : 'doulist/' + encodeURIComponent(ref.id);
    const meta = await get(base);
    const title = clean(meta.title || meta.name, 40);
    const desc = clean(meta.description || meta.desc, 200);
    const items = [], seen = new Set();
    let total = 0;
    for (let start = 0; items.length < max && start < 2000; start += 50) {
        await sleep(gap);
        const d = await get(base + '/items?start=' + start + '&count=50');
        const arr = d.items || d.subject_collection_items || [];
        total = Number(d.total) || 0;
        for (const x of arr) {
            const it = itemOf(x);
            if (!it) continue;
            const k = it.db || (it.t + '|' + (it.y || ''));
            if (seen.has(k)) continue;
            seen.add(k);
            items.push(it);
            if (items.length >= max) break;
        }
        if (!arr.length || start + 50 >= total) break;
    }
    if (!items.length) throw err('empty', '这个片单里没有电影 / 剧集');
    return { title, desc, total, items };
}

module.exports = { parseUrl, parseSub, itemOf, fetchList, HEADERS };
