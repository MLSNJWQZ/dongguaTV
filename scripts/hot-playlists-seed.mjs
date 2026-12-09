#!/usr/bin/env node
// 🔥 重新生成热门片单的内置种子(lib/hot-playlists/seeds.json):从豆瓣的公开榜单 / 豆列 / 「选影视」按条件拿,按主题筛好存进代码;
//   顺手按片名配好 TMDB 海报(pp)和编号(tm),线上一上来就有图,不用等后台慢慢补。
//   线上不跑这个(线上平时不去抓豆瓣);想换种子时在本机跑一次、看一眼 diff 再提交:
//     TMDB_API_KEY=… node scripts/hot-playlists-seed.mjs            → 写 seeds.json(没给 key 就读仓库根目录 .env,同名键取最后一个)
//     node scripts/hot-playlists-seed.mjs --dry                       → 只打印每个片单几部、前几部
//     node scripts/hot-playlists-seed.mjs --no-tmdb                   → 不配海报
//     node scripts/hot-playlists-seed.mjs --cache=<文件>              → 豆瓣的回包存进这个文件,再跑不重复请求(调筛选条件时用)
//   豆瓣一共 150 来次请求,每次隔 3 秒(十来分钟);豆瓣拒绝(403 / 418 / 429)就停,不重试。
//   种子的 key 不要改(服务器按 key 记哪些种子加过,站长删掉的不会再自动加回来);新 key 会自动加进去。
//   SEEDS 的顺序 = 首页默认顺序(站长在后台排过序就不动他排的)。
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const axiosMod = dep('axios');
const axios = axiosMod.default || axiosMod;
const { fetchList, itemOf, HEADERS } = require(path.join(ROOT, 'lib/hot-playlists/douban.js'));
const { pickTmdb } = require(path.join(ROOT, 'lib/hot-playlists/index.js'));
const { split } = require(path.join(ROOT, 'lib/related'));
const feeds = require(path.join(ROOT, 'lib/hot-playlists/feeds.js'));
const ARGS = process.argv.slice(2);
const DRY = ARGS.includes('--dry');
const NO_TMDB = ARGS.includes('--no-tmdb');
const CACHE_FILE = (ARGS.find((a) => a.startsWith('--cache=')) || '').slice(8);
const GAP = 3000;
const API = 'https://m.douban.com/rexxar/api/v2/';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const httpGet = (url, o) => axios.get(url, { headers: o.headers, timeout: o.timeout, maxRedirects: 0, validateStatus: () => true });

const cache = CACHE_FILE && fs.existsSync(CACHE_FILE) ? JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8')) : {};
const saveCache = () => { if (CACHE_FILE) fs.writeFileSync(CACHE_FILE, JSON.stringify(cache)); };

async function douban(kind, id, max) {
    const k = kind + ':' + id + ':' + (max || 300);
    if (cache[k]) return cache[k];
    await sleep(GAP);
    let d;
    try { d = await fetchList({ kind, id }, { httpGet, gapMs: GAP, max: max || 300 }); }
    catch (e) { if (e.code === 'refused') throw e; await sleep(8000); d = await fetchList({ kind, id }, { httpGet, gapMs: GAP, max: max || 300 }); }   // 超时之类:再试一次
    cache[k] = d;
    saveCache();
    return d;
}
// 豆瓣「选影视」(m.douban.com 的 movie|tv/recommend,不用登录):按 类型 / 地区 / 形式 + 标签筛,sort T = 按热度(标记的人多的在前)
//   每条多带 n = 评分人数(用来去掉没什么人看过的)
async function rec(type, cats, tags, pages) {
    const k = 'rec:' + type + ':' + JSON.stringify(cats) + ':' + tags + ':' + (pages || 3);
    if (cache[k]) return cache[k];
    const out = [];
    for (let p = 0; p < (pages || 3); p++) {
        await sleep(GAP);
        const qs = new URLSearchParams({ refresh: '0', start: String(p * 50), count: '50', selected_categories: JSON.stringify(cats), uncollect: 'false', tags, sort: 'T' });
        let r = await httpGet(API + type + '/recommend?' + qs, { headers: HEADERS, timeout: 10000 }).catch(() => null);
        if (!r) { await sleep(8000); r = await httpGet(API + type + '/recommend?' + qs, { headers: HEADERS, timeout: 15000 }); }   // 超时:再试一次
        if (r.status === 403 || r.status === 418 || r.status === 429) throw new Error('豆瓣拒绝了(' + r.status + ')');
        if (r.status !== 200 || !r.data || typeof r.data !== 'object') throw new Error('豆瓣回了 ' + r.status);
        const arr = r.data.items || [];
        for (const x of arr) {
            const it = itemOf(x);
            if (!it) continue;
            const n = Number(x.rating && x.rating.count) || 0;
            if (n) it.n = n;
            out.push(it);
        }
        if (arr.length < 50) break;
    }
    cache[k] = out;
    saveCache();
    return out;
}
// 「豆瓣高分电影榜」(上)9.7–8.6 + (中):带原始年份、地区、类型(分类排行榜接口的年份是国内重映年份,不能用)
async function movies(re) {
    const all = (await douban('doulist', '240962', 700)).items.concat((await douban('doulist', '243559', 600)).items);
    return all.filter((x) => x.ty === 'movie' && re.test(x.gen || '')).sort(byScore);
}
const byScore = (a, b) => (b.s || 0) - (a.s || 0);
const notGen = (re) => (x) => !re.test(x.gen || '');
const hasGen = (re) => (x) => re.test(x.gen || '');
// 第一个地区(「美国 英国 印度」→ 美国):合拍片按主要出品地算
const reg1 = (x) => String(x.reg || '').split(' ')[0];
// 筛:reg 主要地区 / gen 类型要有 / notGen 类型不能有 / minS 最低分 / minN 最少评分人数
function pick(items, o) {
    return items.filter((x) => (!o.reg || o.reg.test(reg1(x))) && (!o.gen || o.gen.test(x.gen || '')) && (!o.notGen || !o.notGen.test(x.gen || ''))
        && (x.s || 0) >= (o.minS || 0) && (x.n || 0) >= (o.minN || 0));
}
// 几次查询合在一起:去重、按评分人数从多到少
function merge(...arrs) {
    const seen = new Set(), out = [];
    for (const x of arrs.flat()) { const k = x.db || x.t + '|' + x.y; if (!seen.has(k)) { seen.add(k); out.push(x); } }
    return out.sort((a, b) => (b.n || 0) - (a.n || 0));
}
// 剧集多季只留最早那季(「老友记 第二季」「爱情公寓2」都算一部)
function oneSeason(items) {
    const best = new Map();
    for (const x of items) {
        const b = split(x.t).base || x.t, cur = best.get(b);
        if (!cur || (+x.y || 9999) < (+cur.y || 9999)) best.set(b, x);
    }
    const keep = new Set(best.values());
    return items.filter((x) => keep.has(x));
}
const clean = (v) => String(v == null ? '' : v).replace(/\s+/g, ' ').trim().slice(0, 100);
const HAN = /\p{Script=Han}/u;

