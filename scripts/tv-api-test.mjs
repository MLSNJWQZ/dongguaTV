#!/usr/bin/env node
// 电视版数据层 public/tv/api.js 回归(离线、零网络):
//   node scripts/tv-api-test.mjs
//  ① 移植的纯函数和网页版原文逐条对比(从 public/index.html 原样抽出来跑,两边对不上就是漂移了):
//     splitSameNameWorks / groupedList / parseEpisodes / _epMatchKey / _sourceHasEpisode / getProgressKey(两处 + 拉取合并时的改写)/
//     _slimHistoryItem(+ lib/history-slim)/ DgCatalog.buildQuery + visible / _pickPreferred + _autoPick + availableSources(选线 / 线路顺序)
//  ② 在 vm 里装上真的 core.js + api.js(假 XHR / EventSource / localStorage):配置兜底、登录、扫码、退出、进度 / 历史 / 增量推送 / 拉取合并、
//     收藏、分类浏览、首页排序、流式搜索、测速、直播
//  ③ server.js 的 /api/tv/suggest:<tv-suggest-core> 那段解析 / 清洗函数(用录下来的接口回包),路由位置与 CRLF
//  ④ 详情页 public/tv/detail.js(假 DOM + 假 TV):自动选最快挑的线路不被按延迟换回去、等着的开播不丢也不重复、换线后焦点放回选集
// 改 api.js / detail.js,或改 index.html 里上面那几个函数后必跑。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('\r\n').join('\n');
const CORE_JS = fs.readFileSync(path.join(ROOT, 'public/tv/core.js'), 'utf8');
const API_JS = fs.readFileSync(path.join(ROOT, 'public/tv/api.js'), 'utf8');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 600))); } };
const J = (x) => JSON.stringify(x);
const same = (a, b, msg) => ok(J(a) === J(b), msg, J(a) === J(b) ? undefined : { tv: a, web: b });
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------- 从 index.html 抽原文 ----------
function matchBrace(src, openIdx) {
    let depth = 0;
    for (let i = openIdx; i < src.length; i++) {
        const c = src[i], n = src[i + 1];
        if (c === '/' && n === '/') { i = src.indexOf('\n', i); continue; }
        if (c === '/' && n === '*') { i = src.indexOf('*/', i) + 1; continue; }
        if (c === '"' || c === "'" || c === '`') { for (i++; i < src.length && src[i] !== c; i++) if (src[i] === '\\') i++; continue; }
        if (c === '{') depth++;
        else if (c === '}') { depth--; if (depth === 0) return i; }
    }
    throw new Error('unbalanced');
}
function extractMember(name) {
    const re = new RegExp('\\n\\s+(?:async\\s+)?' + name.replace(/\$/g, '\\$') + '\\(([^)]*)\\)\\s*\\{');
    const m = re.exec(HTML);
    if (!m) throw new Error('member not found: ' + name);
    const open = m.index + m[0].length - 1;
    return { params: m[1], body: HTML.slice(open, matchBrace(HTML, open) + 1) };
}
function sliceFrom(marker, from) {
    const a = HTML.indexOf(marker, from || 0);
    if (a < 0) throw new Error('marker not found: ' + marker);
    const open = HTML.indexOf('{', a);
    return { src: HTML.slice(a, matchBrace(HTML, open) + 1), at: a };
}
const cStart = HTML.indexOf('const SRC_TIER_RANK = {'), cEnd = HTML.indexOf('const EARLY_SETTLE_MS = 1200;');
const CONSTS = HTML.slice(cStart, cEnd + 'const EARLY_SETTLE_MS = 1200;'.length);
const WEB_RANK = new Function(CONSTS + '\nreturn SRC_TIER_RANK;')();
const webSplit = new Function('SRC_TIER_RANK', sliceFrom('function splitSameNameWorks(').src + '\nreturn splitSameNameWorks;')(WEB_RANK);
const mk = (n) => { const m = extractMember(n); return n + '(' + m.params + ') ' + m.body; };
const webEp = new Function('return {' + ['_epMatchKey', '_sourceHasEpisode', 'parseEpisodes', '_slimHistoryItem'].map(mk).join(',\n') + '};')();
const gl = extractMember('groupedList');
const coreOf = s => /\/\/ <dg-title-core>\n([\s\S]*?)\/\/ <\/dg-title-core>/.exec(s.replace(/\r/g, ''))[1];
const webTitle = new Function(coreOf(HTML) + '\nreturn DgTitle;')();
const webGrouped = (raw) => new Function('DgTitle', 'splitSameNameWorks', 'SRC_TIER_RANK', 'rawList', 'return ({ rawList, _kzSnapGroups(x) { return x; }, _fyLineShown() { return true; }, get groupedList() ' + gl.body + ' }).groupedList;')(webTitle, webSplit, WEB_RANK, raw);
// getProgressKey:播放器初始化处(this.currentUrl)和换集处(闭包 url)各一份
const n1 = sliceFrom('const normalizeEpisodeName = (name) => {'), g1 = sliceFrom('const getProgressKey = () => {', n1.at);
const n2 = sliceFrom('const normalizeEpisodeName = (name) => {', g1.at), g2 = sliceFrom('const getProgressKey = () => {', n2.at);
const webGPK1 = (ctx) => new Function('ctx', 'return (function () { ' + n1.src + ';\n' + g1.src + ';\nreturn getProgressKey(); }).call(ctx);')(ctx);
const webGPK2 = (ctx, url) => new Function('ctx', 'url', 'return (function () { ' + n2.src + ';\n' + g2.src + ';\nreturn getProgressKey(); }).call(ctx);')(ctx, url);
// 拉取合并时按历史条目改写进度键的那段
const pm = extractMember('pullAndMergeHistory').body;
const pkA = pm.indexOf('let key;'), pkB = pm.indexOf('// 服务器优先：直接用服务器数据覆盖本地进度');
const webPullKey = new Function('item', 'name', pm.slice(pkA, pkB) + '\nreturn key;');
const catM = /\/\/ <dg-catalog-core>\n([\s\S]*?)\n\s*\/\/ <\/dg-catalog-core>/.exec(HTML);
const WebCat = vm.runInNewContext(catM[1] + '\n;DgCatalog;', { Math, String, Array, Object, Number, Date, RegExp, JSON, parseInt });

// ---------- vm 里的电视页 ----------
// 分片 XHR 同时在拉几条(.ts / .mp4):send 起算,segSlice 收尾时一定 abort()
function segLive(e) {
    const X = e.sb.XMLHttpRequest.prototype, send = X.send, abort = X.abort, live = { n: 0, max: 0, seen: 0 };
    X.send = function (b) { if (/\.(ts|mp4)$/.test(this.url)) { this._seg = true; live.n++; live.seen++; live.max = Math.max(live.max, live.n); } return send.call(this, b); };
    X.abort = function () { if (this._seg && !this._segEnd) { this._segEnd = true; live.n--; } return abort.call(this); };
    return live;
}
function makeEnv(opt) {
    opt = opt || {};
    const store = Object.assign({}, opt.ls || {});
    const localStorage = {
        getItem: k => (Object.prototype.hasOwnProperty.call(store, k) ? store[k] : null),
        setItem: (k, v) => { store[k] = String(v); }, removeItem: k => { delete store[k]; },
        key: i => Object.keys(store)[i] == null ? null : Object.keys(store)[i], get length() { return Object.keys(store).length; }, clear() { for (const k of Object.keys(store)) delete store[k]; }
    };
    const env = { store, requests: [], routes: [], events: [], es: [], beacons: [] };
    env.route = (method, re, fn) => env.routes.unshift({ method, re, fn });
    const listeners = {};
    const target = (o) => Object.assign(o, {
        addEventListener(n, f) { (listeners[n] = listeners[n] || []).push(f); }, removeEventListener() { },
        dispatchEvent(ev) { env.events.push({ type: ev.type, detail: ev.detail }); (listeners[ev.type] || []).forEach(f => f(ev)); return true; }
    });
    class FakeXHR {
        open(m, u) { this.method = m; this.url = u; this.headers = {}; this.readyState = 1; }
        setRequestHeader(k, v) { this.headers[k] = v; }
        send(body) {
            let b = body; try { b = body ? JSON.parse(body) : null; } catch (e) { }
            const req = { method: this.method, url: this.url, body: b, headers: this.headers };
            env.requests.push(req);
            const r = env.routes.find(x => (!x.method || x.method === req.method) && (typeof x.re === 'string' ? req.url.indexOf(x.re) === 0 : x.re.test(req.url)));
            Promise.resolve(r ? r.fn(req) : { status: 404, body: { error: 'no route' } }).then(res => {
                res = res || { status: 0 };
                if (res.hang) return;
                // 分片测速:res.chunks = [[毫秒, 已收字节], ...] 依次发 progress,最后 onload(total = Content-Length)
                const pe = n => ({ loaded: n, total: res.total || 0, lengthComputable: !!res.total });
                (res.chunks || []).forEach(([ms, n]) => setTimeout(() => { if (this.aborted) return; this.readyState = 3; this.status = res.status == null ? 200 : res.status; if (this.onprogress) this.onprogress(pe(n)); }, ms));
                setTimeout(() => {
                    if (this.aborted) return;
                    this.readyState = 4; this.status = res.status == null ? 200 : res.status;
                    this.responseText = typeof res.body === 'string' ? res.body : JSON.stringify(res.body == null ? null : res.body);
                    if (this.onreadystatechange) this.onreadystatechange();
                    if (this.onload) { const c = res.chunks || []; this.onload(pe(c.length ? c[c.length - 1][1] : 0)); }
                }, res.delay || 0);
            });
        }
        abort() { this.aborted = true; }
    }
    class FakeES {
        constructor(url) { this.url = url; this.ls = {}; this.closed = false; env.es.push(this); }
        addEventListener(n, f) { (this.ls[n] = this.ls[n] || []).push(f); }
        close() { this.closed = true; }
        msg(arr) { if (this.onmessage) this.onmessage({ data: JSON.stringify(arr) }); }
        done() { (this.ls.done || []).forEach(f => f({ data: '{}' })); }
        err() { if (this.onerror) this.onerror({}); }
    }
    const document = target({ hidden: false, documentElement: { style: {} }, body: { contains: () => true }, getElementById: () => null });
    const sb = target({
        innerWidth: opt.width || 1280, innerHeight: 720, devicePixelRatio: 1,
        location: Object.assign({ origin: 'https://tv.example.com', protocol: 'https:', host: 'tv.example.com', hostname: 'tv.example.com', search: '' }, opt.location || {}),
        navigator: { sendBeacon: (u, blob) => { env.beacons.push({ u, data: blob && blob.text }); return true; } },
        document, localStorage, sessionStorage: { getItem: () => null, setItem() { }, removeItem() { } },
        history: { pushState() { }, replaceState() { }, back() { } },
        XMLHttpRequest: FakeXHR, EventSource: opt.noES ? undefined : FakeES,
        CustomEvent: class { constructor(n, o) { this.type = n; this.detail = o && o.detail; } },
        Blob: class { constructor(parts) { this.text = parts.join(''); } },
        getComputedStyle: () => ({ position: 'static' }), console: { log() { }, warn() { }, error() { } },
        setTimeout, clearTimeout, setInterval: (f, ms) => { const t = setInterval(f, ms); if (t.unref) t.unref(); return t; }, clearInterval
    });
    sb.window = sb; sb.self = sb;
    vm.createContext(sb);
    vm.runInContext(CORE_JS, sb, { filename: 'core.js' });
    vm.runInContext(API_JS, sb, { filename: 'api.js' });
    env.sb = sb; env.TV = sb.TV; env.api = sb.TV.api; env.P = sb.TV.api._pure;
    env.ev = (type) => env.events.filter(e => e.type === type);
    env.reqs = (re) => env.requests.filter(r => re.test(r.url));
    return env;
}
const base = makeEnv();
const P = base.P;

// ---------- 随机数(可复现) ----------
let seed = 20261127;
const rnd = () => { seed = (seed * 1103515245 + 12345) & 0x7fffffff; return seed / 0x7fffffff; };
const pick = (a) => a[Math.floor(rnd() * a.length)];

