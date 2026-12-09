#!/usr/bin/env node
// 资源站封面兜底回归(离线):国内宽带上资源站图床连不上 / 只回 404 → 经 CORS 代理 worker 再拉;代理也不行 → 按片名找 TMDB 海报。
//   ① 网页 DgImgVia(<dg-img-via-core>):error 捕获钩子换代理 / TMDB 反代换本站 /api/tmdb-image / 记图床 / 一开始就走代理 / 图床好了换回直连
//   ② tmdbPosterByName(<dg-poster-tm-core>):只认片名完全一样的、结果记 7 天、同时最多 3 个、没答上不记
//   ③ 模板:继续观看 / 收藏 / 追剧日历 / 杂志风书架 / 片单 / 台标 / 搜索卡片都套了 imgVia,封面彻底拉不到走 posterRescue
//   ④ 电视版 core.js:TV.imgVia / TV.imgRetry(ES5,和网页共用 donggua_img_via)
//   ⑤ sw.js:跨域图片 8 秒没回响应头 → 504(≥ v51)
//   node scripts/img-via-test.mjs
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('\r\n').join('\n');
const SW = fs.readFileSync(path.join(ROOT, 'public/sw.js'), 'utf8').split('\r\n').join('\n');
const TVCORE = fs.readFileSync(path.join(ROOT, 'public/tv/core.js'), 'utf8').split('\r\n').join('\n');
const TVDETAIL = fs.readFileSync(path.join(ROOT, 'public/tv/detail.js'), 'utf8').split('\r\n').join('\n');
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const between = (s, a, b) => { const i = s.indexOf(a), j = s.indexOf(b, i); if (i < 0 || j < 0) throw new Error('marker ' + a); return s.slice(i + a.length, j); };

const PX = 'https://cors.example.dev';
const ORIGIN = 'https://e.show';
function mkStorage(init) {
    const m = new Map(Object.entries(init || {}));
    return { getItem: k => (m.has(k) ? m.get(k) : null), setItem: (k, v) => m.set(k, String(v)), removeItem: k => m.delete(k), _m: m };
}
function mkImg(src) {
    return {
        tagName: 'IMG', _src: src,
        getAttribute(k) { return k === 'src' ? this._src : null; },
        set src(v) { this._src = v; }, get src() { return this._src; },
    };
}
function mkEvent(target) { return { target, stopped: false, stopImmediatePropagation() { this.stopped = true; } }; }

