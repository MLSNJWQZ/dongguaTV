#!/usr/bin/env node
// 🖼️ 横排卡片海报尺寸回归:node scripts/poster-size-test.mjs
//  ① tmdbRowPosterSize:卡宽按 CSS 同一个公式(clamp(150px, 12.5vw, 210px) × 封面缩放)× 像素比(最多 2),挑 w185 / w342 / w500 里刚好够的
//  ② rowPosterUrl:只换地址末尾的尺寸(同源 /api/tmdb-image、Vercel 的 image.tmdb.org 两种写法),对不上照旧原地址;没海报回占位图
//  ③ 模板:首页横排行(分类行、为你推荐、大家都在看)和它们同宽的「展开」网格用 rowPosterUrl;
//     浏览页网格、杂志风、信息弹窗、AI 找片、搜索卡片(imageMap)照旧用全站尺寸
//  ④ 两个后端的尺寸白名单都有 w185
//  ⑤ 真服务器(端口 3054):/api/tmdb-image/w185/<海报> 回 200 且是 JPEG,顺带打印 w185 / w342 / w500 每张多大;
//     连不上 TMDB 图床就跳过(不算失败)。有 TMDB_API_KEY 时海报取自本机 /api/tmdb-proxy 的热门榜,否则用几张固定海报
// 改海报尺寸(TMDB_POSTER_SIZE / tmdbRowPosterSize / rowPosterUrl)、--card-w 公式、/api/tmdb-image 白名单后必跑
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('\r\n').join('\n');
const SJ = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8').split('\r\n').join('\n');
const AJ = fs.readFileSync(path.join(ROOT, 'api/index.js'), 'utf8').split('\r\n').join('\n');
let pass = 0, fail = 0, skipped = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const one = (src, re) => { const m = re.exec(src); return m ? m[0] : ''; };
const sleep = ms => new Promise(r => setTimeout(r, ms));

// ---------- ① 尺寸函数 ----------
console.log('① tmdbRowPosterSize');
const SIZE_SRC = one(HTML, /const TMDB_POSTER_SIZE = [^\n]*;/);
const ROW_SRC = one(HTML, /const TMDB_ROW_VW = [\s\S]*?\n\s*function tmdbRowPosterSize\(scale\) \{[\s\S]*?\n\s*\}/);
ok(!!SIZE_SRC && !!ROW_SRC, '找到 TMDB_POSTER_SIZE 和 tmdbRowPosterSize');
const CSS_CARD = one(HTML, /--card-w: calc\(clamp\(150px, 12\.5vw, 210px\) \* var\(--ui-scale, 1\)\);/);
ok(!!CSS_CARD, 'CSS 的 --card-w 公式没变(变了要同步改 tmdbRowPosterSize)');
function env(w, dpr) {
    const ctx = { window: { innerWidth: w, devicePixelRatio: dpr } };
    vm.createContext(ctx);
    vm.runInContext(SIZE_SRC + '\n' + ROW_SRC + '\nthis.tmdbRowPosterSize = tmdbRowPosterSize; this.TMDB_POSTER_SIZE = TMDB_POSTER_SIZE;', ctx);
    return ctx;
}
const cases = [
    // [屏宽, 像素比, 封面缩放, 横排尺寸, 全站尺寸(不该变)]
    [1350, 1, 1, 'w185', 'w342'],      // Lighthouse 电脑:卡 168.75px
    [1440, 1, 1, 'w185', 'w342'],      // 卡 180px
    [1440, 1, 0.9, 'w185', 'w342'],
    [1440, 1, 1.15, 'w342', 'w342'],   // 207px > 185
    [1920, 1, 1, 'w342', 'w500'],      // 卡封顶 210px
    [1920, 1, 1.35, 'w342', 'w500'],   // 283.5px
    [2560, 1, 1.35, 'w342', 'w500'],
    [1280, 1.25, 1, 'w342', 'w342'],   // 160 × 1.25 = 200
    [412, 1.75, 1, 'w342', 'w342'],    // Moto G:150 × 1.75 = 262.5
    [390, 3, 1, 'w342', 'w500'],       // 3 倍屏手机按 2 算:300
    [390, 3, 1.35, 'w500', 'w500'],    // 405
    [1440, 2, 1, 'w500', 'w500'],      // 360
    [768, 2, 1, 'w342', 'w500'],       // 平板 150 × 2 = 300
    [0, 0, 1, 'w185', 'w342'],         // 取不到屏宽 / 像素比:按 150px、1 倍
];
for (const [w, dpr, sc, want, glob] of cases) {
    const c = env(w, dpr);
    ok(c.tmdbRowPosterSize(sc) === want, `屏宽 ${w} 像素比 ${dpr} 缩放 ${sc} → ${want}`, c.tmdbRowPosterSize(sc));
    ok(c.TMDB_POSTER_SIZE === glob, `全站尺寸照旧 ${glob}(${w}/${dpr})`, c.TMDB_POSTER_SIZE);
}
{
    const c = env(1350, 1);
    ok(c.tmdbRowPosterSize(undefined) === 'w185' && c.tmdbRowPosterSize(0) === 'w185' && c.tmdbRowPosterSize(NaN) === 'w185', '缩放值不对按 1 算');
}

