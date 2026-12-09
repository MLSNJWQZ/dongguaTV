// 各国视频测速共享回归(离线、零外网):node scripts/seg-speed-test.mjs
//  ① lib/seg-speed 输入校验:国家码 / 站名 / kbps / need / src、一次最多 60 条、不像样的整条丢
//  ② 汇总:每个上报者只留最新一条、至少 2 个不同上报者才给、中位数(偶数票速度取偏低、码率取偏高 —— 一票乱报只能说慢不能说快)、
//     国家互不影响、1 小时过期(假时钟)、只收站点表里有的站、原始上报者(IP)不存、各种封顶丢最久没人报的
//  ③ 端到端:临时目录跑真正的 server.js(配了访问密码 = 有登录墙,接口照样不用登录):经 Cloudflare 才认 CF-IPCountry、
//     直连带假国家头 → XX、no-store、垃圾 body / 超 16KB → 204 不记、上报每 IP 20 次/分钟(超了 204 不记)、读 120 次/分钟(超了 429)
// 跑法(worktree 里没 node_modules):NODE_PATH=F:\dongguaTV\node_modules node scripts/seg-speed-test.mjs
import { createRequire } from 'module';
import path from 'path';
import fs from 'fs';
import os from 'os';
import { spawn } from 'child_process';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { createSegSpeedStore, normCountry, cleanItem, median, DEF, NEED_DEFAULT } = require(path.join(ROOT, 'lib/seg-speed'));

let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const plain = (o) => JSON.parse(JSON.stringify(o));
const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);

// ---------- ① 输入校验 ----------
console.log('① 输入校验');
{
    ok(normCountry('JP') === 'JP' && normCountry('jp') === 'JP' && normCountry(' us ') === 'US', '国家码:两位字母,小写转大写');
    ok(['', null, undefined, 'T1', 'USA', 'J', '中国', 12, {}, 'X1'].every(c => normCountry(c) === 'XX'), '国家码:空 / Tor 的 T1 / 三位 / 非字母 / 非字符串 → XX');
    ok(same(cleanItem({ k: 'ffzy', kbps: 1234.5, need: 300, src: 'play' }), { k: 'ffzy', kbps: 1234.5, need: 300, src: 'play' }), '合法条目原样收');
    ok(cleanItem({ k: 'a.b-c_9', kbps: 1 }).src === 'probe' && cleanItem({ k: 'x', kbps: 1, src: 'weird' }).src === 'probe', 'src 不是 play 一律 probe');
    ok(['', 'a b', 'a/b', '站点', 'x'.repeat(65), 12, null, undefined, ['a']].every(k => cleanItem({ k, kbps: 100 }) === null) && cleanItem({ k: 'x'.repeat(64), kbps: 100 }) !== null, '站名:只收 [A-Za-z0-9_.-]{1,64}');
    ok([0, 0.5, -1, 200001, NaN, Infinity, -Infinity, '1000', null, undefined, true].every(kbps => cleanItem({ k: 'a', kbps }) === null) && cleanItem({ k: 'a', kbps: 200000 }) && cleanItem({ k: 'a', kbps: 1 }), 'kbps:只收 1..200000 的真数字(字符串 / NaN / Infinity 不收)');
    ok([29, 5001, NaN, Infinity, '300', null, undefined, -5].every(need => cleanItem({ k: 'a', kbps: 100, need }).need === NEED_DEFAULT) && cleanItem({ k: 'a', kbps: 100, need: 30 }).need === 30 && cleanItem({ k: 'a', kbps: 100, need: 5000 }).need === 5000 && NEED_DEFAULT === 250, 'need:30..5000 以外 / 不是数字 → 默认 250,整条照收');
    ok([null, undefined, 'x', 5, [], true].every(it => cleanItem(it) === null), '条目不是对象 → 丢');
    ok(median([3, 1, 2], true) === 2 && median([3, 1, 2], false) === 2 && median([10, 40], true) === 10 && median([10, 40], false) === 40 && median([4, 1, 3, 2], true) === 2 && median([4, 1, 3, 2], false) === 3 && Number.isNaN(median([], true)), '中位数:奇数取正中、偶数按 low 取偏小 / 偏大');
    ok(DEF.ttlMs === 3600e3 && DEF.minReporters === 2 && DEF.maxItems === 60, '默认:1 小时 / 至少 2 人 / 一次 60 条');
    let T = 1e12;
    const s = createSegSpeedStore({ now: () => T });
    const many = Array.from({ length: 80 }, (_, i) => ({ k: 's' + i, kbps: 100 + i }));
    ok(s.report('JP', 'ip1', many) === 60 && s.stats().sites === 60 && !('s60' in s._dump().JP), '一次最多看前 60 条');
    ok(s.report('JP', 'ip1', [{ k: 'bad key', kbps: 1 }, { k: 'ok1', kbps: 'fast' }, null, 5, { k: 'ok2', kbps: 500 }]) === 1, '一批里坏的跳过、好的照收');
    ok(s.report('JP', 'ip1', 'nope') === 0 && s.report('JP', 'ip1', []) === 0 && s.report('JP', 'ip1', { k: 'a', kbps: 1 }) === 0 && s.report('JP', 'ip1') === 0, 'items 不是非空数组 → 什么都不收');
    const s2 = createSegSpeedStore({ now: () => T });
    s2.report('ZZZ', 'ip1', [{ k: 'a', kbps: 100 }]);
    ok(same(Object.keys(s2._dump()), ['XX']), '国家码不像样的上报进 XX');
}