// ---------- ① DgImgVia ----------
function loadVia(store) {
    const listeners = {};
    const ctx = {
        localStorage: store, location: { origin: ORIGIN, host: 'e.show' }, URL, JSON, Object, Date, encodeURIComponent, decodeURIComponent,
        document: { addEventListener: (t, fn, cap) => { listeners[t] = { fn, cap }; } },
    };
    vm.createContext(ctx);
    vm.runInContext(between(HTML, '// <dg-img-via-core>', '// </dg-img-via-core>') + '\nthis.DgImgVia = DgImgVia;', ctx);
    return { via: ctx.DgImgVia, listeners, fire: (t, img) => { const e = mkEvent(img); listeners[t].fn(e); return e; } };
}
console.log('① DgImgVia');
{
    // 配置还没回来:用上次存的配置里的代理
    const store = mkStorage({ donggua_config_cache: JSON.stringify({ config: { cors_proxy_urls: [PX + '/', 'https://b.example.dev'] } }) });
    const { via: V, listeners, fire } = loadVia(store);
    ok(listeners.error && listeners.error.cap === true && listeners.load && listeners.load.cap === true, '在 document 捕获阶段挂 error / load');
    const FF = 'https://pic.feifeixiang.com/upload/vod/20260804-1/a.jpg';
    ok(V.via(FF) === FF, '没记过的图床:原地址');
    ok(V.via('/api/tmdb-image/w342/a.jpg') === '/api/tmdb-image/w342/a.jpg', '本站地址不动');
    ok(V.via(undefined) === undefined && V.via('') === '', '空值原样回(模板里 || 占位图照常)');

    // 直连拉不到 → 换代理,拦住元素自己的 @error
    const img = mkImg(FF);
    let e = fire('error', img);
    ok(e.stopped && img.src === PX + '/?url=' + encodeURIComponent(FF), '拉不到 → 经代理再拉(用缓存配置里第一个代理,去掉结尾 /)', img.src);
    ok(!store._m.has('donggua_img_via'), '代理还没拉到:先不记图床');
    fire('load', img);
    const rec = JSON.parse(store.getItem('donggua_img_via') || '{}');
    ok(typeof rec['pic.feifeixiang.com'] === 'number', '代理拉到了:记下图床', rec);
    ok(V.via(FF.replace('a.jpg', 'b.jpg')) === PX + '/?url=' + encodeURIComponent(FF.replace('a.jpg', 'b.jpg')), '记过的图床:模板一开始就给代理地址');
    // 代理也拉不到:交给元素自己的 @error
    e = fire('error', img);
    ok(!e.stopped, '代理也拉不到:不拦,元素自己的 @error 接手');

    // 一开始就走代理(记过的图床)也拉不到 → 直连再试一次;直连拉到了 → 图床好了,删记录
    const pre = mkImg(V.via(FF));
    e = fire('error', pre);
    ok(e.stopped && pre.src === FF, '一开始走代理也拉不到 → 直连再试', pre.src);
    fire('load', pre);
    ok(!JSON.parse(store.getItem('donggua_img_via'))['pic.feifeixiang.com'], '直连拉到了:图床删掉记录');
    ok(V.via(FF) === FF, '删掉以后又直连');

    // TMDB 反代拉不到 → 本站 /api/tmdb-image;尺寸白名单外的用 w185
    const t1 = mkImg('https://mvdb.example.video/t/p/w342/abcDEF123.jpg');
    e = fire('error', t1);
    ok(e.stopped && t1.src === '/api/tmdb-image/w342/abcDEF123.jpg', 'TMDB 反代拉不到 → 本站 /api/tmdb-image', t1.src);
    const t2 = mkImg('https://image.tmdb.org/t/p/w92/x9.png');
    fire('error', t2);
    ok(t2.src === '/api/tmdb-image/w185/x9.png', 'w92 这种白名单外的尺寸 → w185', t2.src);
    e = fire('error', t1);
    ok(!e.stopped, '本站 /api/tmdb-image 也拉不到:交给元素');
    fire('load', t1);
    ok(Object.keys(JSON.parse(store.getItem('donggua_img_via'))).length === 0, 'TMDB 那一步不记图床');

    // 不该碰的
    for (const [u, why] of [
        ['https://image.tmdb.org/a.jpg', 'TMDB 域名(不是 /t/p/ 格式)不经 CORS 代理'],
        [ORIGIN + '/libs/img/logo-128.jpg', '本站绝对地址'],
        ['data:image/svg+xml,abc', 'data: 占位图'],
        ['https://other.proxy/?url=https%3A%2F%2Fx.com%2Fa.jpg', '已经套过别的代理(?url=)'],
    ]) {
        const im = mkImg(u);
        const ev = fire('error', im);
        ok(!ev.stopped && im.src === u, why);
    }
    ok(fire('error', { tagName: 'SCRIPT', getAttribute: () => 'https://x.com/a.js' }).stopped === false, '只管 <img>');

    // Vue 复用了这个 <img> 换成别的图:重新按新地址走一遍
    const re = mkImg('https://a.example/1.jpg');
    fire('error', re);
    re.src = 'https://b.example/2.jpg';
    e = fire('error', re);
    ok(e.stopped && re.src === PX + '/?url=' + encodeURIComponent('https://b.example/2.jpg'), '元素换了图:新地址照样换代理');

    // 配置回来:换代理 / 没配代理
    V.setProxy('https://cors2.example.dev///');
    const im2 = mkImg('https://c.example/3.jpg');
    fire('error', im2);
    ok(im2.src.indexOf('https://cors2.example.dev/?url=') === 0, 'setProxy 换代理(去掉结尾 /)', im2.src);
    V.setProxy('');
    const im3 = mkImg('https://d.example/4.jpg');
    ok(!fire('error', im3).stopped && im3.src === 'https://d.example/4.jpg', '没配 CORS 代理:不换,交给元素');
    const im4 = mkImg('https://mvdb.example.video/t/p/w500/z.jpg');
    ok(fire('error', im4).stopped && im4.src === '/api/tmdb-image/w500/z.jpg', '没配 CORS 代理:TMDB 那一步照做');
}
{
    // 过期的记录不算;坏 JSON 不炸
    const old = Date.now() - 3 * 24 * 3600 * 1000;
    const { via: V } = loadVia(mkStorage({ donggua_config_cache: JSON.stringify({ config: { cors_proxy_url: PX } }), donggua_img_via: JSON.stringify({ 'old.example': old, 'new.example': Date.now() }) }));
    ok(V.via('https://old.example/a.jpg') === 'https://old.example/a.jpg', '超过 2 天的图床记录作废');
    ok(V.via('https://new.example/a.jpg').indexOf(PX + '/?url=') === 0, '2 天内的记录照用(单个 cors_proxy_url 也认)');
    const { via: V2 } = loadVia(mkStorage({ donggua_config_cache: '{bad', donggua_img_via: '{bad' }));
    ok(V2.via('https://x.example/a.jpg') === 'https://x.example/a.jpg', '存的东西坏了:当没有');
}