// ---------- TMDB(只做欧美主题:国产片在 TMDB 上的热度排名不准)----------
let TMDB_KEY = null;
async function tm(p, params) {
    const k = 'tmdb:' + p + ':' + JSON.stringify(params || {});
    if (cache[k]) return cache[k];
    if (TMDB_KEY === null) TMDB_KEY = tmdbKey();
    if (!TMDB_KEY) throw new Error('没有 TMDB_API_KEY');
    const d = await tmdb(TMDB_KEY, p, params);
    if (!d) throw new Error('TMDB 没回 ' + p);
    cache[k] = d;
    saveCache();
    return d;
}
// TMDB 结果 → 条目;没有中文片名的不要(站内片库是中文名,对不上)
function tmItem(r, ty) {
    const t = clean(r.title || r.name);
    if (!t || !HAN.test(t)) return null;
    const o = { t, ty };
    const y = String(r.release_date || r.first_air_date || '').slice(0, 4);
    if (/^(19|20)\d{2}$/.test(y)) o.y = y;
    if (r.id) o.tm = r.id;
    if (r.poster_path) o.pp = r.poster_path;
    return o;
}
async function kwId(name) {
    const d = await tm('/search/keyword', { query: name });
    const r = (d.results || []).find((x) => String(x.name).toLowerCase() === name.toLowerCase()) || (d.results || [])[0];
    if (!r) throw new Error('TMDB 没有关键词 ' + name);
    return r.id;
}
// TMDB「发现」:欧美(英法德西意语)、上千人评过、6.5 分以上,按评分人数从多到少
async function disc(params, pages) {
    const out = [];
    for (let p = 1; p <= (pages || 3); p++) {
        const d = await tm('/discover/movie', Object.assign({ language: 'zh-CN', include_adult: 'false', with_original_language: 'en|fr|de|es|it', 'vote_count.gte': 800, 'vote_average.gte': 6.5, sort_by: 'vote_count.desc', page: p }, params));
        for (const r of d.results || []) { const it = tmItem(r, 'movie'); if (it) out.push(it); }
        if (p >= (d.total_pages || 1)) break;
    }
    return out;
}
const KW = (names, extra, pages) => async () => { const ids = []; for (const n of names) ids.push(await kwId(n)); return disc(Object.assign({ with_keywords: ids.join('|') }, extra || {}), pages); };
// 系列电影:按英文名找 TMDB 合集,每个合集按上映顺序,已上映的才要
const SERIES = (names) => async () => {
    const out = [], today = new Date().toISOString().slice(0, 10);
    for (const n of names) {
        const s = await tm('/search/collection', { query: n, language: 'en-US' });
        const c = (s.results || [])[0];
        if (!c) { console.log('  ! TMDB 找不到合集 ' + n); continue; }
        const d = await tm('/collection/' + c.id, { language: 'zh-CN' });
        const parts = (d.parts || []).filter((x) => x.release_date && x.release_date <= today).sort((a, b) => a.release_date.localeCompare(b.release_date));
        for (const r of parts) { const it = tmItem(r, 'movie'); if (it) out.push(it); }
    }
    return out;
};

