#!/usr/bin/env node
// CF Worker(cloudflare-cors-proxy.js)去广告规则回归测试 —— 离线、零网络。
//   node scripts/worker-test.mjs                      跑全部断言,失败退出码非 0
//   node scripts/worker-test.mjs --worker=<旧版.js>    拿另一份 worker 跑同一批清单(只打印对照表,用于"改前/改后"比较)
//
// 为什么必须有它:去广告只在 worker 里做(客户端 ad-filter.js 是死代码),而 worker 规则改坏的代价是"全站播不了"
// 且 console 没有任何报错 —— v2.3 均匀切块被删成 0 片清单、v2.4 前 .vip/.top 规则删光无尽/稀饭正片、
// 场景切块(qwe132456 系)每集被砍掉一半,全是这类静默事故。改 rewriteM3u8 / rewriteUrlsOnly 后必跑。
//
// fixtures/worker/*.m3u8 是 2026-10 审计时抓的真实子清单(加拿大出口);"期望删除秒数"来自审计逐组核对 + 抽帧确认:
//   ffzy/360/1080zyk/爱奇艺/ikun/暴风/电影天堂 = 同站 SSAI 棋牌插播;樱花 = 外站成人贴片;如意 = 尾部 720p 棋牌片尾;
//   wsyzy = 同目录 12s 棋牌中插;模都黑袍 = 每 20 片切块 + 6 段 17.6s 棋牌插播;dytt(kz_dm84)= 每 5 片切块 + 19s 中插。
//   qwe_*_yyv_* / ffzy_tail_* 是 2026-12 普查的:规则(离线)删掉的正片 / 漏掉的插播要靠 PTS 核对才分得清,见 v2.7 段。
// 加载方式与审计脚本 sim.js 相同:把 worker 源码里的 `export default {` 换掉后用 new Function 取出内部函数。
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const FIX = path.join(ROOT, 'scripts/fixtures/worker');
const argWorker = (process.argv.find(a => a.startsWith('--worker=')) || '').slice('--worker='.length);
const WORKER = argWorker ? path.resolve(argWorker) : path.join(ROOT, 'cloudflare-cors-proxy.js');
const COMPARE_ONLY = !!argWorker;

// ============ 加载 worker 内部函数 ============
const logs = [];
const fakeConsole = { log: (...a) => logs.push(a.join(' ')), warn: () => {}, error: () => {} };
const src = fs.readFileSync(WORKER, 'utf8').split('\r').join('').replace('export default {', 'const __workerDefault = {');
// --worker= 对照旧版时,旧版没有的函数取 null(只用 rewriteM3u8 出对照表)
const OPT_FNS = ['tsFirstPts', 'verifySceneMerge', 'wantsMerge', 'playerFetch', 'runMergePlan', 'mergeCacheKey', 'handleRequest', 'verifyRun', 'runVerifyPlan'];
const loadWorker = (con, fetchImpl, cachesImpl) => new Function('console', 'fetch', 'caches', src + '\nreturn { rewriteM3u8, rewriteNoFilter, ' +
    OPT_FNS.map(f => `${f}: typeof ${f} === "function" ? ${f} : null`).join(', ') +
    ', MERGE_PROBES_MAX: typeof MERGE_PROBES_MAX === "number" ? MERGE_PROBES_MAX : 0' +
    ', VERIFY_PROBES_MAX: typeof VERIFY_PROBES_MAX === "number" ? VERIFY_PROBES_MAX : 0 };')(con, fetchImpl, cachesImpl);
const W = loadWorker(fakeConsole, (...a) => fetch(...a));

const BASE = new URL('https://example.com/a/b/index.m3u8');
const PROXY = 'https://w.example';

let pass = 0, fail = 0;
const failures = [];
function ok(cond, name, extra) {
    if (cond) pass++;
    else { fail++; failures.push(name + (extra !== undefined ? '  →  ' + JSON.stringify(extra) : '')); }
}

