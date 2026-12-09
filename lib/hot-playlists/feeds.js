'use strict';
// 🔄 每天自动更新的热门片单(B站热播榜 / Bangumi 本季新番):lib/hot-playlists 每天刷新一次,scripts/hot-playlists-seed.mjs 用它拿初始内容。
//   seeds.json 里的片单带 auto: 'bili:<类型>' / 'bgm:calendar' 就是这种;一天只问一次,失败就沿用上次的内容。
//   海报一律不用对方的图(B站 / Bangumi 图床防盗链),后台按片名配 TMDB 的。
//   B站 season_type:1 番剧 / 2 电影 / 3 纪录片 / 4 国创 / 5 电视剧 / 7 综艺

const BROWSER_UA = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/130.0 Safari/537.36';
const BGM_UA = 'hot-playlists/1.0';   // Bangumi 要求自报一个应用名
const CTRL_RE = /[\u0000-\u001f\u007f]/g;
const clean = (v, n) => String(v == null ? '' : v).replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
// 「名侦探柯南（中配）」「蜡笔小新 第二季（中文）」「XX(粤语版)」→ 去掉配音 / 语言 / 版本括号
const stripTag = (t) => clean(String(t || '').replace(/\s*[（(][^（）()]{0,8}(?:配|版|语|文)[）)]\s*/g, ' '), 100);
const yearOf = (d) => { const m = /^((?:19|20)\d{2})/.exec(String(d || '')); return m ? m[1] : ''; };

function parseSrc(src) {
    const s = String(src || '');
    let m = /^bili:([1-7])$/.exec(s);
    if (m) return { kind: 'bili', type: +m[1] };
    if (s === 'bgm:calendar') return { kind: 'bgm-calendar' };
    return null;
}

// B站榜单回包 → 条目(按榜单顺序)
function biliItems(data, type, max) {
    const list = data && data.data && Array.isArray(data.data.list) ? data.data.list : (data && data.result && Array.isArray(data.result.list) ? data.result.list : []);
    const out = [], seen = new Set();
    for (const x of list) {
        const t = stripTag(x && x.title);
        if (!t || seen.has(t)) continue;
        seen.add(t);
        out.push({ t, ty: type === 2 ? 'movie' : 'tv' });
        if (out.length >= (max || 30)) break;
    }
    return out;
}
// Bangumi 每日放送(本季在播)回包 → 条目:按「在看」人数从多到少,太冷门(没几个人看)的不要;
//   开播超过一年多的长篇(航海王、名侦探柯南)不算新番
function bgmCalendarItems(data, max, nowMs) {
    const all = [];
    const oldest = new Date((nowMs || Date.now()) - 400 * 86400e3).toISOString().slice(0, 10);
    for (const day of Array.isArray(data) ? data : []) {
        for (const x of (day && Array.isArray(day.items) ? day.items : [])) {
            if (!x || x.type !== 2) continue;
            const t = clean(x.name_cn || x.name, 100);
            if (!t || (x.air_date && String(x.air_date) < oldest)) continue;
            const doing = Number(x.collection && x.collection.doing) || 0;
            const votes = Number(x.rating && x.rating.total) || 0;
            all.push({ t, y: yearOf(x.air_date), ty: 'tv', w: doing || votes });
        }
    }
    all.sort((a, b) => b.w - a.w);
    const out = [], seen = new Set();
    for (const x of all) {
        if (x.w < 50 || seen.has(x.t)) continue;
        seen.add(x.t);
        const o = { t: x.t, ty: 'tv' };
        if (x.y) o.y = x.y;
        out.push(o);
        if (out.length >= (max || 30)) break;
    }
    return out;
}

// 拉一个自动片单的最新内容 → 条目数组;认不出的来源 / 出错抛 Error
//   httpGet(url, { headers, timeout }) → { status, data }
async function fetchFeed(src, httpGet, max) {
    const p = parseSrc(src);
    if (!p) throw new Error('unknown feed ' + src);
    let r;
    if (p.kind === 'bili') {
        r = await httpGet('https://api.bilibili.com/pgc/season/rank/web/list?day=3&season_type=' + p.type, { headers: { 'User-Agent': BROWSER_UA, Referer: 'https://www.bilibili.com/', Accept: 'application/json' }, timeout: 10000 });
        if (!r || r.status !== 200 || !r.data || (r.data.code !== undefined && r.data.code !== 0)) throw new Error('bilibili ' + (r && r.status) + ' ' + (r && r.data && r.data.code));
        return biliItems(r.data, p.type, max);
    }
    r = await httpGet('https://api.bgm.tv/calendar', { headers: { 'User-Agent': BGM_UA, Accept: 'application/json' }, timeout: 10000 });
    if (!r || r.status !== 200 || !Array.isArray(r.data)) throw new Error('bangumi ' + (r && r.status));
    return bgmCalendarItems(r.data, max);
}

module.exports = { parseSrc, biliItems, bgmCalendarItems, fetchFeed, stripTag, BGM_UA, BROWSER_UA };
