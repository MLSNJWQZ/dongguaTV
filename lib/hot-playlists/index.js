'use strict';
// 🔥 热门片单:首页「热门片单」一排 + 片单广场。来源三种:
//   · seed   内置种子(seeds.json,从豆瓣公开榜单 / 豆列整理好存进代码,见 scripts/hot-playlists-seed.mjs;线上平时不抓豆瓣)
//   · import 站长后台贴豆瓣豆列 / 榜单链接导入(一次最多 100 部,进待审核)
//   · user   用户把自己的片单(lib/playlists,同步账号才有)投稿上来,存的是投稿那一刻的快照;站长通过才上首页
// 每部片都去站内片库(title-index)对一遍:对上了换成站内的片名(点了按片名搜索,能播);对不上的首页不显示;
//   片库没爬完 / 没开(names 回 null)= 不知道,照常显示。海报只用 TMDB 的路径(pp),绝不存 / 显示外链
//   (首页和后台显示外链 = 把看的人的 IP 送给投稿的人)。
// 固定一套标签(TAGS),每个片单 0~3 个;首页那一排上面一行标签能筛,片单广场整页按标签看。
// 所有入口都吞异常:这里坏了只是首页少一排,绝不能拖垮首页 / 播放。
const crypto = require('crypto');
const { split, sameTitle } = require('../related');
const douban = require('./douban');
const feeds = require('./feeds');

// 顺序 = 首页标签那一排的顺序(只显示有片单的标签)
const TAGS = [
    ['cn', '国产'], ['comedy', '喜剧'], ['suspense', '悬疑'], ['crime', '犯罪'], ['romance', '爱情'], ['action', '动作'],
    ['scifi', '科幻'], ['anime', '动画'], ['costume', '古装武侠'], ['family', '家庭'], ['war', '战争'], ['horror', '恐怖惊悚'],
    ['healing', '治愈'], ['doc', '纪录片'], ['variety', '综艺'], ['hk', '香港'], ['tw', '台湾'], ['jp', '日本'], ['kr', '韩国'], ['west', '欧美'],
    ['classic', '高分经典'], ['hidden', '冷门佳作'],
];
const TAG_SET = new Set(TAGS.map((t) => t[0]));
const TAGS_OUT = TAGS.map(([k, l]) => ({ k, l }));

const DEF = {
    minItems: 5,              // 投稿至少几部
    maxItems: 100,            // 快照最多收几部
    minShow: 4,               // 首页至少能显示几部才上
    maxTags: 3,
    pendingMax: 3,            // 每人同时最多几个在审核
    dailyMax: 5,              // 每人每天最多投几次(重投也算)
    writePerMin: 10,          // 每个令牌每分钟最多写几次
    nameMax: 40, descMax: 200, reasonMax: 200, titleMax: 100,
    hitTtl: 30 * 86400e3,     // 对上了:30 天后再核一次(资源站下架)
    missTtl: 3 * 86400e3,     // 没对上:3 天后再查(新片上了)
    unknownTtl: 6 * 3600e3,   // 片库不能用:6 小时后再试
    posterMissTtl: 7 * 86400e3,
    // 海报:每轮 30 部、每部隔 0.2 秒(TMDB 限速宽得多);每个片单先补前 coverFirst 部(首页拼图封面),再补其余的
    tickMs: 15e3, scanMs: 10 * 60e3, matchPerTick: 200, posterPerTick: 30, posterGapMs: 200, coverFirst: 4,
    openDedupeMs: 6 * 3600e3, boardTtlMs: 60e3,
    importMax: 100, doubanGapMs: 2500,
    autoMs: 24 * 3600e3,      // 自动更新的片单(B站热播榜 / Bangumi 本季新番)一天刷新一次
    autoRetryMs: 3600e3,      // 失败了一小时后再试(这期间沿用上次的内容)
    autoMax: 30, autoMin: 8,  // 最多收几部 / 少于几部当没拿到(不覆盖)
};
const ID_RE = /^hp[a-z0-9]{8}$/;
const UID_RE = /^[A-Za-z0-9_-]{12}$/;   // lib/playlists 的片单 id
const STATUSES = ['pending', 'approved', 'rejected', 'removed'];
const CTRL_RE = /[\u0000-\u001f\u007f]/g;
const clean = (v, n) => String(v == null ? '' : v).replace(CTRL_RE, ' ').replace(/\s+/g, ' ').trim().slice(0, n);
const nfkc = (s) => String(s == null ? '' : s).normalize('NFKC').replace(/\p{Cf}+/gu, '').trim();
const nk = (s) => nfkc(s).toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '').slice(0, 120);
const SKIP_RE = /解说|预告|花絮/;
const newId = () => 'hp' + crypto.randomBytes(4).toString('hex');
const parse = (s, d) => { try { const o = JSON.parse(s); return o == null ? d : o; } catch (e) { return d; } };