// ============ 清单解析(与 worker 无关的独立实现) ============
function resolve(u) {
    if (/^https?:\/\//i.test(u)) return u;
    if (u.startsWith('//')) return 'https:' + u;
    return new URL(u, BASE).href;
}
function segments(text) {
    const out = [];
    const L = text.split(/\r?\n/);
    for (let i = 0; i < L.length; i++) {
        const t = L[i].trim();
        if (!t.startsWith('#EXTINF:')) continue;
        const d = parseFloat(t.slice(8)) || 0;
        let j = i + 1;
        while (j < L.length && (L[j].trim() === '' || L[j].trim().startsWith('#'))) j++;
        if (j < L.length) out.push({ d, url: resolve(L[j].trim()) });
    }
    return out;
}
const sum = arr => arr.reduce((a, s) => a + s.d, 0);

function run(text) {
    logs.length = 0;
    const t0 = process.hrtime.bigint();
    const out = W.rewriteM3u8(text, BASE, PROXY);
    const ms = Number(process.hrtime.bigint() - t0) / 1e6;
    const inS = segments(text), outS = segments(out);
    const outSet = new Set(outS.map(s => s.url));
    const removed = inS.filter(s => !outSet.has(s.url));
    return { out, ms, inS, outS, removed, removedSec: sum(removed), log: logs.slice() };
}

// ============ 真实清单 ============
// removed: 期望删除秒数(±0.15);segs: 期望删除分段数;drop: 被删分段必须全部满足的条件;keepHost: 该 host 的分段一个都不能少
const FIXTURES = [
    // —— 同站 SSAI 插播:必须照删(v2.3 已有能力,v2.4 不得回退)——
    { f: 'ffzy_v1.m3u8',         removed: 56.6, segs: 14, why: '非凡 3 段棋牌插播(同目录相对路径,另一编码节奏)' },
    { f: 'z360_e1.m3u8',         removed: 52.7, segs: 12, why: '360 3 段 17.57s 插播(vod.360zyx.vip 外站)' },
    { f: '1080zyk_dune.m3u8',    removed: 84.7, segs: 22, why: '1080 5 段插播' },
    { f: 'aqyzy_boys1.m3u8',     removed: 17.6, segs: 5,  why: '爱奇艺 1 段插播(另一目录)' },
    { f: 'ikun_e3.m3u8',         removed: 70.6, segs: 24, why: 'ikun 4 段 17.64s 插播' },
    { f: 'bf13_e1.m3u8',         removed: 26.0, segs: 9,  why: '暴风 /video/adjump/ 插播', drop: s => s.url.includes('/adjump/') },
    { f: 'dynet_e1.m3u8',        removed: 34.8, segs: 9,  why: '电影天堂 2 段插播' },
    // —— Bug A:正片本身在 .vip/.top CDN 上,必须一片不少 ——
    { f: 'wujin_e1.m3u8',        removed: 0, keepAll: true, why: '无尽 正片在 adfg8.vip(旧规则 → 0 片)' },
    { f: 'kz_moonci_335_hls.m3u8', removed: 0, keepAll: true, why: '月之祠/稀饭 HLS 在 dl.playxf.top(旧规则 → 0 片)' },
    { f: 'yinghua_e1.m3u8',      removed: 5.85, segs: 1, keepHost: 'v5.adfg8.vip', drop: s => s.url.includes('yhzybf.com'),
      why: '樱花:删开头外站成人贴片,adfg8.vip 正片全保留(旧规则:正片全删只剩贴片)' },
    { f: 'yinghua_e3.m3u8',      removed: 5.25, segs: 1, drop: s => s.url.includes('yhzybf.com'), keepRest: true, why: '樱花 后门 ep1 同上' },
    // —— Bug B①:场景切块(qwe132456 系)零删除 ——
    { f: 'qwe_zuid_e1.m3u8',     removed: 0, keepAll: true, why: '最大 ep1:短组占 49%(旧规则删掉 1400s)' },
    { f: 'qwe_zuid_e2.m3u8',     removed: 0, keepAll: true, why: '最大 ep24:短组占 57%(旧规则靠 50% 保险丝放行)' },
    { f: 'wsyzy_fhl1.m3u8',      removed: 11.77, segs: 6, keepRest: true, drop: s => true,
      why: 'wsyzy:场景切块 + 同目录 12s 棋牌中插(2.1,2,2,1.967…),只删那一段' },
    // —— 无 DISCONTINUITY 的干净源 ——
    { f: 'hongniu_lx1.m3u8',     removed: 0, keepAll: true, why: '红牛 单组' },
    { f: 'huya_lx1.m3u8',        removed: 0, keepAll: true, why: '虎牙 单组' },
    // —— Bug B②:定长切块 + 打断式插播 ——
    { f: 'rycj_lx1.m3u8',        removed: 12.16, segs: 3, keepRest: true, tail: [4, 5.48, 2.68],
      why: '如意 每 5 片切块:删尾部 720p 棋牌片尾,保留 4,4,4,1 片尾字幕' },
    { f: 'rycj_lx24.m3u8',       removed: 12.16, segs: 3, keepRest: true, tail: [4, 5.48, 2.68], why: '如意 ep24 同上(中间还有 6 片组也要保留)' },
    { f: 'rycj_hp1.m3u8',        removed: 12.16, segs: 3, keepRest: true, tail: [4, 5.48, 2.68], why: '如意 黑袍 ep1 场景切分时长 + 每 5 片切块' },
    { f: 'mdzy_chunk20_e3.m3u8', removed: 105.4, segs: 54, keepRest: true, drop: s => s.url.includes('/20260917/CXADHDMP/'),
      why: '模都 黑袍 每 20 片切块:6 段 17.57s 棋牌插播,被打断的 7|13、4|16 两截正片保留(旧规则误删 91s 正片)' },
    { f: 'kz_dm84_5772_dytt.m3u8', removed: 19.07, segs: 5, keepRest: true, why: 'dytt 每 5 片切块:4 | 3,2 中插 19s' },
];

const table = [];
for (const fx of FIXTURES) {
    const text = fs.readFileSync(path.join(FIX, fx.f), 'utf8');
    const r = run(text);
    table.push({ f: fx.f, inSec: sum(r.inS), inN: r.inS.length, outN: r.outS.length, rm: r.removedSec, want: fx.removed, ms: r.ms });
    if (COMPARE_ONLY) continue;
    const n = fx.f;
    ok(Math.abs(r.removedSec - fx.removed) <= 0.15, `${n}: 删除 ${fx.removed}s(${fx.why})`, { got: +r.removedSec.toFixed(2) });
    ok(r.outS.length > 0, `${n}: 输出不得为 0 分片`);
    ok(r.outS.every(s => r.inS.some(x => x.url === s.url)), `${n}: 输出分段必须都来自原清单`);
    if (fx.segs !== undefined) ok(r.removed.length === fx.segs, `${n}: 删除 ${fx.segs} 个分段`, { got: r.removed.length });
    if (fx.keepAll) ok(r.outS.length === r.inS.length, `${n}: 全部分段保留`, { in: r.inS.length, out: r.outS.length });
    if (fx.keepRest) ok(r.outS.length === r.inS.length - (fx.segs || 0), `${n}: 除广告外全部保留`, { in: r.inS.length, out: r.outS.length });
    if (fx.drop) ok(r.removed.every(fx.drop), `${n}: 被删的只能是广告分段`, r.removed.filter(s => !fx.drop(s)).slice(0, 3));
    if (fx.keepHost) {
        const want = r.inS.filter(s => s.url.includes('://' + fx.keepHost + '/')).length;
        const got = r.outS.filter(s => s.url.includes('://' + fx.keepHost + '/')).length;
        ok(want > 0 && want === got, `${n}: ${fx.keepHost} 正片一片不少`, { want, got });
    }
    if (fx.tail) {
        // 被删的正是最后 3 片(棋牌片尾),而且输出的最后一片是 4,4,4,1 / 2.002 这类正片余数
        const last = r.inS.slice(-fx.tail.length);
        ok(JSON.stringify(last.map(s => +s.d.toFixed(2))) === JSON.stringify(fx.tail) &&
            last.every(s => r.removed.includes(s)), `${n}: 删的是尾部 ${fx.tail.join(',')} 片尾广告`);
        ok(r.outS[r.outS.length - 1].url === r.inS[r.inS.length - 1 - fx.tail.length].url, `${n}: 片尾字幕组保留`);
    }
    if (/#EXT-X-ENDLIST/.test(text)) ok(/#EXT-X-ENDLIST/.test(r.out), `${n}: 保留 ENDLIST`);
    const td = /#EXT-X-TARGETDURATION:(\d+)/.exec(r.out);
    const maxSeg = Math.max(...r.outS.map(s => Math.round(s.d)));   // HLS 规范:四舍五入后的 EXTINF ≤ TARGETDURATION
    ok(td && +td[1] >= maxSeg, `${n}: TARGETDURATION ≥ 最长分段`, { td: td && +td[1], maxSeg });
}

// ============ 合成清单 ============
function rng(seed) { let s = seed >>> 0; return () => ((s = (s * 1664525 + 1013904223) >>> 0) / 4294967296); }
const HDR = '#EXTM3U\n#EXT-X-VERSION:3\n#EXT-X-TARGETDURATION:8\n#EXT-X-MEDIA-SEQUENCE:0\n#EXT-X-PLAYLIST-TYPE:VOD\n';
function build(groups, { endlist = true, header = HDR } = {}) {
    let t = header;
    groups.forEach((g, gi) => {
        if (gi > 0) t += '#EXT-X-DISCONTINUITY\n';
        for (const [d, u] of g) t += `#EXTINF:${d.toFixed(6)},\n${u}\n`;
    });
    return t + (endlist ? '#EXT-X-ENDLIST\n' : '');
}

if (!COMPARE_ONLY) {
    // S1 v2.3 事故原样复现:ryplay17 每 5 片一个 DISCONTINUITY,1724 片/345 组 —— 一片都不能删
    for (const variant of ['uniform', 'scenecut']) {
        const R = rng(17);
        const groups = [];
        for (let i = 0; i < 1724; i++) {
            if (i % 5 === 0) groups.push([]);
            const d = variant === 'uniform' ? 4 : 1 + R() * 6;
            groups[groups.length - 1].push([d, `seg${i}.ts`]);
        }
        const r = run(build(groups));
        ok(r.outS.length === 1724 && r.removedSec === 0, `合成: ryplay17 每 5 片切块(${variant})零删除`, { out: r.outS.length });
    }
    // S2 保险丝:不规则短组、时长杂乱、单 host(认不出打包方式)→ "广告"占比远超 20% → 整份放行
    {
        const R = rng(7);
        const groups = [];
        let n = 0;
        while (n < 900) {
            const c = 1 + Math.floor(R() * 14);
            const g = [];
            for (let k = 0; k < c; k++) g.push([0.8 + R() * 3, `p${n++}.ts`]);
            groups.push(g);
        }
        const r = run(build(groups));
        ok(r.outS.length === n && r.log.some(l => l.includes('SKIP')), '合成: 认不出的切块 → 保险丝整份放行', { out: r.outS.length, n });
    }
    // S3 Bug A 不能误伤本意:正片在 .vip 主 host,外来 .top/.bet 分段照删(单组走 rewriteUrlsOnly 路径)
    {
        const g = [];
        for (let i = 0; i < 300; i++) g.push([2, `https://v9.cdnfoo.vip/hls/c${i}.ts`]);
        g.splice(150, 0, [3, 'https://ad.spamhost.top/x/a1.ts']);
        g.push([2, 'https://track.casino777.bet/p.ts']);
        const r = run(build([g]));
        ok(r.outS.length === 300 && r.removed.length === 2 && r.removed.every(s => !s.url.includes('cdnfoo.vip')),
            '合成: 主 host 是 .vip 时正片全留,外来 .top/.bet 分段删除', { out: r.outS.length, removed: r.removed.map(s => s.url) });
    }
    // S4 同上走过滤路径:SSAI 插播组 + 正片组里夹一个外站 .vip 追踪片
    {
        const content1 = [], content2 = [];
        for (let i = 0; i < 200; i++) content1.push([4, `c1_${i}.ts`]);
        for (let i = 0; i < 200; i++) content2.push([4, `c2_${i}.ts`]);
        content2.splice(100, 0, [2, 'https://x.unibet666.vip/t.ts']);
        const ad = [[4.866667, 'ad0.ts'], [3.333333, 'ad1.ts'], [5.6, 'ad2.ts'], [2.866667, 'ad3.ts'], [2.966667, 'ad4.ts']];
        const r = run(build([content1, ad, content2]));
        ok(r.outS.length === 400 && Math.abs(r.removedSec - 21.633334) < 0.01, '合成: 插播组 + 外站 .vip 追踪片一起删', { out: r.outS.length, rm: r.removedSec });
    }
    // S5 极短追踪像素(0.01s、非 .ts 的绝对 URL)照删
    {
        const g = [];
        for (let i = 0; i < 100; i++) g.push([3, `s${i}.ts`]);
        g.push([0.01, 'https://pixel.example.org/t.gif']);
        const r = run(build([g]));
        ok(r.outS.length === 100 && r.removed.length === 1, '合成: 0.01s 追踪像素删除');
    }
    // S6 直播(无 ENDLIST):不做时长判定、不硬加 ENDLIST
    {
        const groups = [[[6, 'l1.ts'], [6, 'l2.ts']], [[5, 'l3.ts']], [[6, 'l4.ts'], [6, 'l5.ts']]];
        const r = run(build(groups, { endlist: false }));
        ok(r.outS.length === 5 && !/#EXT-X-ENDLIST/.test(r.out), '合成: 直播清单只改 URL、不加 ENDLIST');
    }
    // S7 过滤路径里头部 #EXT-X-KEY 的相对 URI 必须走代理(否则 hls.js 拿 worker 帮助页当密钥)
    {
        const hdr = HDR + '#EXT-X-KEY:METHOD=AES-128,URI="key.key"\n';
        const content = [];
        for (let i = 0; i < 100; i++) content.push([4, `k${i}.ts`]);
        const ad = [[5, 'ad0.ts'], [5, 'ad1.ts'], [5, 'ad2.ts'], [2.567, 'ad3.ts']];
        const r = run(build([content, ad, content.map(([d, u]) => [d, 'b' + u])], { header: hdr }));
        ok(r.out.includes(`URI="${PROXY}/?url=${encodeURIComponent('https://example.com/a/b/key.key')}"`) && r.removed.length === 4,
            '合成: 过滤路径头部 KEY URI 走代理');
    }
    // S8 主清单只改写子清单 URL(走代理)
    {
        const r = W.rewriteM3u8('#EXTM3U\n#EXT-X-STREAM-INF:BANDWIDTH=800000\n2000k/hls/index.m3u8', BASE, PROXY);
        ok(r.includes(`${PROXY}/?url=${encodeURIComponent('https://example.com/a/b/2000k/hls/index.m3u8')}`), '合成: 主清单子清单走代理');
    }
    // S9 ?nofilter=1 通道:一个都不删
    {
        const t = fs.readFileSync(path.join(FIX, 'yinghua_e1.m3u8'), 'utf8');
        const out = W.rewriteNoFilter(t, BASE, PROXY + '/?nofilter=1&url=');
        ok(segments(out).length === segments(t).length, '合成: nofilter 通道原样保留');
    }

    // —— 审查补丁(v2.4 复审)——
    const fx = f => fs.readFileSync(path.join(FIX, f), 'utf8').split('\r').join('');
    // 把清单里第 idx 个(从 0 数)分段 URL 交给 fn 改写
    const mapSegUrls = (text, fn) => {
        let idx = 0;
        const L = text.split('\n');
        for (let i = 0; i < L.length; i++) {
            if (L[i].startsWith('#EXTINF:') && i + 1 < L.length && !L[i + 1].startsWith('#')) { L[i + 1] = fn(L[i + 1], idx++); i++; }
        }
        return L.join('\n');
    };
    // R1 正片分散在同一注册域的多个子域(adfg8.vip 每集轮换子域,混用也合理):非"最多"子域的正片不能被 .vip 规则删
    {
        const t = mapSegUrls(fx('yinghua_e1.m3u8'), (u, i) => (i % 3 === 0 ? u.replace('://v5.adfg8.vip/', '://v7.adfg8.vip/') : u));
        const r = run(t);
        ok(Math.abs(r.removedSec - 5.85) < 0.05 && r.removed.length === 1 && r.removed[0].url.includes('yhzybf.com'),
            '复审: 樱花 e1 正片 1/3 在 v7.adfg8.vip → 只删外站贴片', { rm: +r.removedSec.toFixed(2), n: r.removed.length });
        // 只有 1/10 在兄弟子域:低于 20% 闸门,只能靠"比注册域"保住
        const t10 = mapSegUrls(fx('yinghua_e1.m3u8'), (u, i) => (i % 10 === 5 ? u.replace('://v5.adfg8.vip/', '://v7.adfg8.vip/') : u));
        const r10 = run(t10);
        ok(Math.abs(r10.removedSec - 5.85) < 0.05 && r10.removed.length === 1, '复审: 樱花 e1 正片 1/10 在 v7.adfg8.vip(闸门之下)→ 只删外站贴片',
            { rm: +r10.removedSec.toFixed(2), n: r10.removed.length });
        const w = mapSegUrls(fx('wujin_e1.m3u8'), (u, i) => (i % 2 ? u.replace('://v10.adfg8.vip/', '://v11.adfg8.vip/') : u));
        const rw = run(w);
        ok(rw.removedSec === 0 && rw.outS.length === rw.inS.length, '复审: 无尽 e1 正片一半在兄弟子域 → 零删除(rewriteUrlsOnly 路径)',
            { rm: rw.removedSec, out: rw.outS.length, in: rw.inS.length });
    }
    // R2 正片分散在两个不同注册域的 .vip CDN(没法靠注册域认出来)→ 单片删除超过 20% 的闸门:一片不删
    {
        const w = mapSegUrls(fx('wujin_e1.m3u8'), (u, i) => (i % 2 ? u.replace('://v10.adfg8.vip/', '://v1.otherc9.vip/') : u));
        const rw = run(w);
        ok(rw.removedSec === 0 && rw.outS.length === rw.inS.length, '复审: 正片 50/50 分在两个 .vip 注册域 → 闸门全保留(rewriteUrlsOnly)', { out: rw.outS.length });
        const y = mapSegUrls(fx('yinghua_e1.m3u8'), (u, i) => (i > 0 && i % 2 ? u.replace('://v5.adfg8.vip/', '://v3.cdnzz88.top/') : u));
        const ry = run(y);
        ok(Math.abs(ry.removedSec - 5.85) < 0.05 && ry.removed.length === 1, '复审: 樱花正片分在 .vip/.top 两域 → 只删贴片(过滤路径闸门)',
            { rm: +ry.removedSec.toFixed(2), n: ry.removed.length });
    }
    // R3 定长切块(模都 每 20 片)里的外来插播:放在开头 / 卡在两个整 20 片组之间 → 也要删
    {
        const t = fx('mdzy_chunk20_e3.m3u8');
        const parts = t.split('\n#EXT-X-DISCONTINUITY\n');      // parts[0] 含头部 + 第一组
        const segN = s => (s.match(/#EXTINF:/g) || []).length;
        const adIdx = parts.findIndex(p => p.includes('/CXADHDMP/'));
        const adGroup = tag => parts[adIdx].split('\n').map(l => (l && !l.startsWith('#') ? l + '?' + tag : l)).join('\n').replace(/\n+$/, '');
        const hdrEnd = parts[0].indexOf('#EXTINF:');
        // 开头贴片
        const pre = [parts[0].slice(0, hdrEnd) + adGroup('pre'), parts[0].slice(hdrEnd)].concat(parts.slice(1)).join('\n#EXT-X-DISCONTINUITY\n');
        const rp = run(pre);
        ok(Math.abs(rp.removedSec - (105.4 + 17.57)) < 0.2 && rp.removed.every(s => s.url.includes('/CXADHDMP/')),
            '复审: 模都 + 外来开头贴片 → 多删 17.57s', { rm: +rp.removedSec.toFixed(2) });
        // 两个整 20 片组之间
        let k = -1;
        for (let i = 2; i < parts.length - 1; i++) {
            if (segN(parts[i - 1]) === 20 && segN(parts[i]) === 20 && !parts[i - 1].includes('CXADHDMP') && !parts[i].includes('CXADHDMP')) { k = i; break; }
        }
        const mid = parts.slice(0, k).concat([adGroup('mid')], parts.slice(k)).join('\n#EXT-X-DISCONTINUITY\n');
        const rm = run(mid);
        ok(k > 0 && Math.abs(rm.removedSec - (105.4 + 17.57)) < 0.2 && rm.removed.every(s => s.url.includes('/CXADHDMP/')),
            '复审: 模都 + 卡在整 20 片边界上的外来插播 → 多删 17.57s', { k, rm: +rm.removedSec.toFixed(2) });
    }
    // R4 SSAI 广告位 = 3 条等长小广告背靠背(组数多到 ≥70% 都是 3 片)→ 不能被当成"每 3 片切块"全放过
    {
        const groups = [];
        let n = 0;
        for (let c = 0; c < 6; c++) {
            const g = [];
            for (let i = 0; i < 301; i++) g.push([4, `c${n++}.ts`]);
            groups.push(g);
            if (c < 5) for (let a = 0; a < 3; a++) groups.push([[5, `ad${c}_${a}_0.ts`], [5, `ad${c}_${a}_1.ts`], [5, `ad${c}_${a}_2.ts`]]);
        }
        const r = run(build(groups));
        ok(Math.abs(r.removedSec - 225) < 0.01 && r.removed.every(s => s.url.includes('ad')), '复审: 5 个广告位 × 3 条 × 3 片 → 225s 全删', { rm: r.removedSec });
    }
    // R5 按目录分桶的 CDN + 定长切块:最后一个小桶(<10%,连续多组)不能被"外来目录"规则误删
    {
        const groups = [];
        for (let i = 0; i < 1000; i++) {
            if (i % 5 === 0) groups.push([]);
            groups[groups.length - 1].push([4, `https://cdn.example.com/v/${i < 950 ? '0000' : '0001'}/s${i}.ts`]);
        }
        const r = run(build(groups));
        ok(r.removedSec === 0 && r.outS.length === 1000, '复审: 分桶 CDN 每 5 片切块,末尾小桶全保留', { out: r.outS.length });
    }
}

// ============ v2.5 场景切块的假断点 / v2.6 删掉插播的接缝 ============
// qwe132456 系(纯净/最大/鸭鸭/闪电…)每集 ~140 个 DISCONTINUITY,标记前后 PTS 连续 —— iPad / Safari 原生 HLS 每个都顿一下声音;
// 非凡 / 纯净 / ikun / 1080 这类插播自带时间轴,删掉之后接缝两边的正片 PTS 也是连着的,标记同样是假的。
// rewriteM3u8 只出计划(plan.merge:一串场景碎块 = 1 个单位,抽串首尾 2 片;每个接缝 = 1 个单位,抽前一组末片 + 后一组首片),
// handleProxyRequest 核对 PTS 后,核上的单位才去掉标记。
if (!COMPARE_ONLY) {
    const fx = f => fs.readFileSync(path.join(FIX, f), 'utf8').split('\r').join('');
    const discN = t => t.split('\n').filter(l => l.trim() === '#EXT-X-DISCONTINUITY').length;
    const urls = t => t.split('\n').map(l => l.trim()).filter(l => l && !l.startsWith('#'));
    const withPlan = t => { const plan = {}; const out = W.rewriteM3u8(t, BASE, PROXY, plan); return { out, plan }; };
    const allGis = pm => new Set(pm.units.flatMap(u => u.gis));
    const unitsOk = pm => pm.units.every(u => u.probes.length === 2 && u.probes[0].at < u.probes[1].at && u.probes.every(p => /^https?:\/\//.test(p.url)))
        && allGis(pm).size === pm.n && pm.n === pm.units.reduce((s, u) => s + u.gis.length, 0)
        && new Set(pm.units.flatMap(u => u.probes.map(p => p.url))).size === pm.probes && pm.probes <= W.MERGE_PROBES_MAX;
    // 去掉的标记都在哪:每个剩下的标记 → (前一片, 后一片) 在原清单里的下标差(1 = 原来就挨着;>1 = 中间删过东西)
    const markGaps = (t, out) => {
        const pos = new Map(urls(t).map((u, i) => [new URL(u, BASE).href, i]));
        const L = out.split('\n').map(l => l.trim()), at = [];
        for (let i = 0; i < L.length; i++) {
            if (L[i] !== '#EXT-X-DISCONTINUITY') continue;
            let a = i - 1; while (a >= 0 && (!L[a] || L[a].startsWith('#'))) a--;
            let b = i + 1; while (b < L.length && (!L[b] || L[b].startsWith('#'))) b++;
            if (a >= 0 && b < L.length) at.push(pos.get(L[b]) - pos.get(L[a]));
        }
        return at;
    };
    // M1 三份场景切块:有计划;全部核上 → 分段一片不差、顺序不变、标记全去;不传 plan 时输出和以前逐字一样
    for (const f of ['qwe_zuid_e1.m3u8', 'qwe_zuid_e2.m3u8', 'wsyzy_fhl1.m3u8']) {
        const t = fx(f), { out, plan } = withPlan(t), pm = plan.merge;
        ok(!!pm && pm.n >= 60, `假断点: ${f} 有去标记计划`, pm && { n: pm.n, of: pm.of });
        if (!pm) continue;
        const merged = pm.build(allGis(pm));
        ok(urls(merged).join('\n') === urls(out).join('\n'), `假断点: ${f} 去标记后分段与原输出完全一致`);
        ok(discN(merged) < discN(out) && discN(merged) <= 2, `假断点: ${f} 标记 ${discN(out)} → ≤2`, { left: discN(merged) });
        ok(out === W.rewriteM3u8(t, BASE, PROXY), `假断点: ${f} 默认输出不受影响`);
        ok(unitsOk(pm), `假断点: ${f} 每个单位抽 2 片、地址绝对、单位不重叠、探片不超预算`, pm.units.map(u => [u.scene, u.gis.length, u.probes]));
        // 只核上一个单位:别的单位的标记照留
        if (pm.units.length >= 2) {
            const part = pm.build(new Set(pm.units[0].gis));
            ok(discN(merged) < discN(part) && discN(part) < discN(out) && urls(part).join('\n') === urls(out).join('\n'),
                `假断点: ${f} 只核上一个单位 → 只去它的标记`, { part: discN(part), all: discN(merged), out: discN(out) });
        }
        ok(/#EXT-X-ENDLIST/.test(merged), `假断点: ${f} 去标记版保留 ENDLIST`);
    }
    // M2 wsyzy 删掉的 12s 棋牌中插:接缝是单独一个单位(就地核:前一组末片 + 后一组首片);它核不上时,剩下的那 1 个标记正好在删广告的地方
    {
        const t = fx('wsyzy_fhl1.m3u8'), pm = withPlan(t).plan.merge;
        const seams = pm.units.filter(u => !u.scene), runs = pm.units.filter(u => u.scene);
        ok(runs.length === 2 && seams.length === 1 && seams[0].gis.length === 1,
            'wsyzy: 删掉的插播把场景碎块隔成 2 串 + 1 个接缝单位', pm.units.map(u => [u.scene, u.gis.length]));
        const s = seams[0], orig = urls(t).map(u => new URL(u, BASE).href);
        ok(s.probes[1].at - s.probes[0].at === 2 && orig.indexOf(s.probes[1].url) - orig.indexOf(s.probes[0].url) === 7,
            'wsyzy: 接缝单位抽的是插播前一片 + 插播后一片(中间隔着删掉的 6 片)', s.probes);
        ok(JSON.stringify(markGaps(t, pm.build(new Set(runs.flatMap(u => u.gis))))) === '[7]', '假断点: wsyzy 接缝核不上 → 只在删掉的 6 片广告处留标记');
        ok(discN(pm.build(allGis(pm))) === 0, '假断点: wsyzy 接缝也核上 → 一个标记都不剩');
    }
    // M3 SSAI(插播自带时间轴):每个接缝一个单位,只出接缝单位;别的清单(定长切块 / 单组 / 加密 / 贴片在片头)不出计划
    const SSAI = { 'ffzy_v1.m3u8': 3, 'ikun_e3.m3u8': 3, '1080zyk_dune.m3u8': 4, 'aqyzy_boys1.m3u8': 1, 'bf13_e1.m3u8': 1, 'dynet_e1.m3u8': 2,
        'ffzy_tail_e1.m3u8': 1, 'ffzy_tail_x2.m3u8': 1 };   // 非凡片尾那两份:片尾正片今天被删,只剩中间一个接缝(核过 PTS 之后见 v2.7 段)
    for (const f of fs.readdirSync(FIX)) {
        if (/^(qwe_zuid_e[12]|qwe_\w+_yyv_e\d+|wsyzy_fhl1)\.m3u8$/.test(f)) continue;   // 场景切块:见 M1 / v2.7 段
        const t = fx(f), { out, plan } = withPlan(t), pm = plan.merge;
        if (SSAI[f] != null) {
            ok(!!pm && pm.units.every(u => !u.scene) && pm.n === SSAI[f] && pm.n === discN(out) && unitsOk(pm),
                `接缝: ${f} 每个接缝一个就地核的单位(${SSAI[f]} 个)`, pm && pm.units.map(u => [u.scene, u.gis]));
            if (pm) {
                ok(markGaps(t, out).every(g => g > 1), `接缝: ${f} 剩下的标记都在删过插播的地方`, markGaps(t, out));
                ok(discN(pm.build(allGis(pm))) === 0 && urls(pm.build(allGis(pm))).join() === urls(out).join(), `接缝: ${f} 全核上 → 标记全去、分段不变`);
            }
        } else if (/^(rycj_|mdzy_chunk20|kz_dm84)/.test(f)) {
            // 定长切块:逐组核(每个边界 = 前一组首片 vs 后一组首片),一个边界一个单位,相邻单位共用探片
            const kept = pm ? discN(out) : 0;
            ok(!!pm && pm.chunk && pm.units.every(u => u.group && !u.scene && u.gis.length === 1 && u.probes.length === 2) && pm.n === kept && pm.probes === kept + 1,
                `定长切块: ${f} 每个边界逐组核(${kept} 个边界、${kept + 1} 片)`, pm && { n: pm.n, probes: pm.probes, kept });
            if (pm) ok(pm.units.every((u, k) => k === 0 || u.probes[0].url === pm.units[k - 1].probes[1].url) && pm.units.every(u => u.probes[1].at - u.probes[0].at > 0),
                `定长切块: ${f} 按播放顺序排、相邻边界共用探片`);
            if (pm) ok(discN(pm.build(allGis(pm))) === 0 && urls(pm.build(allGis(pm))).join() === urls(out).join(), `定长切块: ${f} 全核上 → 标记全去、分段不变`);
        } else {
            ok(!pm, `假断点: ${f} 不出计划(单组 / 加密 / 只删片头贴片)`, pm && pm.units.length);
        }
    }
    // M4 加密 / fMP4 / 直播 → 不出计划;METHOD=NONE 照常;只有 4 个碎块边界也核(每个假断点都会顿一下)
    {
        const t = fx('qwe_zuid_e1.m3u8');
        const key = t.replace('#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"');
        ok(!withPlan(key).plan.merge, '假断点: AES-128 加密(抽的片解不了)不出计划');
        const none = t.replace('#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=NONE');
        ok(!!withPlan(none).plan.merge, '假断点: METHOD=NONE 照常出计划');
        const map = t.replace('#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MAP:URI="init.mp4"');
        ok(!withPlan(map).plan.merge, '假断点: fMP4(EXT-X-MAP)不出计划');
        const few = [];
        for (let gi = 0; gi < 5; gi++) few.push(Array.from({ length: 40 }, (_, k) => [2, `f${gi}_${k}.ts`]));
        const fp = withPlan(build(few)).plan.merge;
        ok(!!fp && fp.n === 4 && fp.units.length === 1 && fp.units[0].scene && fp.probes === 2, '假断点: 4 个碎块边界 = 1 串、抽 2 片', fp && fp.units);
        const live = withPlan(build([[[2, 'l1.ts'], [2, 'l2.ts']], [[2, 'l3.ts']]], { endlist: false }));
        ok(!live.plan.merge, '假断点: 直播不出计划');
        // 预算:接缝很多(每个 2 片)时只核到 MERGE_PROBES_MAX 片为止,先核长串
        const many = [];
        for (let c = 0; c < 30; c++) { many.push(Array.from({ length: 30 }, (_, k) => [4, `c${c}_${k}.ts`])); many.push([[4.867, `ad${c}_0.ts`], [3.333, `ad${c}_1.ts`], [5.6, `ad${c}_2.ts`]]); }
        const mp = withPlan(build(many)).plan.merge;
        ok(!!mp && mp.probes <= W.MERGE_PROBES_MAX && mp.units.length === W.MERGE_PROBES_MAX / 2 && unitsOk(mp), '接缝: 30 个接缝只核预算内的前 10 个', mp && { probes: mp.probes, units: mp.units.length });
    }
    // —— PTS 读取 + 核对 ——
    const pkt = (pid, pusi, payload) => {
        const b = new Uint8Array(188).fill(0xff);
        b[0] = 0x47; b[1] = (pusi ? 0x40 : 0) | ((pid >> 8) & 0x1f); b[2] = pid & 0xff; b[3] = 0x10;
        b.set(payload.slice(0, 184), 4);
        return b;
    };
    const ptsBytes = (pts) => {
        const hi = Math.floor(pts / 1073741824), mid = Math.floor(pts / 32768) % 32768, lo = pts % 32768;
        return [0x21 | (hi << 1), mid >> 7, ((mid & 0x7f) << 1) | 1, lo >> 7, ((lo & 0x7f) << 1) | 1];
    };
    const pes = (sid, pts) => [0, 0, 1, sid, 0, 0, 0x80, 0x80, 5, ...ptsBytes(pts), 0, 0, 0, 1, 0x09, 0xf0];
    const PAT = [0, 0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00, 0, 0, 0, 0];
    const PMT = [0, 0x02, 0xb0, 23, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0x00, 0x1b, 0xe1, 0x00, 0xf0, 0x00, 0x0f, 0xe1, 0x01, 0xf0, 0x00, 0, 0, 0, 0];
    const tsHead = (v, a, junk = 0) => {
        const parts = [new Uint8Array(junk).fill(0x11), pkt(0, true, PAT), pkt(0x1000, true, PMT)];
        if (a >= 0) parts.push(pkt(0x101, true, pes(0xc0, a)));
        parts.push(pkt(0x100, true, pes(0xe0, v)), pkt(0x100, false, [1, 2, 3]));
        const n = parts.reduce((s, p) => s + p.length, 0), out = new Uint8Array(n);
        let o = 0; for (const p of parts) { out.set(p, o); o += p.length; }
        return out;
    };
    {
        const r = W.tsFirstPts(tsHead(133200, 127080));
        ok(r && r.v === 133200 && r.a === 127080, 'PTS: 读出首个视频 / 音频 PTS', r);
        const big = 8589934592 - 900;   // 33 位上限附近:不能按 32 位整数截断
        const r2 = W.tsFirstPts(tsHead(big, big - 6000, 37));
        ok(r2 && r2.v === big && r2.a === big - 6000, 'PTS: 33 位大值 + 开头有杂字节', r2);
        ok(W.tsFirstPts(new Uint8Array(4096)) === null, 'PTS: 不是 TS → null');
        const r3 = W.tsFirstPts(tsHead(90000, -1));
        ok(r3 && r3.v === 90000 && r3.a === -1, 'PTS: 没有音频 PES 时 a = -1', r3);
    }
    {
        // 纯净资源实测形态:片首视频 PTS = 1.48s + 累计时长,音频比视频早 ~68ms
        const probes = [{ url: 'u0', at: 0 }, { url: 'u1', at: 20 }, { url: 'u2', at: 2837 }];
        const cont = (at) => tsHead(Math.round((1.48 + at) * 90000), Math.round((1.412 + at) * 90000));
        const run2 = async (mk) => W.verifySceneMerge(probes, async (u) => mk(probes.find(p => p.url === u).at));
        ok((await run2(cont)).ok, '核对: PTS 与清单累计时长一致 → 去标记');
        ok(!(await run2(at => (at === 20 ? tsHead(1.48 * 90000, 1.412 * 90000) : cont(at)))).ok, '核对: 每块 PTS 重启 → 不去');
        ok(!(await run2(at => (at === 2837 ? tsHead(Math.round((1.48 + at - 12) * 90000), Math.round((1.412 + at - 12) * 90000)) : cont(at)))).ok,
            '核对: 中途有 12s 时钟架桥 → 不去');
        ok(!(await run2(at => (at === 20 ? tsHead(Math.round(21.48 * 90000), 1.412 * 90000) : cont(at)))).ok, '核对: 只有音频重启 → 不去');
        ok(!(await run2(at => (at === 2837 ? null : cont(at)))).ok, '核对: 有一片取不到 → 不去');
        ok(!(await W.verifySceneMerge(probes, async () => { throw new Error('403'); })).ok, '核对: 抓取出错 → 不去');
        const wrap = (at) => { const W33 = 8589934592, base = W33 - 10 * 90000; return tsHead((base + Math.round(at * 90000)) % W33, (base - 6120 + Math.round(at * 90000)) % W33); };
        ok((await run2(wrap)).ok, '核对: PTS 中途回绕(33 位)照样算连续');
        ok((await run2(at => tsHead(Math.round((1.48 + at * 1.001) * 90000), Math.round((1.412 + at * 1.001) * 90000)))).ok,
            '核对: EXTINF 写 2.000 实际 2.002 的累计漂移在容差内');
        // 接缝:前一组末片(at = 它在输出时间轴上的起点)vs 后一组首片;插播自带时间轴、正片跨过它接上 → 去;时钟架桥 → 不去
        const seam = [{ url: 'a', at: 352.7 }, { url: 'b', at: 356.7 }];
        const at = { a: 354.167, b: 358.167 };   // 非凡实测形态:正片 PTS = 1.467 + 输出时间
        const S = (shift) => W.verifySceneMerge(seam, async u => tsHead(Math.round((at[u] + (u === 'b' ? shift : 0)) * 90000), Math.round((at[u] - 0.058 + (u === 'b' ? shift : 0)) * 90000)));
        ok((await S(0)).ok, '接缝: 删掉插播后两边正片 PTS 接得上 → 去标记');
        ok(!(await S(19.63)).ok, '接缝: 正片时钟跨插播架桥(差一个插播长)→ 不去');
        ok(!(await S(-357)).ok, '接缝: 后一组 PTS 重启 → 不去');
        const pf = await W.verifySceneMerge(seam, async () => null);
        ok(!pf.ok && pf.final === false, '接缝: 取不到片 → 不去,且这次结论不算数(不缓存)', pf);
    }
    // —— 只给"原生播放器自己来拉清单"当场核对(看请求头;UA 分不出:iPad Safari 默认发 Mac 桌面 UA,页面和播放器同一个)——
    {
        const req = (headers, q = '') => new Request('https://w.example/?url=x' + q, { headers });
        const SAFARI_MAC = 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15';
        const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
        // 2026-12-01 iPad 模拟器实测的两种请求头
        const native = { 'user-agent': SAFARI_MAC, 'x-playback-session-id': 'D10965E3-76B0-4D76-B397-D9A5DF1DBCC4', 'sec-fetch-dest': 'video', 'sec-fetch-mode': 'no-cors' };
        const pageFetch = { 'user-agent': SAFARI_MAC, 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', origin: 'https://e.show' };
        ok(W.wantsMerge(req(native)), '请求头: iPad Safari 原生播放器拉清单(X-Playback-Session-Id / Sec-Fetch-Dest: video)→ 核对');
        ok(!W.wantsMerge(req(pageFetch)), '请求头: 同一台 iPad 上页面自己的 fetch(测速 / 嗅探 / adCut)→ 不等');
        ok(W.wantsMerge(req({ 'user-agent': SAFARI_MAC, 'sec-fetch-dest': 'video' })) && W.wantsMerge(req({ 'user-agent': SAFARI_MAC, 'sec-fetch-dest': 'audio' })), '请求头: 只有 Sec-Fetch-Dest: video / audio 也算');
        ok(W.wantsMerge(req({ 'user-agent': 'AppleCoreMedia/1.0.0.22B83 (iPad; U; CPU OS 18_1 like Mac OS X; zh_cn)' })), '请求头: AppleCoreMedia(老系统 / AirPlay 接收端)→ 核对');
        ok(!W.wantsMerge(req({ 'user-agent': CHROME, 'sec-fetch-dest': 'empty' })) && !W.wantsMerge(req({ 'user-agent': 'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) Version/18.1 Mobile/15E148 Safari/604.1' })) && !W.wantsMerge(req({})),
            '请求头: hls.js XHR / 没有播放器特征的请求 → 不等(只看 UA 里的 iPhone 也不算)');
        ok(W.wantsMerge(req({ 'user-agent': CHROME }, '&merge=1')) && !W.wantsMerge(req(native, '&merge=0')), '请求头: ?merge=1 / 0 强制开关');
    }
    // —— 计划执行:同一片只取一次;有片取不到 → complete=false(不缓存)——
    {
        const pm = { units: [{ gis: [1], probes: [{ url: 'p0', at: 0 }, { url: 'p1', at: 4 }] }, { gis: [2, 3], probes: [{ url: 'p1', at: 4 }, { url: 'p2', at: 10 }] }, { gis: [4], probes: [{ url: 'p2', at: 10 }, { url: 'p3', at: 14 }] }] };
        const pts = { p0: 0, p1: 4, p2: 10, p3: 30 };
        const calls = [];
        const r = await W.runMergePlan(pm, async u => { calls.push(u); return tsHead(Math.round((1.5 + pts[u]) * 90000), Math.round((1.44 + pts[u]) * 90000)); });
        ok([...r.skip].sort().join() === '1,2,3' && r.complete && calls.length === 4, '计划: 核上的单位去标记、核不上的照留;共用的探片只取一次', { skip: [...r.skip], calls });
        const r2 = await W.runMergePlan(pm, async u => (u === 'p3' ? null : tsHead(Math.round((1.5 + pts[u]) * 90000), -1)));
        ok([...r2.skip].sort().join() === '1,2,3' && !r2.complete, '计划: 有片取不到 → 其余照常去,但 complete=false', { skip: [...r2.skip], complete: r2.complete });
        const k1 = await W.mergeCacheKey('https://w', new URL('https://a/x.m3u8'), '#EXTM3U\nA'), k2 = await W.mergeCacheKey('https://w', new URL('https://a/x.m3u8'), '#EXTM3U\nB');
        ok(k1 !== k2 && k1 === await W.mergeCacheKey('https://w', new URL('https://a/x.m3u8'), '#EXTM3U\nA') && /^https:\/\/w\/__merge\/m\d+\/[0-9a-f]{64}$/.test(k1), '缓存键: 同一份清单同一个键(SHA-256),内容一变就换键', { k1, k2 });
    }
    // —— 整条链路(假上游):iPad 拉清单 → 接缝去标记;Chrome 拉 → 原样;iPad 再拉 → 命中缓存、不再抽片 ——
    {
        // 非凡形态:正片 4s 一片,两段插播自带时间轴(PTS 从 1.467s 起);第一段插播后正片接得上,第二段插播后正片时钟架桥(+插播长)
        const AD = [4.866667, 3.333333, 5.6, 2.866667, 2.966667], adDur = AD.reduce((a, b) => a + b, 0);
        const g = [], ptsOf = new Map();
        let t = 0;
        const content = (tag, n, shift) => { const out = []; for (let k = 0; k < n; k++) { ptsOf.set(`https://cdn.example/v/${tag}${k}.ts`, 1.467 + t + shift); out.push([4, `https://cdn.example/v/${tag}${k}.ts`]); t += 4; } return out; };
        const ad = (tag) => AD.map((d, k) => { ptsOf.set(`https://cdn.example/ad/${tag}${k}.ts`, 1.467 + AD.slice(0, k).reduce((a, b) => a + b, 0)); return [d, `https://cdn.example/ad/${tag}${k}.ts`]; });
        g.push(content('a', 89, 0), ad('x'), content('b', 80, 0), ad('y'), content('c', 60, adDur));
        const text = build(g);
        const fetched = [];
        const stubFetch = async (input) => {
            const u = typeof input === 'string' ? input : input.url;
            fetched.push(u);
            if (u === 'https://cdn.example/v/index.m3u8') return new Response(text, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
            if (ptsOf.has(u)) { const p = ptsOf.get(u); return new Response(tsHead(Math.round(p * 90000), Math.round((p - 0.058) * 90000)), { status: 206 }); }
            return new Response('nf', { status: 404 });
        };
        const W2 = loadWorker(fakeConsole, stubFetch);
        const get = async (ua) => { fetched.length = 0; const r = await W2.handleRequest(new Request('https://w.example/?url=' + encodeURIComponent('https://cdn.example/v/index.m3u8'), { headers: { 'user-agent': ua } })); return { text: await r.text(), probes: fetched.filter(u => u.endsWith('.ts')).length }; };
        const ipad = 'AppleCoreMedia/1.0.0.22B83 (iPad; U; CPU OS 18_1 like Mac OS X; zh_cn)';
        const chrome = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
        const c = await get(chrome);
        ok(discN(c.text) === 2 && c.probes === 0, '链路: Chrome 拉 → 不抽片,两个接缝照旧标', { disc: discN(c.text), probes: c.probes });
        const i1 = await get(ipad);
        ok(discN(i1.text) === 1 && i1.probes === 4 && urls(i1.text).join() === urls(c.text).join(), '链路: iPad 拉 → 接得上的接缝去标记、架桥的照留,分段不变', { disc: discN(i1.text), probes: i1.probes });
        ok(JSON.stringify(markGaps(text, i1.text).map(x => x)) === '[6]' && i1.text.includes('c0.ts'), '链路: 留下的标记在第二段插播(架桥)处', markGaps(text, i1.text));
        const i2 = await get(ipad);
        ok(i2.text === i1.text && i2.probes === 0, '链路: iPad 再拉 → 命中缓存,不再抽片', { probes: i2.probes });
        const c2 = await get(chrome);
        ok(c2.text === i1.text && c2.probes === 0, '链路: 核过之后 Chrome 再拉 → 直接用缓存的结论(不抽片、不等)', { disc: discN(c2.text), probes: c2.probes });
        const off = async () => { fetched.length = 0; const r = await W2.handleRequest(new Request('https://w.example/?merge=0&url=' + encodeURIComponent('https://cdn.example/v/index.m3u8'), { headers: { 'user-agent': ipad } })); return { text: await r.text(), probes: fetched.filter(u => u.endsWith('.ts')).length }; };
        const o = await off();
        ok(discN(o.text) === 2 && o.probes === 0, '链路: ?merge=0 → 连缓存的结论也不用(A/B 对比用)', { disc: discN(o.text) });
    }
    // —— 缓存键只看清单结构(分片带每次都变的签名也命中);没核完的结论短期缓存,不让每个请求都白等 ——
    {
    const AD = [4.866667, 3.333333, 5.6];
    const ptsOf = new Map();
    let t = 0, sig = 0;
    const content = (tag, n) => { const out = []; for (let k = 0; k < n; k++) { ptsOf.set(`https://cdn.example/v/${tag}${k}.ts`, 1.467 + t); out.push([4, `https://cdn.example/v/${tag}${k}.ts`]); t += 4; } return out; };
    const ad = (tag) => AD.map((d, k) => { ptsOf.set(`https://cdn.example/ad/${tag}${k}.ts`, 1.467 + k * 4); return [d, `https://cdn.example/ad/${tag}${k}.ts`]; });
    const groups = [content('a', 60), ad('x'), content('b', 60)];
    let hang = false;
    const fetched = [];
    const stubFetch = async (input, init) => {
        const u = (typeof input === 'string' ? input : input.url).split('?')[0];
        if (u === 'https://cdn.example/v/index.m3u8') {   // 每次拉清单,分片地址都带新的签名
            sig++;
            const text = build(groups).split('\n').map(l => (l.startsWith('https://') ? l + '?sign=' + sig + '-' + (sig * 7919) : l)).join('\n');
            return new Response(text, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
        }
        fetched.push(u);
        if (hang) return new Promise((_, rej) => { if (init && init.signal) init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
        if (ptsOf.has(u)) { const p = ptsOf.get(u); return new Response(tsHead(Math.round(p * 90000), Math.round((p - 0.06) * 90000)), { status: 206 }); }
        return new Response('nf', { status: 404 });
    };
    const W3 = loadWorker(fakeConsole, stubFetch);
    const native = { 'user-agent': 'AppleCoreMedia/1.0.0.22B83 (iPad; U; CPU OS 18_1 like Mac OS X; zh_cn)' };
    const get = async () => { fetched.length = 0; const r = await W3.handleRequest(new Request('https://w.example/?url=' + encodeURIComponent('https://cdn.example/v/index.m3u8'), { headers: native })); return { text: await r.text(), probes: fetched.length }; };
    const a1 = await get(), a2 = await get();
    ok(discN(a1.text) === 0 && a1.probes === 2 && discN(a2.text) === 0 && a2.probes === 0, '缓存: 分片地址每次签名都不同 → 照样命中(只按清单结构算指纹)', { a1: [a1.probes, discN(a1.text)], a2: [a2.probes, discN(a2.text)] });
    // 换一份结构不同的清单(多一段正片),CDN 这时抽片全挂住
    groups.push(content('c', 10));
    hang = true;
    const t0 = Date.now(), b1 = await get(), ms1 = Date.now() - t0;
    const t1 = Date.now(), b2 = await get(), ms2 = Date.now() - t1;
    // (b|c 是原清单里紧挨着的两组 → 也成一个就地核的单位:两个标记都等着核)
    // a|b 接缝两片上一轮核过(探片按地址缓存,签名变了也认)→ 这次直接去;只有 b|c 新边界要取的 2 片挂住
    ok(discN(b1.text) === 1 && b1.probes === 2 && ms1 >= 2500, '缓存: 抽片超时 → 新边界照旧标、等满时限;核过的探片不再取', { ms1, probes: b1.probes, disc: discN(b1.text) });
    ok(discN(b2.text) === 1 && b2.probes === 0 && ms2 < 500, '缓存: 没核完的结论也短期缓存 → 下一个请求不再白等', { ms2, probes: b2.probes, disc: discN(b2.text) });
    }
    // —— 定长切块(西瓜 / 如意形态):每 5 片一个标记;藏着一段"切成同样块、PTS 重启、正片时钟跨过它照走"的插播 ——
    {
        const ptsOf = new Map();
        let t = 0;
        const groups = [], AD_AT = 12;   // 第 12 组是插播(5 片 × 4s,同目录、同节奏 —— 清单上分不出)
        for (let gi = 0; gi < 40; gi++) {
            const g = [];
            for (let k = 0; k < 5; k++) {
                const u = `https://cdn.example/x/g${gi}_${k}.ts`;
                if (gi === AD_AT) ptsOf.set(u, 1.48 + k * 4);           // 插播自己的时间轴
                else ptsOf.set(u, 1.48 + t + (gi > AD_AT ? 20 : 0));     // 正片时钟跨过插播一直在走(架桥 20s)
                g.push([4, u]);
                if (gi !== AD_AT) t += 4;
            }
            groups.push(g);
        }
        const text = build(groups);
        let slowFrom = Infinity, calls = 0;
        const stub = async (input, init) => {
            const u = (typeof input === 'string' ? input : input.url).split('?')[0];
            if (u === 'https://cdn.example/x/index.m3u8') return new Response(text, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
            calls++;
            const gi = +(/\/g(\d+)_/.exec(u) || [])[1];
            if (gi >= slowFrom) await new Promise(r => setTimeout(r, 3600));
            if (init && init.signal && init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
            const p = ptsOf.get(u);
            return p == null ? new Response('nf', { status: 404 }) : new Response(tsHead(Math.round(p * 90000), Math.round((p - 0.068) * 90000)), { status: 206 });
        };
        const native = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 'sec-fetch-dest': 'video', 'x-playback-session-id': 'T' };
        const chrome = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36', 'sec-fetch-dest': 'empty' };
        const req = (h) => new Request('https://w.example/?url=' + encodeURIComponent('https://cdn.example/x/index.m3u8'), { headers: h });
        const W4 = loadWorker(fakeConsole, stub);
        const r1 = await (await W4.handleRequest(req(native))).text();
        // 剩下的标记:只在插播进(12)出(13)两边;其余 37 个假断点全去
        const left = markGaps(text, r1);
        ok(discN(r1) === 2 && calls === 40, '定长切块: 逐组核,只留插播两边的 2 个标记(插播切成同样的块、正片时钟架桥也认得出)', { disc: discN(r1), calls, left });
        // 当场等不完:后面的组很慢 → 先交已核上的,后台(ctx.waitUntil)核完存完整结论,后面谁来都直接用
        const W5 = loadWorker(fakeConsole, stub);
        slowFrom = 25; calls = 0;
        const bgs = [];
        const ctx = { waitUntil: pr => bgs.push(pr) };
        const t0 = Date.now();
        const r2 = await (await W5.handleRequest(req(native), ctx)).text();
        const ms = Date.now() - t0;
        ok(ms >= 2900 && ms < 3500 && discN(r2) > 2 && discN(r2) < 20 && bgs.length > 0, '定长切块: 当场最多等 3 秒,先交已核上的(前面的组),其余交给后台', { ms, disc: discN(r2), bg: bgs.length });
        await Promise.all(bgs);
        calls = 0;
        const r3 = await (await W5.handleRequest(req(chrome))).text();
        ok(discN(r3) === 2 && calls === 0, '定长切块: 后台核完 → 之后 Chrome 来拉也直接是完整结论(不再抽片)', { disc: discN(r3), calls });
        // —— Cache API(同机房跨 isolate):部分结论不写进去;完整结论写进去;探片缓存被换成别的地址的值 → 当没命中 ——
        const store = new Map();
        const cachesStub = { default: {
            match: async (rq) => { const v = store.get(typeof rq === 'string' ? rq : rq.url); return v ? new Response(v.body, { headers: { 'cache-control': v.cc } }) : undefined; },
            put: async (rq, resp) => { store.set(typeof rq === 'string' ? rq : rq.url, { body: await resp.text(), cc: resp.headers.get('cache-control') || '' }); },
        } };
        const W6 = loadWorker(fakeConsole, stub, cachesStub);
        slowFrom = 25; calls = 0;
        const bgs6 = [];
        await (await W6.handleRequest(req(native), { waitUntil: pr => bgs6.push(pr) })).text();
        const mergeKeys = () => [...store.keys()].filter(k => k.includes('/__merge/'));
        ok(mergeKeys().length === 0, '缓存: 当场只核了一部分 → 部分结论不写进 Cache API(不排在没取完的探片后面)', mergeKeys());
        await Promise.all(bgs6);
        const full = mergeKeys().map(k => store.get(k));
        ok(full.length === 1 && /max-age=86400/.test(full[0].cc) && JSON.parse(full[0].body).s.length === 37, '缓存: 后台核完 → Cache API 里是 24h 的完整结论', full.map(x => [x.cc, JSON.parse(x.body).s.length]));
        // 篡改:把一片的缓存值换成别的地址的(哈希碰撞 / 有人故意凑的)→ 新 isolate 读到也不认,重新取这片
        const probeKeys = [...store.keys()].filter(k => k.includes('/__probe/'));
        const victim = probeKeys.find(k => JSON.parse(store.get(k).body).k.endsWith('/g13_0.ts'));
        store.set(victim, { body: JSON.stringify({ k: 'https://evil.example/xxxx', v: 0, a: -1 }), cc: 'max-age=86400' });
        for (const k of mergeKeys()) store.delete(k);
        slowFrom = Infinity; calls = 0;
        const W7 = loadWorker(fakeConsole, stub, cachesStub);
        const r7 = await (await W7.handleRequest(req(native))).text();
        ok(probeKeys.length === 40 && calls === 1 && discN(r7) === 2, '缓存: 探片缓存值的地址对不上 → 当没命中、重新取(插播两边的标记照留)', { probes: probeKeys.length, calls, disc: discN(r7) });
    }
}

// ============ v2.7 拿不准的组按 PTS 定:被删的正片(rescue)/ 漏掉的插播(hidden)============
// 2026-12-01 普查(都是现抓的真实子清单,"哪组是插播"由逐片 PTS 核对 + 抽帧确认):
//   qwe_niuniu_yyv_e1 = 牛牛 ep1:15 组 198s 正片被删;g57 是整 22×2.000s 的 44s 插播(规则怎么也认不出,PTS 从 1.48s 重启)
//   qwe_zuid_yyv_e1 = 最大 文成传奇 ep1:g39-g52 改从 yyv14.qwe132456.cc 出,其中 7 个 <15 片的组(106s 正片)被删;
//     g42(15 片 29.28s = 14×2 + 1.28)是棋牌插播,PTS 从 ~1.48s 重启,两边正片接得严丝合缝 —— 规则留着它
//   qwe_yaya_yyv_e8 = 鸭鸭 ep8:同样 8 组 134s 正片被删;g78(20 片 38.12s,离 yyv 那段很远)是插播
//   ffzy_tail_e1 / _x2 = 非凡 妈妈发疯了 ep1 / 另一部:最后一段插播(g3)后面的正片尾巴 9 片 33s / 14 片 53.27s 被删
// 离线(没有 PTS)= 今天的规则原样;下面用"按真实形态造的 PTS"(正片一条时钟、插播各自从 1.48s 起)核对。
if (!COMPARE_ONLY) {
    const fx = f => fs.readFileSync(path.join(FIX, f), 'utf8').split('\r').join('');
    const discN = t => t.split('\n').filter(l => l.trim() === '#EXT-X-DISCONTINUITY').length;
    const withPlan = (t, decided) => { const plan = {}; logs.length = 0; const out = W.rewriteM3u8(t, BASE, PROXY, plan, decided); return { out, plan, log: logs.slice() }; };
    // 清单 → 组(与 worker 无关的独立解析):[[{d, url}]]
    const groupsOf = t => {
        const out = [];
        let g = [];
        const L = t.split('\n');
        for (let i = 0; i < L.length; i++) {
            const l = L[i].trim();
            if (l === '#EXT-X-DISCONTINUITY') { if (g.length) { out.push(g); g = []; } continue; }
            if (!l.startsWith('#EXTINF:')) continue;
            let j = i + 1;
            while (j < L.length && (!L[j].trim() || L[j].trim().startsWith('#'))) j++;
            g.push({ d: parseFloat(l.slice(8)), url: resolve(L[j].trim()) });
            i = j;
        }
        if (g.length) out.push(g);
        return out;
    };
    // 造 PTS:正片一条时钟(从 1.48s 起,跨过插播原样接上);插播各自从 1.48s 起。bridge = 正片时钟把这些插播的时长也算进去
    const truth = (t, ads, { bridge = new Set() } = {}) => {
        const m = new Map();
        let c = 1.48;
        groupsOf(t).forEach((g, gi) => {
            if (ads.has(gi)) {
                let a = 1.48;
                for (const s of g) { m.set(s.url, a); a += s.d; }
                if (bridge.has(gi)) c += g.reduce((x, s) => x + s.d, 0);
                return;
            }
            for (const s of g) { m.set(s.url, c); c += s.d; }
        });
        return m;
    };
    // 最小 TS 头:PAT + PMT(H.264 0x100 / AAC 0x101)+ 音频 PES + 视频 PES
    const pkt = (pid, payload) => { const b = new Uint8Array(188).fill(0xff); b[0] = 0x47; b[1] = 0x40 | ((pid >> 8) & 0x1f); b[2] = pid & 0xff; b[3] = 0x10; b.set(payload.slice(0, 184), 4); return b; };
    const ptsB = p => { const hi = Math.floor(p / 1073741824), mid = Math.floor(p / 32768) % 32768, lo = p % 32768; return [0x21 | (hi << 1), mid >> 7, ((mid & 0x7f) << 1) | 1, lo >> 7, ((lo & 0x7f) << 1) | 1]; };
    const pes = (sid, p) => [0, 0, 1, sid, 0, 0, 0x80, 0x80, 5, ...ptsB(p), 0, 0, 0, 1, 0x09, 0xf0];
    const tsAt = sec => {
        const v = Math.round(sec * 90000), a = Math.round((sec - 0.068) * 90000);
        const parts = [pkt(0, [0, 0x00, 0xb0, 13, 0, 1, 0xc1, 0, 0, 0, 1, 0xf0, 0x00, 0, 0, 0, 0]),
            pkt(0x1000, [0, 0x02, 0xb0, 23, 0, 1, 0xc1, 0, 0, 0xe1, 0x00, 0xf0, 0x00, 0x1b, 0xe1, 0x00, 0xf0, 0x00, 0x0f, 0xe1, 0x01, 0xf0, 0x00, 0, 0, 0, 0]),
            pkt(0x101, pes(0xc0, a)), pkt(0x100, pes(0xe0, v))];
        const out = new Uint8Array(188 * parts.length);
        parts.forEach((p, k) => out.set(p, k * 188));
        return out;
    };
    const headFrom = (m, fail = new Set()) => async u => (m.has(u) && !fail.has(u) ? tsAt(m.get(u)) : null);
    const sorted = s => [...s].sort((a, b) => a - b).join();
    const secOf = (t, gis) => groupsOf(t).reduce((x, g, gi) => x + (gis.includes(gi) ? g.reduce((y, s) => y + s.d, 0) : 0), 0);

    const CASES = {
        // ads = 真插播(造 PTS 用);rescue = 计划里的 rescue 组(全是被删的正片);hidden = 计划里的 hidden 组(yyv 上 ≥15 片的正片也在内,
        //    核了才知道);drop = 核对后该删的
        'qwe_zuid_yyv_e1.m3u8': { ads: [42], rescue: [40, 41, 43, 46, 47, 48, 50], hidden: [39, 42, 44, 45, 49, 51, 52], drop: [42], why: '最大 文成传奇 ep1' },
        'qwe_yaya_yyv_e8.m3u8': { ads: [78], rescue: [48, 49, 51, 53, 54, 55, 56, 59], hidden: [47, 50, 52, 58, 60, 61, 78], drop: [78], why: '鸭鸭 ep8' },
        // 牛牛 ep1:yyv 那段中间 g57 是整 22×2.000s 的 44s 插播(节奏和正片一模一样,只有 PTS 认得出)
        'qwe_niuniu_yyv_e1.m3u8': { ads: [57], rescue: [53, 54, 55, 56, 58, 59, 61, 62, 63, 65, 66, 67, 69, 70, 71], hidden: [57, 60, 64, 68], drop: [57], why: '牛牛 ep1(整 2.000s 的插播)' },
        'ffzy_tail_e1.m3u8': { ads: [1, 3], rescue: [4], hidden: [], drop: [], why: '非凡 妈妈发疯了 ep1' },
        'ffzy_tail_x2.m3u8': { ads: [1, 3], rescue: [4], hidden: [], drop: [], why: '非凡 x2' },
    };
    for (const [f, c] of Object.entries(CASES)) {
        const t = fx(f), off = run(t), { plan } = withPlan(t), pv = plan.verify;
        const items = pv ? pv.runs.flatMap(r => r.items) : [];
        const lost = secOf(t, c.rescue);
        // 离线:今天的规则原样(正片被删、插播留着)
        ok(Math.abs(off.removedSec - (lost + secOf(t, c.ads.filter(g => !c.drop.includes(g))))) < 0.01,
            `PTS 定组: ${f} 离线照今天的规则删 ${lost.toFixed(1)}s 正片`, { got: +off.removedSec.toFixed(2) });
        ok(!!pv && sorted(items.filter(i => i.kind === 'rescue').map(i => i.oi)) === sorted(c.rescue) &&
            sorted(items.filter(i => i.kind === 'hidden').map(i => i.oi)) === sorted(c.hidden),
            `PTS 定组: ${f} 计划里 rescue / hidden 正是被删的正片 / 漏掉的插播(${c.why})`, pv && pv.runs.map(r => r.items.map(i => i.kind[0] + i.oi).join(' ')));
        if (!pv) continue;
        const probeUrls = pv.runs.flatMap(r => [r.q.url, ...r.items.filter(i => i.url).map(i => i.url), ...(r.r ? [r.r.url] : [])]);
        ok(pv.probes <= W.VERIFY_PROBES_MAX && new Set(probeUrls).size === pv.probes && probeUrls.every(u => /^https?:\/\//.test(u)),
            `PTS 定组: ${f} 探片 ${pv.probes} 片(≤ ${W.VERIFY_PROBES_MAX}、地址绝对)`);
        // 真实形态的 PTS → 正片全留、插播删掉
        const m = truth(t, new Set(c.ads));
        const v = await W.runVerifyPlan(pv, headFrom(m));
        ok(v.complete && sorted(v.keep) === sorted(c.rescue) && sorted(v.drop) === sorted(c.drop),
            `PTS 定组: ${f} 核对 → 留下 ${c.rescue.length} 组正片、删 ${c.drop.length} 个插播`, { keep: sorted(v.keep), drop: sorted(v.drop), why: v.res.map(r => r.why) });
        const r2 = withPlan(t, { keep: v.keep, drop: v.drop });
        const outS = segments(r2.out), outSet = new Set(outS.map(s => s.url));
        const removed = off.inS.filter(s => !outSet.has(s.url));
        const adUrls = new Set(groupsOf(t).flatMap((g, gi) => (c.ads.includes(gi) ? g.map(s => s.url) : [])));
        ok(Math.abs(sum(removed) - secOf(t, c.ads)) < 0.01 && removed.every(s => adUrls.has(s.url)) && removed.length === adUrls.size,
            `PTS 定组: ${f} 核对后只删插播 ${secOf(t, c.ads).toFixed(2)}s(正片一片不少)`, { rm: +sum(removed).toFixed(2), n: removed.length });
        ok(outS.map(s => s.url).join() === off.inS.filter(s => !adUrls.has(s.url)).map(s => s.url).join() && /#EXT-X-ENDLIST/.test(r2.out),
            `PTS 定组: ${f} 核对后分段顺序不变、保留 ENDLIST`);
        ok(r2.log.some(l => l.includes('PTS-verified')) && !r2.plan.verify, `PTS 定组: ${f} 带着结论重跑 → 打日志、不再出核对计划`);
        console.log(`  ${f}: markers ${discN(off.out)} (today) → ${discN(r2.out)} (rescued, before seam merge); removed ${off.removedSec.toFixed(1)}s → ${sum(removed).toFixed(1)}s`);
    }
    // —— 核不上的几种情形:都照今天的规则,或只用已经核上的那部分 ——
    {
        const f = 'qwe_zuid_yyv_e1.m3u8', t = fx(f), pv = withPlan(t).plan.verify, c = CASES[f];
        // 正片时钟把插播也算进去(架桥):插播后面的正片都对不上 → 插播不删;插播前的两组正片照留
        const vb = await W.runVerifyPlan(pv, headFrom(truth(t, new Set([42]), { bridge: new Set([42]) })));
        ok(sorted(vb.keep) === '40,41' && vb.drop.size === 0 && vb.complete, 'PTS 定组: 正片时钟跨插播架桥 → 插播不删,只留插播前核上的正片', { keep: sorted(vb.keep), drop: sorted(vb.drop) });
        // 一个"像正片"的组其实是插播(自带时间轴)→ 它照删,别的照留,插播照删
        const va = await W.runVerifyPlan(pv, headFrom(truth(t, new Set([42, 46]))));
        ok(sorted(va.keep) === sorted(c.rescue.filter(g => g !== 46)) && sorted(va.drop) === '42', 'PTS 定组: 节奏像正片的组其实自带时间轴 → 它照删', { keep: sorted(va.keep), drop: sorted(va.drop) });
        // 有一片取不到 → 到那里为止:之前核上的照用(42 已被 43 证实),之后的照今天的规则;这次结论不算完整
        const g46 = groupsOf(t)[46][0].url;
        const vf = await W.runVerifyPlan(pv, headFrom(truth(t, new Set([42])), new Set([g46])));
        ok(sorted(vf.keep) === '40,41,43' && sorted(vf.drop) === '42' && !vf.complete, 'PTS 定组: 中途有片取不到 → 只用之前核上的,complete=false', { keep: sorted(vf.keep), drop: sorted(vf.drop) });
        // 起点(前一段正片的末片)取不到 → 什么都不改
        const vq = await W.runVerifyPlan(pv, headFrom(truth(t, new Set([42])), new Set([pv.runs[0].q.url])));
        ok(vq.keep.size === 0 && vq.drop.size === 0 && !vq.complete, 'PTS 定组: 起点片取不到 → 一个都不改');
        // 插播后面再没有能对上的片(插播后的组全取不到)→ 插播不删
        const after = new Set(groupsOf(t).slice(43).map(g => g[0].url));
        const vn = await W.runVerifyPlan(pv, headFrom(truth(t, new Set([42])), after));
        ok(sorted(vn.keep) === '40,41' && vn.drop.size === 0, 'PTS 定组: 插播后面没有一片对上 → 插播不删', { keep: sorted(vn.keep), drop: sorted(vn.drop) });
        // 只有音频重启(视频对得上)→ 不算接上
        const mA = truth(t, new Set([42]));
        const g40 = groupsOf(t)[40][0].url;
        const vA = await W.runVerifyPlan(pv, async u => (u === g40 ? (() => { const b = tsAt(mA.get(u)); return b; })() : headFrom(mA)(u)));
        ok(vA.keep.has(40), 'PTS 定组: (对照)音视频都对得上 → 留');
        const vA2 = await W.runVerifyPlan(pv, async u => {
            if (u !== g40) return headFrom(mA)(u);
            const b = tsAt(mA.get(u));
            const a = Math.round(1.412 * 90000), pb = ptsB(a);   // 音频 PES(第 3 个包)的 PTS 改成 1.412s
            b.set(pb, 188 * 2 + 4 + 9);
            return b;
        });
        ok(!vA2.keep.has(40), 'PTS 定组: 只有音频重启 → 不算正片');
        // 非凡尾巴若是插播(自带时间轴)→ 照删
        const tf = fx('ffzy_tail_e1.m3u8'), pf = withPlan(tf).plan.verify;
        const vt = await W.runVerifyPlan(pf, headFrom(truth(tf, new Set([1, 3, 4]))));
        ok(vt.keep.size === 0 && vt.complete, 'PTS 定组: 非凡片尾那组若自带时间轴 → 照删');
    }
    // —— 带着结论重跑:只认当前仍是 rescue / hidden 的组(缓存里的旧下标 / 乱填的下标不管)——
    {
        const tf = fx('ffzy_tail_e1.m3u8'), off = run(tf);
        const r = withPlan(tf, { keep: new Set([0, 1, 3, 4, 99]), drop: new Set([0, 2]) });
        const outSet = new Set(segments(r.out).map(s => s.url));
        const rm = off.inS.filter(s => !outSet.has(s.url));
        ok(Math.abs(sum(rm) - 37.0) < 0.01, 'PTS 定组: keep 里的插播组 / drop 里的正片组一律不认,只留下非凡片尾', { rm: +sum(rm).toFixed(2) });
        const tz = fx('qwe_zuid_yyv_e1.m3u8'), oz = run(tz);
        // 首尾组、主目录里 ≥15 片整 2.000s 的组都不是 hidden
        const gz = groupsOf(tz), mainLong = gz.map((g, gi) => gi).filter(gi => gi > 0 && gz[gi].length >= 15 && gz[gi].every(s => s.url.includes('://snv14.tscjzy.com/') && s.d === 2));
        const rz = withPlan(tz, { keep: new Set(), drop: new Set([0, gz.length - 1, ...mainLong]) });
        ok(mainLong.length >= 10 && segments(rz.out).length === oz.outS.length, 'PTS 定组: drop 只认 hidden(首尾组 / 主目录整 2.000s 的长组不认)', { mainLong: mainLong.length });
    }
    // —— 别的清单:没有拿不准的组就不出核对计划(定长切块 / 单组 / 普通插播都不抽片)——
    {
        const HAS = new Set(['qwe_zuid_yyv_e1.m3u8', 'qwe_yaya_yyv_e8.m3u8', 'qwe_niuniu_yyv_e1.m3u8', 'ffzy_tail_e1.m3u8', 'ffzy_tail_x2.m3u8',
            'qwe_zuid_e1.m3u8', 'qwe_zuid_e2.m3u8',   // 2026-10 抓的最大:各有一个 15-20 片、非整片的组(hidden,核了才知道)
            'bf13_e1.m3u8', 'wsyzy_fhl1.m3u8']);       // 暴风 adjump 3,3,…,2.04 / wsyzy 2.1,2,2,1.967…:含 ≥2 片正片时长,抽 1 片核(插播 → 照删)
        for (const f of fs.readdirSync(FIX).filter(n => n.endsWith('.m3u8'))) {
            const pv = withPlan(fx(f)).plan.verify;
            ok(HAS.has(f) ? !!pv && pv.probes <= W.VERIFY_PROBES_MAX : !pv, `PTS 定组: ${f} ${HAS.has(f) ? '出' : '不出'}核对计划`, pv && pv.runs.map(r => r.items.map(i => i.kind[0] + i.oi).join(' ')));
        }
        // 暴风 adjump 自带时间轴 → 核了也照删
        const tb = fx('bf13_e1.m3u8'), pb = withPlan(tb).plan.verify;
        const vb = await W.runVerifyPlan(pb, headFrom(truth(tb, new Set([1]))));
        ok(vb.keep.size === 0 && vb.complete, 'PTS 定组: 暴风 adjump 插播(3,3,…,2.04)自带时间轴 → 照删');
        // 加密 / 直播 / 定长切块不出计划
        const tz = fx('qwe_zuid_yyv_e1.m3u8');
        ok(!withPlan(tz.replace('#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"')).plan.verify, 'PTS 定组: AES-128 加密不出计划');
        ok(!withPlan(tz.replace('#EXT-X-ENDLIST', '')).plan.verify, 'PTS 定组: 直播不出计划');
    }
    // —— 整条链路(假上游):Chrome 先拉 → 今天的规则;iPad 拉 → 当场核(定组 + 去假断点);之后 Chrome / 新 isolate → 直接用缓存的结论 ——
    for (const [f, src] of [['qwe_zuid_yyv_e1.m3u8', 'https://v14.zuidazym3u8.com/yyv14/202611/18/4jfKzssHNG27/video/2000k_1080/hls/index.m3u8'],
        ['qwe_niuniu_yyv_e1.m3u8', 'https://v15.gghijk.com/yyv15/202611/20/6q6SrvLAXD23/video/2000k_1080/hls/index.m3u8'],
        ['ffzy_tail_e1.m3u8', 'https://vod.ffzy-bofang.com/20260929/3501_d494020f/3000k/hls/mixed.m3u8']]) {
        const c = CASES[f], text = fx(f);
        const abs = u => new URL(u, src).href;
        const absText = text.split('\n').map(l => (l.trim() && !l.startsWith('#') ? abs(l.trim()) : l)).join('\n');
        const m = truth(absText, new Set(c.ads));
        const adUrls = new Set(groupsOf(absText).flatMap((g, gi) => (c.ads.includes(gi) ? g.map(x => x.url) : [])));
        let probes = 0, hang = false;
        const stub = async (input, init) => {
            const u = typeof input === 'string' ? input : input.url;
            if (u === src) return new Response(text, { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
            probes++;
            if (hang) await new Promise((_, rej) => { if (init && init.signal) init.signal.addEventListener('abort', () => rej(Object.assign(new Error('aborted'), { name: 'AbortError' }))); });
            return m.has(u) ? new Response(tsAt(m.get(u)), { status: 206 }) : new Response('nf', { status: 404 });
        };
        const store = new Map();
        const cachesStub = { default: {
            match: async (rq) => { const v = store.get(typeof rq === 'string' ? rq : rq.url); return v ? new Response(v.body, { headers: { 'cache-control': v.cc } }) : undefined; },
            put: async (rq, resp) => { store.set(typeof rq === 'string' ? rq : rq.url, { body: await resp.text(), cc: resp.headers.get('cache-control') || '' }); },
        } };
        const ipad = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 'sec-fetch-dest': 'video', 'x-playback-session-id': 'T' };
        const chrome = { 'user-agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36', 'sec-fetch-dest': 'empty' };
        const get = async (Wk, h, q = '', ctx) => { probes = 0; const t0 = Date.now(); const r = await Wk.handleRequest(new Request('https://w.example/?' + q + 'url=' + encodeURIComponent(src), { headers: h }), ctx); const body = await r.text(); const outU = new Set(segments(body).map(x => x.url)); const inS = segments(absText); const rm = inS.filter(x => !outU.has(x.url)); return { body, probes, ms: Date.now() - t0, rmSec: sum(rm), rmAdsOnly: rm.length === adUrls.size && rm.every(x => adUrls.has(x.url)), disc: discN(body) }; };
        const Wv = loadWorker(fakeConsole, stub, cachesStub);
        const today = run(absText.replace(/\n/g, '\n'));
        const c0 = await get(Wv, chrome);
        ok(c0.probes === 0 && Math.abs(c0.rmSec - today.removedSec) < 0.01, `链路 v2.7: ${f} Chrome 先拉(没缓存)→ 今天的规则、不抽片`, { probes: c0.probes, rm: c0.rmSec });
        const i1 = await get(Wv, ipad);
        ok(i1.rmAdsOnly && Math.abs(i1.rmSec - secOf(absText, c.ads)) < 0.01, `链路 v2.7: ${f} iPad 拉 → 只删插播 ${secOf(absText, c.ads).toFixed(2)}s,正片一片不少`, { rm: +i1.rmSec.toFixed(2), probes: i1.probes });
        ok(i1.disc < c0.disc, `链路 v2.7: ${f} iPad 拉 → 标记 ${c0.disc} → ${i1.disc}`, { before: c0.disc, after: i1.disc, probes: i1.probes });
        const c2 = await get(Wv, chrome);
        ok(c2.body === i1.body && c2.probes === 0, `链路 v2.7: ${f} 核过之后 Chrome 来拉 → 直接拿救回正片的版本(不抽片)`, { probes: c2.probes });
        const W2 = loadWorker(fakeConsole, stub, cachesStub);   // 新 isolate:只剩 Cache API
        const c3 = await get(W2, chrome);
        const cached = [...store.keys()].filter(k => k.includes('/__merge/')).map(k => JSON.parse(store.get(k).body));
        ok(c3.body === i1.body && c3.probes === 0 && cached.length === 1 && sorted(cached[0].k) === sorted(c.rescue) && sorted(cached[0].d) === sorted(c.drop),
            `链路 v2.7: ${f} 同机房另一个 isolate → Cache API 里的 {k, d, s} 照用`, cached.map(v => ({ k: v.k.length, d: v.d.length, s: v.s.length })));
        const o = await get(W2, ipad, 'merge=0&');
        ok(o.probes === 0 && o.body === c0.body, `链路 v2.7: ${f} ?merge=0 → 只用今天的规则(A/B 用)`);
        console.log(`  ${f}: markers ${c0.disc} (today) → ${i1.disc} (iPad, ${i1.probes} probes, ${i1.ms}ms); removed ${c0.rmSec.toFixed(1)}s → ${i1.rmSec.toFixed(1)}s`);
        // 当场核不完(探片全挂住):3 秒交今天的版本,后台核完 → 之后谁来都是完整结论
        if (f !== 'qwe_zuid_yyv_e1.m3u8') continue;
        const W3 = loadWorker(fakeConsole, stub);
        hang = true;
        const bgs = [];
        const p1 = await get(W3, ipad, '', { waitUntil: pr => bgs.push(pr) });
        hang = false;
        ok(p1.ms >= 2900 && p1.ms < 3600 && p1.body === c0.body && bgs.length > 0, `链路 v2.7: 探片挂住 → 3 秒交今天的版本,其余交给后台`, { ms: p1.ms });
        const p2 = await get(W3, chrome);
        ok(p2.body === c0.body && p2.probes === 0, '链路 v2.7: 后台还在核时 → 先用内存里的部分结论(今天的版本、不等)');
    }
    // —— 探片预算:拿不准的组太多 → 段从后面截短(截掉的照今天的规则),不是整段放弃 ——
    {
        const M = 'https://snv.example/v/hls/', Y = 'https://yyv.example/yyv/v/hls/';
        const groups = [];
        let n = 0;
        const grp = (host, k) => Array.from({ length: k }, () => [2, `${host}s${n++}.ts`]);
        groups.push(grp(M, 40));
        for (let i = 0; i < 8; i++) groups.push(grp(M, 4 + (i % 3)));   // 场景碎块(主目录、整 2.000s)→ 场景切块清单
        groups.push(grp(M, 30));
        for (let i = 0; i < 30; i++) groups.push(grp(Y, 3 + (i % 5)));  // 30 组 yyv 短组 → 1 + 30 + 1 片,超预算
        groups.push(grp(M, 30), grp(M, 900));                           // 尾部长正片:被删的 yyv 短组占比压在 20% 保险丝以下
        const t = build(groups), pv = withPlan(t).plan.verify;
        const r0 = pv && pv.runs[0];
        ok(!!r0 && pv.runs.length === 1 && r0.cut && !r0.r && pv.probes === W.VERIFY_PROBES_MAX && r0.items.filter(i => i.kind === 'rescue').length === W.VERIFY_PROBES_MAX - 1,
            'PTS 定组: 超预算的段截短到预算内(没有 R)', pv && { probes: pv.probes, items: r0.items.length, cut: r0.cut });
        const v = await W.runVerifyPlan(pv, headFrom(truth(t, new Set())));
        ok(v.complete && v.keep.size === W.VERIFY_PROBES_MAX - 1 && Math.max(...v.keep) === 9 + W.VERIFY_PROBES_MAX - 1, 'PTS 定组: 截短的段照样核,核上的留下,截掉的照今天的规则', { keep: v.keep.size });
    }

    // ============ v2.8 hls.js 播放器来拉(Accept 标记)→ 响应不等、后台核,下一个来拉的拿干净的 ============
    // 网页 OfflineLoader / 电视版 xhrSetup 拉清单时带 Accept: application/vnd.apple.mpegurl, */*;q=0.8;页面自己的 fetch(测速 / 嗅探)不带
    {
        const PLAY_ACCEPT = 'application/vnd.apple.mpegurl, */*;q=0.8';
        const CHROME = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36';
        const play = { 'user-agent': CHROME, 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', accept: PLAY_ACCEPT };
        const speed = { 'user-agent': CHROME, 'sec-fetch-dest': 'empty', 'sec-fetch-mode': 'cors', 'cache-control': 'max-age=0' };   // 测速:fetch(url, { cache: 'no-cache' })
        const ipad = { 'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.1 Safari/605.1.15', 'sec-fetch-dest': 'video', 'x-playback-session-id': 'T' };
        {
            const rq = h => new Request('https://w.example/?url=x', { headers: h });
            ok(W.playerFetch(rq(play)) && W.playerFetch(rq({ accept: 'application/x-mpegURL' })), 'v2.8 请求头: 播放器拉清单的 Accept 标记 → hls.js 播放');
            ok(!W.playerFetch(rq(speed)) && !W.playerFetch(rq({ accept: '*/*' })) && !W.playerFetch(rq({})) && !W.playerFetch(rq(ipad)), 'v2.8 请求头: 页面 fetch(*/* / 没有 Accept)、原生播放器 → 不算');
        }
        const f = 'qwe_zuid_yyv_e1.m3u8', src = 'https://v14.zuidazym3u8.com/yyv14/202611/18/4jfKzssHNG27/video/2000k_1080/hls/index.m3u8';
        const c = CASES[f], text = fx(f);
        const absText = text.split('\n').map(l => (l.trim() && !l.startsWith('#') ? new URL(l.trim(), src).href : l)).join('\n');
        const m = truth(absText, new Set(c.ads));
        let probes = 0, delay = 0, gate = null;
        const listAccept = [], lists = new Map([[src, text]]);   // 地址 → 上游清单
        const stub = async (input, init) => {
            const u = typeof input === 'string' ? input : input.url;
            if (lists.has(u)) {
                listAccept.push(typeof input === 'string' ? '' : (input.headers.get('accept') || ''));
                return new Response(lists.get(u), { headers: { 'content-type': 'application/vnd.apple.mpegurl' } });
            }
            probes++;
            if (gate && gate.hold) await gate.hold;
            if (delay) await new Promise(r => setTimeout(r, delay));
            if (init && init.signal && init.signal.aborted) throw Object.assign(new Error('aborted'), { name: 'AbortError' });
            if (gate && gate.pts.has(u)) return new Response(tsAt(gate.pts.get(u)), { status: 206 });
            return m.has(u) ? new Response(tsAt(m.get(u)), { status: 206 }) : new Response('nf', { status: 404 });
        };
        const mkCaches = () => {
            const store = new Map();
            return { store, default: {
                match: async (rq) => { const v = store.get(typeof rq === 'string' ? rq : rq.url); return v ? new Response(v.body, { headers: { 'cache-control': v.cc } }) : undefined; },
                put: async (rq, resp) => { store.set(typeof rq === 'string' ? rq : rq.url, { body: await resp.text(), cc: resp.headers.get('cache-control') || '' }); },
            } };
        };
        const mk = () => { const lg = []; const cs = mkCaches(); const Wk = loadWorker({ log: (...a) => lg.push(a.join(' ')), warn: () => {}, error: () => {} }, stub, cs); return { Wk, lg, store: cs.store, bgs: [] }; };
        const ctxOf = k => ({ waitUntil: pr => k.bgs.push(pr) });
        const get = async (k, h, q = '', useCtx = true, url = src) => {
            const t0 = Date.now();
            const r = await k.Wk.handleRequest(new Request('https://w.example/?' + q + 'url=' + encodeURIComponent(url), { headers: h }), useCtx ? ctxOf(k) : undefined);
            return { body: await r.text(), ms: Date.now() - t0 };
        };
        const settleBg = async k => { while (k.bgs.length) await Promise.all(k.bgs.splice(0)); };
        const started = k => k.lg.filter(l => l.includes('verifying in background')).length;
        // 参照:今天的版本(没缓存的页面 fetch)和核过的版本(原生播放器当场核完),以及核一遍要取几片
        const R = mk();
        const today = (await get(R, speed, '', false)).body;
        probes = 0;
        const clean = (await get(R, ipad, '', false)).body;
        const N = probes;
        ok(N > 0 && clean !== today && discN(clean) < discN(today), 'v2.8 参照: 原生播放器当场核 → 干净的版本', { N, today: discN(today), clean: discN(clean) });

        // ① hls.js 来拉、没缓存:马上交今天的版本(探片每片 400ms 也不等),核对登记到 ctx.waitUntil;上游拉清单的 Accept 仍是 */*
        const A = mk();
        delay = 400; probes = 0; listAccept.length = 0;
        const s0 = await get(A, speed);
        ok(s0.body === today && A.bgs.length === 0 && probes === 0 && started(A) === 0, 'v2.8 测速 / 嗅探这类页面 fetch(带 ctx)→ 照旧:不核、不登记后台', { bgs: A.bgs.length, probes });
        const p1 = await get(A, play);
        ok(p1.body === today && p1.ms < 300, 'v2.8 hls.js 来拉、没缓存 → 马上交今天的版本(不等探片)', { ms: p1.ms, same: p1.body === today });
        ok(A.bgs.length >= 1 && started(A) === 1, 'v2.8 hls.js 来拉 → 同一份核对登记到 ctx.waitUntil 后台', { bgs: A.bgs.length, logs: A.lg.filter(l => l.includes('PTS')) });
        ok(listAccept.length === 2 && listAccept.every(a => a === '*/*'), 'v2.8 播放器的 Accept 标记不往上游带(上游拉清单看到的仍是 */*)', listAccept);
        await settleBg(A);
        ok(probes === N && A.lg.some(l => l.includes('PTS background') && /, complete in \d+ms/.test(l)), 'v2.8 后台那一遍取的片数和原生播放器当场核一样,核完打一行日志', { probes, N });
        console.log(`  v2.8 ${f}: hls.js request answered in ${p1.ms}ms (probes 400ms each), markers ${discN(today)}; background run ${N} probes → next request markers ${discN(clean)}`);
        probes = 0;
        const s1 = await get(A, speed);
        ok(s1.body === clean && probes === 0 && A.bgs.length === 0, 'v2.8 后台核完 → 下一个来拉的(页面 fetch / Chrome)直接拿干净的版本', { disc: discN(s1.body), probes });
        const p2 = await get(A, play), i2 = await get(A, ipad);
        ok(p2.body === clean && i2.body === clean && probes === 0 && started(A) === 1, 'v2.8 之后 hls.js / 原生播放器来拉 → 命中缓存,不再起核对', { probes, started: started(A) });
        const cached = [...A.store.keys()].filter(k => k.includes('/__merge/')).map(k => A.store.get(k));
        ok(cached.length === 1 && /max-age=86400/.test(cached[0].cc) && sorted(JSON.parse(cached[0].body).k) === sorted(c.rescue) && sorted(JSON.parse(cached[0].body).d) === sorted(c.drop),
            'v2.8 后台核完 → Cache API(同机房)里是 24h 的完整结论 {k, d, s}', cached.map(x => x.cc));
        const B2 = mk();   // 同机房另一个 isolate:只剩 Cache API
        B2.store.clear(); for (const [k, v] of A.store) B2.store.set(k, v);
        probes = 0;
        const n1 = await get(B2, speed);
        ok(n1.body === clean && probes === 0, 'v2.8 同机房另一个 isolate → Cache API 里的结论照用');

        // ② 不出计划 / 不该核的:?nofilter=1、?merge=0 → hls.js 来拉也不起后台
        const C = mk();
        probes = 0;
        const nf = await get(C, play, 'nofilter=1&'), m0 = await get(C, play, 'merge=0&');
        ok(C.bgs.length === 0 && probes === 0 && started(C) === 0 && m0.body === today && nf.body !== today, 'v2.8 ?nofilter=1 / ?merge=0 → hls.js 来拉也不核、不登记后台', { bgs: C.bgs.length, probes });
        const C2 = mk();
        const p3 = await get(C2, play, '', false);
        ok(p3.body === today && C2.bgs.length === 0 && probes === 0 && started(C2) === 0, 'v2.8 没有 ctx.waitUntil(放不了后台)→ 照旧不核');

        // ③ 同一份清单同时来两个 hls.js 请求 → 只起一遍;原生播放器这时来拉 → 挂到那一遍上等,不重复取片
        const D = mk();
        probes = 0;
        const [d1, d2] = await Promise.all([get(D, play), get(D, play)]);
        ok(d1.body === today && d2.body === today && started(D) === 1 && D.lg.some(l => l.includes('already verifying')), 'v2.8 两个 hls.js 请求同时来 → 后台只起一遍', D.lg.filter(l => l.includes('PTS')));
        const di = await get(D, ipad);
        ok(di.body === clean && di.ms < 3000 && D.lg.some(l => l.includes('joined run')), 'v2.8 hls.js 起的那一遍还在核时原生播放器来拉 → 等那一遍(不另起),拿干净的版本', { ms: di.ms, disc: discN(di.body) });
        await settleBg(D);
        ok(probes === N, 'v2.8 两个 hls.js + 一个原生播放器,整份只取了一遍片', { probes, N });
        delay = 0;

        // ④ 同时在核的清单太多(一个 isolate 里 hls.js 起的 ≥16 遍)→ 这次先不起(下一个来拉的再起)
        {
            const AD = [4.866667, 3.333333, 5.6];
            const pts = new Map();
            let t = 0;
            const content = (tag, n) => { const out = []; for (let k = 0; k < n; k++) { const u = `https://cdn.example/v/${tag}${k}.ts`; pts.set(u, 1.467 + t); out.push([4, u]); t += 4; } return out; };
            const ad = tag => AD.map((d, k) => { const u = `https://cdn.example/ad/${tag}${k}.ts`; pts.set(u, 1.467 + k * 4); return [d, u]; });
            let release;
            gate = { pts, hold: new Promise(r => { release = r; }) };
            const seamText = build([content('a', 60), ad('x'), content('b', 60)]);
            for (let i = 0; i < 17; i++) lists.set(`https://cdn.example/b${i}/index.m3u8`, seamText);
            const E = mk();
            for (let i = 0; i < 17; i++) await get(E, play, '', true, `https://cdn.example/b${i}/index.m3u8`);
            ok(started(E) === 16 && E.lg.some(l => l.includes('skipped (16 runs busy)')), 'v2.8 一个 isolate 里同时在核 16 份 → 第 17 份先不起', { started: started(E) });
            release();
            await settleBg(E);
            const again = await get(E, play, '', true, 'https://cdn.example/b16/index.m3u8');
            await settleBg(E);
            const after = await get(E, speed, '', true, 'https://cdn.example/b16/index.m3u8');
            ok(started(E) === 17 && discN(again.body) === 1 && discN(after.body) === 0, 'v2.8 前面的核完 → 第 17 份下一次来拉照常起、核完下一个拿干净的', { started: started(E), again: discN(again.body), after: discN(after.body) });
            gate = null;
        }

        // ⑤ 原生播放器那边不核的,hls.js 来拉也不核:直播(没有 ENDLIST)/ AES-128 加密 / fMP4 / 保险丝整份放行
        {
            const variants = {
                live: absText.replace('#EXT-X-ENDLIST', ''),
                aes: absText.replace('#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-KEY:METHOD=AES-128,URI="k.key"'),
                fmp4: absText.replace('#EXT-X-PLAYLIST-TYPE:VOD', '#EXT-X-PLAYLIST-TYPE:VOD\n#EXT-X-MAP:URI="init.mp4"'),
                fuse: build([Array.from({ length: 30 }, (_, k) => [4, `https://cdn.example/f/a${k}.ts`]), Array.from({ length: 14 }, (_, k) => [8, `https://cdn.example/f/x${k}.ts`]), Array.from({ length: 30 }, (_, k) => [4, `https://cdn.example/f/b${k}.ts`])]),
            };
            const F = mk();
            probes = 0;
            const res = {};
            for (const [name, t] of Object.entries(variants)) {
                const u = `https://cdn.example/x-${name}/index.m3u8`;
                lists.set(u, t);
                const p = await get(F, play, '', true, u), s = await get(F, speed, '', false, u);
                res[name] = p.body === s.body;
            }
            ok(Object.values(res).every(Boolean) && F.bgs.length === 0 && probes === 0 && started(F) === 0 && F.lg.some(l => l.includes('SKIP')),
                'v2.8 直播 / 加密 / fMP4 / 保险丝放行 → hls.js 来拉也不核、不登记后台', { res, bgs: F.bgs.length, probes });
        }
    }
}

// ============ 输出 ============
console.log(`worker: ${path.relative(ROOT, WORKER) || WORKER}`);
console.log('fixture'.padEnd(26), 'in'.padStart(9), 'segs in→out'.padStart(13), 'removed'.padStart(9), 'expect'.padStart(8), '  ms');
for (const t of table) {
    const mark = Math.abs(t.rm - t.want) <= 0.15 ? ' ' : '✗';
    console.log(t.f.padEnd(26), (t.inSec.toFixed(0) + 's').padStart(9), `${t.inN}→${t.outN}`.padStart(13),
        (t.rm.toFixed(1) + 's').padStart(9), (t.want.toFixed(1) + 's').padStart(8), mark, t.ms.toFixed(1));
}
if (COMPARE_ONLY) process.exit(0);
console.log(`\n${pass} passed, ${fail} failed`);
if (fail) {
    for (const f of failures) console.log('  ✗ ' + f);
    process.exit(1);
}