// ---------- ② 汇总 ----------
console.log('② 汇总');
{
    let T = 1e12;
    const s = createSegSpeedStore({ now: () => T });
    s.report('JP', '203.0.113.1', [{ k: 'ffzy', kbps: 1000, need: 200 }]);
    ok(same(plain(s.snapshot('JP')), {}), '只有 1 个上报者 → 不给');
    s.report('JP', '203.0.113.1', [{ k: 'ffzy', kbps: 9000, need: 200 }]);
    s.report('JP', '203.0.113.1', [{ k: 'ffzy', kbps: 9500, need: 200 }]);
    ok(same(plain(s.snapshot('JP')), {}), '同一个上报者报多少次都只算 1 个');
    s.report('JP', '203.0.113.2', [{ k: 'ffzy', kbps: 3000, need: 400, src: 'play' }]);
    ok(same(plain(s.snapshot('JP')), { ffzy: { kbps: 3000, need: 400, n: 2 } }), '2 个上报者 → 给;同一人后报的(9500)盖掉先报的;偶数票速度取偏低、码率取偏高', plain(s.snapshot('JP')));
    s.report('JP', '203.0.113.1', [{ k: 'ffzy', kbps: 1000, need: 200 }]);
    ok(same(plain(s.snapshot('JP')), { ffzy: { kbps: 1000, need: 400, n: 2 } }), '同一人改报低的 → 跟着变(最新为准)');
    s.report('JP', '203.0.113.3', [{ k: 'ffzy', kbps: 2000, need: 300 }]);
    ok(same(plain(s.snapshot('JP')), { ffzy: { kbps: 2000, need: 300, n: 3 } }), '3 票取正中');
    ok(same(plain(s.snapshot('US')), {}) && same(plain(s.snapshot('XX')), {}), '别的国家看不到(国家互不影响)');
    ok(same(plain(s.snapshot('jp')), plain(s.snapshot('JP'))), '查询国家码小写也认');
    // 一票乱报拉不动
    {
        const p = createSegSpeedStore({ now: () => T });
        p.report('CN', 'honest1', [{ k: 'hn', kbps: 800, need: 250 }]);
        p.report('CN', 'evil', [{ k: 'hn', kbps: 200000, need: 30 }]);
        ok(p.snapshot('CN').hn.kbps === 800 && p.snapshot('CN').hn.need === 250, '2 票里一票报超快 + 超低码率 → 结果还是老实那票(只能说慢不能说快)', plain(p.snapshot('CN')));
        p.report('CN', 'honest2', [{ k: 'hn', kbps: 1200, need: 300 }]);
        p.report('CN', 'honest3', [{ k: 'hn', kbps: 1000, need: 280 }]);
        const r = p.snapshot('CN').hn;
        ok(r.kbps >= 800 && r.kbps <= 1200 && r.need >= 250 && r.need <= 300 && r.n === 4, '4 票里一票乱报 → 结果落在老实票之间', r);
        const q = createSegSpeedStore({ now: () => T });
        ['a', 'b', 'c'].forEach((id, i) => q.report('CN', id, [{ k: 'hn', kbps: 1000 + i * 100 }]));
        q.report('CN', 'evil', [{ k: 'hn', kbps: 1 }]);
        q.report('CN', 'evil2', [{ k: 'hn', kbps: 1 }]);
        ok(q.snapshot('CN').hn.kbps === 1000, '5 票里两票报超慢 → 还是老实票里的(1000)', plain(q.snapshot('CN')));
    }
    // 过期
    {
        let t = 5e11;
        const e = createSegSpeedStore({ now: () => t });
        e.report('KR', 'a', [{ k: 'x', kbps: 500 }]);
        t += 30 * 60e3;
        e.report('KR', 'b', [{ k: 'x', kbps: 700 }]);
        ok(e.snapshot('KR').x && e.snapshot('KR').x.n === 2, '半小时内两票都算');
        t += 30 * 60e3 - 1;
        ok(e.snapshot('KR').x && e.snapshot('KR').x.n === 2, '第一票刚好差 1ms 满 1 小时 → 还算');
        t += 1;
        ok(same(plain(e.snapshot('KR')), {}), '第一票满 1 小时 → 不算,只剩 1 票 → 不给');
        e.report('KR', 'c', [{ k: 'x', kbps: 900 }]);
        ok(same(plain(e.snapshot('KR')), { x: { kbps: 700, need: 250, n: 2 } }), '过期的不参与中位数,新票 + 没过期的票照算');
        t += 2 * 3600e3;
        e.snapshot('KR');
        ok(same(e.stats(), { countries: 0, sites: 0, samples: 0 }), '全过期后顺手清掉(不占内存)', e.stats());
        const f = createSegSpeedStore({ now: () => t, ttlMs: 1000, minReporters: 1 });
        f.report('KR', 'a', [{ k: 'x', kbps: 500 }]);
        ok(f.snapshot('KR').x && f.snapshot('KR').x.n === 1 && f.minReporters === 1 && f.ttlMs === 1000, 'ttl / minReporters 可配');
        t += 1000;
        ok(!f.snapshot('KR').x, '自定义 ttl 到点就不算');
    }
    // 只收站点表里有的站
    {
        const known = new Set(['ffzy', 'lzi']);
        const k = createSegSpeedStore({ now: () => T, isSite: (x) => known.has(x) });
        ok(k.report('JP', 'a', [{ k: 'ffzy', kbps: 1 }, { k: 'nosuch', kbps: 1 }, { k: 'lzi', kbps: 2 }]) === 2 && same(Object.keys(k._dump().JP).sort(), ['ffzy', 'lzi']), 'isSite:站点表里没有的站不收');
        const boom = createSegSpeedStore({ now: () => T, isSite: () => { throw new Error('x'); } });
        ok(boom.report('JP', 'a', [{ k: 'ffzy', kbps: 1 }]) === 0, 'isSite 抛错 → 当不认识');
    }
    // 不存原始 IP、盐每个进程不同
    {
        const a = createSegSpeedStore({ now: () => T }), b = createSegSpeedStore({ now: () => T });
        a.report('JP', '198.51.100.77', [{ k: 'x', kbps: 100 }]);
        b.report('JP', '198.51.100.77', [{ k: 'x', kbps: 100 }]);
        const da = JSON.stringify(a._dump()), ida = Object.keys(a._dump().JP.x)[0], idb = Object.keys(b._dump().JP.x)[0];
        ok(!da.includes('198.51.100.77') && !da.includes('198.51') && /^[0-9a-f]{16}$/.test(ida), '内部只存盐过的哈希(16 位),原始 IP 一个字都没有', ida);
        ok(ida !== idb, '每个实例(进程)随机盐不同 → 同一 IP 的哈希不同');
    }
    // 原型污染
    {
        const z = createSegSpeedStore({ now: () => T });
        z.report('JP', 'a', [{ k: '__proto__', kbps: 100 }, { k: 'constructor', kbps: 100 }]);
        z.report('JP', 'b', [{ k: '__proto__', kbps: 300 }, { k: 'constructor', kbps: 300 }]);
        const snap = z.snapshot('JP');
        const back = JSON.parse(JSON.stringify(snap));
        ok(({}).kbps === undefined && Object.getPrototypeOf(snap) === null && Object.prototype.hasOwnProperty.call(back, '__proto__') && back.constructor.kbps === 100, '站名是 __proto__ / constructor 也只是普通键,不污染原型');
    }
    // 封顶
    {
        let t = 1e12;
        const c = createSegSpeedStore({ now: () => t, maxReporters: 3, maxSites: 2, maxCountries: 2, minReporters: 1 });
        ['r1', 'r2', 'r3', 'r4', 'r5'].forEach((r, i) => { t += 1000; c.report('JP', r, [{ k: 'a', kbps: 100 * (i + 1) }]); });
        ok(c.snapshot('JP').a.n === 3 && c.snapshot('JP').a.kbps === 400, '每站上报者封顶 3:丢最早报的(留 r3 r4 r5 → 中位 400)', plain(c.snapshot('JP')));
        t += 1000; c.report('JP', 'r1', [{ k: 'b', kbps: 1 }]);
        t += 1000; c.report('JP', 'r1', [{ k: 'a', kbps: 300 }]);   // a 又有人报 → 变成最近的
        t += 1000; c.report('JP', 'r1', [{ k: 'c', kbps: 1 }]);     // 第 3 个站 → 丢最久没人报的 b
        ok(same(Object.keys(c._dump().JP), ['a', 'c']), '每国站数封顶 2:丢最久没人报的站', Object.keys(c._dump().JP));
        c.report('US', 'r1', [{ k: 'a', kbps: 1 }]);
        c.report('JP', 'r1', [{ k: 'a', kbps: 300 }]);
        c.report('DE', 'r1', [{ k: 'a', kbps: 1 }]);
        ok(same(Object.keys(c._dump()), ['JP', 'DE']), '国家数封顶 2:丢最久没人报的国家', Object.keys(c._dump()));
        const st = c.stats();
        let real = 0; for (const cc of Object.values(c._dump())) for (const reps of Object.values(cc)) real += Object.keys(reps).length;
        ok(st.samples === real, '样本计数跟实际一致(丢站 / 丢国家都扣对了)', { st, real });
        const g = createSegSpeedStore({ now: () => t, maxSamples: 5, minReporters: 1 });
        for (let i = 0; i < 4; i++) g.report('JP', 'u' + i, [{ k: 'old', kbps: 100 }]);
        g.report('US', 'u0', [{ k: 'new1', kbps: 1 }, { k: 'new2', kbps: 1 }, { k: 'new3', kbps: 1 }]);
        const gd = g._dump();
        ok(g.stats().samples === 5 && Object.keys(gd.JP.old).length === 2 && Object.keys(gd.US).length === 3, '全部样本封顶 5:先丢最久没人报的国家 / 站里最早的', { stats: g.stats(), dump: gd });
    }
}