// ---------- ② rowPosterUrl ----------
console.log('② rowPosterUrl');
const methodSrc = (name) => one(HTML, new RegExp('\\n(\\s*)' + name + '\\([^)]*\\) \\{[\\s\\S]*?\\n\\1\\},'));
const GET_SRC = methodSrc('getPosterUrl');
const ROWURL_SRC = methodSrc('rowPosterUrl');
ok(!!GET_SRC && !!ROWURL_SRC, '找到 getPosterUrl 和 rowPosterUrl');
function vmUrl(w, dpr, base, scale) {
    const c = env(w, dpr);
    vm.runInContext('this.M = {' + GET_SRC + '\n' + ROWURL_SRC + '\n};', c);
    const self = Object.assign(Object.create(c.M), { TMDB_IMG_URL: base, coverScale: scale });
    return { row: p => self.rowPosterUrl(p), get: p => self.getPosterUrl(p) };
}
{
    const u = vmUrl(1350, 1, '/api/tmdb-image/w342', 1);
    ok(u.row('/abc.jpg') === '/api/tmdb-image/w185/abc.jpg', '同源:w342 → w185', u.row('/abc.jpg'));
    ok(u.get('/abc.jpg') === '/api/tmdb-image/w342/abc.jpg', 'getPosterUrl 不受影响', u.get('/abc.jpg'));
    ok(u.row('') === u.get('') && /^data:image\/svg/.test(u.row('')), '没海报 → 同一个占位图');
    ok(u.row(null) === u.get(null), 'null → 占位图');
    const v = vmUrl(1350, 1, 'https://image.tmdb.org/t/p/w342', 1);
    ok(v.row('/abc.jpg') === 'https://image.tmdb.org/t/p/w185/abc.jpg', 'Vercel 官方图床:w342 → w185', v.row('/abc.jpg'));
    const odd = vmUrl(1350, 1, 'https://img.example/x', 1);
    ok(odd.row('/abc.jpg') === 'https://img.example/x/abc.jpg', '地址末尾不是尺寸 → 照旧原地址', odd.row('/abc.jpg'));
    const same = vmUrl(1440, 2, '/api/tmdb-image/w500', 1);
    ok(same.row('/abc.jpg') === '/api/tmdb-image/w500/abc.jpg', '尺寸一样 → 原地址', same.row('/abc.jpg'));
    const big = vmUrl(1350, 1, '/api/tmdb-image/w342', 1.35);
    ok(big.row('/abc.jpg') === '/api/tmdb-image/w342/abc.jpg', '封面调大(1.35)→ 卡 228px 用回 w342', big.row('/abc.jpg'));
    const tv = vmUrl(1920, 1, '/api/tmdb-image/w500', 1);
    ok(tv.row('/abc.jpg') === '/api/tmdb-image/w342/abc.jpg', '1920 一倍屏:全站 w500,横排卡 210px 用 w342', tv.row('/abc.jpg'));
}