// ---------- Bangumi(bgm.tv,动画排行比豆瓣准)----------
async function bgm(cat, minVotes, pages) {
    const out = [];
    for (let p = 0; p < (pages || 2); p++) {
        const k = 'bgm:' + cat + ':' + p;
        let d = cache[k];
        if (!d) {
            await sleep(1500);
            const r = await httpGet('https://api.bgm.tv/v0/subjects?type=2&cat=' + cat + '&sort=rank&limit=50&offset=' + p * 50, { headers: { 'User-Agent': feeds.BGM_UA, Accept: 'application/json' }, timeout: 15000 });
            if (r.status !== 200 || !r.data) throw new Error('Bangumi 回了 ' + r.status);
            d = r.data;
            cache[k] = d;
            saveCache();
        }
        for (const x of d.data || []) {
            if (((x.rating && x.rating.total) || 0) < minVotes) continue;
            const t = clean(x.name_cn || x.name);
            if (!t) continue;
            const o = { t, ty: cat === 3 ? 'movie' : 'tv' };
            const y = String(x.date || '').slice(0, 4);
            if (/^(19|20)\d{2}$/.test(y)) o.y = y;
            out.push(o);
        }
    }
    return out;
};
// 每天自动更新的片单(B站热播榜 / Bangumi 本季新番):这里只拿初始内容,上线后服务器每天刷新(lib/hot-playlists/feeds.js)
const FEED = (src) => async () => {
    const k = 'feed:' + src;
    if (!cache[k]) { await sleep(1500); cache[k] = await feeds.fetchFeed(src, httpGet, 30); saveCache(); }
    return cache[k];
};

const M = (cats, tags, o, pages) => async () => pick(await rec('movie', cats, tags, pages), o);
const T = (cats, tags, o, pages) => async () => oneSeason(pick(await rec('tv', cats, tags, pages), o));
const NOT_MAIN = /短片|脱口秀|真人秀|情色/;   // 电影片单都不要这些

