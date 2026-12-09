#!/usr/bin/env node
// 首页瘦身回归(lib/spa-assets + server.js 的 /assets/ + sw.js 的外壳配套缓存):
//  ① 离线抽取:index.html 正好 5 段带 data-dg-ext 标记(主样式 + 评论区 / 登录 / 短剧 / 主脚本),都不含站点地址;
//     抽完页面里 x-template / <template>、页头分流脚本、主题脚本、看门狗、注册 SW 的脚本照旧内联,两个 SEO 占位还在;
//     脚本顺序和原来一样(Vue 从 <head> 挪到评论区脚本前面);去空白后的 JS 能解析、CSS 的 @supports / max() / env() 一个不少;
//     块里有站点地址就不抽;esbuild 读不懂就发原文
//  ② 端到端(临时目录起真正的 server.js,端口 3051):首页从整段内联换成外部文件、页面大小;每个外部文件 200 + 一年 immutable + br / gzip / 原文一致 + 304;
//     乱填的 / 旧的指纹 404 + no-store;刚启动还在抽时来要文件 → 等抽完再给;改了 index.html:下一次就是新的(先内联),上一版的文件还给一份,再早的 404
//  ③ sw.js(假的 Cache API 里跑):/assets/ 缓存优先;新外壳引用的文件先存好再换外壳、再删旧文件;有文件下不来就留着旧外壳 + 旧文件;install 一起存
// 改 lib/spa-assets、server.js 首页缓存 / /assets/ 路由、sw.js 外壳缓存、index.html 的 data-dg-ext 标记后必跑:node scripts/spa-assets-test.mjs
import fs from 'fs';
import os from 'os';
import path from 'path';
import vm from 'vm';
import zlib from 'zlib';
import http from 'http';
import { spawn } from 'child_process';
import { createRequire } from 'module';
import { fileURLToPath } from 'url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const require = createRequire(import.meta.url);
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 400))); } };
const sleep = ms => new Promise(r => setTimeout(r, ms));
const LF = s => String(s).split('\r\n').join('\n');
const KB = n => (n / 1024).toFixed(1) + 'KB';
const br11 = b => zlib.brotliCompressSync(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11, [zlib.constants.BROTLI_PARAM_MODE]: zlib.constants.BROTLI_MODE_TEXT } });
const SITE = 'https://ednovas.video';
const AVOID = [SITE];   // 和 server.js 的 _spaExtract 一样(主线没有 SEO 占位)

// 找装好依赖的 node_modules(仓库自己的,或者 worktree 往上几层的)
let NM = '';
for (let d = ROOT; ; d = path.dirname(d)) {
    if (fs.existsSync(path.join(d, 'node_modules', 'express'))) { NM = path.join(d, 'node_modules'); break; }
    if (path.dirname(d) === d) break;
}
const SA = require(path.join(ROOT, 'lib/spa-assets.js'));
const RAW = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');

// 页面里的脚本 / 样式按出现顺序列出来:外部的记地址,内联的记开头一小段
function scriptSeq(html) {
    const out = [];
    for (const m of html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>|<link rel="stylesheet" href="(\/assets\/[^"]+)"/g)) {
        if (m[3]) { out.push('link ' + m[3].replace(/\.[0-9a-f]{10}\./, '.*.')); continue; }
        const src = /\bsrc="([^"]+)"/.exec(m[1]);
        out.push(src ? 'src ' + src[1].replace(/\.[0-9a-f]{10}\./, '.*.') : 'inline ' + LF(m[2]).trim().slice(0, 40));
    }
    return out;
}