console.log('① 移植的纯函数 ↔ index.html 原文');
{
    // splitSameNameWorks:真实搜索结果(遮天)+ 合成 + 随机
    const fx = JSON.parse(fs.readFileSync(path.join(ROOT, 'scripts/fixtures/sources/zhetian-search.json'), 'utf8')).items;
    const SEP = '$' + '$' + '$';
    const rebuild = x => ({
        site_key: x.site_key, site_name: x.site_name, vod_id: x.vod_id, vod_name: x.vod_name, vod_year: x.vod_year, vod_remarks: x.vod_remarks,
        site_profile: x.tier ? { tier: x.tier } : null, vod_pic: 'https://img.example/' + x.site_key + '.jpg',
        vod_play_url: x.roads.map(r => [r.first].concat(Array.from({ length: Math.max(0, r.n - 1) }, (_, i) => '第' + (i + 2) + '集$https://e.example/' + x.site_key + '/' + i + '.m3u8')).join('#')).join(SEP)
    });
    const view = ws => ws.map(w => ({ work: w.work, sig: w.sig, label: w.label, items: w.items.map(i => i.site_key + '#' + i.vod_id), all: w.all.map(i => i.site_key + '#' + i.vod_id) }));
    const real = fx.map(rebuild);
    const names = [...new Set(real.map(x => x.vod_name))];
    let diff = 0;
    for (const n of names) {
        const items = real.filter(x => x.vod_name === n);
        for (const order of [items, items.slice().reverse()]) if (J(view(P.splitSameNameWorks(order))) !== J(view(webSplit(order)))) diff++;
    }
    ok(diff === 0, 'splitSameNameWorks:遮天等真实搜索结果(正反两种到达顺序)与网页版一致', diff);
    const mk1 = (k, eps, y, tag, extra) => Object.assign({
        site_key: k, site_name: k, vod_id: k + eps + (tag || ''), vod_year: y || '', vod_name: 'X',
        vod_play_url: Array.from({ length: eps }, (_, i) => '第' + (i + 1) + '集$https://' + (tag ? 'cdn' + (i % 2) : k) + '.example/' + (tag || eps) + '/' + i + '.m3u8').join('#')
    }, extra || {});
    let fz = 0, total = 0, splitCases = 0, dedupCases = 0;
    for (let t = 0; t < 400; t++) {
        const n = 1 + Math.floor(rnd() * 14), arr = [];
        for (let i = 0; i < n; i++) {
            const eps = pick([0, 1, 1, 2, 12, 24, 30, 40, 40, 46, 80, 100, 183]);
            const it = mk1(pick(['a', 'b', 'c', 'd', 'e', 'f', 'kz_x']), eps, pick(['', '2019', '2023', '2024', '2024', '2025']), pick(['', '', 'p', 'q']),
                { site_profile: pick([null, { tier: 'clean' }, { tier: 'ads' }, { tier: 'noburn' }, { t: 'insert' }]), vod_remarks: eps ? '' : pick(['', 'HD', '更新至12集', '全40集']) });
            arr.push(it);
        }
        total++;
        const wv = webSplit(arr);
        if (wv.length > 1) splitCases++;
        if (wv.reduce((n, w) => n + w.items.length, 0) < arr.length) dedupCases++;
        if (J(view(P.splitSameNameWorks(arr))) !== J(view(wv))) fz++;
    }
    ok(fz === 0, 'splitSameNameWorks:' + total + ' 组随机同名结果与网页版一致', fz);
    ok(splitCases > 40 && dedupCases > 100, '随机用例里确实有拆成多部 / 去重的情况(不是空跑)', { splitCases, dedupCases });

    // groupedList:按片名分组 + 拆作品 + 海报回退 + 线路多的在前
    const raw = real.concat([mk1('a', 40, '2024', '', { vod_name: '1917', vod_pic: '' }), mk1('b', 1, '2019', '', { vod_name: '1917', vod_pic: 'https://p/x.jpg' }), mk1('c', 30, '2024', '', { vod_name: '庆余年', vod_pic: 'mac_default.png' })]);
    const gv = gs => gs.map(g => [g.name, g.pic, g._work, g._workSig, g._workLabel, g.sources.map(s => s.site_key + '#' + s.vod_id + '#' + s.latency)]);
    same(gv(P.groupList(raw)), gv(webGrouped(raw)), 'groupedList:分组 / 海报 / 签名 / 线路顺序与网页版一致');

    // 写法不同的同一部合成一张卡(DgTitle):网页版和电视版两份内容一字不差;年份、短剧对不上的不合
    const flat = s => coreOf(s).split('\n').map(l => l.trim()).join('\n');
    ok(flat(HTML) === flat(fs.readFileSync(path.join(ROOT, 'public/tv/api.js'), 'utf8')), 'dg-title-core:网页版和电视版两份一样');
    const K = webTitle.key, ZW = String.fromCharCode(0x200E), zw2 = String.fromCharCode(0x200B);
    ok(['妖神记第2季', '妖神记第二季', '妖神记 第二季' + ZW, '妖神记·第02季', zw2 + '妖神记　第２季'].every(n => K(n) === K('妖神记第二季')), '第2季 / 第二季 / 空格 / 零宽 / 全角 = 同一个键');
    ok(K('X第十二季') === K('X第12季') && K('X第二十季') === K('X第20季') && K('复仇者联盟4：终局之战') === K('复仇者联盟4: 终局之战'), '两位数的季、全角半角冒号');
    ok(K('妖神记第一季') !== K('妖神记第二季') && K('妖神记') !== K('妖神记第一季') && K('K-ON!') !== K('K-ON!!') && K('斗罗大陆第二季') !== K('斗罗大陆2'), '不同季 / 没写季 / 叹号个数不同的不算一样');
    const t1 = (k, name, eps, y, type, o) => mk1(k, eps, y, '', Object.assign({ vod_name: name, type_name: type, vod_remarks: '' }, o || {}));
    const ysj = [t1('a', '妖神记第1季', 55, '2025', '短剧'), t1('b', '妖神记 第一季', 40, '2017', '国产动漫'), t1('c', '妖神记第一季', 40, '2017', '国产动漫'), t1('d', '妖神记第1季', 1, '', '爽文短剧', { vod_remarks: '全55集（合全集）' }),
        t1('e', '妖神记第一季', 40, '2018', '国产动漫'), t1('f', '妖神记 第五季', 62, '2021', '国产动漫'), t1('g', '妖神记第五季' + ZW, 155, '2021', '国产动漫'), t1('kz_x', '妖神记第五季', 0, '', '动漫', { vod_remarks: '完结' })];
    const gw = webGrouped(ysj).map(g => [g.name, g.sources.map(s => s.site_key).sort().join(''), g._workLabel]);
    same(gw.sort(), [['妖神记第一季', 'bce', '2017 · 40集'], ['妖神记第1季', 'ad', '2025 · 短剧 · 55集'], ['妖神记第五季', 'fgkz_x', '']].sort(), '妖神记:2017 动漫和 2025 短剧各一张(标年份),带空格 / 零宽的第五季合成一张');
    same(gv(P.groupList(ysj)), gv(webGrouped(ysj)), '合并后的卡网页版与电视版一致');
    const shuffled = ysj.slice().reverse();
    same(webGrouped(shuffled).map(g => [g.name, g.sources.map(s => s.site_key).sort().join('')]).sort(), webGrouped(ysj).map(g => [g.name, g.sources.map(s => s.site_key).sort().join('')]).sort(), '和结果到达顺序无关');
    const pick1 = webTitle.pick(ysj.filter(x => webTitle.same(x.vod_name, '妖神记第1季')), '妖神记第1季', null).map(x => x.site_key).join('');
    ok(pick1 === 'ad', '刷新 / 补齐线路只拿这张卡自己的(第1季短剧不混进 2017 动漫)', pick1);
    ok(webTitle.pick(ysj.filter(x => webTitle.same(x.vod_name, '妖神记第五季')), '妖神记 第五季', x => x.site_key === 'f').map(x => x.site_key).join('') === 'fgkz_x', '从旧写法的历史进来:另一种写法的线路也补得上');

    // 选集解析 / 集名匹配
    const EPN = ['第1集', '第01集', '第001集', '01', '1', '第10集', 'EP05', 'ep.5', 'Ep 05', '第5话', '第05話', '第20260809期', '20260809加更', '20260809下', '2026-08-09', '2026.08.09上',
        '第5集(上)', '第5集下', '正片', 'HD中字', 'HD', '预告', '花絮', '第12期纯享', 'Plus版', '先导片', '', '  第3集  ', '第三集', '大结局', '第99集', '13', '2024', '19991231', '第0集'];
    let mkd = 0;
    EPN.forEach(n => { if (P.epMatchKey(n) !== webEp._epMatchKey(n)) mkd++; });
    ok(mkd === 0, '_epMatchKey:' + EPN.length + ' 种集名写法与网页版一致', mkd);
    const PU = [
        '第1集$https://a/1.m3u8#第2集$https://a/2.m3u8#第3集$https://a/3.m3u8',
        'HD$https://a/x.mp4$$$第01集$https://b/1.m3u8#第02集$https://b/2.m3u8',
        'https://a/only.m3u8', '正片$https://a/z.m3u8#', '20260809$u1#20260809加更$u2#20260810$u3', '第5集上$u1#第5集下$u2#第6集$u3',
        'EP01$u1#EP02$u2', 'a$b$c#d', ''
    ];
    let pd = 0, hd = 0;
    const realLog = console.log;
    console.log = () => { };   // 网页版 parseEpisodes 每次都打日志
    PU.forEach(pu => {
        EPN.concat([undefined]).forEach(t => {
            const ctx = { _epMatchKey: webEp._epMatchKey, play(u) { this.played = u; } };
            if (pu) webEp.parseEpisodes.call(ctx, pu, t);
            const eps = pu ? P.parseEps(pu) : [];
            if (pu && (J(eps) !== J(ctx.episodeList) || (eps[P.matchEpIn(eps, t, 0)] || {}).url !== ctx.played)) pd++;
            const src = { vod_play_url: pu };
            if (P.hasEpIn(pu, t) !== webEp._sourceHasEpisode.call({ _epMatchKey: webEp._epMatchKey }, src, t)) hd++;
        });
    });
    console.log = realLog;
    ok(pd === 0, 'parseEpisodes:选集解析 + 换线后选中的那一集与网页版一致', pd);
    ok(hd === 0, '_sourceHasEpisode:线路有没有这一集与网页版一致', hd);
    ok(P.matchEpIn([{ name: '第1集' }, { name: '第2集' }], '第9集', -1) === -1 && P.matchEpIn([{ name: '第1集' }, { name: '第2集' }], '第9集', 1) === 1 &&
        P.matchEpIn([{ name: '第1集' }], '第9集', 5) === 0 && P.matchEpIn([], '第1集', 0) === -1, 'matchEp:找不到时按 fallbackIdx(负数 = -1,超出 = 第一集)');

    // 进度键:播放器两处 + 拉取合并改写的那段,全都对得上
    let kd = 0;
    const NAMES = ['庆余年', '庆余年 第二季', 'Friends', '名侦探柯南(TV版)', '一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十一二三四五六七八九十', 'a/b?c'];
    NAMES.forEach(name => EPN.forEach(ep => [true, false].forEach(single => {
        const list = single ? [{ name: ep, url: 'u0' }] : [{ name: ep, url: 'u0' }, { name: 'x', url: 'u1' }];
        const ctx = { currentGroup: { name }, episodeList: list, currentUrl: 'u0', _offlineEpisodic: () => false };
        const tv = P.progressKey(name, ep, single);
        if (tv !== webGPK1(ctx) || tv !== webGPK2(ctx, 'u0')) kd++;
        if (!single && ep && P.progressKey(name, ep, false) !== webPullKey({ episode: ep }, name)) kd++;
        if (single && P.progressKey(name, null, true) !== webPullKey({ episode: null }, name)) kd++;
    })));
    ok(kd === 0, 'getProgressKey:电影 / 剧集 × 各种集名,与播放器两处 + 拉取合并改写的键完全一致', kd);

    // 同步瘦身
    const { slimHistoryItem } = require(path.join(ROOT, 'lib/history-slim'));
    const fat = {
        name: '剧', poster: '/p.jpg', episode: '第05集', progress: 40, progressTime: 1200, progressDuration: 2700, watchedAt: '2026-11-01T00:00:00.000Z', lastSourceKey: 's3',
        groupData: {
            name: '剧', pic: '/pic.jpg', _work: '', _workSig: 'y2025s', _workLabel: '2025 · 40集', sourcesTestedAt: 1,
            sources: Array.from({ length: 45 }, (_, i) => ({ vod_id: i, vod_name: '剧', vod_pic: '/v.jpg', vod_play_url: i % 3 ? 'x'.repeat(70000) : '', vod_content: '简介', site_name: '站' + i, site_key: 's' + i, type_name: i % 2 ? '国产剧' : '', vod_year: '2025', latency: 300, _testType: 'direct' }))
        }
    };
    [fat, Object.assign({}, fat, { lastSourceKey: 'nope' }), { name: 'x' }, null, Object.assign({}, fat, { groupData: { sources: 'bad' } })].forEach((it, i) => {
        same(P.slimHistoryItem(it), webEp._slimHistoryItem(it), '_slimHistoryItem 与网页版一致 #' + i);
        same(P.slimHistoryItem(it), slimHistoryItem(it), '_slimHistoryItem 与 lib/history-slim 一致 #' + i);
    });

    // 分类浏览查询参数 / 显示过滤
    const NOW = new Date(2026, 9, 9, 12, 0, 0);
    let qd = 0, qn = 0;
    for (const T of WebCat.TYPES) {
        const sels = [{}];
        T.groups.forEach(g => g.opts.forEach(o => { const s = {}; s[g.k] = o.k; sels.push(s); }));
        sels.push({ region: 'cn', genre: 'costume' }, { form: 'movie', genre: 'history' }, { region: 'kr', lang: 'ko', year: '2020s' }, { year: '2026' }, { year: 'old' }, { year: '1990s' }, { region: 'bogus' });
        for (const s of sels) for (const sort of ['hot', 'new', 'top', undefined]) for (const nsfw of [true, false]) {
            const sel = Object.assign({}, s, sort ? { sort } : {});
            qn++;
            if (J(P.catalog.buildQuery(T.k, sel, 3, { now: NOW, nsfw })) !== J(WebCat.buildQuery(T.k, sel, 3, { now: NOW, nsfw }))) qd++;
        }
    }
    ok(qd === 0, 'DgCatalog.buildQuery:' + qn + ' 种 大类 × 筛选 × 排序 × 成人过滤 与网页版一致', qd);
    const VIS = [{ poster_path: '/a.jpg', title: '庆余年' }, { poster_path: '', title: '庆余年' }, { poster_path: '/a.jpg', name: '오징어 게임' }, { poster_path: '/a.jpg', name: 'Friends', original_name: 'Friends', original_language: 'en' },
        { poster_path: '/a.jpg', title: 'La Haine', original_title: 'La Haine', original_language: 'fr' }, { poster_path: '/a.jpg', title: '玉蒲团之偷情宝鉴', vote_count: 20 }, { poster_path: '/a.jpg', title: '性爱自修室', vote_count: 8000 }, null];
    same(VIS.map(v => [P.catalog.visible(v, true), P.catalog.visible(v, false)]), VIS.map(v => [WebCat.visible(v, true), WebCat.visible(v, false)]), 'DgCatalog.visible 与网页版一致');

    // 选线 / 线路顺序:网页版的 _pickPreferred / _autoPick / availableSources 装进桩对象,和电视版跑同一批线路
    const methods = ['srcProfile', '_srcFilterOn', '_srcClipOn', '_clipNativeBadMap', '_clipNativeBad', '_srcUnreach', '_kzWorkerOk', '_srcAdBad', 'srcTierRank', '_srcResRankOf', '_resTagOf', '_srcResLieLow', '_srcResMemo', '_srcRealRes', '_srcResOf', '_srcReachClass', '_pickPreferred', '_segSp', '_segRaw', '_segFull', '_srcBetter', '_autoPick', '_autoPickIn', '_segPlan', '_isKzSource'];
    let objSrc = '{\n' + methods.map(n => { const m = extractMember(n); return '  ' + n + '(' + m.params + ') ' + m.body; }).join(',\n');
    objSrc += ',\n' + ['playableSources', 'sourceGroups', 'availableSources'].map(n => '  get ' + n + '() ' + extractMember(n).body).join(',\n') + '\n}';
    const factory = new Function('stubs', 'window', 'localStorage', 'location', CONSTS + '\nlet _navSeq = 1;\nreturn Object.assign(' + objSrc + ', stubs);');
    const webVm = (o) => factory({
        siteProfiles: o.profiles, corsProxyUrl: 'https://w.example', currentGroup: { sources: o.sources }, _adProxyBad: () => false, _srcHevcOk: () => o.hevc, _srcLenPub: () => null, srcRev: 0, _isFyLine: () => false, _isFy4k: () => false
    }, { AdFilter: { isEnabled: () => o.filter }, Hls: { isSupported: () => true }, AdClipCore: { probeTs() { } }, adClipSkip: {}, _dgPreferNativeHls: false, fetch: () => null, Uint8Array },
        { getItem: () => null, setItem() { }, removeItem() { } }, { hostname: 'tv.example.com' });
    let pk = 0, ap = 0, od = 0, cases = 0, segCases = 0, planCases = 0;
    const picked = new Set(), firstOf = new Set(), planBad = [];
    for (let t = 0; t < 300; t++) {
        const n = 1 + Math.floor(rnd() * 12), sources = [], profiles = {};
        for (let i = 0; i < n; i++) {
            const key = (rnd() < 0.15 ? 'kz_' : 's') + i;
            const prof = pick([null, { tier: 'clean', res: '1080p' }, { tier: 'noburn', res: '4k' }, { tier: 'noburn', clip: 1 }, { tier: 'insert' }, { tier: 'ads', res: '720' }, { tier: 'clean', codec: 'hevc' }, { tier: 'weird' }]);
            const viaTable = rnd() < 0.5;
            if (viaTable && prof) profiles[key] = prof;
            sources.push({
                site_key: key, site_name: key, vod_id: i, latency: pick([45, 120, 380, 599, 600, 610, 900, 1400, 1999, 2100, 2900, 3100, 5000, 8999, 9998, 9999, 999]),
                _testType: pick(['direct', 'direct', 'proxy', 'server', null, 'kz']), _srvOnly: rnd() < 0.2, _useProxy: rnd() < 0.2, _kzMismatch: rnd() < 0.1,
                site_profile: viaTable ? null : prof
            });
        }
        const o = { sources, profiles, filter: rnd() < 0.7, hevc: rnd() < 0.5 };
        const w = webVm(o);
        const envT = { profiles, filterOn: (l) => !!l.useProxy || o.filter, clipOn: () => o.filter, hevcOk: () => o.hevc };
        const lines = sources.map(s => P.buildLine(s));
        // 🎞️ 视频速度(1 小时内测过的):一半线路带上,两边同一份(网页 _segKBps / _segNeed / _slow,电视 segKBps / segNeed / slow)
        sources.forEach((s, i) => {
            if (rnd() < 0.45) return;
            const kbps = pick([60, 200, 330, 500, 800, 980, 1000, 1200, 2000, 5000]), need = pick([250, 300, 500, 0]);
            s._segKBps = lines[i].segKBps = kbps; s._segNeed = lines[i].segNeed = need || null; s._slow = lines[i].slow = kbps < (need || 250) * 1.3;
            segCases++;
        });
        const byKey = (x) => x ? (x.site_key || x.key) : null;
        cases++;
        // 自动选最快的「还要测谁」(_segPlan / segPlan):有几条还在测延迟(网页 latency '...',电视 _pend);挑出来的是直连 / 代理档时两边要一样
        //   (番剧源不标在测:电视版没测完的番剧源本来就带着 999ms 留在候选里,和这次改动无关)
        {
            const wsrc = sources.map(s => Object.assign({}, s)), tl = sources.map(s => P.buildLine(s));
            tl.forEach((l, i) => { Object.assign(l, { segKBps: lines[i].segKBps, segNeed: lines[i].segNeed, slow: lines[i].slow }); });
            wsrc.forEach((s, i) => { if (rnd() < 0.15 && !tl[i].kz) { s.latency = '...'; tl[i].latency = 999; tl[i].test = ''; tl[i]._pend = true; } });
            const wp = w._segPlan(wsrc, 2, true, new Set()), tp = P.segPlan(tl, {}, envT);
            if (wp.best && w._srcReachClass(wp.best) <= 1) {
                planCases++;
                if (byKey(wp.best) !== byKey(tp.best) || wp.todo.map(byKey).join() !== tp.todo.map(byKey).join() || wp.pend !== tp.pend) planBad.push({ t, web: [byKey(wp.best), wp.todo.map(byKey).join(), wp.pend], tv: [byKey(tp.best), tp.todo.map(byKey).join(), tp.pend] });
            }
        }
        const c0 = sources.filter(s => typeof s.latency === 'number' && s.latency < 9000);
        if (c0.length && byKey(P.pickPreferred(lines.filter(l => l.latency < 9000), envT)) !== byKey(w._pickPreferred(c0))) pk++;
        if (byKey(P.autoPick(lines, 2, undefined, envT)) !== byKey(w._autoPick(sources, 2))) ap++;
        if (byKey(P.autoPick(lines, 2, 3000, envT)) !== byKey(w._autoPick(sources, 2, 3000))) ap++;
        const tvOrder = P.orderList(lines, envT).filter(l => l.latency < 9000).map(byKey).join(',');
        if (tvOrder !== w.availableSources.map(byKey).join(',')) od++;
        const ap0 = w._autoPick(sources, 2);
        if (ap0) picked.add(sources.indexOf(ap0) + '/' + n);
        if (w.availableSources[0]) firstOf.add(w.sourceGroups[0].tier);
    }
    ok(picked.size > 40 && firstOf.size >= 3, '随机线路的选中结果 / 首组分布足够分散(不是空跑)', { picked: picked.size, groups: [...firstOf] });
    ok(pk === 0, '_pickPreferred:' + cases + ' 组随机线路与网页版选中同一条', pk);
    ok(ap === 0, '_autoPick(含历史回放的 3000ms 上限)与网页版一致', ap);
    ok(od === 0, 'availableSources:线路显示顺序 / 自动换线顺序与网页版一致', od);
    ok(segCases > 500 && planCases > 100, '随机线路里带视频速度的够多 / 自动选最快的「还要测谁」比对了足够多组', { segCases, planCases });
    ok(!planBad.length, '自动选最快「还要测谁」:segPlan 与网页版 _segPlan 一致(挑哪条 / 要测哪几条、什么顺序 / 要不要等还在测延迟的)', planBad.slice(0, 3));
    same([[3840, 1600], [1920, 800], [1080, 1920], [1280, 720], [640, 360], [0, 0]].map(x => P.resTagOf(x[0], x[1])), [[3840, 1600], [1920, 800], [1080, 1920], [1280, 720], [640, 360], [0, 0]].map(x => webVm({ sources: [] })._resTagOf(x[0], x[1])), '_resTagOf 与网页版一致');
    // 清单写的分辨率不可信的站(档案 resLie):写的 1080P 以下不认,电视版和网页版同一条
    const LIE = [[{ tier: 'noburn', res: '1080p', resLie: true }, 1080, 608], [{ tier: 'noburn', res: '1080p', resLie: true }, 1920, 800], [{ tier: 'noburn', rl: 1 }, 2592, 1080], [{ tier: 'ads', res: '1080p' }, 1080, 608], [null, 1080, 608]];
    const lieTv = LIE.map(x => P.resLieLow({ key: 'k', vodId: 1, raw: { site_profile: x[0] } }, x[1], x[2]));
    same(lieTv, [true, false, false, false, false], 'resLieLow:只有标了 resLie 且写的低于 1080P 才不认', lieTv);
    same(lieTv, LIE.map(x => webVm({ sources: [], profiles: {} })._srcResLieLow({ site_key: 'k', vod_id: 1, site_profile: x[0] }, x[1], x[2])), 'resLieLow 与网页版 _srcResLieLow 一致');
}