// ---------- 纯函数(测试直接调) ----------
// TMDB 海报 → '/文件名.jpg';别的一律 ''(image.tmdb.org 完整地址、站内 /api/tmdb-image/<尺寸>/<文件> 都认)
function tmdbPath(v) {
    const s = String(v || '').trim();
    if (/^\/[A-Za-z0-9]+\.(?:jpg|jpeg|png|webp)$/i.test(s)) return s;
    const m = /^(?:https?:\/\/image\.tmdb\.org\/t\/p|\/api\/tmdb-image)\/[A-Za-z0-9]+\/([A-Za-z0-9]+\.(?:jpg|jpeg|png|webp))$/i.exec(s);
    return m ? '/' + m[1] : '';
}
function normTags(v, max) {
    const out = [];
    for (const k of Array.isArray(v) ? v : typeof v === 'string' ? v.split(',') : []) {
        const t = String(k || '').trim();
        if (TAG_SET.has(t) && !out.includes(t)) out.push(t);
        if (out.length >= (max || DEF.maxTags)) break;
    }
    return out;
}
// 快照里的一部:{ t, y?, ty?, ot?, tm?, pp?, s?, db? };不合格 → null
function snapItem(x) {
    if (!x || typeof x !== 'object' || Array.isArray(x)) return null;
    const t = clean(x.t, DEF.titleMax);
    if (!t) return null;
    const o = { t };
    const y = String(x.y == null ? '' : x.y).trim();
    if (/^(19|20)\d{2}$/.test(y)) o.y = y;
    if (typeof x.ty === 'string' && /^[a-z]{1,12}$/.test(x.ty)) o.ty = x.ty;
    const ot = clean(x.ot, DEF.titleMax);
    if (ot && ot !== t) o.ot = ot;
    const tm = Number(x.tm);
    if (Number.isInteger(tm) && tm > 0 && tm < 1e9) o.tm = tm;
    const pp = tmdbPath(x.pp || x.p);
    if (pp) o.pp = pp;
    const s = Number(x.s);
    if (s > 0 && s <= 10) o.s = Math.round(s * 10) / 10;
    if (typeof x.db === 'string' && /^\d{4,12}$/.test(x.db)) o.db = x.db;
    return o;
}
function snapItems(arr, max) {
    const out = [], seen = new Set();
    for (const r of Array.isArray(arr) ? arr : []) {
        const it = snapItem(r);
        if (!it) continue;
        const k = nk(it.t) + '|' + (it.y || '');
        if (seen.has(k)) continue;
        seen.add(k);
        out.push(it);
        if (out.length >= (max || DEF.maxItems)) break;
    }
    return out;
}
// 对片库 / 海报结果的缓存键:同名不同年(翻拍)海报不一样,要分开
const titleKey = (it) => nk(it.t) + '|' + (it.y || '') + '|' + (it.ty || '');
// 片库(names 回的片名)里找这部:一模一样的优先,其次名字最短的同名(少带「粤语版」之类);null = 片库不能用
function pickName(t, names) {
    if (!Array.isArray(names)) return null;
    const tt = nfkc(t);
    const same = names.filter((n) => typeof n === 'string' && !SKIP_RE.test(n) && sameTitle(n, t));
    return same.find((n) => nfkc(n) === tt) || same.sort((a, b) => a.length - b.length)[0] || '';
}
// TMDB 搜索结果里挑这部:片名一样 / 年份差 ≤1 / 类型对,至少要片名一样或年份对得上
function pickTmdb(it, results) {
    const want = split(it.t), y = +it.y || 0;
    const isTv = it.ty && it.ty !== 'movie';
    let best = null, bestScore = 0;
    for (const r of Array.isArray(results) ? results : []) {
        if (!r || r.adult || !r.poster_path || (r.media_type && r.media_type !== 'movie' && r.media_type !== 'tv')) continue;
        const name = r.title || r.name || '', oname = r.original_title || r.original_name || '';
        const ry = +String(r.release_date || r.first_air_date || '').slice(0, 4) || 0;
        const same = (!!want.base && split(name).base === want.base) || (!!oname && split(oname).base === want.base);
        const yearOk = !!y && !!ry && Math.abs(ry - y) <= 1;
        if (!same && !yearOk) continue;
        const typeOk = !r.media_type || (r.media_type === 'tv') === !!isTv;
        const sc = (same ? 4 : 0) + (yearOk ? 3 : 0) + (typeOk ? 2 : 0);
        if (sc > bestScore) { best = r; bestScore = sc; }
    }
    return best && bestScore >= 5 ? best.poster_path : '';
}