// ---------- ③ 端到端 ----------
console.log('③ server.js 端到端');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'seg-speed-'));
fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
fs.mkdirSync(path.join(tmp, 'public'), { recursive: true });
fs.copyFileSync(path.join(ROOT, 'public/index.html'), path.join(tmp, 'public/index.html'));
const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
const port = 20000 + Math.floor(Math.random() * 20000);
// 配了访问密码、没开放访问 = 有登录墙:测速共享照样不用登录
const srv = spawn(process.execPath, ['server.js'], { cwd: tmp, env: Object.assign({}, process.env, { NODE_PATH, PORT: String(port), CACHE_TYPE: 'sqlite', ACCESS_PASSWORD: 'mainpw', OPEN_ACCESS: '', ADMIN_TOKEN: '', KAZUMI_DISABLE: '1', LIVE_TV_DISABLED: '1', DANMU_API_URL: '', CORS_PROXY_URL: '', REMOTE_DB_URL: '', TRUSTED_PROXY_CIDRS: '' }), stdio: ['ignore', 'pipe', 'pipe'] });
let log = ''; srv.stdout.on('data', d => { log += d; }); srv.stderr.on('data', d => { log += d; });
const B = `http://127.0.0.1:${port}`;
// 本机连进来 = 「本机 nginx」;X-Real-IP 是 Cloudflare 边缘 → 信 CF-Connecting-IP 和 CF-IPCountry。X-Real-IP 不是 CF = 绕过 CF 打源站
const CF_EDGE = '173.245.48.5';
const viaCF = (client, country) => Object.assign({ 'x-real-ip': CF_EDGE, 'cf-connecting-ip': client }, country === undefined ? {} : { 'cf-ipcountry': country });
const direct = (client, country) => Object.assign({ 'x-real-ip': client }, country === undefined ? {} : { 'cf-ipcountry': country });
// 👑 大家的测速只给登录的人看、只记登录的人报的:默认带主密码的令牌(sha256),noTok = 没登录
const TOK = createHash('sha256').update('mainpw').digest('hex');
const report = (headers, body, ctype, noTok) => fetch(B + '/api/seg-speed/report', { method: 'POST', headers: Object.assign({ 'Content-Type': ctype || 'application/json' }, headers), body: typeof body === 'string' ? body : JSON.stringify(noTok ? body : Object.assign({ token: TOK }, body)) });
const get = async (headers, noTok) => { const r = await fetch(B + '/api/seg-speed' + (noTok ? '' : '?token=' + TOK), { headers: headers || {} }); const text = await r.text(); let j = null; try { j = JSON.parse(text); } catch (e) { } return { status: r.status, cc: r.headers.get('cache-control'), j }; };
try {
    let up = false;
    for (let i = 0; i < 150 && !up; i++) { await new Promise(r => setTimeout(r, 100)); try { up = (await fetch(B + '/api/seg-speed', { headers: { 'x-real-ip': '192.0.2.250' } })).ok; } catch (e) { } }
    ok(up, '服务器起来了');
    let g = await get({});
    ok(g.status === 200 && g.cc === 'no-store' && g.j && g.j.country === 'XX' && g.j.ttl === 3600 && g.j.minReporters === 2 && same(g.j.sites, {}), '本机直连 → XX、ttl 3600、minReporters 2、空表、no-store(有登录墙也不用令牌)', g);
    // main 不按国家分(没有 v2b 那套按「这一跳是谁」认 IP 的逻辑,认不出 CF-IPCountry 真假;SEG_SPEED_TRUST_CF=1 才分):
    //   带什么国家头都进同一个池子(XX)
    let r = await report(viaCF('203.0.113.1', 'JP'), { items: [{ k: 'example1', kbps: 1000, need: 200, src: 'probe' }, { k: 'nosuch', kbps: 5000 }, { k: 'example2', kbps: 'fast' }] });
    ok(r.status === 204 && r.headers.get('cache-control') === 'no-store', '上报 → 204 + no-store', r.status);
    g = await get(viaCF('198.51.100.50', 'JP'));
    ok(g.j && g.j.country === 'XX' && same(g.j.sites, {}), 'main 不按国家分:带 JP 头也是 XX;只有 1 个上报者 → 还看不到', g.j);
    r = await report(viaCF('203.0.113.2', 'JP'), { items: [{ k: 'example1', kbps: 3000, need: 300, src: 'play' }] }, 'text/plain;charset=UTF-8');
    ok(r.status === 204, 'sendBeacon 那种 text/plain 也收');
    g = await get(viaCF('198.51.100.50', 'US'));
    ok(g.j && g.j.country === 'XX' && same(g.j.sites, { example1: { kbps: 1000, need: 300, n: 2 } }), '2 个不同 IP → 看到 example1(速度偏低那票、码率偏高那票);站点表里没有的 nosuch、kbps 不是数字的 example2 没进来;带 US 头也是同一个池子', g.j);
    g = await get(viaCF('198.51.100.50', 'JP'), true);
    ok(g.status === 200 && g.j && same(g.j.sites, {}), '没登录(不带令牌)→ 看不到大家的测速', g.j);
    await report(viaCF('203.0.113.3', 'JP'), { items: [{ k: 'example2', kbps: 700 }] }, null, true);
    await report(viaCF('203.0.113.4', 'JP'), { items: [{ k: 'example2', kbps: 700 }] }, null, true);
    g = await get(viaCF('198.51.100.50', 'JP'));
    ok(g.j && !g.j.sites.example2, '没登录的上报不记(两个 IP 都报了 example2 也不出现)', g.j);
    r = await report(viaCF('203.0.113.1', 'JP'), { items: [{ k: 'example1', kbps: 2000, need: 200 }] });
    g = await get(direct('203.0.113.12'));
    ok(g.j && g.j.country === 'XX' && same(g.j.sites, { example1: { kbps: 2000, need: 300, n: 2 } }), '同一 IP 再报 → 盖掉自己上次的,还是 2 票', g.j);
    // 垃圾 body
    const before = JSON.stringify((await get(viaCF('198.51.100.50', 'JP'))).j);
    const junk = [
        ['{bad json', 'application/json'], ['"items"', 'application/json'], [JSON.stringify({ items: 'x' }), 'application/json'], ['', 'application/json'],
        [JSON.stringify({ items: Array.from({ length: 400 }, (_, i) => ({ k: 'example1', kbps: 1, need: 30, src: 'probe', pad: 'x'.repeat(40) + i })) }), 'application/json'],
    ];
    for (const [body, ct] of junk) {
        r = await report(viaCF('203.0.113.30', 'JP'), body, ct);
        ok(r.status === 204, '垃圾 / 超 16KB 的 body → 照样 204(' + body.length + ' 字节)', r.status);
    }
    ok(JSON.stringify((await get(viaCF('198.51.100.50', 'JP'))).j) === before, '垃圾 / 超 16KB 的上报一条没记');
    // 上报限次:每 IP 每分钟 20 次,超了 204 但不记
    for (let i = 0; i < 20; i++) {
        r = await report(viaCF('203.0.113.40', 'DE'), { items: [{ k: 'example1', kbps: 100 + i }] });
        if (r.status !== 204) { ok(false, '限次内上报应 204', r.status); break; }
    }
    r = await report(viaCF('203.0.113.40', 'DE'), { items: [{ k: 'example2', kbps: 500 }] });
    ok(r.status === 204, '第 21 次上报 → 还是 204(不报错)', r.status);
    await report(viaCF('203.0.113.41', 'DE'), { items: [{ k: 'example1', kbps: 400 }, { k: 'example2', kbps: 400 }] });
    g = await get(viaCF('198.51.100.51', 'DE'));
    // main 一个池子:example1 前面已有 203.0.113.1 / .2 两票,加上 .40 / .41 一共 4 票
    ok(g.j && g.j.sites.example1 && g.j.sites.example1.n === 4 && !g.j.sites.example2, '第 21 次上报没记(example2 只有 1 票);前 20 次照样算一票', g.j);
    // 读限次:每 IP 每分钟 120 次,超了 429 + no-store
    let last = null;
    for (let i = 0; i < 121; i++) last = await fetch(B + '/api/seg-speed', { headers: viaCF('203.0.113.60', 'JP') });
    ok(last.status === 429 && last.headers.get('cache-control') === 'no-store', '第 121 次读 → 429 + no-store', last.status);
    const other = await get(viaCF('203.0.113.61', 'JP'));
    ok(other.status === 200 && other.j.sites.example1, '别的 IP 不受影响');
    ok(!/SegSpeed\] 模块加载失败/.test(log), '模块正常加载');
} catch (e) {
    fail++; console.log('  ✗ 异常: ' + (e && e.stack || e) + '\n' + log.slice(-1500));
} finally {
    srv.kill();
    await new Promise(r => setTimeout(r, 300));
    try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