// key 别改(见文件头);顺序 = 首页默认顺序
const SEEDS = [
    { key: 'top250', name: '豆瓣 Top250 · 前 50 部', desc: '豆瓣评分最高的 50 部电影,影史经典一次补全', tags: ['classic'],
        get: async () => (await douban('collection', 'movie_top250', 50)).items },
    { key: 'cn-comedy-movie', name: '国产喜剧电影', desc: '大家都看过、笑点经得起重看的国产喜剧:从《大话西游》到《你好,李焕英》', tags: ['cn', 'comedy'], max: 40,
        get: M({ 类型: '喜剧', 地区: '中国大陆' }, '中国大陆,喜剧', { reg: /中国大陆/, notGen: /动画|短片|脱口秀|真人秀/, minS: 7, minN: 50000 }) },
    { key: 'cn-sitcom', name: '国产情景喜剧', desc: '《我爱我家》《武林外传》《家有儿女》……下饭神剧,随便点一集都好笑', tags: ['cn', 'comedy'], max: 40,
        get: T({ 形式: '电视剧', 地区: '中国大陆' }, '电视剧,中国大陆,情景喜剧', { reg: /中国大陆/, gen: /喜剧/, minS: 7, minN: 3000 }) },
    { key: 'cn-drama', name: '高分国产剧', desc: '豆瓣过万人评分、8.5 分以上的大陆电视剧', tags: ['cn', 'classic'], max: 40,
        get: async () => (await douban('doulist', '585287')).items.filter((x) => x.ty === 'tv') },
    { key: 'cn-costume', name: '国产古装剧', desc: '宫斗、权谋、江湖、仙侠:评分和口碑都在线的古装剧', tags: ['cn', 'costume'], max: 40,
        get: T({ 类型: '古装', 形式: '电视剧', 地区: '中国大陆' }, '电视剧,中国大陆,古装', { reg: /中国大陆/, minS: 7.5, minN: 30000 }) },
    { key: 'suspense', name: '高分悬疑片', desc: '豆瓣悬疑类高分电影,烧脑、反转一部接一部', tags: ['suspense', 'classic'], max: 40, get: () => movies(/悬疑/) },
    { key: 'cn-crime-tv', name: '国产悬疑刑侦剧', desc: '《漫长的季节》《白夜追凶》《隐秘的角落》……一集接一集停不下来', tags: ['cn', 'suspense', 'crime'], max: 40,
        get: async () => oneSeason(pick(merge(await rec('tv', { 类型: '悬疑', 形式: '电视剧', 地区: '中国大陆' }, '电视剧,中国大陆,悬疑'),
            await rec('tv', { 类型: '犯罪', 形式: '电视剧', 地区: '中国大陆' }, '电视剧,中国大陆,犯罪')), { reg: /中国大陆/, minS: 7.5, minN: 20000 })) },
    { key: 'kr-drama', name: '高分韩剧', desc: '豆瓣 8 分以上、上千人评过的韩剧', tags: ['kr'], max: 40,
        get: async () => (await douban('doulist', '2942804')).items.filter((x) => x.ty === 'tv').sort(byScore) },
    { key: 'hk-classic', name: '经典港片', desc: '2010 年以前的高分香港电影:警匪、武侠、喜剧、文艺', tags: ['hk', 'classic'], max: 40,
        get: async () => (await movies(/./)).filter((x) => /香港/.test(x.reg) && +x.y > 0 && +x.y <= 2010) },
    { key: 'us-drama', name: '高分英美剧', desc: '豆瓣 8.5 分以上的英美剧,很多是一季就完结的限定剧', tags: ['west'], max: 40,
        get: async () => (await douban('doulist', '466170')).items.concat((await douban('doulist', '43998925')).items).filter((x) => x.ty === 'tv' && (x.s || 0) >= 8.5).sort(byScore) },
    { key: 'hk-comedy', name: '港产喜剧片', desc: '周星驰、许冠文、成龙……无厘头和港式幽默的黄金年代', tags: ['hk', 'comedy'], max: 40,
        get: M({ 类型: '喜剧', 地区: '中国香港' }, '中国香港,喜剧', { reg: /中国香港/, notGen: NOT_MAIN, minS: 7, minN: 20000 }) },
    { key: 'bili-guochuang', name: 'B站国创热播榜', desc: 'B站国产动画近三天热播,每天自动更新', tags: ['cn', 'anime'], max: 30, auto: 'bili:4', get: FEED('bili:4') },
    { key: 'tmdb-mcu', name: '漫威电影宇宙 · 按上映顺序', desc: '从《钢铁侠》开始,漫威电影宇宙一部不落', tags: ['west', 'action', 'scifi'], max: 60,
        get: KW(['marvel cinematic universe (mcu)'], { sort_by: 'primary_release_date.asc', 'vote_average.gte': 0, 'vote_count.gte': 200 }, 4) },
    { key: 'jp-anime-tv', name: '高分日本动画', desc: '《灌篮高手》《海贼王》《鬼灭之刃》……从童年到现在的高分番剧', tags: ['jp', 'anime'], max: 40,
        get: T({ 形式: '动漫', 地区: '日本' }, '动漫,日本', { reg: /日本/, minS: 8.5, minN: 30000 }) },
    { key: 'scifi', name: '高分科幻片', desc: '豆瓣高分科幻电影,太空、时间、人工智能', tags: ['scifi'], max: 40, get: () => movies(/科幻/) },
    { key: 'cn-variety', name: '高分国产综艺', desc: '《明星大侦探》《极限挑战》《乐队的夏天》……下饭综艺精选', tags: ['cn', 'variety'], max: 40,
        get: T({ 形式: '综艺', 地区: '中国大陆' }, '综艺,中国大陆', { reg: /中国大陆/, minS: 8, minN: 20000 }) },
    { key: 'bgm-season', name: '本季新番', desc: 'Bangumi 上本季正在播的动画,按在看人数排,每天自动更新', tags: ['jp', 'anime'], max: 30, auto: 'bgm:calendar', get: FEED('bgm:calendar') },
    { key: 'tmdb-fantasy-series', name: '魔幻系列全集', desc: '哈利·波特、神奇动物、指环王、霍比特人、纳尼亚,按上映顺序', tags: ['west', 'classic'], max: 60,
        get: SERIES(['Harry Potter', 'Fantastic Beasts', 'The Lord of the Rings', 'The Hobbit', 'The Chronicles of Narnia']) },
    { key: 'west-sitcom', name: '欧美情景喜剧', desc: '《老友记》《生活大爆炸》《是,大臣》……一集二十分钟的快乐', tags: ['west', 'comedy'], max: 40,
        get: T({ 形式: '电视剧' }, '电视剧,情景喜剧', { reg: /美国|英国/, gen: /喜剧/, minS: 8, minN: 10000 }) },
    { key: 'anime-movie', name: '高分动画电影', desc: '宫崎骏、皮克斯、今敏……豆瓣高分动画电影', tags: ['anime'], max: 40, get: async () => (await douban('doulist', '223781', 400)).items.filter((x) => x.ty === 'movie').sort(byScore) },
    { key: 'comedy', name: '高分喜剧片', desc: '笑完还能回味的高分喜剧电影', tags: ['comedy'], max: 40, get: () => movies(/喜剧/) },
    { key: 'tmdb-timetravel', name: '时间旅行电影', desc: '回到过去、穿越未来、时间循环……欧美时间旅行电影', tags: ['west', 'scifi'], max: 40, get: KW(['time travel']) },
    { key: 'bili-bangumi', name: 'B站番剧热播榜', desc: 'B站番剧近三天热播,每天自动更新', tags: ['jp', 'anime'], max: 30, auto: 'bili:1', get: FEED('bili:1') },
    { key: 'tmdb-scifi-series', name: '科幻系列全集', desc: '星球大战、黑客帝国、终结者、侏罗纪公园、回到未来、异形,按上映顺序', tags: ['west', 'scifi'], max: 60,
        get: SERIES(['Star Wars', 'The Matrix', 'The Terminator', 'Jurassic Park', 'Back to the Future', 'Alien']) },
    { key: 'us-crime-tv', name: '美剧 · 悬疑犯罪', desc: '《绝命毒师》《真探》《神探夏洛克》……高分罪案剧', tags: ['west', 'crime', 'suspense'], max: 40,
        get: async () => oneSeason(pick(merge(await rec('tv', { 类型: '犯罪', 形式: '电视剧', 地区: '欧美' }, '电视剧,欧美,犯罪'),
            await rec('tv', { 类型: '悬疑', 形式: '电视剧', 地区: '欧美' }, '电视剧,欧美,悬疑')), { reg: /美国|英国/, minS: 8.5, minN: 20000 })) },
    { key: 'romance', name: '高分爱情片', desc: '豆瓣高分爱情电影', tags: ['romance'], max: 40, get: () => movies(/爱情/) },
    { key: 'cn-romance-movie', name: '华语爱情电影', desc: '《甜蜜蜜》《那些年》《情书》式的心动,华语爱情片精选', tags: ['cn', 'romance'], max: 40,
        get: M({ 类型: '爱情', 地区: '华语' }, '华语,爱情', { reg: /中国大陆|中国香港|中国台湾/, notGen: /动画|短片|情色/, minS: 7, minN: 50000 }) },
    { key: 'jp-mystery', name: '烧脑日剧', desc: '推理、悬疑、犯罪题材的高分日剧', tags: ['jp', 'suspense'], max: 40,
        get: async () => (await douban('doulist', '3151243')).items.filter((x) => x.ty === 'tv' && (x.s || 0) >= 8.2).filter(hasGen(/悬疑|犯罪|惊悚/)).sort(byScore) },
    { key: 'kr-romance-tv', name: '韩剧 · 浪漫爱情', desc: '《请回答 1988》《鬼怪》《爱的迫降》……高分韩国爱情剧', tags: ['kr', 'romance'], max: 40,
        get: T({ 类型: '爱情', 形式: '电视剧', 地区: '韩国' }, '电视剧,韩国,爱情', { reg: /韩国/, minS: 8, minN: 20000 }) },
    { key: 'cn-crime-movie', name: '华语犯罪悬疑片', desc: '《无间道》《误杀》《烈日灼心》……华语警匪、犯罪、悬疑电影', tags: ['cn', 'crime', 'suspense'], max: 40,
        get: async () => pick(merge(await rec('movie', { 类型: '犯罪', 地区: '华语' }, '华语,犯罪'), await rec('movie', { 类型: '悬疑', 地区: '华语' }, '华语,悬疑')),
            { reg: /中国大陆|中国香港|中国台湾/, notGen: NOT_MAIN, minS: 7, minN: 50000 }) },
    { key: 'crime', name: '高分犯罪片', desc: '警匪、黑帮、犯罪题材的高分电影', tags: ['crime'], max: 40, get: () => movies(/犯罪/) },
    { key: 'tmdb-heist', name: '高智商劫案片', desc: '《十一罗汉》《惊天魔盗团》《盗梦空间》……步步为营的大盗电影', tags: ['west', 'crime'], max: 40, get: KW(['heist']) },
    { key: 'bgm-tv-top', name: 'Bangumi 高分 TV 动画', desc: '番组计划(bgm.tv)排名最高的 TV 动画,动画迷公认的神作', tags: ['jp', 'anime', 'classic'], max: 50, get: () => bgm(1, 3000, 2) },
    { key: 'tmdb-action-series', name: '动作谍战系列全集', desc: '碟中谍、谍影重重、速度与激情、疾速追杀、王牌特工,按上映顺序', tags: ['west', 'action'], max: 60,
        get: SERIES(['Mission: Impossible', 'The Bourne', 'The Fast and the Furious', 'John Wick', 'Kingsman']) },
    { key: 'wuxia', name: '武侠江湖', desc: '金庸古龙、刀光剑影:武侠电影和武侠剧', tags: ['costume', 'action'], max: 40,
        get: async () => merge(pick(await rec('movie', { 类型: '武侠', 地区: '华语' }, '华语,武侠'), { notGen: NOT_MAIN, minS: 7, minN: 20000 }),
            oneSeason(pick(await rec('tv', { 类型: '武侠', 形式: '电视剧', 地区: '华语' }, '电视剧,华语,武侠'), { minS: 7.5, minN: 10000 }))) },
    { key: 'kr-movie', name: '高分韩国电影', desc: '《寄生虫》《熔炉》《釜山行》……韩国电影高分精选', tags: ['kr'], max: 40,
        get: M({ 地区: '韩国' }, '韩国', { reg: /韩国/, notGen: /动画|短片|情色/, minS: 7.8, minN: 50000 }) },
    { key: 'hk-tv', name: '经典港剧', desc: 'TVB 黄金年代:《大时代》《天龙八部》《寻秦记》……', tags: ['hk', 'classic'], max: 40,
        get: T({ 形式: '电视剧', 地区: '中国香港' }, '电视剧,中国香港', { reg: /中国香港/, minS: 8, minN: 5000 }) },
    { key: 'jp-movie', name: '高分日本电影', desc: '是枝裕和、北野武、岩井俊二……真人日本电影高分精选', tags: ['jp'], max: 40,
        get: M({ 地区: '日本' }, '日本', { reg: /日本/, notGen: /动画|短片|情色/, minS: 8, minN: 30000 }) },
    { key: 'action', name: '高分动作片', desc: '打得好看、也拍得好看的高分动作电影', tags: ['action'], max: 40, get: () => movies(/动作/) },
    { key: 'tmdb-anime-series', name: '好莱坞动画系列全集', desc: '玩具总动员、怪物史莱克、冰河世纪、功夫熊猫、驯龙高手、神偷奶爸,按上映顺序', tags: ['west', 'anime', 'family'], max: 60,
        get: SERIES(['Toy Story', 'Shrek', 'Ice Age', 'Kung Fu Panda', 'How to Train Your Dragon', 'Despicable Me']) },
    { key: 'bili-doc', name: 'B站纪录片热播榜', desc: 'B站纪录片近三天热播,每天自动更新', tags: ['doc'], max: 30, auto: 'bili:3', get: FEED('bili:3') },
    { key: 'cn-family-tv', name: '国产家庭年代剧', desc: '《请回答》式的烟火气:《人世间》《父母爱情》《情满四合院》……', tags: ['cn', 'family'], max: 40,
        get: T({ 类型: '家庭', 形式: '电视剧', 地区: '中国大陆' }, '电视剧,中国大陆,家庭', { reg: /中国大陆/, notGen: /喜剧/, minS: 7.8, minN: 10000 }) },
    { key: 'tw-tv', name: '高分台剧', desc: '《俗女养成记》《想见你》《我们与恶的距离》……台剧精选', tags: ['tw'], max: 40,
        get: T({ 形式: '电视剧', 地区: '中国台湾' }, '电视剧,中国台湾', { reg: /中国台湾/, minS: 8, minN: 5000 }) },
    { key: 'cn-romance-tv', name: '国产都市爱情剧', desc: '不吵架、不狗血,口碑好的国产都市爱情剧', tags: ['cn', 'romance'], max: 40,
        get: T({ 类型: '爱情', 形式: '电视剧', 地区: '中国大陆' }, '电视剧,中国大陆,爱情', { reg: /中国大陆/, notGen: /古装|武侠|奇幻|仙侠/, minS: 7, minN: 30000 }) },
    { key: 'cn-anime-tv', name: '高分国漫', desc: '《凡人修仙传》《一人之下》《中国奇谭》……国产动画剧集', tags: ['cn', 'anime'], max: 40,
        get: T({ 形式: '动漫', 地区: '中国大陆' }, '动漫,中国大陆', { reg: /中国大陆/, minS: 8, minN: 10000 }) },
    { key: 'cn-anime-movie', name: '国产动画电影', desc: '从《大闹天宫》到《哪吒》,国产动画电影精选', tags: ['cn', 'anime'], max: 40,
        get: M({ 类型: '动画', 地区: '中国大陆' }, '中国大陆,动画', { reg: /中国大陆/, notGen: /短片/, minS: 7, minN: 10000 }) },
    { key: 'superhero', name: '超级英雄电影', desc: '漫威、DC 和别家的超级英雄,口碑在线的那些', tags: ['action', 'scifi'], max: 40,
        get: M({}, '超级英雄', { notGen: NOT_MAIN, minS: 7, minN: 100000 }) },
    { key: 'us-scifi-tv', name: '美剧 · 科幻奇幻', desc: '《黑镜》《权力的游戏》《怪奇物语》……脑洞大开的高分剧集', tags: ['west', 'scifi'], max: 40,
        get: async () => oneSeason(pick(merge(await rec('tv', { 类型: '科幻', 形式: '电视剧', 地区: '欧美' }, '电视剧,欧美,科幻'),
            await rec('tv', { 类型: '奇幻', 形式: '电视剧', 地区: '欧美' }, '电视剧,欧美,奇幻')), { reg: /美国|英国/, minS: 8.5, minN: 20000 })) },
    { key: 'cn-war-movie', name: '华语战争片', desc: '《鬼子来了》《集结号》《八佰》……华语战争电影', tags: ['cn', 'war'], max: 40,
        get: M({ 类型: '战争', 地区: '华语' }, '华语,战争', { reg: /中国大陆|中国香港|中国台湾/, notGen: NOT_MAIN, minS: 7, minN: 10000 }) },
    { key: 'war-movie', name: '欧美战争片', desc: '《拯救大兵瑞恩》《辛德勒的名单》《1917》……高分战争片', tags: ['war', 'west'], max: 40,
        get: M({ 类型: '战争', 地区: '欧美' }, '欧美,战争', { notGen: NOT_MAIN, minS: 7.8, minN: 30000 }) },
    { key: 'horror', name: '高分恐怖惊悚片', desc: '胆小慎入:豆瓣高分恐怖、惊悚电影', tags: ['horror'], max: 40, get: () => movies(/恐怖|惊悚/) },
    { key: 'tmdb-zombie', name: '丧尸末日片', desc: '丧尸围城、末日求生:欧美丧尸 / 末日电影', tags: ['west', 'horror'], max: 40, get: KW(['zombie', 'post-apocalyptic future']) },
    { key: 'tmdb-space', name: '太空探索电影', desc: '飞出地球:欧美太空题材电影', tags: ['west', 'scifi'], max: 40, get: KW(['space travel', 'outer space']) },
    { key: 'bgm-movie-top', name: 'Bangumi 高分动画电影', desc: '番组计划(bgm.tv)排名最高的动画电影 / 剧场版', tags: ['jp', 'anime', 'classic'], max: 50, get: () => bgm(3, 2000, 2) },
    { key: 'jp-healing', name: '温暖治愈日剧', desc: '没有凶案、没有反转,看完心里暖暖的高分日剧', tags: ['jp', 'healing'], max: 40,
        get: async () => (await douban('doulist', '3151243')).items.filter((x) => x.ty === 'tv' && (x.s || 0) >= 8.3).filter(hasGen(/家庭|喜剧|爱情/)).filter(notGen(/悬疑|犯罪|惊悚|恐怖|动作|战争/)).sort(byScore) },
    { key: 'uk-tv', name: '高分英剧', desc: '《神探夏洛克》《唐顿庄园》《黑镜》……英剧精选', tags: ['west'], max: 40,
        get: T({ 形式: '电视剧', 地区: '英国' }, '电视剧,英国', { reg: /英国/, minS: 8.5, minN: 10000 }) },
    { key: 'kr-crime-tv', name: '韩剧 · 悬疑犯罪', desc: '《信号》《秘密森林》《黑暗荣耀》……韩国罪案悬疑剧', tags: ['kr', 'suspense', 'crime'], max: 40,
        get: async () => oneSeason(pick(merge(await rec('tv', { 类型: '悬疑', 形式: '电视剧', 地区: '韩国' }, '电视剧,韩国,悬疑'),
            await rec('tv', { 类型: '犯罪', 形式: '电视剧', 地区: '韩国' }, '电视剧,韩国,犯罪')), { reg: /韩国/, minS: 8, minN: 10000 })) },
    { key: 'tmdb-truestory', name: '真实事件改编', desc: '真人真事改编的欧美电影', tags: ['west', 'classic'], max: 40, get: KW(['based on true story']) },
    { key: 'tmdb-ww2', name: '二战电影', desc: '诺曼底、敦刻尔克、集中营……欧美二战题材电影', tags: ['west', 'war'], max: 40, get: KW(['world war ii']) },
    { key: 'tmdb-serialkiller', name: '连环杀手惊悚片', desc: '《沉默的羔羊》《七宗罪》《十二宫》……', tags: ['west', 'crime', 'horror'], max: 40, get: KW(['serial killer']) },
    { key: 'tmdb-courtroom', name: '法庭律政片', desc: '庭审交锋、绝地翻案:欧美法庭电影', tags: ['west', 'crime'], max: 40, get: KW(['courtroom']) },
    { key: 'tmdb-ai', name: '人工智能与机器人', desc: 'AI 觉醒、机器人、仿生人:欧美科幻电影', tags: ['west', 'scifi'], max: 40, get: KW(['artificial intelligence (a.i.)', 'robot']) },
    { key: 'tmdb-christmas', name: '圣诞节电影', desc: '圣诞夜一家人一起看的欧美电影', tags: ['west', 'family'], max: 40, get: KW(['christmas']) },
    { key: 'in-movie', name: '高分印度电影', desc: '《三傻大闹宝莱坞》《摔跤吧!爸爸》……又哭又笑的印度电影', tags: ['classic'], max: 40,
        get: M({ 地区: '印度' }, '印度', { reg: /印度/, notGen: NOT_MAIN, minS: 7.5, minN: 20000 }) },
    { key: 'family-movie', name: '合家欢电影', desc: '一家人一起看也不尴尬的高分电影', tags: ['family', 'healing'], max: 40,
        get: M({ 类型: '家庭' }, '家庭', { notGen: /恐怖|惊悚|情色|犯罪|短片|同性/, minS: 8, minN: 100000 }) },
    { key: 'biography', name: '高分传记片', desc: '真人真事改编的高分电影', tags: ['classic'], max: 40,
        get: M({ 类型: '传记' }, '传记', { notGen: NOT_MAIN, minS: 8, minN: 50000 }) },
    { key: 'musical', name: '音乐歌舞片', desc: '《爱乐之城》《波西米亚狂想曲》《放牛班的春天》……', tags: ['romance', 'healing'], max: 40,
        get: async () => pick(merge(await rec('movie', { 类型: '音乐' }, '音乐'), await rec('movie', { 类型: '歌舞' }, '歌舞')), { notGen: NOT_MAIN, minS: 7.8, minN: 50000 }) },
    { key: 'disaster', name: '灾难片', desc: '地震、海啸、病毒、末日:看着过瘾的灾难电影', tags: ['action'], max: 40,
        get: M({ 类型: '灾难' }, '灾难', { notGen: NOT_MAIN, minS: 6.8, minN: 50000 }) },
    { key: 'doc', name: '高分纪录片', desc: '自然、人文、历史,豆瓣高分纪录片', tags: ['doc'], max: 40, get: async () => (await douban('doulist', '947900', 400)).items.filter((x) => (x.s || 0) >= 8.5).sort(byScore) },
    { key: 'cn-doc-tv', name: '国产纪录片', desc: '《舌尖上的中国》《我在故宫修文物》《河西走廊》……', tags: ['cn', 'doc'], max: 40,
        get: T({ 形式: '纪录片', 地区: '中国大陆' }, '纪录片,中国大陆', { reg: /中国大陆/, minS: 8.5, minN: 10000 }) },
    { key: 'hidden-gems', name: '冷门高分佳作', desc: '9 分以上、评分人数不到一万的冷门好片', tags: ['hidden'], max: 60,
        get: async () => (await douban('doulist', '138161606')).items },
];