// ---------- ② tmdbPosterByName ----------
console.log('② tmdbPosterByName');
await (async () => {
    const calls = [];
    let inflight = 0, peak = 0;
    const answers = {
        '繁花': { results: [{ media_type: 'person', name: '繁花', profile_path: '/p.jpg' }, { media_type: 'tv', name: '繁花', poster_path: '/fh.jpg' }] },
        'CCTV-1 综合': { results: [{ media_type: 'tv', name: 'CCTV Documentary', poster_path: '/wrong.jpg' }] },
        '庆余年': { results: [{ media_type: 'tv', name: 'Joy of Life', original_name: '庆余年', poster_path: '/qyn.jpg' }] },
        '坏掉': null,
    };
    const ctx = {
        localStorage: mkStorage(), JSON, Object, Date, Map, Promise, Array, encodeURIComponent,
        fetchT: (url) => {
            const q = decodeURIComponent(/query=([^&]*)/.exec(url)[1]);
            calls.push(q);
            inflight++; peak = Math.max(peak, inflight);
            return new Promise(r => setTimeout(r, 5)).then(() => {
                inflight--;
                if (answers[q] === null) return Promise.reject(new Error('net'));
                return { ok: true, json: () => Promise.resolve(answers[q] || { results: [] }) };
            });
        },
    };
    vm.createContext(ctx);
    vm.runInContext(between(HTML, '// <dg-poster-tm-core>', '// </dg-poster-tm-core>') + '\nthis.f = tmdbPosterByName;', ctx);
    const f = ctx.f;
    ok(await f('繁花') === '/fh.jpg', '同名剧集:拿到海报(跳过人物)');
    ok(await f('繁花 第二季') === '/fh.jpg' && calls[calls.length - 1] === '繁花', '「第二季」去掉后按「繁花」查、按它对片名', calls);
    ok(await f('CCTV-1 综合') === '', '片名对不上(直播频道)→ 不乱配');
    ok(await f('庆余年') === '/qyn.jpg', '原名一样也认');
    ok(await f('坏掉') === '', '请求失败 → 回空');
    const n0 = calls.length;
    ok(await f('繁花') === '/fh.jpg' && await f('CCTV-1 综合') === '', '有 / 没有都记住了');
    await f('坏掉');
    ok(calls.length === n0 + 1, '只有请求失败的会再查', calls.slice(n0));
    const stored = JSON.parse(ctx.localStorage.getItem('donggua_poster_tm'));
    ok(stored['繁花'][0] === '/fh.jpg' && stored['CCTV-1 综合'][0] === '' && !stored['坏掉'], '本机存:有海报 / 查过没有;失败不存', Object.keys(stored));
    // 同时最多 3 个、同名合并
    const names = ['a1', 'a2', 'a3', 'a4', 'a5', 'a1'];
    peak = 0;
    const before = calls.length;
    await Promise.all(names.map(n => f(n)));
    ok(peak <= 3, '同时最多 3 个请求', peak);
    ok(calls.length - before === 5, '同名同时要只查一次', calls.slice(before));
})();