console.log('① 离线抽取');
let OFF = null;
{
    const blocks = SA.findBlocks(RAW, AVOID);
    ok(blocks.map(b => b.name + '.' + b.kind).join(',') === 'main.css,comments.js,auth.js,shorts.js,main.js', '正好 5 段打了标记:主样式 + 评论区 / 登录 / 短剧 / 主脚本', blocks.map(b => b.name + '.' + b.kind));
    const marks = (RAW.match(/<(?:style|script)[^>]* data-dg-ext="/g) || []).length;
    ok(marks === 5, 'index.html 里带 data-dg-ext 的标签只有这 5 个', marks);
    ok(blocks.every(b => !b.code.includes(SITE)), '抽的块里没有站点地址(服务器按站点换的东西都留在页面里)');
    ok(blocks.find(b => b.name === 'main' && b.kind === 'js').code.includes('createApp({') && blocks.find(b => b.kind === 'css').code.includes('--radius-k'), '抽的是主脚本(createApp)和主题主样式');

    const t0 = Date.now();
    OFF = await SA.extract(RAW, { avoid: AVOID });
    const ms = Date.now() - t0;
    const P = OFF.tpl;
    ok(OFF.assets.length === 5 && OFF.assets.every(a => /^[a-z]+\.[0-9a-f]{10}\.(js|css)$/.test(a.file)), '5 个外部文件,文件名 = 名字.指纹10位.js|css', OFF.assets.map(a => a.file));
    for (const s of ['<script type="text/x-template" id="tpl-dg-comments">', '<template id="dg-shorts-tpl">', '<template id="dg-shorts-lib-tpl">', '<div id="app" v-cloak>'])
        ok(P.includes(s), '抽完页面里还在:' + s);
    const inl = [...P.matchAll(/<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/g)].map(m => m[1]);
    ok(inl.some(s => s.includes('force_tv_mode') && s.includes('new Function')), '页头电视版分流脚本(ES5)照旧内联');
    ok(inl.some(s => s.includes('window.dgTheme')) && inl.some(s => s.includes('启动卡住了')) && inl.some(s => s.includes("serviceWorker.register('./sw.js')")), '主题、看门狗、注册 SW 的脚本照旧内联');
    ok(!inl.some(s => s.includes('createApp({') || s.includes('AUTH_STORAGE_KEY') || s.includes('window.DgComments =')), '大段脚本都不在页面里了');
    ok(/<style>\s*\.ucm \{/.test(P), '评论区的小 <style> 不抽(没打标记)');

    const a = scriptSeq(RAW).filter(x => !x.includes('vue.global')), b = scriptSeq(P).filter(x => !x.includes('vue.global') && !x.startsWith('link '));
    const map = [['inline window.DgComments = {', 'comments'], ['inline // Storage Keys', 'auth'], ['inline // ========== 📱 短剧竖屏刷', 'shorts'], ['inline const { createApp, reactive } = Vue;', 'main']];
    const want = a.map(x => { const h = map.find(([p]) => x.startsWith(p)); return h ? 'src /assets/' + h[1] + '.*.js' : x; });
    ok(JSON.stringify(b) === JSON.stringify(want), '脚本顺序和原来一样(大段内联的原位换成同步的外部脚本)', b.map((x, i) => x === want[i] ? '' : i + ':' + x + ' / ' + want[i]).filter(Boolean));
    const seq = scriptSeq(P);
    const iv = seq.indexOf('src libs/js/vue.global.prod.min.js');
    ok(iv > 0 && seq[iv + 1] === 'src /assets/comments.*.js' && seq.slice(0, iv).every(x => !x.startsWith('src /assets/')), 'Vue 在评论区脚本紧前面(body 里),之前没有要用 Vue 的脚本', seq.slice(Math.max(0, iv - 2), iv + 3));
    ok(P.indexOf('libs/js/vue.global.prod.min.js') > P.indexOf('<body>') && !/<script[^>]*vue\.global[^>]*\b(defer|async)\b/.test(P), 'Vue 不在 <head> 里、也没加 defer / async(主脚本要比 head 里那些 defer 库先跑)');
    ok(P.indexOf('href="/assets/main.') < P.indexOf('</head>') && P.indexOf('href="/assets/main.') > P.indexOf('libs/css/fontawesome.min.css'), '主样式的 <link> 还在 <head> 里原来的位置');
    ok(/<script data-cfasync="false" src="\/assets\/main\.[0-9a-f]{10}\.js" onerror="[^"]*location\.reload\(\)[^"]*"><\/script>/.test(P), '外部脚本:保留 data-cfasync="false"(Rocket Loader 不碰),同步(没有 defer / async),onerror 重开一次');
    ok(/sessionStorage\.getItem\(k\)\|\|0;if\(Date\.now\(\)-t>60000\)/.test(SA.RETRY) && !SA.RETRY.includes('"'), 'onerror 重开:同一个标签页 60 秒内最多一次;写在属性里没有双引号');

    for (const x of OFF.assets) {
        const code = x.buf.toString('utf8');
        if (x.kind === 'js') { let err = null; try { new vm.Script(code); } catch (e) { err = e.message; } ok(!err, x.file + ' 去空白后能解析', err); }
        ok(zlib.brotliDecompressSync(x.br).equals(x.buf) && zlib.gunzipSync(x.gz).equals(x.buf), x.file + ' 预压的 br / gzip 解出来一样');
    }
    const css = OFF.assets.find(x => x.kind === 'css').buf.toString('utf8');
    const orig = blocks.find(x => x.kind === 'css').code.replace(/\/\*[\s\S]*?\*\//g, '');
    for (const k of ['@supports', '@media', 'max(', 'env(', 'var(--', '!important', '@keyframes', ':has('])
        ok(css.split(k).length === orig.split(k).length, 'CSS 只去空白:' + k + ' 一个不少', [orig.split(k).length - 1, css.split(k).length - 1]);
    if (SA.hasMinifier()) ok(OFF.assets.find(x => x.file.startsWith('main.') && x.kind === 'js').buf.length < blocks.find(x => x.name === 'main' && x.kind === 'js').code.length * 0.7, '装了 esbuild:主脚本去空白后小了三成以上');
    else console.log('  (没装 esbuild:外部文件是原文,不压缩)');
    console.log(`  抽取用时 ${ms}ms;页面 ${KB(Buffer.byteLength(RAW))} → ${KB(Buffer.byteLength(P))}`);

    // 块里有站点地址 → 不抽;没有标记 → null;esbuild 读不懂 → 原文
    const t = '<head><style data-dg-ext="a">a{color:red}</style></head><body><script data-dg-ext="b">var x = "' + SITE + '/x";</script><script data-dg-ext="c" src="y.js"></script><script type="text/x-template" data-dg-ext="d"><p></p></script></body>';
    const r = await SA.extract(t, { avoid: AVOID });
    ok(r && r.assets.length === 1 && r.assets[0].file.startsWith('a.') && r.tpl.includes(SITE + '/x";</script>') && r.tpl.includes('src="y.js"') && r.tpl.includes('type="text/x-template" data-dg-ext="d"'),
        '有站点地址的块、已经有 src / type 的 script 都不抽', r && r.tpl);
    ok(await SA.extract('<p>no marks</p>', { avoid: AVOID }) === null, '没有标记 → null(照旧整段内联)');
    ok(await SA.minify('js', 'let x = ;') === 'let x = ;', 'esbuild 读不懂 → 原文');
}

console.log('② 端到端(server.js,端口 3051)');
const PORT = +process.env.SPA_TEST_PORT || 3051;
function get(p, headers, method) {
    return new Promise((resolve, reject) => {
        const r = http.request({ host: '127.0.0.1', port: PORT, path: p, method: method || 'GET', headers: headers || {} }, res => {
            const chunks = [];
            res.on('data', c => chunks.push(c));
            res.on('end', () => { const buf = Buffer.concat(chunks); resolve({ status: res.statusCode, headers: res.headers, buf, text: buf.toString('utf8') }); });
        });
        r.on('error', reject);
        r.end();
    });
}
const decode = r => r.headers['content-encoding'] === 'br' ? zlib.brotliDecompressSync(r.buf) : r.headers['content-encoding'] === 'gzip' ? zlib.gunzipSync(r.buf) : r.buf;
let srv = null, log = '';
if (!NM) ok(false, '找到 node_modules(端到端要用)');
else {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'spa-assets-'));
    try {
        fs.copyFileSync(path.join(ROOT, 'server.js'), path.join(tmp, 'server.js'));
        fs.cpSync(path.join(ROOT, 'lib'), path.join(tmp, 'lib'), { recursive: true });
        for (const f of ['db.template.json', 'package.json']) if (fs.existsSync(path.join(ROOT, f))) fs.copyFileSync(path.join(ROOT, f), path.join(tmp, f));
        fs.mkdirSync(path.join(tmp, 'public', 'tv'), { recursive: true });
        for (const f of ['index.html', 'robots.txt', 'tv/index.html']) fs.copyFileSync(path.join(ROOT, 'public', f), path.join(tmp, 'public', f));
        const IDX = path.join(tmp, 'public', 'index.html');

        srv = spawn(process.execPath, ['server.js'], {
            cwd: tmp,
            env: Object.assign({}, process.env, {
                NODE_PATH: [NM, process.env.NODE_PATH || ''].filter(Boolean).join(path.delimiter), PORT: String(PORT), CACHE_TYPE: 'memory',
                SITE_URL: '', ACCESS_PASSWORD: '', ADMIN_TOKEN: '', TMDB_API_KEY: '', REMOTE_DB_URL: '', CORS_PROXY_URL: '', DANMU_API_URL: '',
                LIVE_TV_DISABLED: '1', KAZUMI_DISABLE: '1', TITLE_INDEX_DISABLE: '1', CALENDAR_DISABLE: '1',
                GOOGLE_SITE_VERIFICATION: '', BING_SITE_VERIFICATION: '', BAIDU_SITE_VERIFICATION: '',
            }),
            stdio: ['ignore', 'pipe', 'pipe'],
        });
        srv.stdout.on('data', d => { log += d; });
        srv.stderr.on('data', d => { log += d; });
        let up = false;
        for (let i = 0; i < 150 && !up; i++) { await sleep(100); try { up = (await get('/robots.txt')).status === 200; } catch (e) { } }
        if (!up) throw new Error('server did not start:\n' + log.slice(-2000));

        // 刚启动还在抽:来要(和离线算出来同一个指纹的)文件 → 等抽完再给,不回 404
        const mainJs = OFF.assets.find(x => x.file.startsWith('main.') && x.kind === 'js');
        const early = await get('/assets/' + mainJs.file, { 'Accept-Encoding': 'br' });
        ok(early.status === 200 && decode(early).equals(mainJs.buf), '刚启动(还在抽)就来要文件:等这一轮抽完再给(200,内容和离线抽的一样)', [early.status, log.slice(-300)]);

        const H = { 'User-Agent': 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36' };
        let page = null;
        for (let i = 0; i < 100; i++) {
            const r = await get('/', Object.assign({ 'Accept-Encoding': 'identity' }, H));
            if (r.text.includes(' src="/assets/main.')) { page = r; break; }
            await sleep(100);
        }
        ok(!!page, '首页换成外部文件的版本', log.slice(-600));
        if (page) {
            ok(/\[SPA\] 首页外部文件 5 个/.test(log), '启动日志写了抽了几个、多大', log.slice(-400));
            ok(/no-store/.test(page.headers['cache-control'] || '') && page.text.includes('<div id="app" v-cloak>') && page.text.includes('<script type="text/x-template" id="tpl-dg-comments">'), '页面仍 no-store,模板都在');
            ok(OFF.assets.every(x => page.text.includes('/assets/' + x.file)), '页面引用的文件名和离线算的一样(内容指纹稳定)');
            let brPage = null;
            for (let i = 0; i < 50 && !brPage; i++) {
                const r = await get('/', Object.assign({ 'Accept-Encoding': 'br' }, H));
                if (r.headers['content-encoding'] === 'br') brPage = r; else await sleep(100);
            }
            ok(!!brPage && zlib.brotliDecompressSync(brPage.buf).equals(page.buf), '页面照旧按 br 压(主线由 compression 现压,页面只剩 ~250KB)');
            const play = await get('/?play=' + encodeURIComponent('庆余年'), Object.assign({ 'Accept-Encoding': 'br' }, H));
            const playTxt = decode(play).toString('utf8');
            ok(play.status === 200 && playTxt.includes(' src="/assets/main.') && playTxt.length < 400000, '?play= 深链也是瘦身后的页面', [play.status, playTxt.length]);

            let first = brPage ? brPage.buf.length : 0;
            const rows = [];
            for (const x of OFF.assets) {
                const u = '/assets/' + x.file;
                const rb = await get(u, { 'Accept-Encoding': 'gzip, deflate, br' }), rg = await get(u, { 'Accept-Encoding': 'gzip' }), ri = await get(u, { 'Accept-Encoding': 'identity' });
                ok(rb.status === 200 && rb.headers['cache-control'] === 'public, max-age=31536000, immutable' && rb.headers['content-encoding'] === 'br' && /accept-encoding/i.test(rb.headers.vary || ''),
                    x.file + ':200、一年 immutable、br、Vary: Accept-Encoding', [rb.status, rb.headers['cache-control'], rb.headers['content-encoding'], rb.headers.vary]);
                ok(rb.headers['content-type'] === (x.kind === 'js' ? 'text/javascript; charset=utf-8' : 'text/css; charset=utf-8') && rb.headers['x-content-type-options'] === 'nosniff', x.file + ':类型带 utf-8、nosniff', rb.headers['content-type']);
                ok(decode(rb).equals(x.buf) && rg.headers['content-encoding'] === 'gzip' && decode(rg).equals(x.buf) && !ri.headers['content-encoding'] && ri.buf.equals(x.buf), x.file + ':br / gzip / 原文内容一样');
                const nm = await get(u, { 'Accept-Encoding': 'br', 'If-None-Match': rb.headers.etag });
                const hd = await get(u, { 'Accept-Encoding': 'br' }, 'HEAD');
                ok(nm.status === 304 && nm.buf.length === 0 && hd.status === 200 && hd.buf.length === 0, x.file + ':If-None-Match 对上 304;HEAD 只回头', [nm.status, hd.status]);
                first += rb.buf.length;
                rows.push(`${x.file} ${KB(x.buf.length)} br ${KB(rb.buf.length)}`);
            }
            for (const u of ['/assets/main.0123456789.js', '/assets/nope.css', '/assets/', '/assets/a/b.js', '/assets/main.' + mainJs.hash + '.css'])
                { const r = await get(u, { 'Accept-Encoding': 'br' }); ok(r.status === 404 && r.headers['cache-control'] === 'no-store', '找不到的 ' + u + ' → 404 + no-store(Cloudflare 不存 404)', [r.status, r.headers['cache-control']]); }

            const rawBr = br11(Buffer.from(RAW)).length;
            console.log(`  页面:原文 ${KB(Buffer.byteLength(RAW))} / br-11 ${KB(rawBr)}  →  ${KB(page.buf.length)} / br-11 ${KB(brPage ? brPage.buf.length : 0)}`);
            for (const r of rows) console.log('  ' + r);
            console.log(`  首访(页面 + 5 个文件,br)${KB(first)};回访只下页面 ${KB(brPage ? brPage.buf.length : 0)}(原来每次 ${KB(rawBr)})`);

            // 改了 index.html:下一次请求就是新内容(先整段内联);抽好以后换成新指纹,上一版的文件还给,再早的 404
            const cssOld = OFF.assets.find(x => x.kind === 'css');
            const bump = async (mark) => {
                const s = fs.readFileSync(IDX, 'utf8');
                await sleep(20);
                fs.writeFileSync(IDX, s.replace('<style data-dg-ext="main">', '<style data-dg-ext="main">.' + mark + '{order:1}'));
                const now = await get('/', Object.assign({ 'Accept-Encoding': 'identity' }, H));
                let href = null;
                for (let i = 0; i < 100 && !href; i++) {
                    const r = await get('/', Object.assign({ 'Accept-Encoding': 'identity' }, H));
                    const m = /<link rel="stylesheet" href="\/assets\/(main\.[0-9a-f]{10}\.css)"/.exec(r.text);
                    if (m && m[1] !== cur) href = m[1]; else await sleep(100);
                }
                return { now, href };
            };
            let cur = cssOld.file;
            const g1 = await bump('dg-t1');
            ok(g1.now.text.includes('<style data-dg-ext="main">.dg-t1{order:1}') && !g1.now.text.includes('href="/assets/main.'), '改了 index.html:下一次请求就是新内容(还没抽好 → 整段内联)');
            ok(!!g1.href && (await get('/assets/' + g1.href)).status === 200 && (await get('/assets/' + cssOld.file)).status === 200, '抽好换成新指纹;上一版的文件还给(改版那一刻拿到旧页面的浏览器)', [g1.href]);
            ok(OFF.assets.filter(x => x.kind === 'js').every(x => page.text.includes(x.file)) && (await get('/', Object.assign({ 'Accept-Encoding': 'identity' }, H))).text.includes('/assets/' + mainJs.file), '没改的脚本指纹不变(浏览器缓存照用)');
            cur = g1.href;
            const g2 = await bump('dg-t2');
            const r0 = await get('/assets/' + cssOld.file), r1 = await get('/assets/' + g1.href), r2 = await get('/assets/' + g2.href);
            ok(r0.status === 404 && r0.headers['cache-control'] === 'no-store' && r1.status === 200 && r2.status === 200, '再改一次:上上版 404 + no-store,上一版和这一版 200', [r0.status, r1.status, r2.status]);
        }
    } catch (e) {
        ok(false, '端到端出错:' + e.message, log.slice(-1500));
    } finally {
        if (srv) { const p = new Promise(r => srv.once('exit', r)); srv.kill(); await p; }
        fs.rmSync(tmp, { recursive: true, force: true });
    }
}

console.log('③ sw.js');
{
    const SW = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8');
    const ORIGIN = 'https://site.example';
    const abs = k => new URL(typeof k === 'string' ? k : k.url, ORIGIN + '/sw.js').href;
    const pth = k => new URL(abs(k)).pathname;
    let net = {}, fetched = [], events = [];
    const fakeFetch = async (k) => {
        const p = pth(k); fetched.push(p);
        const v = net[p];
        if (v === 'fail') throw new TypeError('Failed to fetch');
        if (typeof v === 'number') return new Response('x', { status: v });
        return new Response(v === undefined ? 'lib' : v, { status: 200 });
    };
    class FakeCache {
        constructor() { this.m = new Map(); }
        async match(k) { const r = this.m.get(abs(k)); return r ? r.clone() : undefined; }
        async put(k, r) { const body = await r.arrayBuffer(); this.m.set(abs(k), new Response(body, { status: r.status })); events.push('put ' + pth(k)); }
        async delete(k) { events.push('del ' + pth(k)); return this.m.delete(abs(k)); }
        async keys() { return [...this.m.keys()].map(url => ({ url })); }
        async addAll(list) {
            const rs = await Promise.all(list.map(u => fakeFetch(u)));
            if (rs.some(r => r.status !== 200)) throw new TypeError('addAll: bad status');
            for (let i = 0; i < list.length; i++) await this.put(list[i], rs[i]);
        }
    }
    const store = new Map();
    const caches = { open: async (n) => { if (!store.has(n)) store.set(n, new FakeCache()); return store.get(n); }, keys: async () => [...store.keys()], delete: async (n) => store.delete(n) };
    const handlers = {};
    const self = { location: new URL(ORIGIN + '/sw.js'), addEventListener: (t, f) => { handlers[t] = f; }, registration: {}, clients: { claim: async () => { } }, skipWaiting: () => { } };
    vm.runInContext(SW, vm.createContext({ self, URL, caches, fetch: fakeFetch, Response, console, setTimeout, Promise, Map, Set }));
    const cacheName = /const STATIC_CACHE = 'donggua-static-' \+ CACHE_VERSION;/.test(SW) && 'donggua-static-' + /const CACHE_VERSION = '([^']+)'/.exec(SW)[1];
    const C = await caches.open(cacheName);
    const shell = (...files) => '<html><head><link rel="stylesheet" href="/assets/' + files[0] + '"></head><body><script data-cfasync="false" src="/assets/' + files[1] + '" onerror="x"></script></body></html>';
    // 跑一次 fetch 事件,等 respondWith 和所有 waitUntil 都完
    async function fire(u, mode) {
        let resp = null; const waits = [];
        handlers.fetch({ request: { url: ORIGIN + u, method: 'GET', destination: mode === 'navigate' ? 'document' : 'script', mode: mode || 'cors', headers: { has: () => false } },
            respondWith: (p) => { resp = Promise.resolve(p); }, waitUntil: (p) => { waits.push(p); } });
        const r = resp ? await resp : null;
        for (let i = 0; i < waits.length; i++) await waits[i];
        return r;
    }

    // install:预缓存 + 两份外壳引用的文件,两份外壳都不引用的旧文件删掉
    net = { '/': shell('main.zzzzzzzzzz.css', 'main.aaaaaaaaaa.js'), '/index.html': shell('main.aaaaaaaaaa.css', 'main.bbbbbbbbbb.js'), '/assets/main.zzzzzzzzzz.css': 'C1', '/assets/main.aaaaaaaaaa.js': 'J1', '/assets/main.aaaaaaaaaa.css': 'C0', '/assets/main.bbbbbbbbbb.js': 'J0' };
    await C.put('/assets/old.0000000000.js', new Response('old'));
    events = [];
    let waits = [];
    handlers.install({ waitUntil: (p) => waits.push(p) });
    await Promise.all(waits);
    const has = async (k) => !!(await C.match(k));
    ok(await has('/') && await has('/assets/main.zzzzzzzzzz.css') && await has('/assets/main.aaaaaaaaaa.js') && await has('/assets/main.aaaaaaaaaa.css') && await has('/assets/main.bbbbbbbbbb.js') && !(await has('/assets/old.0000000000.js')),
        'install:外壳 + 两份外壳引用的文件都存了,不再引用的旧文件删了', events);

    // /assets/ 缓存优先:有就不走网络
    fetched = [];
    const a1 = await fire('/assets/main.aaaaaaaaaa.js');
    ok(a1 && (await a1.text()) === 'J1' && !fetched.length, '/assets/ 有缓存:直接回缓存,不走网络', fetched);
    net['/assets/side.cccccccccc.js'] = 'S1';
    const a2 = await fire('/assets/side.cccccccccc.js');
    ok(a2 && (await a2.text()) === 'S1' && fetched.includes('/assets/side.cccccccccc.js') && await has('/assets/side.cccccccccc.js'), '/assets/ 没缓存:走网络并存下');
    net['/assets/gone.dddddddddd.js'] = 'fail';
    const a3 = await fire('/assets/gone.dddddddddd.js');
    ok(a3 && a3.status === 503, '/assets/ 没缓存又断网:回 503(页面 onerror 重开一次)', a3 && a3.status);

    // 新外壳:先存好引用的新文件,再换外壳,最后删两份外壳都不引用的
    net['/'] = shell('main.eeeeeeeeee.css', 'main.aaaaaaaaaa.js');
    net['/assets/main.eeeeeeeeee.css'] = 'C2';
    events = [];
    const nav = await fire('/', 'navigate');
    ok(nav && (await nav.text()).includes('main.eeeeeeeeee.css'), '页面网络优先:拿到新外壳');
    const iC = events.indexOf('put /assets/main.eeeeeeeeee.css'), iS = events.indexOf('put /');
    ok(iC >= 0 && iS > iC && (await C.match('/').then(r => r.text())).includes('main.eeeeeeeeee.css'), '新外壳引用的文件先存好,再换外壳', events);
    ok(!(await has('/assets/main.zzzzzzzzzz.css')) && !(await has('/assets/side.cccccccccc.js')) && await has('/assets/main.aaaaaaaaaa.js') && await has('/assets/main.aaaaaaaaaa.css') && await has('/assets/main.bbbbbbbbbb.js'),
        '换完外壳:两份外壳都不引用的删掉(./index.html 引用的留着)', events);
    ok(events.filter(e => e.startsWith('del ')).every(e => events.indexOf(e) > iS), '删旧文件在换外壳之后', events);

    // 新外壳引用的文件下不来:不换外壳,旧外壳和它的文件都留着
    net['/'] = shell('main.ffffffffff.css', 'main.9999999999.js');
    net['/assets/main.ffffffffff.css'] = 'C3';
    net['/assets/main.9999999999.js'] = 404;
    events = [];
    const nav2 = await fire('/', 'navigate');
    ok(nav2 && (await nav2.text()).includes('main.9999999999.js'), '页面照样拿到网络上的新外壳(这一次能不能跑看网络)');
    ok((await C.match('/').then(r => r.text())).includes('main.eeeeeeeeee.css') && await has('/assets/main.eeeeeeeeee.css') && !events.includes('put /') && !events.some(e => e.startsWith('del ')),
        '有文件下不来:缓存里的外壳不换,旧文件一个不删(断网时旧外壳 + 旧文件还是配套的)', events);

    // 别的页面(/admin 这类)照旧直接存,不碰 /assets/
    net['/admin.html'] = '<html>admin</html>';
    events = [];
    await fire('/admin.html', 'navigate');
    ok(events.length === 1 && events[0] === 'put /admin.html', '别的页面照旧直接存', events);
}

console.log(fail ? `\nFAILED: ${pass} passed, ${fail} failed` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