// ---------- TMDB 海报 ----------
function tmdbKey() {
    if (process.env.TMDB_API_KEY) return process.env.TMDB_API_KEY.trim();
    const f = path.join(ROOT, '.env');
    if (!fs.existsSync(f)) return '';
    let v = '';
    for (const l of fs.readFileSync(f, 'utf8').replace(/^﻿/, '').split(/\r?\n/)) {
        const m = /^\s*TMDB_API_KEY\s*=\s*(.*)$/.exec(l);
        if (m) v = m[1].trim().replace(/^(['"])(.*)\1$/, '$2');   // 同名取最后一个
    }
    return v;
}
async function tmdb(key, p, params, tries) {
    const r = await axios.get('https://api.themoviedb.org/3' + p, { params: Object.assign({ api_key: key }, params), timeout: 15000, validateStatus: () => true }).catch((e) => ({ status: 0, err: e }));
    if ((r.status === 429 || r.status === 0) && (tries || 0) < 3) { await sleep(2000); return tmdb(key, p, params, (tries || 0) + 1); }
    return r.status === 200 ? r.data : null;
}
// 一部片 → { pp, tm };先按类型 + 年份搜,再不带年份,最后 multi;拿不准就空着(线上后台再补)
async function posterOf(key, it) {
    const isTv = it.ty !== 'movie', q = split(it.t).raw || it.t;
    const tries = [
        [isTv ? '/search/tv' : '/search/movie', it.y ? (isTv ? { first_air_date_year: it.y } : { year: it.y }) : null],
        [isTv ? '/search/tv' : '/search/movie', {}],
        ['/search/multi', {}],
    ];
    for (const [p, extra] of tries) {
        if (!extra) continue;
        const d = await tm(p, Object.assign({ query: q, language: 'zh-CN', include_adult: 'false' }, extra)).catch(() => null);   // 走缓存:再跑不重复问
        const res = (d && d.results) || [];
        const pp = pickTmdb(it, res);
        if (pp) { const r = res.find((x) => x.poster_path === pp); return { pp, tm: r && r.id }; }
    }
    return null;
}
async function addPosters(lists) {
    const key = tmdbKey();
    if (!key) { console.log('! 没有 TMDB_API_KEY,不配海报'); return; }
    const all = new Map();
    for (const l of lists) for (const it of l.items) { if (it.pp) continue; const k = it.t + '|' + (it.y || '') + '|' + it.ty; if (!all.has(k)) all.set(k, []); all.get(k).push(it); }   // TMDB 来的本来就有
    const keys = [...all.keys()];
    let i = 0, hit = 0;
    const worker = async () => {
        while (i < keys.length) {
            const k = keys[i++], its = all.get(k);
            let r = null;
            try { r = await posterOf(key, its[0]); } catch (e) { r = null; }
            if (r) { hit++; for (const it of its) { it.pp = r.pp; if (r.tm) it.tm = r.tm; } }
            await sleep(120);
        }
    };
    await Promise.all([worker(), worker(), worker(), worker()]);
    console.log(`TMDB 海报:${hit} / ${keys.length} 部配上了`);
}

const out = { v: 2, built: new Date().toISOString().slice(0, 10), lists: [] };
for (const s of SEEDS) {
    let items;
    try { items = await s.get(); } catch (e) { console.log('✗ ' + s.key + ':', e.message); if (/拒绝|refused|4\d\d/.test(e.message)) process.exit(1); continue; }
    const seen = new Set(), list = [];
    for (const x of items) {
        const k = x.db || x.t + '|' + x.y;
        if (seen.has(k)) continue;
        seen.add(k);
        const it = { t: x.t };
        if (x.y) it.y = x.y;
        it.ty = x.ty;
        if (x.db) it.db = x.db;
        if (x.s) it.s = x.s;   // 只放豆瓣分(网页上写「豆瓣 x.x」);TMDB / Bangumi 的分不放
        if (x.tm) it.tm = x.tm;
        if (x.pp) it.pp = x.pp;
        list.push(it);
        if (list.length >= (s.max || 50)) break;
    }
    console.log(`${list.length >= 12 ? '✓' : '!'} ${s.key} ${s.name}: ${list.length} 部  ${list.slice(0, 8).map((x) => x.t + (x.y ? '(' + x.y + ')' : '') + (x.s ? ' ' + x.s : '')).join(' / ')}`);
    out.lists.push(Object.assign({ key: s.key, name: s.name, desc: s.desc, tags: s.tags }, s.auto ? { auto: s.auto } : {}, { items: list }));
}
if (!DRY && !NO_TMDB) await addPosters(out.lists);
if (!DRY) {
    const f = path.join(ROOT, 'lib/hot-playlists/seeds.json');
    fs.writeFileSync(f, JSON.stringify(out, null, 0).replace(/\},\{"key"/g, '},\n{"key"').replace('"lists":[{', '"lists":[\n{') + '\n');
    console.log('写好了', path.relative(ROOT, f), '·', out.lists.length, '个片单');
}