// ---------- ③ 模板 ----------
console.log('③ 模板');
const imgAfter = (anchor, ahead = 8) => {
    const i = HTML.indexOf(anchor);
    if (i < 0) return null;
    const seg = HTML.slice(i, i + 3000).split('\n').slice(0, ahead).join('\n');
    const m = /<img[^>]*:src="([^"]+)"/.exec(seg);
    return m ? m[1] : null;
};
const rowImgs = [
    ['<div class="hot-row" ref="recommendRow" @scroll="onRecommendScroll">', '为你推荐 横排'],
    ['<div class="hot-card" v-for="item in recPaged()"', '为你推荐 展开网格'],
    ['<div class="hot-row" ref="popularRow"', '大家都在看'],
    ['<div class="hot-row" :ref="key" @scroll="onRowScroll(key)">', '首页分类行'],
    ['<div class="hot-card" v-for="item in getPagedItems(key)"', '首页分类行 展开网格'],
];
for (const [a, label] of rowImgs) ok(imgAfter(a) === 'rowPosterUrl(item.poster_path)', label + ' 用 rowPosterUrl', imgAfter(a));
ok((HTML.match(/rowPosterUrl\(/g) || []).length === 6, 'rowPosterUrl 只出现在这 5 处模板 + 1 处定义', (HTML.match(/rowPosterUrl\(/g) || []).length);
ok(imgAfter('<div class="browse-card" v-for="item in browse.items"') === 'getPosterUrl(item.poster_path)', '浏览页网格照旧 getPosterUrl', imgAfter('<div class="browse-card" v-for="item in browse.items"'));
ok(/<div class="mag-ph"><img :src="getPosterUrl\(it\.poster_path\)"/.test(HTML), '杂志风照旧 getPosterUrl');
ok(/<img :src="TMDB_IMG_URL \+ infoModalData\.poster_path"/.test(HTML), '信息弹窗照旧 TMDB_IMG_URL');
ok(/<span class="aif-poster"><img :src="getPosterUrl\(it\.poster\)"/.test(HTML), 'AI 找片照旧 getPosterUrl');
ok(/this\.imageMap\[key\] = `\$\{TMDB_IMG_URL\}\$\{found\.poster_path\}`/.test(HTML), '搜索卡片(imageMap)照旧 TMDB_IMG_URL');
ok(/p: item\.poster_path \? this\.getPosterUrl\(item\.poster_path\) : ''/.test(HTML), '加片单存的海报照旧全站尺寸(片单是网格)');
// 横排卡和展开网格的卡宽是同一个 --card-w(网格不拉伸),才能共用一个尺寸
ok(/\.grid-expanded \.hot-card \{[^}]*width: var\(--card-w, 150px\);[^}]*flex-shrink: 0;/.test(HTML), '展开网格的卡宽固定 = --card-w');
ok(/\n\s*\.hot-card \{\s*\n\s*min-width: var\(--card-w, 150px\);\s*\n\s*width: var\(--card-w, 150px\);/.test(HTML), '横排卡宽 = --card-w');

// ---------- ④ 白名单 ----------
console.log('④ 白名单');
for (const [name, src] of [['server.js', SJ], ['api/index.js', AJ]]) {
    const line = one(src, /const allowSizes = \[[^\]]*\];/);
    let arr = null; try { arr = JSON.parse(line.replace(/^const allowSizes = /, '').replace(/;$/, '').replace(/'/g, '"')); } catch (e) { }
    ok(Array.isArray(arr) && ['w185', 'w342', 'w500'].every(s => arr.includes(s)), name + ' 白名单有 w185 / w342 / w500', line);
    ok(Array.isArray(arr) && !arr.includes('w92') && !arr.includes('w154'), name + ' 没多放别的尺寸', line);
}

// ---------- ⑤ 真服务器 ----------
console.log('⑤ 真服务器 /api/tmdb-image/w185');
const PORT = 3054;
let net = false;
try { const r = await fetch('https://image.tmdb.org/t/p/w185/qJ2tW6WMUDux911r6m7haRef0WH.jpg', { signal: AbortSignal.timeout(10000) }); net = r.ok; await r.arrayBuffer(); } catch (e) { }
if (!net) {
    skipped++;
    console.log('  - 连不上 image.tmdb.org,跳过');
} else {
    let inUse = false;
    try { await fetch(`http://127.0.0.1:${PORT}/api/debug`, { signal: AbortSignal.timeout(1500) }); inUse = true; } catch (e) { }
    if (inUse) {
        skipped++;
        console.log(`  - 端口 ${PORT} 已被占用,跳过`);
    } else {
        const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'dg-poster-'));
        fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
        fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
        for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
        fs.mkdirSync(path.join(tmp, 'public'), { recursive: true });
        fs.copyFileSync(path.join(ROOT, 'public/index.html'), path.join(tmp, 'public/index.html'));
        fs.writeFileSync(path.join(tmp, 'db.json'), JSON.stringify({ sites: [] }));
        const NODE_PATH = [path.join(ROOT, 'node_modules'), process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter);
        const key = process.env.TMDB_API_KEY || '';
        const srv = spawn(process.execPath, ['server.js'], {
            cwd: tmp,
            env: Object.assign({}, process.env, {
                NODE_PATH, PORT: String(PORT), CACHE_TYPE: 'memory', ACCESS_PASSWORD: '', ADMIN_TOKEN: '',
                LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1', CORS_PROXY_URL: '', REMOTE_DB_URL: '', TMDB_API_KEY: key, TMDB_PROXY_URL: '',
                DANMU_API_URL: '', SITE_URL: '', FAV_CHECK_DISABLE: '1', CF_AI_ACCOUNT_ID: '', CF_AI_TOKEN: '',
            }),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        let log = '';
        srv.stdout.on('data', d => { log += d; });
        srv.stderr.on('data', d => { log += d; });
        const base = `http://127.0.0.1:${PORT}`;
        let up = false;
        for (let i = 0; i < 150 && !up; i++) {
            await sleep(100);
            try { const r = await fetch(base + '/api/debug'); up = r.ok; } catch (e) { }
        }
        try {
            ok(up, '服务器起来了', up ? undefined : log.slice(-800));
            if (up) {
                let paths = [];
                if (key) {
                    try {
                        const r = await fetch(base + '/api/tmdb-proxy?path=' + encodeURIComponent('/trending/all/week') + '&language=zh-CN', { signal: AbortSignal.timeout(15000) });
                        const j = await r.json();
                        paths = ((j && j.results) || []).map(x => x && x.poster_path).filter(p => /^\/[A-Za-z0-9]+\.jpg$/.test(p || '')).slice(0, 8);
                    } catch (e) { }
                }
                const from = paths.length ? '本机热门榜' : '固定海报';
                if (!paths.length) paths = ['/qJ2tW6WMUDux911r6m7haRef0WH.jpg', '/9cqNxx0GxF0bflZmeSMuL5tnGzr.jpg', '/oYuLEt3zVCKq57qu2F8dT7NIa6f.jpg', '/gEU2QniE6E77NI6lCU6MxlNBvIx.jpg'];
                const tot = { w185: 0, w342: 0, w500: 0 };
                let n = 0;
                for (const p of paths) {
                    const got = {};
                    for (const s of ['w185', 'w342', 'w500']) {
                        try {
                            const r = await fetch(base + '/api/tmdb-image/' + s + p, { signal: AbortSignal.timeout(20000) });
                            const b = Buffer.from(await r.arrayBuffer());
                            got[s] = { status: r.status, len: b.length, jpg: b[0] === 0xff && b[1] === 0xd8 };
                        } catch (e) { got[s] = { status: 0, len: 0, jpg: false }; }
                    }
                    ok(got.w185.status === 200 && got.w185.jpg && got.w185.len > 1000, '/api/tmdb-image/w185' + p + ' 回 200 + JPEG', got.w185);
                    ok(got.w185.len < got.w342.len && got.w342.len < got.w500.len, p + ' w185 < w342 < w500', got);
                    if (got.w185.status === 200 && got.w342.status === 200 && got.w500.status === 200) { n++; for (const s in tot) tot[s] += got[s].len; }
                }
                const bad = await fetch(base + '/api/tmdb-image/w92/qJ2tW6WMUDux911r6m7haRef0WH.jpg');
                ok(bad.status === 400, '白名单外的 w92 照旧 400', bad.status);
                if (n) {
                    const kb = x => (x / n / 1024).toFixed(1) + 'KB';
                    console.log(`  · ${from} ${n} 张,每张平均:w185 ${kb(tot.w185)} / w342 ${kb(tot.w342)} / w500 ${kb(tot.w500)}(w185 比 w342 少 ${Math.round((1 - tot.w185 / tot.w342) * 100)}%)`);
                }
            }
        } finally {
            const p = new Promise(r => srv.once('exit', r));
            srv.kill();
            await p;
            try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (e) { }
        }
    }
}

console.log(`\n${fail ? '✗' : '✓'} poster-size-test: ${pass} 通过, ${fail} 失败${skipped ? ', ' + skipped + ' 项跳过' : ''}`);
process.exit(fail ? 1 : 0);