// 粘贴的片名(站长从小红书 / 抖音之类看到的片单,复制下来一行一部)→ 条目。
//   认:行首序号「1.」「2、」「-」;《片名》(一行几个也行);年份「(1993)」「1993」;后面的「豆瓣 9.1」「9.1分」之类丢掉
function parsePasted(text, max) {
    const out = [], seen = new Set();
    const push = (t, y) => {
        const name = clean(String(t || '').replace(/^[\s"'“”「」『』【】\[\]]+|[\s"'“”「」『』【】\[\]:：,，.。;；!！]+$/g, ''), DEF.titleMax);
        if (!name || name.length > 30 || !/[\p{Script=Han}A-Za-z0-9]/u.test(name)) return;
        const k = nk(name) + '|' + (y || '');
        if (!nk(name) || seen.has(k)) return;
        seen.add(k);
        const o = { t: name };
        if (y) o.y = y;
        out.push(o);
    };
    for (let line of String(text || '').split(/\r?\n/)) {
        if (out.length >= (max || DEF.maxItems)) break;
        line = line.replace(CTRL_RE, ' ').trim();
        if (!line) continue;
        const books = [...line.matchAll(/《([^《》]{1,40})》\s*[(（]?\s*((?:19|20)\d{2})?/g)];
        if (books.length) { for (const m of books) push(m[1], m[2] || ''); continue; }
        line = line.replace(/^(?:\d{1,3}\s*[.、)）:：]|[-*•·●▪]|top\s*\d{1,3}[.、:：]?)\s*/i, '');
        line = line.replace(/(?:豆瓣|评分|douban)\s*[:：]?\s*\d(?:\.\d)?\s*分?/gi, ' ').replace(/\s\d\.\d\s*分?\s*$/, ' ').trim();
        let y = '';
        const ym = /[(（\s]\s*((?:19|20)\d{2})\s*(?:年)?\s*[)）]?\s*$/.exec(' ' + line);
        if (ym) { y = ym[1]; line = (' ' + line).slice(0, ym.index).trim(); }
        line = line.replace(/[(（][^()（）]*[)）]\s*$/, '').trim();
        push(line, y);
    }
    return out;
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS hot_playlists (
    id TEXT PRIMARY KEY, kind TEXT NOT NULL, src TEXT NOT NULL DEFAULT '', user_token TEXT NOT NULL DEFAULT '',
    name TEXT NOT NULL, descr TEXT NOT NULL DEFAULT '', tags TEXT NOT NULL DEFAULT '', items TEXT NOT NULL DEFAULT '[]',
    status TEXT NOT NULL, reason TEXT NOT NULL DEFAULT '', sort INTEGER NOT NULL DEFAULT 0, opens INTEGER NOT NULL DEFAULT 0,
    ip_hash TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, reviewed_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS idx_hpl_status ON hot_playlists(status, sort);
CREATE INDEX IF NOT EXISTS idx_hpl_user ON hot_playlists(user_token, kind);
CREATE TABLE IF NOT EXISTS hot_pl_titles (
    k TEXT PRIMARY KEY, q TEXT NOT NULL DEFAULT '', st INTEGER NOT NULL DEFAULT 0, at INTEGER NOT NULL DEFAULT 0,
    pp TEXT NOT NULL DEFAULT '', pat INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS hot_pl_settings (k TEXT PRIMARY KEY, v TEXT);
CREATE TABLE IF NOT EXISTS hot_pl_submits (user_token TEXT NOT NULL, at INTEGER NOT NULL);
CREATE INDEX IF NOT EXISTS idx_hpl_sub ON hot_pl_submits(user_token, at);
`;

function createHotPlaylists(deps) {
    deps = deps || {};
    const C = Object.assign({}, DEF, deps.opts || {});
    const now = typeof deps.now === 'function' ? deps.now : Date.now;
    const sleep = deps.sleep || ((ms) => new Promise((r) => { const t = setTimeout(r, ms); if (t.unref) t.unref(); }));
    const log = deps.log || ((...a) => console.warn('[HotPl]', ...a));
    const dbOf = () => { try { return deps.db ? (deps.db() || null) : null; } catch (e) { return null; } };
    const enabled = () => { try { return !!dbOf() && (deps.enabled ? !!deps.enabled() : true); } catch (e) { return false; } };
    const tokenOk = (t) => { try { return typeof t === 'string' && !!t && !!(deps.tokenOk && deps.tokenOk(t)); } catch (e) { return false; } };
    const isBanned = (t) => { try { return !!(deps.isBanned && deps.isBanned(t)); } catch (e) { return false; } };
    const authRequired = () => { try { return deps.authRequired ? !!deps.authRequired() : true; } catch (e) { return true; } };
    const adminOk = (req) => { try { return !!(deps.adminOk && deps.adminOk(req)); } catch (e) { return false; } };
    const seeds = (() => { try { return deps.seeds || require('./seeds.json'); } catch (e) { return { v: 0, lists: [] }; } })();
    const warnAt = {};
    const warn = (tag, e) => { const t = Date.now(); if (!warnAt[tag] || t - warnAt[tag] > 60e3) { warnAt[tag] = t; log(tag + ':', e && e.message || e); } };

    // ---------- 库 ----------
    const inited = new WeakSet();
    let stmtDb = null;
    const stmts = new Map();
    const q = (d, sql) => {
        if (d !== stmtDb) { stmts.clear(); stmtDb = d; titles.clear(); titlesLoaded = false; }
        let s = stmts.get(sql);
        if (!s) { s = d.prepare(sql); stmts.set(sql, s); }
        return s;
    };
    function getDb() {
        const d = dbOf();
        if (d && !inited.has(d)) { d.exec(SCHEMA); inited.add(d); seed(d); seedPosters(d); }
        return d;
    }
    const setting = (d, k) => { const r = q(d, 'SELECT v FROM hot_pl_settings WHERE k = ?').get(k); return r ? r.v : null; };
    const setSetting = (d, k, v) => {
        if (v === null) q(d, 'DELETE FROM hot_pl_settings WHERE k = ?').run(k);
        else q(d, 'INSERT INTO hot_pl_settings (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v').run(k, String(v));
    };

    // 种子:按 key 记加过哪些(站长删掉的不会再自动加回来);seeds.json 里新出现的 key 才加,排在已有的后面
    function seed(d) {
        try {
            const lists = Array.isArray(seeds.lists) ? seeds.lists : [];
            if (!lists.length) return;
            const done = new Set(parse(setting(d, 'seed_keys') || '[]', []));
            const fresh = lists.filter((l) => l && typeof l.key === 'string' && !done.has(l.key));
            if (!fresh.length) return;
            const t = now();
            d.transaction(() => {
                let sort = (q(d, "SELECT MAX(sort) m FROM hot_playlists WHERE status = 'approved'").get().m || 0);
                for (const l of fresh) {
                    const items = snapItems(l.items, C.maxItems);
                    const name = clean(l.name, C.nameMax);
                    done.add(l.key);
                    if (!name || !items.length) continue;
                    q(d, `INSERT INTO hot_playlists (id, kind, src, name, descr, tags, items, status, sort, created_at, updated_at, reviewed_at)
                        VALUES (?, 'seed', ?, ?, ?, ?, ?, 'approved', ?, ?, ?, ?)`)
                        .run(newId(), l.key, name, clean(l.desc, C.descMax), normTags(l.tags).join(','), JSON.stringify(items), ++sort, t, t, t);
                }
                setSetting(d, 'seed_keys', JSON.stringify([...done]));
                // 站长没在后台排过序:内置片单按 seeds.json 的顺序排(网友 / 导入的片单在前面,保持原来的先后)
                if (setting(d, 'admin_sorted') !== '1') {
                    const pos = new Map(lists.map((l, i) => [l.key, i]));
                    const rows = q(d, "SELECT id, kind, src, sort FROM hot_playlists WHERE status = 'approved' ORDER BY sort").all();
                    const rank = (r) => (r.kind === 'seed' && pos.has(r.src) ? 1e6 + pos.get(r.src) : r.sort);
                    rows.sort((a, b) => rank(a) - rank(b)).forEach((r, i) => q(d, 'UPDATE hot_playlists SET sort = ? WHERE id = ?').run(i + 1, r.id));
                }
            })();
            changed();
        } catch (e) { warn('seed', e); }
    }
    // 种子自带的 TMDB 海报(scripts/hot-playlists-seed.mjs 配好的)写进片名缓存:已经加进库的老种子片单也立刻有图,不用等后台慢慢补
    //   每版 seeds.json 只做一次;缓存里已经有海报的不动
    function seedPosters(d) {
        try {
            const ver = String(seeds.built || seeds.v || '');
            if (!ver || setting(d, 'seed_pp') === ver) return;
            loadTitles(d);
            let n = 0;
            d.transaction(() => {
                for (const l of Array.isArray(seeds.lists) ? seeds.lists : []) {
                    for (const x of Array.isArray(l && l.items) ? l.items : []) {
                        const it = snapItem(x);
                        if (!it || !it.pp) continue;
                        const k = titleKey(it), m = titles.get(k);
                        if (m && m.pp) continue;
                        saveTitle(d, k, { pp: it.pp, pat: now() });
                        n++;
                    }
                }
                setSetting(d, 'seed_pp', ver);
            })();
            if (n) changed();
        } catch (e) { warn('seedPosters', e); }
    }

    // ---------- 开关 ----------
    const flag = (k, def) => {
        const d = getDb();
        const v = d ? setting(d, k) : null;
        return { on: v === '1' ? true : v === '0' ? false : !!def, saved: v === '1' ? true : v === '0' ? false : null, default: !!def };
    };
    const boardDefault = () => (deps.boardDefault === undefined ? true : !!(typeof deps.boardDefault === 'function' ? deps.boardDefault() : deps.boardDefault));
    const submitDefault = () => (deps.submitDefault === undefined ? true : !!(typeof deps.submitDefault === 'function' ? deps.submitDefault() : deps.submitDefault));
    const submitPossible = () => { try { return deps.submitPossible ? !!deps.submitPossible() : true; } catch (e) { return false; } };
    let flagsAt = 0, flagsMemo = null;
    function flags() {
        if (flagsMemo && now() - flagsAt < 30e3) return flagsMemo;
        const board = flag('board', boardDefault()), submit = flag('submit', submitDefault());
        flagsMemo = { board, submit };
        flagsAt = now();
        return flagsMemo;
    }
    const boardOn = () => enabled() && flags().board.on;
    const submitOn = () => boardOn() && flags().submit.on && submitPossible();

    // ---------- 对片库 / 海报(后台慢慢查,结果存 hot_pl_titles) ----------
    const titles = new Map();   // k → { q, st, at, pp, pat }
    let titlesLoaded = false;
    function loadTitles(d) {
        if (titlesLoaded) return;
        for (const r of q(d, 'SELECT * FROM hot_pl_titles').all()) titles.set(r.k, r);
        titlesLoaded = true;
    }
    const matchOf = (it) => titles.get(titleKey(it)) || null;
    // st:1 站内有 / 2 没对上 / 0 片库不能用 / -1 还没查
    const stOf = (m) => (m ? m.st : -1);
    function saveTitle(d, k, patch) {
        const cur = titles.get(k) || { k, q: '', st: -1, at: 0, pp: '', pat: 0 };
        const row = Object.assign({}, cur, patch, { k });
        if (row.st < 0) row.st = 0;
        q(d, `INSERT INTO hot_pl_titles (k, q, st, at, pp, pat) VALUES (@k, @q, @st, @at, @pp, @pat)
            ON CONFLICT(k) DO UPDATE SET q = excluded.q, st = excluded.st, at = excluded.at, pp = excluded.pp, pat = excluded.pat`).run(row);
        titles.set(k, row);
    }
    let indexOk = null;   // 片库上一次问的结果:true 能用 / false 不能用(没爬完、没开)/ null 还没问过
    async function matchTitle(t) {
        if (!deps.titleNames) { indexOk = false; return { st: 0, q: '' }; }
        const s = split(t);
        if (!s.base) return { st: 2, q: '' };
        let names = null;
        try { names = await deps.titleNames(s.base); } catch (e) { names = null; }
        indexOk = Array.isArray(names);
        const n = pickName(t, names);
        if (n === null) return { st: 0, q: '' };
        return n ? { st: 1, q: n } : { st: 2, q: '' };
    }
    async function posterOf(it) {
        if (!deps.tmdbGet) return '';
        if (it.tm) {
            const d = await deps.tmdbGet('/' + (it.ty === 'movie' ? 'movie' : 'tv') + '/' + it.tm, { language: 'zh-CN' });
            if (d && d.poster_path) return d.poster_path;
        }
        const s = split(it.t);
        const d = await deps.tmdbGet('/search/multi', { query: s.raw || it.t, language: 'zh-CN', include_adult: 'false' });
        return pickTmdb(it, d && d.results);
    }
    const ttlOf = (m) => (m.st === 1 ? C.hitTtl : m.st === 2 ? C.missTtl : C.unknownTtl);
    // 🔄 自动更新的片单:seeds.json 里带 auto 的(feeds.js);每轮最多刷新一个,一天一次;站长下架 / 删掉的不刷
    const autoSrc = new Map((Array.isArray(seeds.lists) ? seeds.lists : []).filter((l) => l && l.key && feeds.parseSrc(l.auto)).map((l) => [l.key, l.auto]));
    async function refreshAuto(d) {
        if (!autoSrc.size || !deps.httpGet) return;
        const t = now();
        for (const r of q(d, "SELECT id, src FROM hot_playlists WHERE kind = 'seed' AND status = 'approved'").all()) {
            const src = autoSrc.get(r.src);
            if (!src) continue;
            const due = Number(setting(d, 'auto_at:' + r.src) || 0);
            if (t < due) continue;
            let items = null;
            try { items = snapItems(await feeds.fetchFeed(src, deps.httpGet, C.autoMax), C.autoMax); } catch (e) { warn('auto ' + src, e); }
            if (items && items.length >= C.autoMin) {
                q(d, 'UPDATE hot_playlists SET items = ?, updated_at = ? WHERE id = ?').run(JSON.stringify(items), t, r.id);
                setSetting(d, 'auto_at:' + r.src, t + C.autoMs);
                changed(true);
            } else setSetting(d, 'auto_at:' + r.src, t + C.autoRetryMs);
            return;   // 一轮只刷一个
        }
    }
    let scanAt = 0, ticking = false, timer = null, stopped = false;
    let workMatch = [], workPoster = [];
    function scan(d) {
        loadTitles(d);
        const t = now(), seenM = new Set(), seenP = new Set();
        workMatch = []; workPoster = [];
        const covers = [], rest = [];   // 海报先补每个片单的前几部(首页拼图封面),再补其余的
        for (const r of q(d, "SELECT items FROM hot_playlists WHERE status IN ('pending', 'approved', 'removed') ORDER BY (status = 'approved') DESC, sort").all()) {
            let shown = 0;
            for (const it of parse(r.items, [])) {
                if (!it || !it.t) continue;
                const k = titleKey(it), m = titles.get(k);
                if (!seenM.has(k) && (!m || m.at <= 0 || t - m.at > ttlOf(m))) { seenM.add(k); workMatch.push(it); }
                if (m && m.st === 2) continue;   // 站内没有的首页不显示,不占封面位置
                const cover = shown++ < C.coverFirst;
                if (!it.pp && !seenP.has(k) && deps.tmdbGet && (!m || (!m.pp && t - (m.pat || 0) > C.posterMissTtl))) { seenP.add(k); (cover ? covers : rest).push(it); }
            }
        }
        workPoster = covers.concat(rest);
        scanAt = t;
    }
    async function tick() {
        if (ticking || stopped) return;
        ticking = true;
        try {
            if (!enabled()) return;
            const d = getDb();
            if (!d) return;
            await refreshAuto(d);
            if (!workMatch.length && !workPoster.length && now() - scanAt > C.scanMs) scan(d);
            let did = 0;
            for (let i = 0; i < C.matchPerTick && workMatch.length; i++) {
                const it = workMatch.shift();
                const r = await matchTitle(it.t);
                saveTitle(d, titleKey(it), { q: r.q, st: r.st, at: now() });
                did++;
            }
            for (let i = 0; i < C.posterPerTick && workPoster.length; i++) {
                const it = workPoster.shift();
                const m = titles.get(titleKey(it));
                if (m && (m.st === 2 || m.pp)) continue;   // 站内没有的不配海报(首页不显示)
                let pp = '';
                try { pp = await posterOf(it); } catch (e) { warn('tmdb', e); workPoster.unshift(it); break; }   // TMDB 忙:下一轮再来
                saveTitle(d, titleKey(it), { pp: tmdbPath(pp), pat: now() });
                did++;
                await sleep(C.posterGapMs);
            }
            if (did) changed();
        } catch (e) { warn('tick', e); }
        finally { ticking = false; }
    }
    function start() {
        if (timer || stopped) return;
        const loop = () => { timer = setTimeout(async () => { await tick(); if (!stopped) loop(); }, C.tickMs); if (timer.unref) timer.unref(); };
        setTimeout(() => { tick().finally(loop); }, deps.firstDelayMs == null ? 5000 : deps.firstDelayMs).unref?.();
    }
    function stop() { stopped = true; clearTimeout(timer); }
    // 有改动:首页缓存作废;新片子要尽快去对片库(下一轮就扫)
    let ver = 0;
    function changed(rescan) { ver++; if (rescan) scanAt = 0; }

    // ---------- 视图 ----------
    const tagsOf = (row) => normTags(String(row.tags || '').split(','));
    // 首页 / 片单页能显示的:对上的换成站内片名;没对上的不要;海报用快照自带的或后台查到的
    function shownItems(row) {
        const out = [];
        for (const it of parse(row.items, [])) {
            if (!it || !it.t) continue;
            const m = matchOf(it), st = stOf(m);
            if (st === 2) continue;
            const o = Object.assign({}, it);
            if (st === 1 && m.q) { if (m.q !== it.t && !o.ot) o.ot = it.t; o.t = m.q; }
            if (!o.pp && m && m.pp) o.pp = m.pp;
            out.push(o);
        }
        return out;
    }
    // 投稿的人删了原片单 / 被封了:首页不显示(快照还在,后台能看)
    function userGone(d, row) {
        if (row.kind !== 'user') return false;
        if (isBanned(row.user_token)) return true;
        try { return !q(d, 'SELECT 1 FROM user_playlists WHERE id = ? AND user_token = ?').get(row.src, row.user_token); }
        catch (e) { return false; }   // 没有片单表(片单功能关了)= 不查
    }
    let board = null;
    function boardView() {
        const d = getDb();
        if (board && board.ver === ver && now() - board.at < C.boardTtlMs) return board.body;
        loadTitles(d);
        const lists = [], used = new Set();
        for (const row of q(d, "SELECT * FROM hot_playlists WHERE status = 'approved' ORDER BY sort, reviewed_at").all()) {
            if (userGone(d, row)) continue;
            const items = shownItems(row);
            if (items.length < C.minShow) continue;
            // 拼图封面:先挑前面片单没用过的海报(高分片单开头都是肖申克 / 盗梦空间这几部,一排封面长得一样);不够 4 张再用重复的
            const pps = items.filter((x) => x.pp).map((x) => x.pp);
            const fresh = pps.filter((p) => !used.has(p));
            const covers = fresh.slice(0, 4).concat(pps.filter((p) => used.has(p))).slice(0, 4);
            covers.forEach((p) => used.add(p));
            lists.push({ id: row.id, name: row.name, desc: row.descr || '', tags: tagsOf(row), n: items.length, covers, by: row.kind === 'user' ? 'user' : 'pick', opens: row.opens || 0, at: row.reviewed_at || row.created_at });
        }
        board = { ver, at: now(), body: lists };
        return lists;
    }
    function detail(id) {
        const d = getDb();
        if (typeof id !== 'string' || !ID_RE.test(id)) return null;
        loadTitles(d);
        const row = q(d, "SELECT * FROM hot_playlists WHERE id = ? AND status = 'approved'").get(id);
        if (!row || userGone(d, row)) return null;
        const items = shownItems(row);
        if (items.length < C.minShow) return null;
        return { id: row.id, name: row.name, desc: row.descr || '', tags: tagsOf(row), by: row.kind === 'user' ? 'user' : 'pick', n: items.length, opens: row.opens || 0,
            created_at: row.created_at, updated_at: row.updated_at, items };
    }
    const opened = new Map();
    function countOpen(id, ipH) {
        try {
            const k = id + '|' + (ipH || ''), t = now(), last = opened.get(k);
            if (last && t - last < C.openDedupeMs) return;
            if (opened.size > 20000) opened.clear();
            opened.set(k, t);
            q(getDb(), 'UPDATE hot_playlists SET opens = opens + 1 WHERE id = ?').run(id);
        } catch (e) { warn('open', e); }
    }
    function adminRow(row) {
        const items = parse(row.items, []).filter((x) => x && x.t).map((it) => {
            const m = matchOf(it);
            const o = { t: it.t, q: m && m.st === 1 ? m.q : '', y: it.y || '', ty: it.ty || '', pp: it.pp || (m && m.pp) || '', st: stOf(m) };
            if (it.s) o.s = it.s;
            if (it.db) o.db = it.db;
            return o;
        });
        const c = (st) => items.filter((x) => x.st === st).length;
        const out = { id: row.id, kind: row.kind, src: row.src, name: row.name, desc: row.descr || '', tags: tagsOf(row), status: row.status, reason: row.reason || '',
            sort: row.sort, opens: row.opens || 0, created_at: row.created_at, updated_at: row.updated_at, reviewed_at: row.reviewed_at || 0,
            n: items.length, matched: c(1), unmatched: c(2), unchecked: c(-1), items };
        if (row.kind === 'user') { out.identity = deps.identity ? String(deps.identity(row.user_token) || '') : ''; out.gone = userGone(getDb(), row); }
        return out;
    }
    const subView = (row) => ({ id: row.id, src: row.src, name: row.name, tags: tagsOf(row), status: row.status, reason: row.reason || '',
        n: parse(row.items, []).length, created_at: row.created_at, updated_at: row.updated_at, reviewed_at: row.reviewed_at || 0 });

    // ---------- 用户投稿 ----------
    const rate = new Map();
    function rateOk(token) {
        const t = now();
        let e = rate.get(token);
        if (!e || t - e.start >= 60e3) { if (!e && rate.size >= 50000) rate.clear(); e = { start: t, n: 0 }; rate.set(token, e); }
        return ++e.n <= C.writePerMin;
    }
    function submit(token, b, ipH) {
        if (!submitOn()) return { ok: false, error: 'off' };
        const d = getDb();
        const id = typeof b.id === 'string' && UID_RE.test(b.id) ? b.id : '';
        const l = id && deps.userList ? deps.userList(token, id) : null;
        if (!l) return { ok: false, error: 'not_found' };
        const name = clean(l.name, C.nameMax);
        if (!name) return { ok: false, error: 'not_found' };
        const items = snapItems(l.items, C.maxItems);
        if (items.length < C.minItems) return { ok: false, error: 'min', min: C.minItems };
        const tags = normTags(b.tags);
        const t = now();
        let out;
        d.transaction(() => {
            const cur = q(d, "SELECT * FROM hot_playlists WHERE kind = 'user' AND src = ? AND user_token = ?").get(id, token);
            const pend = q(d, "SELECT COUNT(*) n FROM hot_playlists WHERE kind = 'user' AND user_token = ? AND status = 'pending' AND id != ?").get(token, cur ? cur.id : '').n;
            if (pend >= C.pendingMax) { out = { ok: false, error: 'pending_limit', max: C.pendingMax }; return; }
            q(d, 'DELETE FROM hot_pl_submits WHERE at < ?').run(t - 2 * 86400e3);
            const day = q(d, 'SELECT COUNT(*) n FROM hot_pl_submits WHERE user_token = ? AND at > ?').get(token, t - 86400e3).n;
            if (day >= C.dailyMax) { out = { ok: false, error: 'daily', max: C.dailyMax }; return; }
            q(d, 'INSERT INTO hot_pl_submits (user_token, at) VALUES (?, ?)').run(token, t);
            let hid = cur ? cur.id : '';
            if (cur) {
                q(d, `UPDATE hot_playlists SET name = ?, descr = ?, tags = ?, items = ?, status = 'pending', reason = '', ip_hash = ?, updated_at = ? WHERE id = ?`)
                    .run(name, clean(l.desc, C.descMax), tags.join(','), JSON.stringify(items), ipH || '', t, hid);
            } else {
                hid = newId();
                while (q(d, 'SELECT 1 FROM hot_playlists WHERE id = ?').get(hid)) hid = newId();
                q(d, `INSERT INTO hot_playlists (id, kind, src, user_token, name, descr, tags, items, status, ip_hash, created_at, updated_at)
                    VALUES (?, 'user', ?, ?, ?, ?, ?, ?, 'pending', ?, ?, ?)`).run(hid, id, token, name, clean(l.desc, C.descMax), tags.join(','), JSON.stringify(items), ipH || '', t, t);
            }
            out = { ok: true, sub: subView(q(d, 'SELECT * FROM hot_playlists WHERE id = ?').get(hid)) };
        })();
        if (out.ok) changed(true);
        return out;
    }
    function withdraw(token, b) {
        const d = getDb();
        const id = typeof b.id === 'string' && UID_RE.test(b.id) ? b.id : '';
        if (!id) return { ok: false, error: 'not_found' };
        const n = q(d, "DELETE FROM hot_playlists WHERE kind = 'user' AND src = ? AND user_token = ?").run(id, token).changes;
        if (n) changed();
        return { ok: true, removed: n };
    }
    function mine(token) {
        const d = getDb();
        return { ok: true, submit: submitOn(), subs: q(d, "SELECT * FROM hot_playlists WHERE kind = 'user' AND user_token = ? ORDER BY updated_at DESC LIMIT 100").all(token).map(subView) };
    }

    // ---------- 站长 ----------
    function adminList() {
        const d = getDb();
        loadTitles(d);
        const rows = q(d, `SELECT * FROM hot_playlists ORDER BY CASE status WHEN 'pending' THEN 0 WHEN 'approved' THEN 1 ELSE 2 END,
            CASE WHEN status = 'approved' THEN sort ELSE 0 END, updated_at DESC`).all();
        const ti = deps.titleNames ? indexOk : false;
        const f = flags();
        return { settings: { board: f.board, submit: Object.assign({}, f.submit, { possible: submitPossible() }) }, tags: TAGS_OUT, titleIndex: ti, lists: rows.map(adminRow) };
    }
    function adminAct(b) {
        const d = getDb();
        const t = now();
        const act = String(b.action || '');
        if (act === 'order') {
            const ids = (Array.isArray(b.ids) ? b.ids : []).filter((x) => typeof x === 'string' && ID_RE.test(x)).slice(0, 2000);
            d.transaction(() => {
                ids.forEach((id, i) => q(d, "UPDATE hot_playlists SET sort = ? WHERE id = ? AND status = 'approved'").run(i + 1, id));
                setSetting(d, 'admin_sorted', '1');   // 站长排过了:以后加新种子不再按 seeds.json 重排
            })();
            changed();
            return { ok: true };
        }
        const row = typeof b.id === 'string' && ID_RE.test(b.id) ? q(d, 'SELECT * FROM hot_playlists WHERE id = ?').get(b.id) : null;
        if (!row) return { ok: false, error: 'not_found' };
        const edits = () => {
            const set = {};
            if (b.name !== undefined) { const n = clean(b.name, C.nameMax); if (!n) return null; set.name = n; }
            if (b.desc !== undefined) set.descr = clean(b.desc, C.descMax);
            if (b.tags !== undefined) set.tags = normTags(b.tags).join(',');
            return set;
        };
        const apply = (set) => {
            const keys = Object.keys(set);
            if (!keys.length) return;
            q(d, 'UPDATE hot_playlists SET ' + keys.map((k) => k + ' = @' + k).join(', ') + ' WHERE id = @id').run(Object.assign({ id: row.id }, set));
        };
        if (act === 'delete') {
            q(d, 'DELETE FROM hot_playlists WHERE id = ?').run(row.id);
            changed();
            return { ok: true, deleted: true };
        }
        if (act === 'rematch') {
            for (const it of parse(row.items, [])) if (it && it.t) { const k = titleKey(it); q(d, 'DELETE FROM hot_pl_titles WHERE k = ?').run(k); titles.delete(k); }
            changed(true);
            return { ok: true, list: adminRow(row) };
        }
        const set = edits();
        if (!set) return { ok: false, error: 'name' };
        if (act === 'edit') set.updated_at = t;
        else if (act === 'approve') {
            Object.assign(set, { status: 'approved', reason: '', reviewed_at: t });
            // 从待审核 / 驳回来的、或者从没排过序:排到最前(首页那排只显示前 20 个,排最后就看不见了;站长可以再拖);下架再上架的回到原来的位置
            if (row.status !== 'removed' || !row.sort) set.sort = (q(d, "SELECT MIN(sort) m FROM hot_playlists WHERE status = 'approved'").get().m || 1) - 1;
        } else if (act === 'reject') Object.assign(set, { status: 'rejected', reason: clean(b.reason, C.reasonMax), reviewed_at: t });
        else if (act === 'remove') Object.assign(set, { status: 'removed', reviewed_at: t });
        else return { ok: false, error: 'action' };
        apply(set);
        changed(act === 'approve');
        return { ok: true, list: adminRow(q(d, 'SELECT * FROM hot_playlists WHERE id = ?').get(row.id)) };
    }
    function adminSettings(b) {
        const d = getDb();
        for (const k of ['board', 'submit']) {
            if (!(k in b)) continue;
            const v = b[k];
            if (v !== true && v !== false && v !== null) return { ok: false, error: k + ' 只能是 true / false / null' };
            setSetting(d, k, v === null ? null : v ? '1' : '0');
        }
        flagsMemo = null;
        changed();
        const f = flags();
        return { ok: true, settings: { board: f.board, submit: Object.assign({}, f.submit, { possible: submitPossible() }) } };
    }
    let importing = false;
    // 粘贴片名:不连外网,直接进待审核
    function importPasted(b) {
        const name = clean(b.name, C.nameMax);
        if (!name) return { ok: false, error: 'name', message: '给片单起个名字' };
        const items = snapItems(parsePasted(b.text, C.importMax), C.importMax);
        if (!items.length) return { ok: false, error: 'empty', message: '没认出片名:一行一部,比如「霸王别姬 1993」' };
        const d = getDb();
        const t = now();
        let id = newId();
        while (q(d, 'SELECT 1 FROM hot_playlists WHERE id = ?').get(id)) id = newId();
        q(d, `INSERT INTO hot_playlists (id, kind, src, name, descr, tags, items, status, created_at, updated_at)
            VALUES (?, 'import', ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(id, 'paste:' + new Date(t).toISOString().slice(0, 10), name, clean(b.desc, C.descMax), normTags(b.tags).join(','), JSON.stringify(items), t, t);
        changed(true);
        return { ok: true, list: adminRow(q(d, 'SELECT * FROM hot_playlists WHERE id = ?').get(id)), total: items.length };
    }
    async function adminImport(b) {
        if (typeof b.text === 'string' && !b.url) return importPasted(b);
        const ref = douban.parseUrl(b.url);
        if (!ref) return { ok: false, error: 'url', message: '认不出这个链接:要豆瓣豆列(douban.com/doulist/数字)或榜单(m.douban.com/subject_collection/…)' };
        if (!deps.httpGet) return { ok: false, error: 'douban', message: '服务器没法连豆瓣' };
        if (importing) return { ok: false, error: 'busy', message: '上一个还在导入,等它完了再来' };
        importing = true;
        try {
            const max = Math.max(1, Math.min(C.importMax, Number(b.max) || C.importMax));
            let r;
            try { r = await douban.fetchList(ref, { httpGet: deps.httpGet, gapMs: C.doubanGapMs, max, sleep }); }
            catch (e) { return { ok: false, error: e.code === 'empty' ? 'empty' : 'douban', message: e.message }; }
            const items = snapItems(r.items, max);
            if (!items.length) return { ok: false, error: 'empty', message: '这个片单里没有电影 / 剧集' };
            const d = getDb();
            const t = now();
            let id = newId();
            while (q(d, 'SELECT 1 FROM hot_playlists WHERE id = ?').get(id)) id = newId();
            const name = clean(b.name, C.nameMax) || r.title || '豆瓣片单';
            const src = ref.kind === 'collection' ? 'https://m.douban.com/subject_collection/' + ref.id : 'https://www.douban.com/doulist/' + ref.id + '/';
            q(d, `INSERT INTO hot_playlists (id, kind, src, name, descr, tags, items, status, created_at, updated_at)
                VALUES (?, 'import', ?, ?, ?, ?, ?, 'pending', ?, ?)`).run(id, src, name, clean(b.desc, C.descMax) || r.desc, normTags(b.tags).join(','), JSON.stringify(items), t, t);
            changed(true);
            return { ok: true, list: adminRow(q(d, 'SELECT * FROM hot_playlists WHERE id = ?').get(id)), total: r.total };
        } finally { importing = false; }
    }

    // ---------- 路由 ----------
    const bodyOf = (req) => (req.body && typeof req.body === 'object' && !Array.isArray(req.body)) ? req.body : {};
    const wrap = (fn) => async (req, res) => {
        res.set('Cache-Control', 'no-store');
        try { await fn(req, res); }
        catch (e) { warn('route', e); if (!res.headersSent) res.status(500).json({ ok: false, error: 'Database error' }); }
    };
    // 公开接口:整站登录墙开着时要有效令牌
    const readGuard = (req, res) => {
        if (!authRequired()) return false;
        if (!tokenOk(String((req.query && req.query.token) || ''))) { res.status(401).json({ ok: false, error: 'Invalid token' }); return true; }
        return false;
    };
    function userGuard(res, token) {
        if (!tokenOk(token)) { res.status(401).json({ ok: false, error: 'Invalid token' }); return true; }
        if (isBanned(token)) { res.status(403).json({ ok: false, error: 'banned', banned: true }); return true; }
        return false;
    }
    function registerRoutes(app) {
        const wl = deps.writeLimiter ? [deps.writeLimiter] : [];
        const rl = deps.readLimiter ? [deps.readLimiter] : [];
        const adm = (fn) => wrap(async (req, res) => {
            if (!adminOk(req)) return res.status(403).json({ error: 'Forbidden' });
            if (!enabled()) return res.status(503).json({ ok: false, error: 'off', message: '没有 sqlite(或 HOT_PLAYLISTS_DISABLE=1),热门片单用不了' });
            await fn(req, res);
        });
        app.get('/api/hot-playlists', ...rl, wrap((req, res) => {
            if (!boardOn()) return res.json({ enabled: false, submit: false, tags: TAGS_OUT, lists: [] });
            if (readGuard(req, res)) return;
            res.json({ enabled: true, submit: submitOn(), tags: TAGS_OUT, lists: boardView() });
        }));
        app.get('/api/hot-playlists/mine', ...rl, wrap((req, res) => {
            if (!enabled()) return res.json({ ok: true, submit: false, subs: [] });
            const token = String((req.query && req.query.token) || '');
            if (userGuard(res, token)) return;
            res.json(mine(token));
        }));
        app.get('/api/hot-playlists/:id', ...rl, wrap((req, res) => {
            if (!boardOn()) return res.status(404).json({ ok: false, error: 'not_found', enabled: false });
            if (readGuard(req, res)) return;
            const id = String(req.params.id || '');
            const l = detail(id);
            if (!l) return res.status(404).json({ ok: false, error: 'not_found' });
            countOpen(id, deps.ipHash ? deps.ipHash(req) : '');
            res.json({ ok: true, list: l });
        }));
        app.post('/api/hot-playlists/submit', ...wl, wrap((req, res) => {
            if (!enabled()) return res.json({ ok: false, error: 'off' });
            const b = bodyOf(req);
            if (userGuard(res, b.token)) return;
            if (!rateOk(b.token)) return res.status(429).json({ ok: false, error: 'rate' });
            res.json(submit(b.token, b, deps.ipHash ? deps.ipHash(req) : ''));
        }));
        app.post('/api/hot-playlists/withdraw', ...wl, wrap((req, res) => {
            if (!enabled()) return res.json({ ok: false, error: 'off' });
            const b = bodyOf(req);
            if (userGuard(res, b.token)) return;
            if (!rateOk(b.token)) return res.status(429).json({ ok: false, error: 'rate' });
            res.json(withdraw(b.token, b));
        }));
        app.get('/api/admin/hot-playlists', adm((req, res) => { res.json(adminList()); }));
        app.post('/api/admin/hot-playlists', adm((req, res) => { const r = adminAct(bodyOf(req)); res.status(r.ok || r.error !== 'not_found' ? 200 : 404).json(r); }));
        app.post('/api/admin/hot-playlists/settings', adm((req, res) => { const r = adminSettings(bodyOf(req)); res.status(r.ok ? 200 : 400).json(r); }));
        app.post('/api/admin/hot-playlists/import', adm(async (req, res) => { res.json(await adminImport(bodyOf(req))); }));
    }

    setImmediate(() => { try { if (enabled()) getDb(); } catch (e) { warn('schema', e); } });
    return {
        registerRoutes, start, stop, enabled, boardOn, submitOn, tick,
        _ops: { boardView, detail, submit, withdraw, mine, adminList, adminAct, adminSettings, adminImport, countOpen, scan: () => scan(getDb()) },
    };
}

module.exports = { createHotPlaylists, TAGS, normTags, snapItem, snapItems, tmdbPath, pickName, pickTmdb, titleKey, parsePasted, DEF };
