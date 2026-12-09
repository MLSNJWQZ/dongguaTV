'use strict';
// 📦 首页瘦身(server.js 的首页整页缓存用):public/index.html 里带 data-dg-ext="名字" 的大段内联 <style> / <script>,
//    抽成带内容指纹的外部文件 /assets/<名字>.<指纹10位>.css|js,原位换成同步的 <link rel="stylesheet"> / <script src>,
//    执行顺序和内联时一样(都是普通同步脚本,分开几个文件不合并:一段出错不连累下一段)。
//    页面本身是 no-store,每次都要整份重下;抽出去以后这些文件浏览器 / SW 按一年 immutable 缓存,回访只下几十 KB 的页面。
//    · 只认明确打了标记的块,不猜;块里有站点地址(DEFAULT_SITE_URL,_spaBuild 按站点换)或 SEO 占位就不抽,留在页面里
//    · 抽出来的用 esbuild 只去空白:JS 不改名、不降级语法;CSS 也只去空白(老电视 WebView 靠的 @supports / max() 写法原样留着)
//    · 再预压 br(最高档)+ gzip。全走异步接口(esbuild.transform、zlib.brotliCompress):同步版压一次要把整个进程卡住约 2 秒;
//      压缩一个接一个做,不同时占满 libuv 线程池(DNS 解析、读文件也在那里排队)
//    · 没装 esbuild(package.json 里是可选依赖)就发不压缩的原文
//    · 结果全在内存里,不落盘(Docker 重建容器 public/cache 会丢)
const crypto = require('crypto');
const zlib = require('zlib');

let esbuild = null;
try { esbuild = require('esbuild'); } catch (e) { esbuild = null; }

// <script …data-dg-ext="main"…>…</script> / <style data-dg-ext="main">…</style>;到第一个收尾标签为止(浏览器也是这么认的)
const BLOCK_RE = /<(script|style)\b([^>]*?)\s+data-dg-ext="([a-z][a-z0-9-]{0,31})"([^>]*)>([\s\S]*?)<\/\1\s*>/gi;
const TYPES = { js: 'text/javascript; charset=utf-8', css: 'text/css; charset=utf-8' };
// 外部文件没拿到(弱网断了 / 服务器刚重启找不到旧指纹)→ 整页重开一次;同一个标签页 60 秒内最多一次,免得来回刷
const RETRY = "try{var k='dg_asset_retry',t=+sessionStorage.getItem(k)||0;if(Date.now()-t>60000){sessionStorage.setItem(k,Date.now());location.reload()}}catch(e){}";

function sha(buf) { return crypto.createHash('sha256').update(buf).digest('hex'); }

function brotli(buf) {
    const C = zlib.constants;
    return new Promise((resolve, reject) => zlib.brotliCompress(buf, {
        params: { [C.BROTLI_PARAM_QUALITY]: 11, [C.BROTLI_PARAM_MODE]: C.BROTLI_MODE_TEXT, [C.BROTLI_PARAM_SIZE_HINT]: buf.length }
    }, (err, out) => err ? reject(err) : resolve(out)));
}
function gzip(buf) {
    return new Promise((resolve, reject) => zlib.gzip(buf, { level: 9 }, (err, out) => err ? reject(err) : resolve(out)));
}

// 只去空白;esbuild 读不懂 / 出错就原样
async function minify(kind, code) {
    if (!esbuild) return code;
    try {
        const r = await esbuild.transform(code, kind === 'css'
            ? { loader: 'css', minifyWhitespace: true, legalComments: 'none', charset: 'utf8', logLevel: 'silent' }
            : { loader: 'js', minifyWhitespace: true, legalComments: 'none', charset: 'utf8', target: 'esnext', treeShaking: false, logLevel: 'silent' });
        return r && typeof r.code === 'string' && r.code.trim() ? r.code : code;
    } catch (e) {
        return code;
    }
}

// 找出要抽的块:style 不能带别的属性;script 不能已经有 src / type(x-template、ld+json 这些不动);空的、含 avoid 里任一串的不抽
function findBlocks(tpl, avoid) {
    const out = [], seen = new Set();
    BLOCK_RE.lastIndex = 0;
    let m;
    while ((m = BLOCK_RE.exec(tpl))) {
        const tag = m[1].toLowerCase(), attrs = (m[2] + ' ' + m[4]).replace(/\s+/g, ' ').trim(), name = m[3].toLowerCase(), code = m[5];
        const kind = tag === 'style' ? 'css' : 'js';
        if (tag === 'style' ? attrs !== '' : /\b(src|type)\s*=/i.test(attrs)) continue;
        if (!code.trim() || avoid.some((a) => code.includes(a)) || seen.has(name + '.' + kind)) continue;
        seen.add(name + '.' + kind);
        out.push({ start: m.index, end: m.index + m[0].length, tag, kind, name, attrs, code });
    }
    return out;
}

function tagFor(b, a) {
    const url = '/assets/' + a.file;
    return b.kind === 'css'
        ? '<link rel="stylesheet" href="' + url + '" onerror="' + RETRY + '">'
        : '<script' + (b.attrs ? ' ' + b.attrs : '') + ' src="' + url + '" onerror="' + RETRY + '"></script>';
}

// tpl = index.html 原文;opts.avoid = 出现就不抽的字符串。没有可抽的块 → null。
// 回 { tpl: 换好标签的页面, assets: [{ file, kind, type, hash, buf, br, gz, raw }] }(raw = 抽之前的字数)
async function extract(tpl, opts) {
    const avoid = ((opts && opts.avoid) || []).filter(Boolean);
    const blocks = findBlocks(String(tpl || ''), avoid);
    if (!blocks.length) return null;
    const assets = [];
    try {
        for (const b of blocks) {
            const buf = Buffer.from(await minify(b.kind, b.code), 'utf8');
            const hash = sha(buf).slice(0, 10);
            const br = await brotli(buf);
            const gz = await gzip(buf);
            assets.push({ file: b.name + '.' + hash + '.' + b.kind, kind: b.kind, type: TYPES[b.kind], hash, buf, br, gz, raw: b.code.length });
        }
    } finally {
        // esbuild 的子进程用完就关(省内存;下次改了 index.html 再用时自己会重开)
        if (esbuild && typeof esbuild.stop === 'function') { try { await esbuild.stop(); } catch (e) { } }
    }
    let out = '', at = 0;
    blocks.forEach((b, i) => { out += tpl.slice(at, b.start) + tagFor(b, assets[i]); at = b.end; });
    out += tpl.slice(at);
    return { tpl: out, assets };
}

module.exports = { extract, findBlocks, minify, hasMinifier: () => !!esbuild, RETRY };
