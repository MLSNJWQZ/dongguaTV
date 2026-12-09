#!/usr/bin/env node
// 🔁 「弹幕不对?换一个」回归(零外网,假 danmu_api):node scripts/danmaku-pick-test.mjs
//  ① 纯函数(从 server.js 抽,两后端一致由 danmaku-match-test ① 管):c: 段解析与缓存键(不带 c: 的键和以前一字不差)、
//     候选编号(同一部不同来源同号)、用户挑的候选池、候选列表(自动那档在前、标出自动匹配用的、同一部合并)
//  ② 端到端(server.js + api/index.js):自动匹配 / 用户挑的各取各的弹幕、互不覆盖缓存;候选列表接口
//  ③ 前端:dmPick 本机记录(年份差 1 年内照用、坏记录不认、最多 300 部)、弹幕 id 带 |c:、候选名字不拼 HTML
// 改「弹幕不对?换一个」、danmakuParseId、fetchDanmakuFromInstance 的选候选那段后跑。
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import http from 'node:http';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const norm = (t) => t.split('\r\n').join('\n');
const SJ = norm(fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8'));
const AJ = norm(fs.readFileSync(path.join(ROOT, 'api/index.js'), 'utf8'));
const HTML = norm(fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

// ---------------- ① 纯函数 ----------------
console.log('① 纯函数');
const a0 = SJ.indexOf('function danmakuCn2Num('), b0 = SJ.indexOf('// ⛔ 以下联网(非纯函数)', a0);
const M = new Function(SJ.slice(a0, b0) + '\nreturn { danmakuParseId, danmakuCandId, danmakuForcedPool, danmakuCandList };')();
{
    const P = M.danmakuParseId;
    let r = P('繁花|第01集|v6|k:tv|y:2023|n:30');
    ok(r.cacheKey === '繁花|第01集|k:tv|y:2023' && !r.hints.cand, '不带 c: 的缓存键和以前一样', r.cacheKey);
    r = P('繁花|第01集|v6|k:tv|y:2023|n:30|c:0abc12z');
    ok(r.hints.cand === '0abc12z' && r.cacheKey === '繁花|第01集|k:tv|y:2023|c:0abc12z', 'c: 进 hints 和缓存键末尾', r);
    r = P('现在就出发|第20261010期|v6|k:variety|y:2026|d:5400|c:0abc12z');
    ok(/\|qd\d+\|c:0abc12z$/.test(r.cacheKey), '日期式集名:时长档在前、c: 在最后', r.cacheKey);
    for (const bad of ['c:ABCDEF', 'c:ab', 'c:abc_def', 'c:' + 'a'.repeat(13), 'c:a b c d'])
        ok(!P('繁花|第01集|v6|' + bad).hints.cand && P('繁花|第01集|v6|' + bad).cacheKey === '繁花|第01集', '非法候选编号不认: ' + bad);
}
const C = (t, y, cat, from, eps) => ({ animeTitle: `${t}(${y})【${cat}】from ${from}`, type: cat, typeDescription: cat, episodes: eps });
const EP = (n, host, tag) => Array.from({ length: n }, (_, i) => ({ episodeId: 100 + i, episodeTitle: `【${tag}】 第${i + 1}集`, url: host + (i + 1) + '.html' }));
{
    const id = M.danmakuCandId;
    const a = C('繁花', 2023, '电视剧', '360', []), b = C('繁花', 2023, '电视剧', 'tencent', []), c = C('繁花', 1990, '电视剧', '360', []);
    ok(/^[a-z0-9]{7}$/.test(id(a)), '候选编号 7 位小写', id(a));
    ok(id(a) === id(b) && id(a) !== id(c), '同一部不同来源同号,不同年份不同号');
    ok(id({ animeTitle: '' }) === '' && id(null) === '', '没名字 → 空编号');
}
const QQ = 'https://v.qq.com/x/cover/aaaa1111/e', IQ = 'https://www.iqiyi.com/v_', YK = 'https://v.youku.com/v_show/id_';
const FH23 = C('繁花', 2023, '电视剧', '360', EP(30, QQ, 'qq')), FH23T = C('繁花', 2023, '电视剧', 'tencent', EP(30, QQ, 'qq'));
const FH90 = C('繁花', 1990, '电视剧', '360', EP(20, IQ, 'qiyi')), FHM = C('繁花', 2024, '电影', '360', EP(1, YK, 'youku'));
const ROAD = C('繁花 路演直播', 2023, '综艺', '360', EP(2, YK, 'youku')), NOEP = C('繁花番外', 2023, '电视剧', '360', []);
const ANIMES = [FH90, FHM, FH23, ROAD, FH23T, NOEP];
{
    const fp = M.danmakuForcedPool(ANIMES, M.danmakuCandId(FH90));
    ok(fp.pool.length === 1 && fp.pool[0] === FH90 && fp.bestTier === 1, '挑 1990 版:池子里只有它,高贴合(类型 / 年份不再排除)', fp.why);
    const f2 = M.danmakuForcedPool(ANIMES, M.danmakuCandId(FH23));
    ok(f2.pool.length === 2 && f2.pool[0] === FH23T && f2.pool[1] === FH23, '同一部两个来源都在,按平台排(tencent 在 360 前)', f2.pool.map(x => x.animeTitle));
    ok(M.danmakuForcedPool(ANIMES, M.danmakuCandId(NOEP)).pool.length === 0, '没有集的候选不进池');
    const f3 = M.danmakuForcedPool(ANIMES, 'zzzzzzz');
    ok(f3.pool.length === 0 && f3.bestTier === 9, '搜出来的里没有这一部 → 空池');
}
{
    const r = M.danmakuCandList(ANIMES, '繁花', '第3集', { kind: 'tv', year: 2023, eps: 30 });
    const ids = r.list.map(x => x.id);
    ok(r.list[0].id === M.danmakuCandId(FH23) && r.auto === M.danmakuCandId(FH23), '自动匹配那部排第一、标成 auto', r.list.map(x => x.name + x.year));
    ok(new Set(ids).size === ids.length && ids.length === 4, '同一部两个来源合成一条,没有集的不列', r.list.map(x => x.name + '|' + x.year));
    ok(r.list[0].name === '繁花' && r.list[0].year === '2023' && r.list[0].cat === '电视剧' && r.list[0].eps === 30 && r.list[0].plats.join() === 'qq', '名字 / 年份 / 类型 / 集数 / 平台拆出来', r.list[0]);
    ok(ids.indexOf(M.danmakuCandId(FH90)) < ids.indexOf(M.danmakuCandId(ROAD)), '其余的:同名的排在只是包含的前面');
    const r2 = M.danmakuCandList(ANIMES, '繁花', '第25集', { kind: 'tv', year: 1990, eps: 20 });
    ok(r2.auto === '' || r2.auto === M.danmakuCandId(FH90), '1990 版第 25 集:1990 版只有 20 集,配不上就不标自动', r2.auto);
    const many = Array.from({ length: 30 }, (_, i) => C('繁花' + i, 2000 + i % 20, '电视剧', '360', EP(2, QQ, 'qq')));
    ok(M.danmakuCandList(many, '繁花', '第1集', {}).list.length === 20, '最多列 20 部');
    ok(M.danmakuCandList([], '繁花', '第1集', {}).list.length === 0 && M.danmakuCandList(null, '繁花', '', null).auto === '', '空的也不出错');
}

// ---------------- ② 端到端 ----------------
console.log('② 端到端(假 danmu_api)');
const calls = [];
const upstream = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    res.setHeader('Content-Type', 'application/json');
    if (u.pathname === '/tk/api/v2/search/episodes') return res.end(JSON.stringify({ animes: ANIMES }));
    if (u.pathname === '/tk/api/v2/comment') {
        const url = u.searchParams.get('url') || '';
        calls.push(url);
        return res.end(JSON.stringify({ count: 3, comments: [1, 2, 3].map(i => ({ p: `${i},1,16777215,[x]`, m: url })) }));
    }
    res.statusCode = 404; res.end('{}');
});
await new Promise(r => upstream.listen(0, '127.0.0.1', r));
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dm-pick-'));
fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
fs.mkdirSync(path.join(tmp, 'api'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'api/index.js'), path.join(tmp, 'api/index.js'));
for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
fs.mkdirSync(path.join(tmp, 'public'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'public/index.html'), path.join(tmp, 'public/index.html'));
const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
const ENV = { NODE_PATH, DANMU_API_URL: 'http://127.0.0.1:' + upstream.address().port, DANMU_API_TOKEN: 'tk', ACCESS_PASSWORD: '', ADMIN_TOKEN: '', LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1', CORS_PROXY_URL: '', REMOTE_DB_URL: '', DANMU_API_SINGLE_INSTANCE: '', VERCEL: '', FY4K_DM_KEY: '' };
let srv = null, port = 0, log = '';
const start = async (args, probe) => {
    port = 20000 + Math.floor(Math.random() * 20000);
    srv = spawn(process.execPath, args(port), { cwd: tmp, env: Object.assign({}, process.env, ENV, { PORT: String(port), CACHE_TYPE: 'sqlite' }), stdio: ['ignore', 'pipe', 'pipe'] });
    log = '';
    srv.stdout.on('data', d => { log += d; });
    srv.stderr.on('data', d => { log += d; });
    for (let i = 0; i < 150; i++) {
        await sleep(100);
        try { const r = await fetch(`http://127.0.0.1:${port}${probe}`); if (r.status < 500) return; } catch (e) { }
    }
    throw new Error('后端没起来:\n' + log.slice(-1500));
};
const stop = async () => { if (!srv) return; const p = new Promise(r => srv.once('exit', r)); srv.kill(); await p; srv = null; };
const get = async (p) => { const r = await fetch(`http://127.0.0.1:${port}${p}`); return { j: await r.json(), cc: r.headers.get('cache-control') || '' }; };
const dm = (id) => get('/api/danmaku/v3/?id=' + encodeURIComponent(id));
const BASE = '繁花|第3集|v6|k:tv|y:2023|n:30';
const C90 = M.danmakuCandId(FH90), C23 = M.danmakuCandId(FH23);
const both = async (name, args, probe) => {
    calls.length = 0;
    await start(args, probe);
    let a = await dm(BASE);
    ok(a.j.data.length === 3 && a.j.data[0][4] === QQ + '3.html' && /max-age=604800/.test(a.cc), name + ':自动匹配 → 2023 版(腾讯)第 3 集,长缓存', { d: a.j.data[0], cc: a.cc });
    const cands = await get('/api/danmaku/cands?id=' + encodeURIComponent(BASE));
    ok(cands.j.code === 0 && cands.j.auto === C23 && cands.j.list[0].id === C23 && cands.j.list.some(x => x.id === C90) && /no-store/.test(cands.cc), name + ':候选列表 —— 2023 版在前、标自动,1990 版也在,no-store', cands.j);
    a = await dm(BASE + '|c:' + C90);
    ok(a.j.data.length === 3 && a.j.data[0][4] === IQ + '3.html' && /max-age=604800/.test(a.cc), name + ':挑 1990 版 → 爱奇艺那部第 3 集', { d: a.j.data[0], cc: a.cc });
    const n = calls.length;
    a = await dm(BASE);
    ok(a.j.data[0][4] === QQ + '3.html' && calls.length === n, name + ':之后再要自动匹配的 → 还是 2023 版,命中缓存没被覆盖', { d: a.j.data[0], calls: calls.length - n });
    a = await dm(BASE + '|c:' + C90);
    ok(a.j.data[0][4] === IQ + '3.html' && calls.length === n, name + ':挑的那份也命中自己的缓存');
    a = await dm('繁花|第3集|v6|k:tv|y:2023|n:30|c:zzzzzzz');
    ok(a.j.data.length === 0 && /no-store/.test(a.cc), name + ':挑的那部搜不到了 → 空、no-store(不回落到自动匹配)', a.j);
    await stop();
};
try {
    await both('server.js', () => ['server.js'], '/api/debug');
    await both('api/index.js', (p) => ['-e', `require('./api/index.js').listen(${p})`], '/api/danmaku/v3/');
} catch (e) { fail++; console.log('  ✗ 端到端出错: ' + e.message); }
finally { await stop(); upstream.close(); try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { } }
{
    // 接线:候选接口在两个后端都先占回源配额、再搜(main 的弹幕不要求登录,没有登录闸门)
    const route = (src) => { const i = src.indexOf("app.get('/api/danmaku/cands'"); return i < 0 ? '' : src.slice(i, src.indexOf('\n});', i)); };
    for (const [n, s] of [['server.js', SJ], ['api/index.js', AJ]]) {
        const r = route(s), g = r.indexOf('danmakuLoginOk(req)'), b = r.indexOf('danmakuBudgetOk(req)'), q = r.indexOf('danmakuSearch(');
        ok(r && g < 0 && b > 0 && q > b, n + ':/api/danmaku/cands 先占配额、再搜(没有登录闸门)');
    }
}

// ---------------- ③ 前端 ----------------
console.log('③ 前端');
{
    const a = HTML.indexOf('// <dg-dm-pick-core>'), b = HTML.indexOf('// </dg-dm-pick-core>');
    ok(a > 0 && b > a, '找到 <dg-dm-pick-core>');
    const store = new Map();
    const localStorage = { getItem: k => (store.has(k) ? store.get(k) : null), setItem: (k, v) => store.set(k, String(v)), removeItem: k => store.delete(k) };
    let now = 1000;
    const ctx = vm.createContext({ localStorage, Date: { now: () => now }, JSON, Object, Math, Number, String, Array });
    const P = vm.runInContext(HTML.slice(a, b) + '\n;dmPick', ctx);
    P.set('繁花|tv', { c: 'abc1234', l: '繁花 (1990)【电视剧】', y: '1990' });
    ok(P.get('繁花|tv', '1990').c === 'abc1234' && P.get('繁花|tv', '1991') && P.get('繁花|tv', ''), '同一部:年份一样 / 差 1 年 / 不知道年份都照用');
    ok(P.get('繁花|tv', '2023') === null, '年份差得多 = 同名别的版本 → 不用');
    ok(P.get('繁花|movie', '1990') === null && P.get('constructor', '') === null && P.get('', '') === null, '别的类型 / 原型键 / 空键 → 没有');
    store.set('donggua_dm_pick', JSON.stringify({ 'x|tv': { c: '<img>' }, 'y|tv': 5 }));
    ok(P.get('x|tv', '') === null && P.get('y|tv', '') === null, '坏记录不认');
    store.set('donggua_dm_pick', 'not json');
    ok(P.get('x|tv', '') === null, '存坏了不出错');
    for (let i = 0; i < 305; i++) { now++; P.set('剧' + i + '|tv', { c: 'abcd' + String(i).padStart(3, '0'), y: '' }); }
    const kept = JSON.parse(store.get('donggua_dm_pick'));
    ok(Object.keys(kept).length === 300 && !kept['剧0|tv'] && kept['剧304|tv'], '最多记 300 部,先丢最久没动的');
    P.set('剧304|tv', null);
    ok(P.get('剧304|tv', '') === null, '恢复自动匹配 = 删掉这部的记录');
    // _buildDanmakuOption 真跑(同 danmaku-gate-test 的抽法)
    const i0 = HTML.indexOf('                _buildDanmakuOption() {'), j0 = HTML.indexOf('\n                },', i0);
    const build = vm.runInNewContext('(function () {' + HTML.slice(HTML.indexOf('{', i0) + 1, j0) + '\n})', { encodeURIComponent });
    const me = (pick) => ({ _liveActive: false, danmakuEnabled: true, dgAnon: false, currentGroup: { name: '繁花' }, episodeList: [{ url: 'u', name: '第3集' }], currentUrl: 'u', _danmakuHints: () => '|k:tv|y:2023|n:30', _dmPickNow: () => pick, commentsEnabled: true, ucWorkSig: () => '', syncToken: 'T' });
    const o1 = build.call(me(null)), o2 = build.call(me({ c: 'abc1234' }));
    ok(decodeURIComponent(o1.id) === '繁花|第3集|v6|k:tv|y:2023|n:30', '没挑过:弹幕 id 和以前一样', decodeURIComponent(o1.id));
    ok(decodeURIComponent(o2.id) === '繁花|第3集|v6|k:tv|y:2023|n:30|c:abc1234' && o2.addition[0].includes(o2.id), '挑过:id 末尾 |c:编号,用户弹幕地址用同一个 id(_dmBackend 靠它认)', decodeURIComponent(o2.id));
    const ui = HTML.slice(HTML.indexOf("const pickToggle = panel.querySelector('.dm-pick-toggle')"), HTML.indexOf("const pickToggle = panel.querySelector('.dm-pick-toggle')") + 6000);
    ok(HTML.includes('弹幕不对?换一个') && /恢复自动匹配/.test(ui) && /_dmPickSet\(c, label, r\.showKey\)/.test(ui), '弹幕设置里有「弹幕不对?换一个」和「恢复自动匹配」');
    ok(ui.length > 1000 && !/innerHTML|insertAdjacentHTML/.test(ui.slice(0, ui.indexOf('pickToggle.addEventListener'))), '候选名字只用 textContent 写');
}

console.log(fail ? `\n${fail} FAILED, ${pass} passed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