// ---------- ③ 模板 / 方法 ----------
console.log('③ 模板');
{
    ok(/<img :src="imgVia\(item\.poster\)" :alt="item\.name"[\s\S]{0,300}@error="posterRescue\(\$event, item\.name\)"/.test(HTML), '继续观看:imgVia + posterRescue');
    ok((HTML.match(/imgVia\(item\.data && item\.data\.poster\) \|\| getPosterUrl\(''\)/g) || []).length === 2, '收藏(首页 + 杂志风):imgVia');
    ok((HTML.match(/@error="posterRescue\(\$event, item\.data && item\.data\.name\)"/g) || []).length === 2, '收藏(首页 + 杂志风):posterRescue');
    ok(/<div class="mag-shelf-ph"><img :src="imgVia\(item\.poster\)"[^>]*@error="posterRescue\(\$event, item\.name\)"/.test(HTML), '杂志风继续观看书架');
    ok((HTML.match(/@error="posterRescue\(\$event, it\.title\)"/g) || []).length === 2 && !/calPicErr/.test(HTML), '追剧日历(横排 + 网格):posterRescue,calPicErr 已删');
    ok(/calPic\(it\) \{ return it\.pic \? DgImgVia\.via\(/.test(HTML), 'calPic 套 DgImgVia.via');
    ok(/pic\(it\) \{ return it\.pic \? DgImgVia\.via\(String\(it\.pic\)/.test(HTML), '短剧库卡片 pic() 套 via');
    ok((HTML.match(/:src="imgVia\(ch\.logo\)"/g) || []).length === 3 && !/:src="ch\.logo"/.test(HTML), '直播台标三处');
    ok(/imgVia\(it\.p\) \|\| getPosterUrl\(''\)/.test(HTML) && /:src="imgVia\(plSheet\.item\.p\)"/.test(HTML), '片单条目 / 加入片单');
    ok(/plCovers\(l\) \{ return DgPl\.covers\(l\)\.map\(u => DgImgVia\.via\(u\)\); \}/.test(HTML), '片单拼图封面');
    ok(/return this\.imageMap\[key\] \|\| DgImgVia\.via\(isHot \? item\.vod_pic : item\.pic\);/.test(HTML), '搜索卡片 finalPoster');
    ok(/DgImgVia\.setProxy\(_proxyList\[0\] \|\| ''\);/.test(HTML), '配置回来告诉 DgImgVia 当前代理');
    const pr = between(HTML, 'posterRescue(e, name) {', '\n                },');
    ok(/POSTER_PH/.test(pr) && /TMDB_API_KEY/.test(pr) && /img\.__dgTm === key/.test(pr) && /isConnected/.test(pr), 'posterRescue:先占位、没开 TMDB 不查、同一张图同名只查一次、图已经不在页面上不换');
    // 没有遗漏:模板里直接绑资源站图片字段的 <img> 都套了 imgVia
    const raw = HTML.match(/<img[^>]*:src="(item\.poster|ch\.logo|it\.p|plSheet\.item\.p|item\.data && item\.data\.poster|item\.vod_pic|g\.pic|group\.pic)[^"]*"/g) || [];
    ok(raw.length === 0, '模板里没有直接绑资源站图片字段的 <img>', raw);
}

// ---------- ④ 电视版 ----------
console.log('④ 电视版');
{
    const seg = TVCORE.slice(TVCORE.indexOf("    var IMGV_KEY = 'donggua_img_via'"), TVCORE.indexOf('    TV.lazy = function'));
    ok(seg.length > 200, '找到 core.js 里的 imgVia 段');
    const store = mkStorage();
    const TV = { api: { proxies: () => [PX] } };
    const ctx = { TV, localStorage: store, location: { host: 'e.show' }, JSON, Object, Date, encodeURIComponent };
    vm.createContext(ctx);
    vm.runInContext(seg + '\nthis.loadImg = loadImg;', ctx);
    const FF = 'https://pic.feifeixiang.com/upload/x.jpg';
    ok(TV.imgVia(FF) === FF, '没记过:原地址');
    const img = { cls: [], attrs: { 'data-src': FF }, getAttribute(k) { return this.attrs[k] || null; }, removeAttribute(k) { delete this.attrs[k]; }, classList: { add(c) { img.cls.push(c); } } };
    ctx.loadImg(img);
    ok(img.src === FF && !img.__dgv, 'loadImg:直连');
    img.onerror();
    ok(img.src === PX + '/?url=' + encodeURIComponent(FF) && img.cls.indexOf('noimg') < 0, '拉不到 → 经代理,先不标 noimg', img.src);
    img.onload();
    ok(img.cls.indexOf('ld') >= 0 && typeof JSON.parse(store.getItem('donggua_img_via'))['pic.feifeixiang.com'] === 'number', '代理拉到了:标 ld + 记图床(和网页同一个键)');
    img.onerror();
    ok(img.cls.indexOf('noimg') >= 0, '代理也拉不到 → noimg');
    const img2 = { cls: [], attrs: { 'data-src': FF.replace('x.jpg', 'y.jpg') }, getAttribute(k) { return this.attrs[k] || null; }, removeAttribute(k) { delete this.attrs[k]; }, classList: { add(c) { img2.cls.push(c); } } };
    ctx.loadImg(img2);
    ok(img2.src.indexOf(PX + '/?url=') === 0 && img2.__dgv === 1, '记过的图床:一开始就走代理');
    img2.onerror();
    ok(img2.cls.indexOf('noimg') >= 0, '一开始走代理也拉不到:不再套一次,直接 noimg');
    ok(TV.imgVia('/api/tmdb-image/w342/a.jpg') === '/api/tmdb-image/w342/a.jpg' && TV.imgVia('https://image.tmdb.org/t/p/w342/a.jpg') === 'https://image.tmdb.org/t/p/w342/a.jpg', '本站 / TMDB 不动');
    TV.api.proxies = () => [];
    store.setItem('donggua_img_via', JSON.stringify({ 'z.example': Date.now() }));
    ok(TV.imgVia('https://z.example/a.jpg') === 'https://z.example/a.jpg', '没配代理:不动');
    ok(/TV\.imgVia \? TV\.imgVia\(poster\) : poster/.test(TVDETAIL) && /TV\.imgRetry\(posterImg, poster\)/.test(TVDETAIL), '详情页大海报 / 背景也走 imgVia + imgRetry');
}

// ---------- ⑤ sw.js ----------
console.log('⑤ sw.js');
{
    const v = /const CACHE_VERSION = 'v(\d+)'/.exec(SW);
    ok(v && +v[1] >= 51, 'CACHE_VERSION ≥ v51', v && v[1]);
    const h = between(SW, 'async function handleLiveImage(request) {', '\n}\n');
    ok(/AbortController/.test(h) && /IMG_HEAD_MS/.test(h) && /finally \{\s*clearTimeout\(timer\);/.test(h) && /status: 504/.test(h), '跨域图片等响应头有上限,超时回 504,拿到头就清计时');
    ok(/const IMG_HEAD_MS = 8000;/.test(SW), '上限 8 秒');
    ok(/if \(url\.searchParams\.has\('url'\)\) return;/.test(SW), '经代理的图(?url=)SW 不碰');
}

console.log(`\n${pass} passed, ${fail} failed`);
process.exit(fail ? 1 : 0);