console.log('② 电视页里跑 api.js');
await (async () => {
    // 配置:成功写缓存、代理整理、图片地址;失败用 7 天内缓存;再旧 → reject
    {
        const e = makeEnv({ width: 1920 });
        e.route('GET', '/api/config', () => ({ body: { cors_proxy_urls: [' https://w1.example/ ', 'ftp://x', 'https://w2.example//'], enable_local_image_cache: true, sync_enabled: false, favorites_enabled: true } }));
        await e.api.init();
        same(e.api.proxies(), ['https://w1.example', 'https://w2.example'], '代理列表:trim、去结尾 /、只留 http(s)(同 index.html)');
        ok(e.api.proxy() === 'https://w1.example' && e.api.setProxy('https://w2.example') === 'https://w2.example' && e.api.setProxy('https://evil') === 'https://w2.example', 'proxy() 主用第一个;setProxy 只认列表里的');
        ok(JSON.parse(e.store.donggua_config_cache).config.cors_proxy_urls.length === 3, '成功后写 donggua_config_cache {ts, config}');
        ok(e.api.img('/abc.jpg') === '/api/tmdb-image/w500/abc.jpg', '1920 宽屏用 w500 海报', e.api.img('/abc.jpg'));
        ok(e.api.img('http://pic.site/a.jpg') === 'https://pic.site/a.jpg' && e.api.img('https://x/y.png') === 'https://x/y.png' && e.api.img('') === '' && e.api.img('/img/mac_default.png') === '' && e.api.img('/api/tmdb-image/w342/q.jpg') === '/api/tmdb-image/w342/q.jpg' && e.api.img('/abc.jpg', 'w780') === '/api/tmdb-image/w780/abc.jpg', 'img():资源站 http 图升 https、站内地址原样、默认图当没有、可换尺寸');
        const e2 = makeEnv({ ls: { donggua_config_cache: JSON.stringify({ ts: Date.now() - 86400e3, config: { cors_proxy_url: 'https://old.example/', enable_local_image_cache: false } }) } });
        e2.route('GET', '/api/config', () => ({ status: 0 }));
        await e2.api.init();
        ok(e2.api.proxy() === 'https://old.example' && e2.api.cfg._offline === true && e2.api.img('/a.jpg') === 'https://image.tmdb.org/t/p/w342/a.jpg', '连不上:用 1 天前的缓存配置;enable_local_image_cache:false → image.tmdb.org');
        const e3 = makeEnv({ ls: { donggua_config_cache: JSON.stringify({ ts: Date.now() - 8 * 86400e3, config: {} }) } });
        e3.route('GET', '/api/config', () => ({ status: 500, body: {} }));
        let rej = false; try { await e3.api.init(); } catch (x) { rej = true; }
        ok(rej, '缓存超过 7 天 → init() reject(让页面显示重试)');
    }

    // 登录检查
    {
        const e = makeEnv();
        e.route('GET', '/api/auth/check', () => ({ body: { requirePassword: false, qrLogin: false } }));
        let r = await e.api.authCheck();
        ok(r.need === false && e.store.donggua_auth_required === '0', '站点不要密码 → need:false,记 donggua_auth_required=0');
        const now = Date.now();
        const v2b = { emax_auth_hash: 'v2board_abc', emax_auth_expiry: String(now + 1e9), emax_auth_type: 'v2board', emax_v2board_token: 'T', emax_v2board_email: 'u@x.com', emax_v2board_last_check: String(now - 3600e3) };
        const e2 = makeEnv({ ls: v2b });
        e2.route('GET', '/api/auth/check', () => ({ body: { requirePassword: true, qrLogin: true } }));
        r = await e2.api.authCheck();
        ok(r.need === false && r.qrLogin === true && !e2.reqs(/v2board\/check/).length, 'v2board 5 天内验证过 → 直接进,不发验证请求');
        ok(e2.api.userLabel() === 'u@x.com', 'userLabel() = 机场邮箱');
        const e3 = makeEnv({ ls: Object.assign({}, v2b, { emax_v2board_last_check: String(now - 6 * 86400e3) }) });
        e3.route('GET', '/api/auth/check', () => ({ body: { requirePassword: true } }));
        e3.route('POST', '/api/auth/v2board/check', () => ({ body: { success: false, message: '套餐已过期', expired: true } }));
        r = await e3.api.authCheck();
        ok(r.need === true && /套餐已过期/.test(r.message) && !e3.store.emax_auth_hash && !e3.store.emax_v2board_token, '超过 5 天且面板说过期 → 清登录态、要求登录、带原因');
        const e4 = makeEnv({ ls: Object.assign({}, v2b, { emax_v2board_last_check: '0' }) });
        e4.route('GET', '/api/auth/check', () => ({ body: { requirePassword: true } }));
        e4.route('POST', '/api/auth/v2board/check', () => ({ body: { success: false, unreachable: true } }));
        r = await e4.api.authCheck();
        ok(r.need === false && e4.store.emax_auth_hash === 'v2board_abc', '面板连不上(unreachable)→ 按上次登录状态放行');
        const e5 = makeEnv({ ls: Object.assign({}, v2b, { emax_v2board_last_check: '0' }) });
        e5.route('GET', '/api/auth/check', () => ({ body: { requirePassword: true } }));
        e5.route('POST', '/api/auth/v2board/check', () => ({ status: 429, body: {} }));
        r = await e5.api.authCheck();
        ok(r.need === false, '验证被限流(429)→ 不阻断');
        const e6 = makeEnv({ ls: { donggua_auth_required: '1' } });
        e6.route('GET', '/api/auth/check', () => ({ status: 0 }));
        r = await e6.api.authCheck();
        ok(r.need === true && r.offline, '断网 + 已知要登录 + 没凭据 → 不放行');
        const e7 = makeEnv({ ls: { donggua_auth_required: '1', emax_auth_hash: 'h' } });
        e7.route('GET', '/api/auth/check', () => ({ status: 0 }));
        ok((await e7.api.authCheck()).need === false, '断网但有凭据 → 放行(能看缓存)');
        const e8 = makeEnv({ ls: { emax_auth_hash: 'h1', emax_auth_expiry: String(now + 1e9), emax_auth_type: 'password' } });
        e8.route('GET', '/api/auth/check', () => ({ body: { requirePassword: true } }));
        e8.route('POST', '/api/auth/verify', (req) => ({ body: { success: req.body.passwordHash === 'h1' } }));
        ok((await e8.api.authCheck()).need === false, '密码账号:passwordHash 复核通过 → 进');
        const e9 = makeEnv({ ls: { emax_auth_hash: 'old', emax_auth_expiry: String(now + 1e9), emax_auth_type: 'password' } });
        e9.route('GET', '/api/auth/check', () => ({ body: { requirePassword: true } }));
        e9.route('POST', '/api/auth/verify', () => ({ body: { success: false } }));
        ok((await e9.api.authCheck()).need === true && !e9.store.emax_auth_hash, '密码改了 → 清登录态要求登录');
    }

    // 登录 / 扫码 / 退出
    {
        const e = makeEnv();
        e.route('POST', '/api/auth/v2board', (req) => ({ body: req.body.password === 'p' ? { success: true, userToken: 'v2board_u', v2boardToken: 'PT', plan: { expiresAt: 1893456000000 } } : { success: false, message: '密码错误' } }));
        e.route('GET', '/api/config', () => ({ body: { sync_enabled: true } }));
        let r = await e.api.loginV2board(' u@x.com ', 'bad');
        ok(!r.ok && r.message === '密码错误' && !e.store.emax_auth_hash, '机场登录失败:回 message,不写登录态');
        r = await e.api.loginV2board(' u@x.com ', 'p');
        const exp = +e.store.emax_auth_expiry;
        ok(r.ok && e.store.emax_auth_hash === 'v2board_u' && e.store.emax_auth_type === 'v2board' && e.store.emax_v2board_email === 'u@x.com' && e.store.emax_v2board_token === 'PT' &&
            e.store.emax_v2board_expires === '1893456000000' && exp > Date.now() + 360 * 86400e3, '机场登录成功:同网页版的 8 个 emax_* 键,记住 1 年');
        ok(e.ev('tv:user').length > 0, '登录后发 tv:user');
        const q = makeEnv();
        q.route('POST', '/api/auth/qr/new', () => ({ body: { ok: true, code: 'C0DE', secret: 'S', ttl: 300 } }));
        q.route('POST', '/api/auth/qr/poll', (req) => ({ body: req.body.secret === 'S' ? { status: 'approved', auth: { type: 'password', hash: 'H' } } : { status: 'expired' } }));
        q.route('POST', '/api/auth/verify', (req) => ({ body: req.body.passwordHash === 'H' ? { success: true, passwordHash: 'H' } : { success: false } }));
        const n = await q.api.qrNew();
        ok(n.url === 'https://tv.example.com/?tvlogin=C0DE' && n.secret === 'S', 'qrNew:二维码内容 = origin + /?tvlogin=code');
        const p = await q.api.qrPoll(n.code, n.secret);
        ok(p.status === 'approved' && p.auth.hash === 'H', 'qrPoll 回 status + auth');
        ok(await q.api.qrApply(p.auth) === true && q.store.emax_auth_hash === 'H' && q.store.emax_auth_type === 'password' && +q.store.emax_auth_expiry > Date.now() + 360 * 86400e3, 'qrApply(密码):复核后存成本机登录(1 年)');
        let msg = ''; try { await q.api.qrApply({ type: 'password', hash: 'X' }); } catch (x) { msg = x.message; }
        ok(/失效/.test(msg), 'qrApply:手机给的密码失效 → 报错');
        const q2 = makeEnv({ ls: { emax_auth_hash: 'stale', emax_v2board_plan: '{}' } });
        q2.route('POST', '/api/auth/v2board/check', (req) => ({ body: req.body.v2boardToken === 'PT' && req.body.email === 'm@x' ? { success: true, userToken: 'v2board_m', plan: {} } : { success: false } }));
        await q2.api.qrApply({ type: 'v2board', v2boardToken: 'PT', email: 'm@x' });
        ok(q2.store.emax_auth_hash === 'v2board_m' && q2.store.emax_auth_type === 'v2board' && !q2.store.emax_v2board_plan.includes('expires'), 'qrApply(机场):先清旧登录态,拿面板令牌验证后写本站令牌');
        const q3 = makeEnv();
        q3.route('POST', '/api/auth/v2board/check', () => ({ status: 0 }));
        msg = ''; try { await q3.api.qrApply({ type: 'v2board', v2boardToken: 'PT' }); } catch (x) { msg = x.message; }
        ok(/连不上/.test(msg) && !q3.store.emax_auth_type, 'qrApply(机场):验证接口 fail-open 但没拿到令牌 → 当失败,登录态清掉');
        // 退出
        const lo = makeEnv({ ls: { emax_auth_hash: 'h', emax_auth_expiry: '1', emax_auth_type: 'v2board', emax_v2board_email: 'e', emax_v2board_token: 't', donggua_watch_history: '[]', donggua_hist_synced: '{}', donggua_progress_a: '{}', donggua_progress_b: '{}', donggua_favorites: '[]', donggua_fav_cache: '{}', donggua_popular_cache3: '{}', donggua_playlists: '[]', donggua_site_health2: '{}', donggua_ad_filter_enabled: 'false' } });
        lo.api.logout();
        const left = Object.keys(lo.store).sort();
        same(left, ['donggua_ad_filter_enabled', 'donggua_site_health2'], '退出:登录 / 历史 / 进度 / 收藏 / 片单 / 大家都在看缓存全清,设备级设置和测速缓存留着');
    }

    // revalidateOnce:一页一次;明确失败 → tv:logout
    {
        const ls = { emax_auth_hash: 'v2board_a', emax_auth_type: 'v2board', emax_v2board_token: 'T', emax_auth_expiry: String(Date.now() + 1e9) };
        const e = makeEnv({ ls });
        let calls = 0;
        e.route('POST', '/api/auth/v2board/check', () => { calls++; return { body: { success: true, userToken: 'v2board_b' } }; });
        await e.api.revalidateOnce(); await e.api.revalidateOnce();
        ok(calls === 1 && e.store.emax_auth_hash === 'v2board_b', 'revalidateOnce:本页只验证一次,成功写回令牌');
        const e2 = makeEnv({ ls });
        e2.route('POST', '/api/auth/v2board/check', () => ({ body: { success: false, tokenExpired: true, message: '令牌过期' } }));
        ok(await e2.api.revalidateOnce() === false && e2.ev('tv:logout').length === 1 && !e2.store.emax_auth_hash, '面板明确说失效 → 清登录态并发 tv:logout');
        const e3 = makeEnv({ ls });
        e3.route('POST', '/api/auth/v2board/check', () => ({ status: 502, body: { error: 'bad gateway' } }));
        ok(await e3.api.revalidateOnce() === true && !e3.ev('tv:logout').length && e3.store.emax_auth_hash === 'v2board_a', '5xx / 断网 → 照常用,不登出');
    }

    // 进度 / 历史 / 增量推送 / 拉取合并
    {
        const e = makeEnv({ ls: { emax_auth_hash: 'tok123', emax_auth_type: 'password' } });
        e.route('GET', '/api/config', () => ({ body: { sync_enabled: true, favorites_enabled: true } }));
        e.route('GET', '/api/history/pull', () => ({ body: { sync_enabled: true, history: [], deleted: [] } }));
        e.route('GET', '/api/favorites', () => ({ body: { enabled: true, items: [] } }));
        let pushes = [];
        e.route('POST', '/api/history/push', (req) => { pushes.push(req.body); return { body: { sync_enabled: true, saved: req.body.history.length } }; });
        await e.api.init();
        await sleep(30);
        const raw = [
            { vod_id: 1, vod_name: '测试剧', vod_pic: 'http://p/1.jpg', vod_year: '2025', type_name: '国产剧', site_key: 'a', site_name: 'A站', vod_play_url: '第01集$https://a/1.m3u8#第02集$https://a/2.m3u8', vod_content: '<p>简介</p>' },
            { vod_id: 7, vod_name: '测试剧', vod_pic: '', vod_year: '2025', site_key: 'b', site_name: 'B站', vod_play_url: '第1集$https://b/1.m3u8#第2集$https://b/2.m3u8' }
        ];
        const w = e.P.workFromGroup(e.P.groupList(raw)[0]);
        ok(w.title === '测试剧' && w.lines.length === 2 && w.lines[0].eps.length === 2 && w.desc === '简介' && w.key === '测试剧|', 'Work:片名 / 线路 / 选集 / 去标签简介 / key');
        e.api.saveProgress(w, 1, 0, 30, 2700);
        ok(!e.store.donggua_watch_history, '看了不到 1 分钟:不记进度、不进历史');
        w.lines[1].latency = 321; w.lines[1].test = 'proxy'; w.lines[1].useProxy = true; w.lines[1].proxyUrl = 'https://w';
        e.api.saveProgress(w, 1, 0, 754.6, 2700);
        const key = e.P.progressKey('测试剧', '第1集', false);
        const pv = JSON.parse(e.store[key]);
        ok(pv.time === 754 && !isNaN(Date.parse(pv.date)), '进度键 {time:floor(秒), date:ISO}(和网页版同一个键)');
        const h = JSON.parse(e.store.donggua_watch_history)[0];
        const s1 = h.groupData.sources[1];
        ok(h.name === '测试剧' && h.episode === '第1集' && h.progress === 28 && h.progressTime === 755 && h.progressDuration === 2700 && h.lastSourceKey === 'b' &&
            s1.latency === 321 && s1._testType === 'proxy' && s1._useProxy === true && s1._proxyUrl === 'https://w' && s1.vod_play_url.indexOf('第1集$') === 0 && h.groupData.sources[0].vod_content === '<p>简介</p>',
            '历史条目格式同 addToWatchHistory(进度 % / 秒 / 上次线路 / 线路快照带测速结果)', h);
        same(Object.keys(h), ['name', 'poster', 'episode', 'progress', 'progressTime', 'progressDuration', 'watchedAt', 'lastSourceKey', 'groupData'], '历史条目字段顺序同网页版');
        ok(e.api.getResume(w, '第1集', false) === 754 && e.api.getResume(w, '第1集', false, 800) === 0 && e.api.getResume(w, '第2集', false) === 0, 'getResume:30 天内 >60 秒;离结尾 2 分钟内不续播');
        const lw = e.api.lastWatch(w);
        ok(lw && lw.lineKey === 'b' && lw.epName === '第1集' && lw.time === 755, 'lastWatch:上次线路 / 集 / 秒');
        const cards = e.api.historyCards(10);
        ok(cards.length === 1 && cards[0].kind === 'hist' && cards[0].sub === '看到 第1集' && Math.abs(cards[0].progress - 0.28) < 1e-9 && cards[0].poster === 'https://p/1.jpg', 'historyCards:进度 0~1、「看到 第1集」、海报升 https', cards[0]);
        await e.api.flushHistory();
        ok(pushes.length === 1 && pushes[0].token === 'tok123' && pushes[0].history.length === 1 && pushes[0].history[0].id === '测试剧' &&
            pushes[0].history[0].data.groupData.sources[1].vod_play_url && !pushes[0].history[0].data.groupData.sources[0].vod_play_url && pushes[0].history[0].data.groupData.sources[0].latency === undefined,
            '推送:瘦身后只带上次线路的选集串、不带测速字段', pushes[0]);
        await e.api.flushHistory();
        ok(pushes.length === 1, '没变化不再推(donggua_hist_synced 记了服务器已确认的版本)');
        e.api.saveProgress(w, 1, 1, 2650, 2700);
        ok(!e.store[e.P.progressKey('测试剧', '第2集', false)] && JSON.parse(e.store.donggua_watch_history)[0].progress === 100, '看到最后 2 分钟 = 看完:不留进度,历史记 100%');
        e.api.removeHistory('测试剧');
        await sleep(20);
        const tomb = JSON.parse(e.store.donggua_history_deleted);
        ok(tomb['测试剧'] > 0 && !e.api.historyCards(10).length, 'removeHistory:删掉并打墓碑');
        ok(pushes.length >= 2 && pushes[pushes.length - 1].deleted.some(d => d.id === '测试剧'), '删除立刻推墓碑');
        // 单集电影的进度键不带集名
        const mv = e.P.workFromGroup(e.P.groupList([{ vod_id: 3, vod_name: '电影X', site_key: 'c', site_name: 'C', vod_play_url: 'HD中字$https://c/m.m3u8' }])[0]);
        e.api.saveProgress(mv, 0, 0, 600, 7200);
        ok(!!e.store[e.P.progressKey('电影X', null, true)] && e.api.getResume(mv, 'HD中字') === 600, '单集电影:进度键只用片名(换线路集名不同也续得上)');
    }
    {
        // 拉取合并:服务器新的胜、本机新的留下、墓碑压制、进度键改写、发 tv:hist
        const t0 = Date.now();
        const iso = (ms) => new Date(ms).toISOString();
        const local = [{ name: 'A', episode: '第2集', progressTime: 100, watchedAt: iso(t0 - 1000), groupData: { name: 'A', sources: [] } }, { name: 'B', episode: null, progressTime: 500, watchedAt: iso(t0 - 5000) }];
        const e = makeEnv({ ls: { emax_auth_hash: 'tok', donggua_watch_history: JSON.stringify(local) } });
        e.route('GET', '/api/config', () => ({ body: { sync_enabled: true } }));
        e.route('GET', '/api/favorites', () => ({ body: { enabled: true, items: [] } }));
        e.route('POST', '/api/history/push', () => ({ body: { sync_enabled: true } }));
        e.route('GET', '/api/history/pull', () => ({ body: { sync_enabled: true,
            history: [{ id: 'A', data: { name: 'A', episode: '第1集', progressTime: 50, watchedAt: iso(t0 - 9000) } }, { id: 'B', data: { name: 'B', episode: null, progressTime: 900, watchedAt: iso(t0 - 100) } }, { id: 'C', data: { name: 'C', episode: '第03集', progressTime: 1200, watchedAt: iso(t0 - 200) } }, { id: 'D', data: { name: 'D', episode: '第1集', progressTime: 70, watchedAt: iso(t0 - 300) } }],
            deleted: [{ id: 'D', deleted_at: t0 }] } }));
        await e.api.init();
        await e.api.pullHistory();
        const list = JSON.parse(e.store.donggua_watch_history);
        same(list.map(x => x.name + ':' + x.progressTime), ['B:900', 'C:1200', 'A:100'], '合并:逐条 watchedAt 新的胜,墓碑压住 D,按时间倒排');
        ok(JSON.parse(e.store[e.P.progressKey('C', '第03集', false)]).time === 1200 && JSON.parse(e.store[e.P.progressKey('B', null, true)]).time === 900, '合并后改写进度键(集名归一化同播放器)');
        ok(e.ev('tv:hist').some(x => x.detail && x.detail.remote), '有变化发 tv:hist');
        const st = JSON.parse(e.store.donggua_hist_synced);
        ok(st.t === 'tok' && st.items.C && st.tombs.D === t0, '记下服务器已有的版本和墓碑(之后只推本机更新的)');
    }

    // 收藏
    {
        const e = makeEnv({ ls: { emax_auth_hash: 'tk', emax_auth_type: 'password' } });
        e.route('GET', '/api/config', () => ({ body: { sync_enabled: false, favorites_enabled: true } }));
        e.route('POST', '/api/favorites/status', (req) => ({ body: { enabled: true, status: { 'a|1': { ep_count: 12, remarks: '更新至12集' } } } }));
        await e.api.init();
        const w = e.P.workFromGroup(e.P.groupList([{ vod_id: 1, vod_name: '收藏剧', vod_pic: 'https://p/c.jpg', site_key: 'a', site_name: 'A', vod_play_url: '1$u#2$u2#3$u3' }, { vod_id: 9, vod_name: '收藏剧', site_key: 'kz_q', site_name: 'K', vod_play_url: '' }])[0]);
        ok(await e.api.toggleFav(w) === true && e.api.isFav(w), '本机收藏:♥ 后 isFav');
        const f = JSON.parse(e.store.donggua_favorites)[0];
        ok(f.fav_id === '收藏剧' && f.data.checkSource.site_key === 'a' && f.data.addedEpCount === 3 && f.data.sources.length === 1 && f.data.kind === 'vod' && f.seen_count === 3, '收藏条目同 _favBuildItem(检查线路 / 集数 / 跳过 kz 线路)', f);
        await sleep(30);
        const fc = e.api.favoriteCards(10);
        ok(fc.length === 1 && fc[0].flag === '更新' && fc[0].sub === '更新至12集', '查到更新:卡片角标「更新」+ 备注', fc[0]);
        ok(await e.api.toggleFav(w) === false && !e.api.isFav(w) && JSON.parse(e.store.donggua_favorites).length === 0, '再按一次取消');
        ok(e.ev('tv:favs').length >= 2, '变化发 tv:favs');
        const s = makeEnv({ ls: { emax_auth_hash: 'tk2', emax_auth_type: 'v2board' } });
        let added = null;
        s.route('GET', '/api/config', () => ({ body: { sync_enabled: true, favorites_enabled: true } }));
        s.route('GET', '/api/history/pull', () => ({ body: { sync_enabled: true, history: [] } }));
        s.route('GET', '/api/favorites', () => ({ body: { enabled: true, limit: 100, items: [{ fav_id: 'Z', data: { name: 'Z', poster: '/z.jpg' }, has_update: true }] } }));
        s.route('POST', '/api/favorites/add', (req) => { added = req.body; return { body: { ok: true, fav_id: '收藏剧' } }; });
        await s.api.init();
        await sleep(30);
        ok(s.api.favoriteCards(5)[0].flag === '更新' && JSON.parse(s.store.donggua_fav_cache).t === 'tk2', '同步用户:读服务器收藏(has_update)并按 token 前缀缓存');
        await s.api.toggleFav(w);
        ok(added && added.token === 'tk2' && added.item.name === '收藏剧' && s.api.isFav(w), '同步用户:♥ 发 /api/favorites/add');
        const d = makeEnv({ ls: { emax_auth_hash: 'tk3', emax_auth_type: 'v2board', donggua_favorites: JSON.stringify([{ fav_id: 'L', data: { name: 'L' } }]) } });
        d.route('GET', '/api/config', () => ({ body: { sync_enabled: false, favorites_enabled: true } }));
        d.route('POST', '/api/auth/v2board/check', () => ({ status: 0 }));
        await d.api.init();
        let er = ''; try { await d.api.toggleFav(w); } catch (x) { er = x.message; }
        ok(!d.api.favoriteCards(5).length && /网络/.test(er), 'v2board 账号服务器还没确认同步:不拿本机列表充数,♥ 不写本机');
    }

    // 分类浏览 / 首页
    {
        const e = makeEnv();
        for (const c of ['movie', 'tv', 'variety', 'anime']) {
            const f = e.api.catFilters(c);
            ok(f.length <= 3 && f.length >= 2 && f.every(r => r.opts.length > 1 && typeof r.opts[0].v === 'string' && r.opts[0].t), 'catFilters(' + c + '):≤3 排,每排有默认第一项');
        }
        same(e.P.catSel('anime', { cls: 'movie', sort: 'new' }), { region: '', form: 'movie', genre: '', sort: 'new' }, '动漫「动画电影」= form:movie');
        let calls = [];
        e.route('GET', '/api/tmdb-proxy', (req) => {
            calls.push(req.url);
            const pg = +/[?&]page=(\d+)/.exec(req.url)[1];
            const res = pg === 1 ? [{ id: 1, title: '甲', poster_path: '/1.jpg' }, { id: 2, title: '乙', poster_path: '' }, { id: 3, title: '오', poster_path: '/3.jpg' }]
                : pg === 2 ? [{ id: 1, title: '甲', poster_path: '/1.jpg' }, { id: 9, name: '丙', poster_path: '/9.jpg', first_air_date: '2024-01-01', vote_average: 8.26 }] : [];
            return { body: { results: res, total_pages: 3 } };
        });
        const r1 = await e.api.browse('tv', { region: 'cn', sort: 'new' }, 1);
        const q = e.P.catalog.buildQuery('tv', { region: 'cn', genre: '', sort: 'new' }, 1, { nsfw: true });
        ok(r1.items.length === 1 && r1.items[0].title === '甲' && r1.items[0].kind === 'tmdb' && r1.items[0].media === 'tv' && r1.more, 'browse:没海报 / 外文名的不要');
        ok(calls[0].indexOf('/api/tmdb-proxy?path=%2Fdiscover%2Ftv&') === 0 && calls[0].indexOf('with_origin_country=CN') > 0 && calls[0].indexOf('include_adult=false') > 0 && q.params.sort_by === 'first_air_date.desc', 'browse:按 buildQuery 拼 /api/tmdb-proxy(默认带成人过滤)');
        const r2 = await e.api.browse('tv', { region: 'cn', sort: 'new' }, 2);
        ok(r2.items.length === 1 && r2.items[0].title === '丙' && r2.items[0].year === '2024' && r2.items[0].badge === '8.3', 'browse:翻页按 id 去重');
        // 首页:按固定顺序回调(哪怕后面的先回来)
        const h = makeEnv();
        h.route('GET', '/api/tmdb-proxy', (req) => {
            const isTrendTv = req.url.indexOf(encodeURIComponent('/trending/tv/week')) > 0;
            return { delay: isTrendTv ? 40 : 0, body: { results: Array.from({ length: 25 }, (_, i) => ({ id: i + 1, name: '剧' + i, poster_path: '/p' + i + '.jpg' })) } };
        });
        h.route('GET', '/api/popular', () => ({ body: { items: [] } }));
        const order = [];
        await h.api.homeRows(r => order.push(r.id + ':' + r.items.length));
        same(order, ['tvRow:20', 'movieRow:20', 'cnRow:20', 'usRow:20', 'krjpRow:20', 'animeRow:20', 'varietyRow:20', 'docRow:20'], '首页各排按固定顺序到(第一排慢也不乱),每排最多 20 张;大家都在看不足 4 部不出');
        const cn = h.reqs(/with_origin_country=CN/)[0].url;
        ok(cn.indexOf('sort_by=first_air_date.desc&vote_count.gte=10') > 0, '国产剧排:同网页版 newest(首播日期倒排 + 至少 10 票)');
        const bad = makeEnv();
        bad.route('GET', '/api/tmdb-proxy', () => ({ status: 0 }));
        bad.route('GET', '/api/popular', () => ({ status: 0 }));
        let rj = false; try { await bad.api.homeRows(() => { }); } catch (x) { rj = true; }
        ok(rj, '首页全失败 → reject(页面出重试)');
        // 大家都在看:≥4 部有海报才出,查海报的缓存同网页版
        const p = makeEnv({ ls: { emax_auth_hash: 'tkp' } });
        p.route('GET', '/api/tmdb-proxy?path=%2Ftrending', () => ({ body: { results: [] } }));
        p.route('GET', '/api/tmdb-proxy?path=%2Fdiscover', () => ({ body: { results: [] } }));
        p.route('GET', '/api/popular', (req) => ({ body: { items: ['甲第二季', '乙', '丙', '丁', '戊'].map(t => ({ title: t, kind: 'vod' })) } }));
        p.route('GET', '/api/tmdb-proxy?path=%2Fsearch%2Fmulti', (req) => {
            const qq = decodeURIComponent(/query=([^&]+)/.exec(req.url)[1]);
            return { body: { results: qq === '戊' ? [] : [{ media_type: 'tv', name: qq, poster_path: '/' + encodeURIComponent(qq) + '.jpg', first_air_date: '2023-01-01' }] } };
        });
        const pr = [];
        await p.api.homeRows(r => pr.push(r));
        ok(pr.length === 1 && pr[0].id === 'popular' && pr[0].items.length === 4 && pr[0].items[0].kind === 'title' && pr[0].items[0].title === '甲第二季', '大家都在看:按站内片名搜(去 第N季),没海报的不出', pr[0]);
        ok(p.reqs(/\/api\/popular/)[0].url.indexOf('token=tkp') > 0 && JSON.parse(p.store.donggua_popular_cache3).t === 'tkp' && JSON.parse(p.store.donggua_tmdb_title)['乙'].p, '带 token 拉、按账号缓存(donggua_popular_cache3 / donggua_tmdb_title 同网页版)');
        ok(J(await p.api.hotWords()) === J(['甲第二季', '乙', '丙', '丁', '戊']), 'hotWords:大家都在看的片名');
    }

    // 流式搜索
    {
        const e = makeEnv();
        const partials = [];
        const prom = e.api.searchWorks('遮天', (ws) => partials.push(ws.length), { original: 'Shrouding' });
        const es = e.es[0];
        ok(es && es.url === '/api/search?wd=%E9%81%AE%E5%A4%A9&stream=true&original=Shrouding', 'EventSource:/api/search?wd=&stream=true(&original=)');
        es.msg([{ vod_id: 1, vod_name: '遮天', site_key: 'a', site_name: 'A', vod_play_url: '1$u' }]);
        es.msg([{ vod_id: 2, vod_name: '遮天', site_key: 'b', site_name: 'B', vod_play_url: '1$v' }]);
        es.msg([{ vod_id: 3, vod_name: '遮天外传', site_key: 'b', site_name: 'B', vod_play_url: '1$x' }]);
        await sleep(10);
        ok(partials.length === 1, 'onPartial 节流(600ms 内只回调一次)', partials);
        es.done();
        const ws = await prom;
        ok(ws.length === 2 && ws[0].title === '遮天' && ws[0].lines.length === 2 && es.closed, 'done → resolve(按片名分组、线路多的在前),关掉连接');
        ok(e.api.workCard(ws[0]).badge === '2 线' && e.api.workCard(ws[0]).kind === 'work', 'workCard:角标「N 线」');
        const e2 = makeEnv();
        e2.route('GET', '/api/search?wd=', () => ({ body: { list: [{ vod_id: 5, vod_name: '庆余年', site_key: 'z', site_name: 'Z', vod_play_url: '1$u' }] } }));
        const p2 = e2.api.searchWorks('庆余年');
        e2.es[0].err();
        const ws2 = await p2;
        ok(ws2.length === 1 && ws2[0].lines[0].key === 'z', 'SSE 一开始就断 → 退回普通 GET /api/search?wd=');
        const e3 = makeEnv({ noES: true });
        e3.route('GET', '/api/search?wd=', () => ({ body: { list: [{ vod_id: 5, vod_name: 'X', site_key: 'z', vod_play_url: '' }] } }));
        ok((await e3.api.searchWorks('X')).length === 1, '没有 EventSource 的内核直接普通 GET');
        // findWork:片名一致 + 年份接近 + 线路多
        const e4 = makeEnv();
        const p4 = e4.api.findWork('庆余年', { year: '2019', media: 'tv' });
        e4.es[0].msg([
            { vod_id: 1, vod_name: '庆余年第二季', site_key: 'a', vod_year: '2024', vod_play_url: '1$u' }, { vod_id: 2, vod_name: '庆余年', site_key: 'b', vod_year: '2019', vod_play_url: '1$u#2$v#3$w' },
            { vod_id: 3, vod_name: '庆余年', site_key: 'c', vod_year: '2019', vod_play_url: '1$a#2$b#3$c' }
        ]);
        e4.es[0].done();
        const fw = await p4;
        ok(fw && fw.title === '庆余年' && fw.lines.length === 2, 'findWork:片名完全一致的优先(不挑第二季)');
        // 局部结果里同一部保持同一个对象
        const e5 = makeEnv();
        let first = null;
        const p5 = e5.api.searchWorks('A', (ws) => { if (!first) first = ws[0]; });
        e5.es[0].msg([{ vod_id: 1, vod_name: 'A', site_key: 'a', vod_play_url: '1$u' }]);
        await sleep(5);
        e5.es[0].msg([{ vod_id: 2, vod_name: 'A', site_key: 'b', vod_play_url: '1$v' }]);
        e5.es[0].done();
        const ws5 = await p5;
        ok(first && ws5[0] === first && first.lines.length === 2, '流式结果里同一部作品是同一个对象(早画出来的卡点开也是最新线路)');
    }

    // 测速
    {
        const e = makeEnv({ ls: { donggua_site_health2: JSON.stringify({ c: { latency: 222, testType: 'direct', useProxy: false, proxyUrl: null, srvOnly: false, ts: Date.now() } }) } });
        e.route('GET', '/api/config', () => ({ body: { cors_proxy_url: 'https://w.example' } }));
        await e.api.init();
        e.route('GET', 'https://a/', () => ({ body: '#EXTM3U\n#EXTINF:10,\nx.ts\n' }));
        e.route('GET', 'https://m/master.m3u8', () => ({ body: '#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=1,RESOLUTION=1920x1080\nhd/index.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=2,RESOLUTION=3840x2160\nuhd/index.m3u8\n' }));
        e.route('GET', 'https://m/hd/index.m3u8', () => ({ body: '#EXTM3U\n#EXTINF:5,\n0.ts' }));
        e.route('GET', 'https://dead/', () => ({ status: 403, body: 'no' }));
        e.route('GET', 'https://w.example/?url=' + encodeURIComponent('https://dead/1.m3u8'), () => ({ body: '#EXTM3U\n#EXTINF:3,\n1.ts' }));
        e.route('GET', '/api/check?key=h', () => ({ body: { latency: 800, _testType: 'server' } }));
        e.route('GET', 'https://empty/', () => ({ body: '#EXTM3U\n#EXT-X-ENDLIST\n' }));
        e.route('GET', '/api/check?key=n', () => ({ body: { latency: 9999, transient: true } }));
        const mkS = (k, url, prof) => ({ vod_id: 1, vod_name: 'T', site_key: k, site_name: k.toUpperCase(), vod_play_url: '第1集$' + url, site_profile: prof || { tier: 'clean' } });
        const w = e.P.workFromGroup({ name: 'T', sources: [mkS('a', 'https://a/1.m3u8'), mkS('m', 'https://m/master.m3u8'), mkS('d', 'https://dead/1.m3u8'), mkS('h', 'http://insecure/1.m3u8'), mkS('c', 'https://cached/1.m3u8'), mkS('n', 'https://empty/1.m3u8')].map(s => Object.assign(s, { latency: 999 })) });
        let updates = 0, finished = false;
        const t = e.api.testLines(w, (l, done) => { updates++; if (done) finished = true; });
        await t.done;
        const L = k => w.lines.find(l => l.key === k);
        ok(finished && updates >= 6, 'testLines:每条有结果回调,最后 done');
        ok(L('c').latency === 222 && L('c').test === 'direct' && !e.reqs(/cached/).length, '命中 donggua_site_health2 缓存:直接套用,不发请求');
        ok(L('a').test === 'direct' && L('a').latency < 9000, '直连 m3u8 有 #EXTINF → direct');
        ok(L('m').test === 'direct' && e.reqs(/m\/hd\/index/).length === 1 && L('m').res === '4K', '主清单跟进第一条子清单验分片;RESOLUTION 记成线路分辨率', L('m').res);
        ok(L('d').test === 'proxy' && L('d').useProxy && L('d').proxyUrl === 'https://w.example', '直连 403 → 代理能通 → proxy');
        ok(L('h').srvOnly && L('h').test === 'server' && L('h').latency === 800 && L('h').tag === '可能无法播放' && !e.reqs(/insecure/).length, 'https 页面上的 http 片源:不直连,问 /api/check,归「可能无法播放」');
        ok(L('n').latency === 9999 && L('n').srvOnly, '空清单(没有 #EXTINF)→ 直连代理都不算通 → 服务器也说不通 → 9999');
        const hc = JSON.parse(e.store.donggua_site_health2);
        ok(hc.a.testType === 'direct' && hc.d.useProxy === true && hc.d.proxyUrl === 'https://w.example' && !hc.n && !hc.h, '测通的写回健康缓存(同网页版格式);瞬态失败 / 只测了一部剧的服务器档不写');
        const before = w.lines.map(l => l.key).join();
        const rank = e.api.rankLines(w.lines);
        ok(w.lines.map(l => l.key).join() === before && rank.length === w.lines.length && new Set(rank).size === rank.length, 'rankLines:只给下标(每条一次),不动 work.lines(播放器拿着下标)');
        const rk = rank.map(i => w.lines[i]);
        const lastMeasured = Math.max(...rk.map((l, i) => (l.test === 'direct' || l.test === 'proxy') && l.latency < 9000 ? i : -1));
        const firstOther = rk.findIndex(l => !((l.test === 'direct' || l.test === 'proxy') && l.latency < 9000));
        ok(lastMeasured < firstOther && rk[rk.length - 1].key === 'n', 'rankLines:本机真测通的(直连 / 代理)先换,服务器档其后,连不上的最后', rk.map(l => l.key + ':' + l.test).join(' '));
        const tw = { lines: [{ key: 'x', test: '', latency: 500 }, { key: 'y', test: 'direct', latency: 900 }].map(l => Object.assign({ name: l.key, vodId: '1' }, l)) };
        ok(e.api.rankLines(tw.lines)[0] === 1, 'rankLines:历史快照里没测过的(默认 500ms)排在测通的 900ms 后面');
        e.api.orderLines(w);
        ok(w.lines[w.lines.length - 1].key === 'n' && w.lines[0].latency < 600, 'orderLines:快线在前,测不通的垫底');
        const b = w.lines[e.api.bestLine(w)];
        ok(b && b.test === 'direct', 'bestLine:优先直连档');
        ok(JSON.parse(e.store.donggua_src_res)['m|1'].w === 3840, '实测分辨率记在 donggua_src_res(站点|vod_id)');
        // http 页面(本地部署)上的 http 片源照常直连测
        const e2 = makeEnv({ location: { protocol: 'http:' } });
        e2.route('GET', 'http://plain/', () => ({ body: '#EXTM3U\n#EXTINF:1,\na.ts' }));
        const w2 = e2.P.workFromGroup({ name: 'T', sources: [mkS('p', 'http://plain/1.m3u8')] });
        await e2.api.testLines(w2).done;
        ok(w2.lines[0].test === 'direct', 'http 页面:http 片源直连测');
        // Kazumi:解析一次,年份不符排最后
        const e3 = makeEnv();
        e3.route('GET', '/api/kz/ep/', () => ({ body: { type: 'hls', url: '/api/kz/m3u8/x/1.m3u8' } }));
        e3.route('GET', 'https://a/', () => ({ body: '#EXTM3U\n#EXTINF:1,\na.ts' }));
        const w3 = e3.P.workFromGroup({ name: 'K', sources: [mkS('a', 'https://a/1.m3u8'), Object.assign(mkS('a2', 'https://a/2.m3u8'), { vod_year: '2023' }), Object.assign(mkS('b', 'https://a/3.m3u8'), { vod_year: '2023' }), { vod_id: 'k1', vod_name: 'K', site_key: 'kz_x', site_name: 'KZ', _kz: 1, vod_year: '2020', vod_play_url: '' }] });
        e3.route('GET', '/api/detail?site_key=kz_x', () => ({ body: { list: [{ vod_play_url: '第1集$/api/kz/ep/x/tok1' }] } }));
        await e3.api.testLines(w3).done;
        const kz = w3.lines.find(l => l.kz);
        ok(kz.test === 'kz' && kz.kzMismatch && kz.latency === 8999 && kz.eps.length === 1 && kz.eps[0].url === '/api/kz/ep/x/tok1', 'Kazumi:拉详情拿选集(/api/kz/ep/ 原样保留),年份不符 → 8999 排最后');
    }

    // 视频测速:清单快不等于视频快(红牛:清单在国内、分片在美国)
    {
        const P = makeEnv().P;
        const pl = '#EXTM3U\n#EXTINF:3,\nad.ts\n#EXTINF:4,\nmid.ts\n#EXTINF:5,\nend.ts\n';
        const ms = P.midSeg(pl, 'https://h/v/index.m3u8');
        ok(ms.url === 'https://h/v/mid.ts' && ms.dur === 4, 'midSeg:挑中间那片(开头结尾常是贴片),带时长,相对地址按清单补全', JSON.stringify(ms));
        ok(P.topVariant('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\nlo/i.m3u8\n#EXT-X-STREAM-INF:BANDWIDTH=3000000\nhi/i.m3u8\n', 'https://h/m.m3u8') === 'https://h/hi/i.m3u8', 'topVariant:主清单挑码率最高的子清单');
        const mk = (key, latency, slow) => ({ key, name: key, vodId: '1', test: 'direct', latency, slow, raw: { site_profile: { tier: 'clean' } } });
        const lines = [mk('a', 100, true), mk('b', 300, false), mk('c', 400, false)];
        ok(P.autoPick(lines, 2) === lines[1], 'autoPick:清单最快的那条视频慢 → 挑不慢的');
        const allSlow = [mk('a', 100, true), Object.assign(mk('s', 50, false), { test: 'server' })];
        ok(P.autoPick(allSlow, 2) === allSlow[0], 'autoPick:本机测通的全慢 → 照旧挑测通的,不跳到服务器档 / 没测过的');
        ok(P.orderList([mk('a', 100, true), mk('b', 300, false)])[0].key === 'b', 'orderList:同组里视频慢的排后(出错换线也照这个顺序)');
    }
    {
        const h = { a: 'direct', b: 'direct', c: 'direct' }, t = Date.now();
        const e = makeEnv({ ls: { donggua_site_health2: JSON.stringify(Object.fromEntries(Object.keys(h).map((k, i) => [k, { latency: 100 + i * 100, testType: 'direct', ts: t }]))) } });
        const seg = n => '#EXTM3U\n#EXTINF:4,\n' + n + '0.ts\n#EXTINF:4,\n' + n + '1.ts\n#EXTINF:4,\n' + n + '2.ts\n';
        for (const k of Object.keys(h)) e.route('GET', 'https://' + k + '/1.m3u8', () => ({ body: seg(k) }));
        // a:清单最快,分片 100KB/s(这片 1MB / 4 秒 ≈ 244KB/s 码率)→ 慢;b:2.5MB/s → 快;c 不用测
        e.route('GET', 'https://a/a1.ts', () => ({ chunks: [[5, 40000], [1005, 142400]], total: 1000000, delay: 1100, body: '' }));
        e.route('GET', 'https://b/b1.ts', () => ({ chunks: [[5, 40000], [205, 560000]], total: 1000000, delay: 300, body: '' }));
        const mkS = k => ({ vod_id: 1, vod_name: 'T', site_key: k, site_name: k.toUpperCase(), vod_play_url: '第1集$https://' + k + '/1.m3u8', site_profile: { tier: 'clean' } });
        const w = e.P.workFromGroup({ name: 'T', sources: ['a', 'b', 'c'].map(mkS) });
        let ups = 0;
        const live = segLive(e);
        await e.api.testLines(w, () => { ups++; }, { video: true }).done;
        const L = k => w.lines.find(l => l.key === k);
        ok(L('a').slow && L('a').segKBps < 150 && !L('b').slow && L('b').segKBps > 1000, '视频测速:a 清单快但视频跟不上码率 → 视频慢;b 够快', L('a').segKBps + ' / ' + L('b').segKBps);
        ok(live.max === 1 && live.n === 0 && live.seen === 2, '一次测 2 条:分片排队一条条拉(两条一起拉分的是本机带宽,各自只量到一份 → 好线路被记成视频慢)', live);
        ok(w.lines[e.api.bestLine(w)].key === 'b', 'bestLine:不挑视频慢的 a,挑 b');
        ok(!e.reqs(/https:\/\/c\//).length, '挑出来的那条(b)实测够快就停,c 不拉');
        ok(e.reqs(/a1\.ts/).length === 1 && !e.reqs(/a0\.ts|a2\.ts/).length, '拉的是清单中间那片');
        const sc = JSON.parse(e.store.donggua_seg_speed || '{}');
        ok(sc.a && sc.b && sc.a.need >= 230 && sc.a.need <= 250 && !sc.c, '结果按站存(donggua_seg_speed),码率按这片大小 / 时长算', JSON.stringify(sc));
        // 1 小时内再开:直接套用,不再拉分片;过了 1 小时重测
        const n0 = e.requests.length;
        const w2 = e.P.workFromGroup({ name: 'T', sources: ['a', 'b', 'c'].map(mkS) });
        await e.api.testLines(w2, null, { video: true }).done;
        ok(w2.lines.find(l => l.key === 'a').slow && !e.requests.slice(n0).some(r => /\.ts$/.test(r.url)), '1 小时内:套用缓存的视频测速,不再拉分片');
        sc.a.ts = sc.b.ts = Date.now() - 3601 * 1000; e.store.donggua_seg_speed = JSON.stringify(sc);
        const n1 = e.requests.length;
        const w3 = e.P.workFromGroup({ name: 'T', sources: ['a', 'b', 'c'].map(mkS) });
        await e.api.testLines(w3, null, { video: true }).done;
        ok(e.requests.slice(n1).some(r => /a1\.ts/.test(r.url)), '过了 1 小时(比如白天测的到了晚上):重测');
        // 不在详情页了(开播 / 返回):一条分片都不拉
        const e2 = makeEnv({ ls: { donggua_site_health2: e.store.donggua_site_health2 } });
        for (const k of Object.keys(h)) e2.route('GET', 'https://' + k + '/', () => ({ body: seg(k) }));
        const w4 = e2.P.workFromGroup({ name: 'T', sources: ['a', 'b', 'c'].map(mkS) });
        await e2.api.testLines(w4, null, { video: true, alive: () => false }).done;
        ok(!e2.reqs(/\.ts$/).length && !e2.reqs(/m3u8/).length, '离开详情页(开播 / 返回)就不测视频,不和播放抢带宽');
        // 没开 video(别的地方调 testLines):照旧只测清单
        const e3 = makeEnv({ ls: { donggua_site_health2: e.store.donggua_site_health2 } });
        await e3.api.testLines(e3.P.workFromGroup({ name: 'T', sources: ['a', 'b'].map(mkS) })).done;
        ok(!e3.requests.filter(q => q.url.indexOf('/api/seg-speed') !== 0).length && e3.requests.filter(q => q.url === '/api/seg-speed').length <= 1, '默认不测视频(只有详情页开);只拉一次同地区的视频测速');
    }
    // 量得准:快线路首字节后不满 50ms 不下结论(旧版 128KB 一到就停、按含首字节等待算 → 越快的线路量出来越慢、被记成视频慢);
    //   EXT-X-BYTERANGE(整部一个文件)码率按这一段的长度算,不按整个文件的大小(封顶 1500 → 1MB/s 也算慢)
    {
        const br = '#EXTM3U\n#EXT-X-VERSION:4\n#EXTINF:4,\n#EXT-X-BYTERANGE:500000@0\nmovie.mp4\n#EXTINF:4,\n#EXT-X-BYTERANGE:500000@500000\nmovie.mp4\n#EXTINF:4,\n#EXT-X-BYTERANGE:500000@1000000\nmovie.mp4\n';
        const bm = P.midSeg(br, 'https://h/v/index.m3u8');
        ok(bm.url === 'https://h/v/movie.mp4' && bm.dur === 4 && bm.len === 500000, 'midSeg:EXT-X-BYTERANGE 带上这一段的长度', JSON.stringify(bm));
        ok(P.midSeg('#EXTM3U\n#EXTINF:4,\na.ts\n', 'https://h/i.m3u8').len === 0, 'midSeg:普通清单 len = 0(照旧用 Content-Length)');
        const t = Date.now();
        const e = makeEnv({ ls: { donggua_site_health2: JSON.stringify({ f: { latency: 100, testType: 'direct', ts: t }, r: { latency: 120, testType: 'direct', ts: t } }) } });
        e.route('GET', 'https://f/1.m3u8', () => ({ body: '#EXTM3U\n#EXTINF:4,\nf0.ts\n#EXTINF:4,\nf1.ts\n#EXTINF:4,\nf2.ts\n' }));
        e.route('GET', 'https://r/1.m3u8', () => ({ body: br }));
        // f:首字节 300ms,之后 5MB/s(64KB 一块、12.8ms 一块);这片 4 秒约 1953KB → 码率 488KB/s。旧版量出约 590K/s(< 488×1.3)→ 视频慢
        e.route('GET', 'https://f/f1.ts', () => ({ chunks: Array.from({ length: 12 }, (_, i) => [Math.round(300 + i * 12.8), 65536 * (i + 1)]), total: 2000000, delay: 3000, body: '' }));
        // r:600MB 的整部文件,1MB/s;这一段 500000 字节 / 4 秒 ≈ 122KB/s
        e.route('GET', 'https://r/movie.mp4', () => ({ chunks: [[100, 40000], [600, 552000]], total: 600 * 1024 * 1024, delay: 3000, body: '' }));
        const mkS = k => ({ vod_id: 1, vod_name: 'T', site_key: k, site_name: k.toUpperCase(), vod_play_url: '第1集$https://' + k + '/1.m3u8', site_profile: { tier: 'clean' } });
        const w = e.P.workFromGroup({ name: 'T', sources: ['f', 'r'].map(mkS) });
        await e.api.testLines(w, null, { video: true }).done;
        const L = k => w.lines.find(l => l.key === k);
        ok(!L('f').slow && L('f').segKBps >= 1000, '快线路(5MB/s、首字节 300ms):首字节后满 50ms 才下「快」的结论,不被记成视频慢', L('f').segKBps + ' / 码率 ' + L('f').segNeed);
        ok(e.reqs(/movie\.mp4/).length === 1 && !L('r').slow && L('r').segNeed === 122, 'BYTERANGE 线路 1MB/s:码率按这一段算(122KB/s),跟得上', L('r').segKBps + ' / 码率 ' + L('r').segNeed);
    }
    // 第一次 progress 就攒了 ≥512KB(首字节后还不到 50ms)也不马上停:旧版按含首字节等待算 600KB / 0.5 秒 ≈ 1172K/s,码率 1465 时记成视频慢
    {
        const e = makeEnv({ ls: { donggua_site_health2: JSON.stringify({ h: { latency: 100, testType: 'direct', ts: Date.now() } }) } });
        e.route('GET', 'https://h/1.m3u8', () => ({ body: '#EXTM3U\n#EXTINF:4,\nh0.ts\n#EXTINF:4,\nh1.ts\n#EXTINF:4,\nh2.ts\n' }));
        e.route('GET', 'https://h/h1.ts', () => ({ chunks: [[500, 600000], [700, 1200000]], total: 6000000, delay: 3000, body: '' }));
        const w = e.P.workFromGroup({ name: 'T', sources: [{ vod_id: 1, vod_name: 'T', site_key: 'h', site_name: 'H', vod_play_url: '第1集$https://h/1.m3u8', site_profile: { tier: 'clean' } }] });
        await e.api.testLines(w, null, { video: true }).done;
        const l = w.lines[0];
        ok(l.segNeed === 1465 && !l.slow && l.segKBps >= 2000, '第一次 progress 就到 512KB 以上:等首字节后满 50ms 再算(按之后的速度),高码率线路不被记成视频慢', l.segKBps + ' / 码率 ' + l.segNeed);
    }
    // 放起来以后在后台测其余线路的视频速度(播放器线路面板;和网页版 _segBgTick 同一套,判定表在 stall-switch-test ⑨)
    {
        const K = { AHEAD: 20, KEEP: 8, IDLE: 400, SHARE: 0.25, WARM: 0, CAP: 768 * 1024, NAV_BYTES: 20 * 1048576, PAGE_BYTES: 40 * 1048576, TRIES: 3 };
        const trust = r => !!r && (!(r.share > K.SHARE) || r.kbps >= (r.need || 250) * 1.3);
        const seg = n => '#EXTM3U\n#EXTINF:4,\n' + n + '0.ts\n#EXTINF:4,\n' + n + '1.ts\n#EXTINF:4,\n' + n + '2.ts\n';
        const mkL = (key, o) => Object.assign({ key, name: key.toUpperCase(), vodId: '1', test: 'direct', latency: 200, playUrl: '第1集$https://' + key + '/1.m3u8' }, o || {});
        const until = async (f, ms) => { const t0 = Date.now(); while (!f() && Date.now() - t0 < ms) await new Promise(r => setTimeout(r, 50)); return f(); };
        {
            const e = makeEnv({ ls: { donggua_seg_speed: JSON.stringify({ g: { kbps: 700, need: 200, ts: Date.now() } }) } });
            e.TV.play = { _pure: { SEGBG: K, segBgTrust: trust } };
            e.route('GET', 'https://b/1.m3u8', () => ({ body: seg('b') }));
            e.route('GET', 'https://px/?nofilter=1&url=', () => ({ body: seg('https://c/c') }));
            e.route('GET', 'https://b/b1.ts', () => ({ chunks: [[5, 40000], [205, 560000]], total: 1000000, delay: 300, body: '' }));
            e.route('GET', 'https://c/c1.ts', () => ({ chunks: [[5, 40000], [205, 560000]], total: 1000000, delay: 300, body: '' }));
            const lines = [mkL('a'), mkL('b'), mkL('c', { test: 'proxy', useProxy: true, proxyUrl: 'https://px' }), mkL('d', { test: 'server' }), mkL('e', { kz: true }), mkL('f', { playUrl: '' }), mkL('g'), mkL('i', { latency: 9999 })];
            const got = [];
            const bgr = e.api.segBackground(lines, { gate: () => true, keep: () => true, skip: l => l === lines[0], onLine: l => got.push(l.key) });
            await until(() => got.includes('b') && got.includes('c') && got.includes('g'), 6000);
            bgr.stop();
            const L = k => lines.find(l => l.key === k);
            ok(L('b').segKBps > 1000 && L('c').segKBps > 1000 && L('g').segKBps === 700, '电视后台测速:b(直连)/ c(代理)测出来,g 套上 1 小时内的缓存', lines.map(l => l.key + ':' + l.segKBps).join(' '));
            ok(!e.reqs(/\/a\/|\/d\/|\/e\/|\/g\/|\/i\//).length && e.reqs(/api\/detail/).length >= 1 && e.reqs(/api\/detail/).every(r => /site_key=f/.test(r.url)), '在播的 a、服务器才通的 d、番剧源 e、缓存里的 g、连不上的 i 不拉;不知道地址的 f 要一次详情(继续观看的线路没有选集地址)');
            ok(e.reqs(/b1\.ts/).length === 1 && e.reqs(/c1\.ts/).length === 1, '每条拉中间那一片', e.requests.map(r => r.url));
            const sc = JSON.parse(e.store.donggua_seg_speed || '{}');
            ok(sc.b && sc.c && !('share' in sc.b), '结果写进 donggua_seg_speed(和网页共用,只存速度 / 码率)');
        }
        {
            // 拉的时候播放器一直在拉分片(busy 跟着时钟走)、量出慢:这回不算,最多 3 回;量出快的照记
            const e = makeEnv();
            e.TV.play = { _pure: { SEGBG: K, segBgTrust: trust } };
            for (const k of ['b', 'c']) e.route('GET', 'https://' + k + '/1.m3u8', () => ({ body: seg(k) }));
            e.route('GET', 'https://b/b1.ts', () => ({ chunks: [[5, 40000], [1005, 142400]], total: 1000000, delay: 1100, body: '' }));
            e.route('GET', 'https://c/c1.ts', () => ({ chunks: [[5, 40000], [205, 560000]], total: 1000000, delay: 300, body: '' }));
            const lines = [mkL('a'), mkL('b'), mkL('c')];
            const bgr = e.api.segBackground(lines, { gate: () => true, keep: () => true, busy: () => Date.now(), skip: l => l === lines[0], onLine() { } });
            await until(() => typeof lines[2].segKBps === 'number' && e.reqs(/b1\.ts/).length >= 3, 9000);
            await new Promise(r => setTimeout(r, 600));
            bgr.stop();
            ok(e.reqs(/b1\.ts/).length === 3 && lines[1].segKBps == null, '电视:播放器同时一直在拉、量出慢(偏低不能信)→ 不标,最多试 3 回', e.reqs(/b1\.ts/).length);
            ok(lines[2].segKBps > 1000, '电视:播放器同时在拉、量出来还是快 → 照记', lines[2].segKBps);
        }
        {
            const e = makeEnv();
            e.TV.play = { _pure: { SEGBG: K, segBgTrust: trust } };
            let segNow = '';
            for (const k of ['b', 'c']) {
                e.route('GET', 'https://' + k + '/1.m3u8', () => ({ body: seg(k) }));
                e.route('GET', 'https://' + k + '/' + k + '1.ts', () => { segNow = k; return { chunks: [[5, 40000], [1005, 142400]], total: 1000000, delay: 1100, body: '' }; });
            }
            const lines = [mkL('a'), mkL('b'), mkL('c')];
            const live = segLive(e);
            const bgr = e.api.segBackground(lines, { gate: () => true, keep: () => segNow !== 'b', skip: l => l === lines[0], onLine() { } });
            await until(() => typeof lines[2].segKBps === 'number' && e.reqs(/b1\.ts/).length >= 3, 12000);
            await new Promise(r => setTimeout(r, 1200));
            bgr.stop();
            ok(e.reqs(/b1\.ts/).length === 3 && lines[1].segKBps == null && !lines[1].slow && !lines[1].segNa, '电视:拉着时让给播放(缓冲不够 / 拖动 / 后台)→ 稍后再测,最多 3 回;都让了就不标(不算慢、不算测不通)', e.reqs(/b1\.ts/).length);
            ok(typeof lines[2].segKBps === 'number' && live.max === 1 && live.n === 0, '接着测别的;分片一次只拉一条、让的时候 XHR 都停了', live);
        }
        {
            const e = makeEnv();
            e.TV.play = { _pure: { SEGBG: K, segBgTrust: trust } };
            e.route('GET', 'https://b/1.m3u8', () => ({ body: seg('b') }));
            let gateCalls = 0;
            const bgr = e.api.segBackground([mkL('a'), mkL('b')], { gate: () => { gateCalls++; return false; }, keep: () => true, onLine() { } });
            await new Promise(r => setTimeout(r, 1300));
            bgr.stop();
            ok(gateCalls > 0 && !e.requests.filter(q => q.url.indexOf('/api/seg-speed') !== 0).length, '电视:播放器说不行(没放稳 / 在拉分片 / 缓冲不够)就一个探测请求都不发(只拉同地区的视频测速)');
        }
        {
            // 清单打不开(404 / 域名不存在):标「视频测不通」(灰),不写缓存、不标慢;换线路面板(applySeg)时清掉
            const e = makeEnv();
            e.TV.play = { _pure: { SEGBG: K, segBgTrust: trust } };
            const lines = [mkL('a'), mkL('b')];
            const seen = [];
            const bgr = e.api.segBackground(lines, { gate: () => true, keep: () => true, skip: l => l === lines[0], onLine: l => seen.push(l.key) });
            await until(() => seen.includes('b'), 4000);
            bgr.stop();
            ok(lines[1].segNa === true && lines[1].segKBps == null && !lines[1].slow && !JSON.parse(e.store.donggua_seg_speed || '{}').b, '电视:清单打不开 → 标「视频测不通」,不写缓存、不标慢');
            e.P.applySeg(lines[1], null);
            ok(lines[1].segNa === false, '电视:重新套测速结果时清掉「测不通」');
            const PLY = fs.readFileSync(path.join(ROOT, 'public/tv/player.js'), 'utf8'), DET = fs.readFileSync(path.join(ROOT, 'public/tv/ui.js'), 'utf8'), CSS = fs.readFileSync(path.join(ROOT, 'public/tv/tv.css'), 'utf8');
            ok(/l\.segNa \? '<small class="spd-na">视频测不通<\/small>'/.test(PLY) && /l\.segNa \? ' · <b class="spd-na">视频测不通<\/b>'/.test(DET) && /\.chip small\.spd-na \{ color: #9a9aa3;/.test(CSS), '电视:播放器线路页和详情页都显示灰字「视频测不通」');
        }
    }
    // 自动选最快是会员功能;没开时先用上次手动选的线路;开着时换集换到更快的线路(和网页版同一套)
    {
        const mkL2 = (key, o) => Object.assign({ key, name: key.toUpperCase(), vodId: '1', test: 'direct', latency: 200, raw: { site_profile: { tier: 'clean' } } }, o || {});
        // main 没有开放访问(没有访客,isGuest 恒 false):自动选最快人人可用
        const g = makeEnv({ ls: { tv_open_access: '1', donggua_auto_fastest: 'true' } });
        ok(g.api.autoFastest() === true, 'main 没有访客:开放访问标记不影响自动选最快');
        const m = makeEnv({ ls: { donggua_auto_fastest: 'true' } });
        ok(m.api.autoFastest() === true, '开着就生效');
        const MINE = fs.readFileSync(path.join(ROOT, 'public/tv/mine.js'), 'utf8');
        ok(MINE.includes('data-a="fast"'), '电视「我的」:自动选最快开关人人都有');

        const e = makeEnv();
        const w = { lines: [mkL2('a', { latency: 100 }), mkL2('b', { latency: 400 }), mkL2('c', { latency: 300, test: 'server' })] };
        ok(e.api.bestLine(w) === 0, '(没记过手选的站:按平常挑延迟低的)');
        e.api.setPrefLine(w.lines[1]);
        ok(e.api.bestLine(w) === 1, '没开自动选最快:上次手动选的站有这部剧、测得通 → 先用它');
        e.api.setPrefLine(w.lines[2]);
        ok(e.api.bestLine(w) === 0, '上次手选的站这部剧只有服务器能通:不用它,照平常挑');
        e.store.donggua_auto_fastest = 'true';
        e.api.setPrefLine(w.lines[1]);
        ok(e.api.bestLine(w) === 0, '开着自动选最快:不管上次手选的,按快慢挑');

        const f = makeEnv({ ls: { donggua_auto_fastest: 'true' } });
        const eps2 = [{ name: '第1集', url: 'u1' }, { name: '第2集', url: 'u2' }];
        const wf = { lines: [mkL2('c', { segKBps: 480, segNeed: 300, eps: eps2 }), mkL2('f', { latency: 300, segKBps: 1500, segNeed: 300, eps: eps2 })] };
        ok(f.api.fasterLine(wf, 0, '第2集') === 1, '换集:现在这条 1.6 倍、另一条 5 倍 → 下一集换过去');
        wf.lines[0].segKBps = 720;
        ok(f.api.fasterLine(wf, 0, '第2集') === -1, '现在这条 2.4 倍(够用):不换');
        wf.lines[0].segKBps = 480;
        wf.lines[1].raw = { site_profile: { tier: 'ads' } };
        ok(f.api.fasterLine(wf, 0, '第2集') === -1, '更快的那条分级更差:不换');
        wf.lines[1].raw = { site_profile: { tier: 'clean' } };
        wf.lines[1].eps = [{ name: '第1集', url: 'x1' }];
        ok(f.api.fasterLine(wf, 0, '第2集') === -1, '更快的那条没有这一集:不换');
        f.store.donggua_auto_fastest = 'false';
        wf.lines[1].eps = eps2;
        ok(f.api.fasterLine(wf, 0, '第2集') === -1, '没开自动选最快:不换');
        const PLY2 = fs.readFileSync(path.join(ROOT, 'public/tv/player.js'), 'utf8');
        ok(PLY2.includes('manualLine = true;') && PLY2.includes("TV.api.fasterLine(work, lineIdx, nm)") && PLY2.includes('TV.api.setPrefLine(work.lines[i])'), '电视播放器:手动换线记下站名、这一部不再自动换;换集时问 fasterLine');
    }
    // 自动选最快(segPick,视频速度为主):缓存里的速度够定下来就不等;测的时候挑出来的那条够快(≥码率×3.4)就停;不够快才把可能更快的都测
    {
        const t = Date.now();
        const keys = ['a', 'b', 'c'];
        const seg = n => '#EXTM3U\n#EXTINF:4,\n' + n + '0.ts\n#EXTINF:4,\n' + n + '1.ts\n#EXTINF:4,\n' + n + '2.ts\n';
        const mkS = k => ({ vod_id: 1, vod_name: 'T', site_key: k, site_name: k.toUpperCase(), vod_play_url: '第1集$https://' + k + '/1.m3u8', site_profile: { tier: 'clean' } });
        // total:这一片多大(4 秒一片 → 码率 = total / 4)。a 慢(约 90KB/s);b 约 1MB/s;c 约 2.5MB/s
        const mkE = (total, ls) => {
            const e = makeEnv({ ls: Object.assign({ donggua_site_health2: JSON.stringify(Object.fromEntries(keys.map((k, i) => [k, { latency: 100 + i * 100, testType: 'direct', ts: t }]))) }, ls || {}) });
            for (const k of keys) e.route('GET', 'https://' + k + '/1.m3u8', () => ({ body: seg(k) }));
            e.route('GET', 'https://a/a1.ts', () => ({ chunks: [[5, 40000], [1005, 142400]], total, delay: 1100, body: '' }));
            e.route('GET', 'https://b/b1.ts', () => ({ chunks: [[5, 40000], [505, 560000]], total, delay: 600, body: '' }));
            e.route('GET', 'https://c/c1.ts', () => ({ chunks: [[5, 40000], [205, 560000]], total, delay: 300, body: '' }));
            return e;
        };
        {
            // 码率 732KB/s:b(1MB/s)不慢但只有 1.4 倍,不够快 → c 也测,挑 c(3.5 倍)
            const e = mkE(3000000), w = e.P.workFromGroup({ name: 'T', sources: keys.map(mkS) });
            let fired = 0;
            const live = segLive(e);
            await e.api.testLines(w, null, { video: true, fastest: true, onFastest: () => { fired++; } }).done;
            const L = k => w.lines.find(l => l.key === k);
            ok(fired === 1, '自动选最快:挑好调一次 onFastest(详情页据此换线 / 接着播)');
            ok(live.max === 1 && live.seen === 3, '自动选最快(一次两条在测):分片照样一条条拉', live);
            ok(['a1', 'b1', 'c1'].every(n => e.reqs(new RegExp(n + '\\.ts')).length === 1), '挑出来的 b 不够快(1.4 倍码率):可能更快的 c 也测');
            ok(w.lines[e.api.fastestLine(w)].key === 'c' && L('a').slow, 'fastestLine:挑视频最快的 c(a 慢的不算)', w.lines.map(l => l.key + ':' + l.segKBps + '/' + l.segNeed).join(' '));
        }
        {
            // 码率 244KB/s:b 测出 1MB/s = 4 倍码率,够快 → 不再等 c(c 速度上赢不了它、分级也一样),挑 b
            const e = mkE(1000000), w = e.P.workFromGroup({ name: 'T', sources: keys.map(mkS) });
            let cAt = null;
            await e.api.testLines(w, null, { video: true, fastest: true, onFastest: () => { cAt = w.lines.find(l => l.key === 'c').segKBps; } }).done;
            ok(cAt == null && w.lines[e.api.fastestLine(w)].key === 'b', '测出的 b 够快(≥码率×3.4):马上定下来,不等 c', { cAt, pick: w.lines[e.api.fastestLine(w)].key });
        }
        {
            // 1 小时内都测过(放的时候后台测的):打开就定,不拉分片、不等测延迟
            const now = Date.now();
            const sp = { a: { kbps: 90, need: 250, ts: now }, b: { kbps: 600, need: 250, ts: now }, c: { kbps: 2500, need: 250, ts: now } };
            const e = mkE(1000000, { donggua_seg_speed: JSON.stringify(sp) }), w = e.P.workFromGroup({ name: 'T', sources: keys.map(mkS) });
            let firedAt = -1;
            const t0 = Date.now();
            await e.api.testLines(w, null, { video: true, fastest: true, onFastest: () => { firedAt = Date.now() - t0; } }).done;
            ok(firedAt >= 0 && firedAt < 100 && !e.reqs(/\.ts$/).length && w.lines[e.api.fastestLine(w)].key === 'c', '速度都在缓存里:打开马上挑好(不拉分片),挑视频最快的 c(b 2.4 倍不如 c)', { firedAt, segs: e.reqs(/\.ts$/).length });
        }
        {
            // 测延迟没测完的线路可能更好(分级更好的还在测)→ 等它;还在测的分级不比挑出来的好 → 不等
            const P = makeEnv().P;
            const mk = (key, kbps, tier, extra) => Object.assign({ key, name: key, vodId: '1', test: 'direct', latency: 200, segKBps: kbps, segNeed: 200, slow: false, raw: { site_profile: { tier } } }, extra || {});
            const pendClean = mk('p', undefined, 'clean', { test: '', latency: 999, _pend: true });
            const plan = (lines) => { const r = P.segPlan(lines, {}); return [r.best && r.best.key, r.todo.map(l => l.key), r.pend]; };
            same(plan([mk('wm', 5000, 'ads'), pendClean]), ['wm', [], true], 'segPlan:有水印的够快,但还在测延迟的那条是无广告 → 等它');
            same(plan([mk('cl', 5000, 'clean'), Object.assign({}, pendClean, { raw: { site_profile: { tier: 'ads' } } })]), ['cl', [], false], 'segPlan:无广告的够快,还在测的只是有水印的 → 不等');
            same(plan([mk('wm', 5000, 'ads'), mk('cl', undefined, 'clean'), mk('in', undefined, 'insert', { latency: 100 })]), ['cl', ['cl', 'in'], false], 'segPlan:没测过的无广告先测;挑出来的还没测过时同档的都可能更快(按分级排)');
            same(plan([mk('cl', 5000, 'clean'), mk('c2', undefined, 'clean', { latency: 80 }), mk('wm', undefined, 'ads')]), ['cl', [], false], 'segPlan:测过的无广告够快,别的分级不比它好 → 谁都不测(没测过的延迟低也不换)');
        }
        const P = makeEnv().P, api = makeEnv().api;
        const mk = (key, kbps, tier, need) => ({ key, name: key, vodId: '1', test: 'direct', latency: 200, segKBps: kbps, segNeed: need || 200, slow: kbps < (need || 200) * 1.3, raw: { site_profile: { tier } } });
        const at = (lines) => lines[api.fastestLine({ lines })].key, eq = (a, b, m) => ok(a === b, m, a === b ? undefined : { got: a, want: b });
        eq(at([mk('wm', 1000, 'ads'), mk('cl', 950, 'clean')]), 'cl', 'fastestLine:差不到 15% 时按分级挑(无广告 950 胜有水印 1000)');
        eq(at([mk('wm', 5000, 'ads'), mk('cl', 700, 'clean')]), 'cl', 'fastestLine:都够快(≥码率×3.4,封顶 4 倍算一样快)→ 挑无广告的(700K/s 胜有水印 5M/s)');
        eq(at([mk('wm', 5000, 'ads'), mk('cl', 400, 'clean')]), 'wm', 'fastestLine:无广告的只有 2 倍码率、有水印的够快 → 挑快的(视频速度为主)');
        eq(at([mk('a', 1000, 'clean', 500), mk('b', 900, 'clean', 200)]), 'b', 'fastestLine:按「速度 ÷ 码率」比,不按绝对速度(900K/s 码率 200 胜 1000K/s 码率 500)');
        eq(at([mk('x', 100, 'clean'), mk('y', 200, 'clean')]), 'y', 'fastestLine:全慢 → 挑慢里最快的');
        ok(P.segPick && P.segPlan && typeof api.autoFastest === 'function' && typeof api.segFull === 'function', '导出齐全');
        ok(/var SEG_PLENTY = 2\.5, SEG_NEAR = 0\.85;/.test(API_JS) && /var FAST_N = 6, FAST_MS = 8000;/.test(API_JS) && /end = latEnd \+ FAST_MS/.test(API_JS) && /active >= 2\) return;/.test(API_JS),
            '电视:速度封顶 2.5 倍 / 差 15% 内算一样快;自动选最快最多测 6 条、一次两条,还在测延迟的最多等 4 秒、再多等 8 秒(和网页版同一条)');
        ok(/const SEG_PICK = \{ PLENTY: 2\.5, NEAR: 0\.85 \};/.test(HTML), '网页版同一组常数');
    }
    {
        const e = makeEnv();
        // 开关:本机记住,没开同步不推
        ok(e.api.autoFastest() === false, '默认关');
        e.api.setAutoFastest(true);
        ok(e.store.donggua_auto_fastest === 'true' && e.api.autoFastest() === true && !e.reqs(/settings\/push/).length, '打开:本机记住;没登录同步账号不推');
    }
    {
        // 登录了同步账号:开关推到账号设置;启动时拉回来
        const e = makeEnv({ ls: { emax_auth_hash: 'tok123', emax_auth_type: 'password' } });
        e.route('GET', '/api/config', () => ({ body: { sync_enabled: true, favorites_enabled: true } }));
        e.route('GET', '/api/history/pull', () => ({ body: { sync_enabled: true, history: [], deleted: [] } }));
        e.route('GET', '/api/favorites', () => ({ body: { enabled: true, items: [] } }));
        e.route('GET', '/api/settings/pull', () => ({ body: { sync_enabled: true, settings: { autoFastest: true } } }));
        const pushes = [];
        e.route('POST', '/api/settings/push', (req) => { pushes.push(req.body); return { body: { sync_enabled: true, saved: 1 } }; });
        await e.api.init();
        await sleep(30);
        ok(e.store.donggua_auto_fastest === 'true' && e.api.autoFastest() === true, '登录了:启动时从账号设置拉回「自动选最快」');
        e.api.setAutoFastest(false);
        await sleep(10);
        ok(pushes.length === 1 && pushes[0].settings.autoFastest === false && pushes[0].token === 'tok123', '登录了:点开关推到账号设置(user_settings.autoFastest)', JSON.stringify(pushes));
    }

    // 选集 / 直播 / 联想
    {
        const e = makeEnv();
        e.route('GET', '/api/detail?site_key=s&id=5', () => ({ body: { list: [{ vod_play_url: '第1集$https://x/1.m3u8#第2集$https://x/2.m3u8' }] } }));
        const l = e.P.buildLine({ site_key: 's', site_name: 'S', vod_id: 5, vod_play_url: '' });
        ok(e.api.hasEp(l, '第1集') === null, 'hasEp:选集还没拉到 → null(未知)');
        const eps = await e.api.loadEps(l);
        ok(eps.length === 2 && l.playUrl && e.api.hasEp(l, '第02集') === true && e.api.hasEp(l, '第3集') === false && e.api.hasEp(l, 1) === true && e.api.hasEp(l, 2) === false, 'loadEps:拉详情(20s)并缓存在线路上;hasEp 按集名 / 下标');
        const bad = e.P.buildLine({ site_key: 'q', vod_id: 1 });
        e.route('GET', '/api/detail?site_key=q', () => ({ status: 500, body: {} }));
        ok(J(await e.api.loadEps(bad)) === '[]', 'loadEps 失败回 [](不 reject)');
        e.route('GET', '/api/live/channels', () => ({ body: { enabled: true, channels: [{ id: 'lv_1', name: 'CCTV1', group: '央视', sources: [{ url: 'u' }] }, { id: 'lv_2', name: 'X', group: '成人', adult: true, sources: [] }], groups: ['央视', '成人', '空组'] } }));
        const lc = await e.api.liveChannels();
        ok(lc.enabled && lc.channels.length === 1 && J(lc.groups) === J(['央视']) && JSON.parse(e.store.donggua_live_cache).channels.length === 2, '直播:成人频道默认藏起来,组只留有频道的;缓存原样存');
        e.store.donggua_filter_nsfw = 'false';
        ok((await e.api.liveChannels()).channels.length === 2 && e.reqs(/live\/channels/).length === 1, '关了过滤能看到;2 小时内走缓存');
        for (let i = 0; i < 14; i++) e.api.addLiveRecent({ id: 'c' + i, name: 'C' + i, sources: [{ url: 1 }, { url: 2 }, { url: 3 }, { url: 4 }, { url: 5 }, { url: 6 }, { url: 7 }] });
        const rec = e.api.liveRecent();
        ok(rec.length === 12 && rec[0].id === 'c13' && rec[0].sources.length === 6, '最近频道:最新在前、最多 12 个、每个最多 6 个源');
        let sug = 0;
        e.route('GET', '/api/tv/suggest', (req) => { sug++; return { body: { list: [{ title: '庆余年', year: '', kind: '电视剧' }] } }; });
        const [a, b2] = await Promise.all([e.api.suggest('Q'), e.api.suggest('QY')]);
        ok(sug === 1 && a.length === 0 && b2[0].title === '庆余年', 'suggest:连着打字只发最后一个词');
        await e.api.suggest('qy');
        ok(sug === 1, 'suggest:同一个词 10 分钟内走内存缓存(不分大小写)');
    }
})();

console.log('③ server.js /api/tv/suggest');
{
    const SRV = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    ok((SRV.match(/\r\n/g) || []).length === (SRV.match(/\n/g) || []).length, 'server.js 仍然全是 CRLF');
    const S = SRV.split('\r\n').join('\n');
    const m = /\/\/ <tv-suggest-core>\n([\s\S]*?)\n\/\/ <\/tv-suggest-core>/.exec(S);
    ok(!!m, '找到 <tv-suggest-core> 段');
    const C = new Function(m[1] + '\nreturn { tvSugClean, tvSugFromIqiyi, tvSugFrom360, tvSugMerge, tvSugQuery };')();
    const live = S.indexOf("app.get('/api/live/channels'"), sug = S.indexOf("app.get('/api/tv/suggest', tvSuggestLimiter");
    ok(live > 0 && sug > live && S.slice(live, sug).split('app.get(').length === 2, '路由紧跟在 /api/live/channels 后面,带限流');
    ok(/rateLimit\(\{ windowMs: 60 \* 1000, max: 60, keyGenerator: ipKey/.test(S.slice(sug - 3000, sug)), '每 IP 每分钟 60 次');
    // 2026-11 录下来的爱奇艺回包(qyn)
    const iq = { code: 'A00000', data: [
        { aid: 0, name: '庆余年', cid: 0, cname: '', year: 2010, presentation_element: { tags: [{ name: '电视剧' }] } },
        { aid: 0, name: '庆余年第二季', cname: '', year: 2026, presentation_element: { tags: [{ name: '电视剧' }] } },
        { aid: 0, name: '庆余年第3季免费全集', cname: '', year: 2026 }, { aid: 0, name: '庆余年第三季电视剧', year: 2026 },
        { aid: 8948661384860901, name: '凡人歌', cid: 2, cname: '电视剧', year: 2024, presentation_element: { tags: [{ name: '电视剧' }, { name: '第30届白玉兰奖提名' }] } },
        { aid: 0, name: '去有你的地方', year: 2010, presentation_element: { tags: [{ name: '短剧' }] } }, { aid: 0, name: '' }, null
    ] };
    same(C.tvSugFromIqiyi(iq), [
        { title: '庆余年', year: '', kind: '电视剧' }, { title: '庆余年第二季', year: '', kind: '电视剧' }, { title: '庆余年第3季', year: '', kind: '' }, { title: '庆余年第三季', year: '', kind: '' },
        { title: '凡人歌', year: '2024', kind: '电视剧' }, { title: '去有你的地方', year: '', kind: '短剧' }
    ], '爱奇艺:联想词(aid=0)不给假年份;类型取 cname / 白名单标签;剥 SEO 尾巴');
    const so = { result: [{ word: '庆余年第一季电视剧全集免费' }, { word: '庆余年2第二季电视剧免费观看完整版' }, { word: '庆余年演员表' }, { word: '庆余年第三季什么时候上映' }, { word: '庆余年第二季40集免费观看' }, { word: '庆余年小说免费阅读全文' }, { word: '庆余年1' }, { word: '延禧攻略电视连续剧' }] };
    same(C.tvSugFrom360(so).map(x => x.title), ['庆余年第一季', '庆余年2第二季', '庆余年第二季', '庆余年1', '延禧攻略'], '360:剥「电视剧全集免费观看」类尾巴,演员表 / 小说 / 什么时候上映 这类不是片名的丢掉');
    same(C.tvSugMerge([[{ title: '庆余年', year: '', kind: '' }, { title: '庆 余年', year: '2019', kind: '电视剧' }], Array.from({ length: 20 }, (_, i) => ({ title: 'T' + i }))], 12).map(x => x.title + x.year + x.kind).slice(0, 2), ['庆余年2019电视剧', 'T0'], '去重(忽略空格),补上缺的年份 / 类型');
    ok(C.tvSugMerge([Array.from({ length: 20 }, (_, i) => ({ title: 'T' + i }))], 12).length === 12, '最多 12 条');
    same(['qyn', ' 庆余年 ', '庆余年：第二季', 'a'.repeat(21), '<script>', '', null, ['x'], 'ABC123'].map(C.tvSugQuery), ['qyn', '庆余年', '庆余年第二季', '', '', '', '', '', 'ABC123'], '输入只认字母 / 数字 / 汉字,≤20 字(空格和常见标点先去掉)');
    ok(C.tvSugClean('<b>庆余年</b> 第二季 全集') === '庆余年 第二季' && C.tvSugClean('全集') === '全集', '清洗:去标签;整串都是"尾巴"时原样留着');
}

console.log('④ 详情页 detail.js:自动选最快 / 换线(假 DOM + 假 TV,测速结果由测试按顺序喂)');
await (async () => {
    // ---- 极简 DOM:够 detail.js 用(innerHTML 解析、class / 属性 / 后代选择器、closest、事件冒泡)----
    const ESC = { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' };
    const unesc = s => s.replace(/&(amp|lt|gt|quot|#39);/g, (m, k) => ({ amp: '&', lt: '<', gt: '>', quot: '"', '#39': "'" })[k]);
    const VOID = new Set(['img', 'br', 'input', 'hr']);
    const comp = s => { const c = { tag: null, cls: [], at: [] }, re = /\.([-\w]+)|\[([-\w]+)(?:="([^"]*)")?\]|([a-zA-Z][a-zA-Z0-9]*)/g; let m; while ((m = re.exec(s))) { if (m[1]) c.cls.push(m[1]); else if (m[2]) c.at.push([m[2], m[3]]); else c.tag = m[4].toLowerCase(); } return c; };
    const one = (el, c) => el.tagName !== '#text' && (!c.tag || el.tagName === c.tag) && c.cls.every(k => el.classList.contains(k)) && c.at.every(([k, v]) => v === undefined ? el.hasAttribute(k) : el.getAttribute(k) === v);
    const matches = (el, sel) => {
        const parts = sel.trim().split(/\s+/).map(comp);
        if (!one(el, parts[parts.length - 1])) return false;
        let x = el.parentNode;
        for (let i = parts.length - 2; i >= 0; i--) { while (x && !one(x, parts[i])) x = x.parentNode; if (!x) return false; x = x.parentNode; }
        return true;
    };
    class FEl {
        constructor(tag, attrs, text) { this.tagName = tag; this.attrs = attrs || {}; this.kids = []; this.parentNode = null; this.ls = {}; this.style = {}; this.text = text || ''; }
        get className() { return this.attrs.class || ''; }
        set className(v) { this.attrs.class = String(v); }
        get classList() {
            const self = this, list = () => self.className.split(/\s+/).filter(Boolean);
            return {
                contains: c => list().includes(c),
                add: c => { if (!list().includes(c)) self.className = list().concat(c).join(' '); },
                remove: c => { self.className = list().filter(x => x !== c).join(' '); },
                toggle: (c, on) => { if (on === undefined) on = !list().includes(c); self.className = list().filter(x => x !== c).concat(on ? [c] : []).join(' '); return on; }
            };
        }
        getAttribute(k) { return Object.prototype.hasOwnProperty.call(this.attrs, k) ? this.attrs[k] : null; }
        setAttribute(k, v) { this.attrs[k] = String(v); }
        hasAttribute(k) { return this.getAttribute(k) != null; }
        get firstChild() { return this.kids[0] || null; }
        appendChild(c) { if (c.parentNode) c.parentNode.removeChild(c); c.parentNode = this; this.kids.push(c); return c; }
        removeChild(c) { const i = this.kids.indexOf(c); if (i >= 0) this.kids.splice(i, 1); c.parentNode = null; return c; }
        _wipe() { for (const c of this.kids) c.parentNode = null; this.kids = []; this.text = ''; }   // 不叫 clear:ui.js 的海报墙会在元素上挂自己的 clear()
        set innerHTML(h) {
            this._wipe();
            const re = /<\/([a-zA-Z0-9]+)\s*>|<([a-zA-Z0-9]+)((?:\s+[^\s=>/]+(?:="[^"]*")?)*)\s*(\/?)>|([^<]+)/g;
            let cur = this, m;
            while ((m = re.exec(String(h)))) {
                if (m[1]) { if (cur !== this) cur = cur.parentNode; continue; }
                if (m[5]) { cur.appendChild(new FEl('#text', null, unesc(m[5]))); continue; }
                const attrs = {}, ar = /([^\s=>/]+)(?:="([^"]*)")?/g; let a;
                while ((a = ar.exec(m[3] || ''))) attrs[a[1]] = a[2] == null ? '' : unesc(a[2]);
                const el = cur.appendChild(new FEl(m[2].toLowerCase(), attrs));
                if (!VOID.has(el.tagName) && !m[4]) cur = el;
            }
        }
        set textContent(t) { this._wipe(); this.text = String(t); }
        get textContent() { return this.text + this.kids.map(c => c.textContent).join(''); }
        contains(x) { for (; x; x = x.parentNode) if (x === this) return true; return false; }
        addEventListener(ev, f) { (this.ls[ev] = this.ls[ev] || []).push(f); }
        removeEventListener() { }
        querySelectorAll(sel) { const out = [], walk = el => { for (const c of el.kids) { if (matches(c, sel)) out.push(c); walk(c); } }; walk(this); return out; }
        querySelector(sel) { return this.querySelectorAll(sel)[0] || null; }
        closest(sel) { for (let x = this; x; x = x.parentNode) if (x.tagName !== '#text' && matches(x, sel)) return x; return null; }
    }
    const DET_JS = fs.readFileSync(path.join(ROOT, 'public/tv/detail.js'), 'utf8'), UI_JS = fs.readFileSync(path.join(ROOT, 'public/tv/ui.js'), 'utf8');
    const mkEps = (n, pre) => (pre || []).concat(Array.from({ length: n }, (_, i) => '第' + (i + 1) + '集')).map(name => ({ name, url: 'u' }));
    // lines:[{ name, eps, defer }];defer = 这条线路的集数要现拉(收藏 / 历史快照没带 vod_play_url),测试里 D.res(i) 才回来
    const openDetail = (o) => {
        const D = { goes: [], toasts: [], stack: [{ name: 'detail' }], clock: 0, seq: 0, timers: new Map(), res: {} };
        const body = new FEl('body');
        const fire = (el, type) => { const ev = { type, target: el }; for (let x = el; x; x = x.parentNode) (x.ls[type] || []).slice().forEach(f => f(ev)); };
        let cur = null;
        const work = { title: '测试剧', lines: o.lines.map((l, i) => ({ name: l.name, key: 'k' + i, test: 'direct', latency: 200 + i * 100, eps: l.defer ? null : l.eps })) };
        work.lines.forEach((l, i) => { if (o.lines[i].defer) l._p = new Promise(r => { D.res[i] = () => { l.eps = o.lines[i].eps; r(l.eps); }; }); });
        const TV = {
            screen(name, f) { D.factory = f; },
            el(html) { const d = new FEl('div'); d.innerHTML = String(html).replace(/^\s+/, ''); return d.firstChild; },
            $: (sel, root) => (root || body).querySelector(sel),
            $$: (sel, root) => (root || body).querySelectorAll(sel),
            on(el, ev, fn) { el.addEventListener(ev, fn); return el; },
            each(a, f) { for (let i = 0; i < (a ? a.length : 0); i++) f(a[i], i); },
            esc: s => s == null ? '' : String(s).replace(/[&<>"']/g, c => ESC[c]),
            fmtTime: t => String(t),
            focus(el) { if (!el) return; cur = el; fire(el, 'tvfocus'); },
            focused: () => (cur && body.contains(cur) ? cur : null),
            focusFirst(root) { const els = root.querySelectorAll('.f'); if (!els.length) return false; TV.focus(els.find(e => e.hasAttribute('data-first')) || els.find(e => e.classList.contains('on')) || els[0]); return true; },
            current: () => D.stack[D.stack.length - 1],
            go(name, params) { D.goes.push({ name, line: params.line, ep: params.ep }); D.stack.push({ name }); },
            toast(m) { D.toasts.push(m); },
            whenSettled(f) { f(); },
            layer(el, opt) { body.appendChild(el); if (opt && opt.onOpen) opt.onOpen(); return { close() { body.removeChild(el); if (opt && opt.onClose) opt.onClose(); } }; },
            api: {
                lastWatch: () => null, isFav: () => false, orderLines() { }, getResume: () => 0,
                matchEp: (line, name, fb) => { const i = (line.eps || []).findIndex(e => e.name === name); return i >= 0 ? i : fb; },
                loadEps: (line) => line._p || Promise.resolve(line.eps || []),
                autoFastest: () => o.autoFastest !== false, bestLine: () => o.best, fastestLine: () => o.fastest,
                // 测速缓存都在(1 小时内开过同站的片):testLines 当场回一次 onUpdate(null, false);onFastest / 测完由测试按顺序喂
                testLines(w, onUpdate, opts) { D.onUpdate = onUpdate; D.topts = opts; if (o.warm) onUpdate(null, false); return { cancel() { } }; }
            }
        };
        const later = (f, ms, every) => { const id = ++D.seq; D.timers.set(id, { f, at: D.clock + (+ms || 0), every }); return id; };
        vm.runInNewContext(UI_JS + '\n' + DET_JS, { window: { TV }, setTimeout: (f, ms) => later(f, ms, 0), setInterval: (f, ms) => later(f, ms, ms), clearTimeout: id => D.timers.delete(id), clearInterval: id => D.timers.delete(id) }, { filename: 'detail.js' });
        const scr = D.factory(Object.assign({ work }, o.params || {}), {});
        body.appendChild(scr.el);
        if (!TV.focused()) TV.focusFirst(scr.el);
        D.advance = async (ms) => {
            const end = D.clock + ms;
            for (; ;) {
                let best = null, bid = 0;
                for (const [id, t] of D.timers) if (t.at <= end && (!best || t.at < best.at)) { best = t; bid = id; }
                if (!best) break;
                D.clock = best.at;
                if (best.every) best.at += best.every; else D.timers.delete(bid);
                best.f();
                await sleep(0);
            }
            D.clock = end;
        };
        Object.assign(D, { TV, body, el: scr.el, scr, fire, work, $: sel => TV.$(sel, scr.el), lineBtn: () => TV.$('[data-act="lines"]', scr.el).textContent });
        return D;
    };
    {
        // #13:缓存都在 → testLines 先按延迟换到 B,接着 onFastest 换到最快的 C,最后的 onUpdate(null, true) 不能再按延迟换回 B;
        //       C 的集数要现拉时,开播那次(autoplay 记下的)不能被换回去弄丢
        const d = openDetail({ warm: true, best: 1, fastest: 2, params: { autoplay: true }, lines: [{ name: 'A', eps: mkEps(3) }, { name: 'B', eps: mkEps(3) }, { name: 'C', eps: mkEps(3), defer: true }] });
        await sleep(0);
        ok(/B/.test(d.lineBtn()) && d.toasts.includes('正在找最快的线路…') && !d.goes.length, '测完前:先按延迟换到 B(fastestLine 测不出来时的兜底),开播等测完', d.lineBtn());
        d.topts.onFastest();
        d.onUpdate(null, true);
        await sleep(0);
        d.res[2]();
        await sleep(0); await sleep(0);
        ok(/C/.test(d.lineBtn()), '自动选最快挑的 C 不被测完的那次 onUpdate 按延迟换回 B', d.lineBtn());
        ok(d.toasts.includes('换到最快的线路「C」'), '提示换到最快的线路');
        same(d.goes, [{ name: 'player', line: 2, ep: 0 }], '等着的那次开播没丢:C 的集数读完就在 C 上播');
    }
    {
        // #14:集数格里挑着集时自动选最快晚到(冷缓存常 8~20 秒)→ 换线重画格子后焦点放回同一集,不丢焦点
        const lines = [{ name: 'A', eps: mkEps(100) }, { name: 'C', eps: mkEps(100, ['预告']), defer: true }];
        const d = openDetail({ best: 0, fastest: 1, lines });
        await sleep(0);   // 首屏集数读完画格子
        d.TV.focus(d.$('.dt-ranges .chip[data-r="2"]'));   // 移到 61-90 那块
        const ep = d.$('.dt-grid .ep[data-ep="64"]');
        ok(!!ep && ep.textContent === '65', '区间切到 61-90,格子里有第 65 集');
        d.TV.focus(ep);
        d.topts.onFastest();
        ok(d.TV.focused() === null, '换线读集数时旧格子没了(焦点暂时没地方)');
        d.res[1]();
        await sleep(0); await sleep(0);
        const f = d.TV.focused();
        ok(/C/.test(d.lineBtn()) && !!f && f.getAttribute('data-ep') === '65' && f.textContent === '65', '读完:焦点回到新线路上同名的第 65 集(C 前面多一集预告,按集名对位),区间跟着切', f && [f.getAttribute('data-ep'), f.textContent]);
        ok(!!d.$('.dt-ranges .chip.on[data-r="2"]'), '区间标签跟着亮在 61-90');
        // 读集数的时候用户已经按方向键回到按钮行:不抢回来
        const d2 = openDetail({ best: 0, fastest: 1, lines });
        await sleep(0);   // 首屏集数读完画格子
        d2.TV.focus(d2.$('.dt-grid .ep[data-ep="3"]'));
        d2.topts.onFastest();
        const play = d2.$('[data-act="play"]');
        d2.TV.focus(play);
        d2.res[1]();
        await sleep(0); await sleep(0);
        ok(!!d2.TV.focused() && d2.TV.focused().getAttribute('data-act') === 'play', '读集数时焦点已经挪到播放键:不抢回选集(按钮行重画后还在播放键)', d2.TV.focused() && d2.TV.focused().attrs);
        // 焦点在区间标签上:回到原来那块(31-60),不跳回「当前集」那块(没看过 = 1-30)
        const d3 = openDetail({ best: 0, fastest: 1, lines });
        await sleep(0);   // 首屏集数读完画格子
        d3.TV.focus(d3.$('.dt-ranges .chip[data-r="1"]'));
        d3.topts.onFastest();
        d3.res[1]();
        await sleep(0); await sleep(0);
        const f3 = d3.TV.focused(), g3 = d3.$('.dt-grid .ep');
        ok(!!f3 && f3.getAttribute('data-r') === '1' && f3.classList.contains('on') && !!g3 && g3.getAttribute('data-ep') === '30', '焦点在区间标签 31-60 上:换线后还在 31-60(亮着),格子也是 31-60', [f3 && f3.attrs, g3 && g3.attrs]);
        // 新线路集数少:原来那块没了 → 落在最后一块(91-100 → 新线路 70 集的 61-70)
        const d4 = openDetail({ best: 0, fastest: 1, lines: [{ name: 'A', eps: mkEps(100) }, { name: 'C', eps: mkEps(70), defer: true }] });
        await sleep(0);
        d4.TV.focus(d4.$('.dt-ranges .chip[data-r="3"]'));
        d4.topts.onFastest();
        d4.res[1]();
        await sleep(0); await sleep(0);
        const f4 = d4.TV.focused(), g4 = d4.$('.dt-grid .ep');
        ok(!!f4 && f4.getAttribute('data-r') === '2' && f4.textContent === '61-70' && !!g4 && g4.getAttribute('data-ep') === '60', '新线路集数少、原来那块没了:落在最后一块 61-70', [f4 && f4.attrs, g4 && g4.attrs]);
    }
    {
        // 等测完的时候自己挑了线路、直接播了:测完(或 15 秒到了)不能再开一个播放器
        const d = openDetail({ best: 0, fastest: 0, params: { autoplay: true }, lines: [{ name: 'A', eps: mkEps(3) }, { name: 'B', eps: mkEps(3) }] });
        ok(d.toasts.includes('正在找最快的线路…') && !d.goes.length, '开了自动选最快:先等测完');
        d.fire(d.$('[data-act="lines"]'), 'tvok');
        d.fire(d.TV.$('.lp-i[data-l="1"]', d.body), 'tvok');
        await sleep(0);
        d.fire(d.$('[data-act="play"]'), 'tvok');
        await sleep(0);
        same(d.goes, [{ name: 'player', line: 1, ep: 0 }], '自己挑了 B 按播放:直接在 B 上播');
        d.topts.onFastest();
        await d.advance(16000);
        await sleep(0);
        same(d.goes, [{ name: 'player', line: 1, ep: 0 }], '之后测完 / 等满 15 秒:不再开第二个播放器');
    }
    {
        // 自动选最快关着(默认)、没看过、起播线路还没定(最好的不是第一条):等的 3.5 秒里用户自己按了播放 → 只开一个播放器;
        //   按完很快返回到这页,3.5 秒到了也不再自动开
        const lines = [{ name: 'A', eps: mkEps(3) }, { name: 'B', eps: mkEps(3) }];
        const d = openDetail({ autoFastest: false, best: 1, fastest: -1, params: { autoplay: true }, lines });
        await sleep(0);
        ok(!d.goes.length && !d.toasts.includes('正在找最快的线路…'), '自动选最快关着:先等起播线路定下来(最多 3.5 秒)');
        d.fire(d.$('[data-act="play"]'), 'tvok');
        await sleep(0);
        same(d.goes, [{ name: 'player', line: 0, ep: 0 }], '等的时候按了播放:马上播');
        await d.advance(1000);
        d.stack.pop(); d.scr.onShow(true);   // 返回到详情页
        await d.advance(3000);
        same(d.goes, [{ name: 'player', line: 0, ep: 0 }], '3.5 秒到了:不再自动开第二个播放器(返回到这页也不开)');
        // 没按:3.5 秒到了照常自动开播一次
        const d2 = openDetail({ autoFastest: false, best: 1, fastest: -1, params: { autoplay: true }, lines });
        await sleep(0);
        await d2.advance(3400);
        ok(!d2.goes.length, '没按:3.5 秒内还在等');
        await d2.advance(1000);
        await d2.advance(5000);
        same(d2.goes, [{ name: 'player', line: 0, ep: 0 }], '没按:3.5 秒到了自动开播,只开一次');
    }
    // —— ④b 搜索结果流式画墙(search.js + 真 ui.js):每一批都按线路数重排,前 N 部不一定还是墙上那 N 部 ——
    //   以前按位置截(results.slice(墙上张数)):重排后重复画已经在墙上的、漏掉排到前面的;先到的站只带 1 条线路,卡片一直写「1 线」
    {
        const UI_JS = fs.readFileSync(path.join(ROOT, 'public/tv/ui.js'), 'utf8');
        const SR_JS = fs.readFileSync(path.join(ROOT, 'public/tv/search.js'), 'utf8');
        const body = new FEl('body');
        let factory = null, partialCb = null, resolveFinal = null, opened = null;
        const store = {};
        const TV = {
            screen(name, f) { if (name === 'search') factory = f; },
            el(html) { const d = new FEl('div'); d.innerHTML = String(html).replace(/^\s+/, ''); return d.firstChild; },
            $: (sel, root) => (root || body).querySelector(sel),
            on(el, ev, fn) { el.addEventListener(ev, fn); return el; },
            each(a, f) { for (let i = 0; i < (a ? a.length : 0); i++) f(a[i], i); },
            esc: s => s == null ? '' : String(s).replace(/[&<>"']/g, c => ESC[c]),
            lazy() { }, focused: () => null, focusFirst: () => false, back() { }, openItem(it) { opened = it; }, noBackKey: false,
            store: { get: (k, d) => (k in store ? store[k] : d), set: (k, v) => { store[k] = v; }, del: k => { delete store[k]; } },
            api: {
                workCard: w => ({ title: w.title, badge: w.lines.length + ' 线', kind: 'work', work: w, key: 'work:' + w.key }),
                searchWorks: (word, onPartial) => new Promise(r => { partialCb = onPartial; resolveFinal = r; }),
                suggest: () => Promise.resolve([]), hotWords: () => Promise.resolve([]),
            },
        };
        const doc = { createElement: () => new FEl('div') };
        vm.runInNewContext(UI_JS, { window: { TV }, document: doc }, { filename: 'ui.js' });
        vm.runInNewContext(SR_JS, { window: { TV }, document: doc, setTimeout: () => 0, clearTimeout() { } }, { filename: 'search.js' });
        const scr = factory({ q: '不为人知的故事' });
        body.appendChild(scr.el);
        const mk = (key, n) => ({ key, title: key, lines: Array.from({ length: n }, (_, i) => ({ key: key + i })) });
        const setN = (w, n) => { w.lines = mk(w.key, n).lines; };   // 同一个作品对象(api.js mergeWorks 跨批保持同一个对象)
        const A = mk('A', 1), B = mk('B', 1), C = mk('C', 1);
        const view = () => TV.$('.wall', scr.el).querySelectorAll('.card').map(c => c.querySelector('.nm').textContent + ':' + c.querySelector('.badge').textContent);
        partialCb([A]);
        same(view(), ['A:1 线'], '搜索流式:第一批只有 A(1 条线路)');
        setN(A, 3); setN(B, 5);
        partialCb([B, A]);   // 第二批:A 补到 3 条、B 新来 5 条 → 按线路数重排成 [B, A]
        same(view(), ['A:3 线', 'B:5 线'], '搜索流式:重排后不重复画 A、也不漏 B,A 的线路数跟着更新');
        setN(A, 24); setN(C, 2);
        resolveFinal([A, B, C]);
        await sleep(0); await sleep(0);
        same(view(), ['A:24 线', 'B:5 线', 'C:2 线'], '搜索流式:最终结果一部一张、线路数都是最新的');
        ok(TV.$('.sres-t .dim', scr.el).textContent === '共 3 部', '搜索流式:标题写「共 3 部」', TV.$('.sres-t .dim', scr.el).textContent);
        const cA = TV.$('.wall', scr.el).querySelectorAll('.card')[0];
        let ev = { type: 'tvok', target: cA };
        for (let x = cA; x; x = x.parentNode) (x.ls.tvok || []).forEach(f => f(ev));
        ok(opened && opened.work === A && opened.work.lines.length === 24, '搜索流式:点开的卡片拿到的是最新的作品(24 条线路)', opened && opened.work.lines.length);
        // 同名作品线路一多按年份重新拆开、换了 key:墙上旧 key 的卡片不能留着(以前多一张「1 线」的空壳,标题却写「共 N 部」)
        {
            const scr2 = factory({ q: '同名' });
            body.appendChild(scr2.el);
            const X = mk('X', 1), X26 = mk('X|2026', 36), X19 = mk('X|2019', 2), Y = mk('Y', 3);
            X26.title = X19.title = 'X';
            const view2 = () => TV.$('.wall', scr2.el).querySelectorAll('.card').map(c => c.querySelector('.nm').textContent + ':' + c.querySelector('.badge').textContent);
            partialCb([X, Y]);
            same(view2(), ['X:1 线', 'Y:3 线'], '搜索流式(拆分):第一批 X 还没按年份拆');
            resolveFinal([X26, Y, X19]);
            await sleep(0); await sleep(0);
            same(view2(), ['X:36 线', 'Y:3 线', 'X:2 线'], '搜索流式(拆分):X 按年份拆开后旧卡片不留,墙上和结果一一对应');
            ok(TV.$('.sres-t .dim', scr2.el).textContent === '共 3 部' && TV.$('.wall', scr2.el).querySelectorAll('.card').length === 3, '搜索流式(拆分):卡片数 = 「共 3 部」');
        }
    }
})();

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
