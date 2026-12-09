#!/usr/bin/env node
// Font Awesome 子集回归(离线、零网络、不要 python):
//   node scripts/fa-subset-test.mjs
//  ① 主站源码(public/index.html + public/libs/js/*.js)里出现的每个 fa-xxx 都在 fa-sub.css 里(图标码位和完整版一致),认不出的类名算失败
//  ② 每个图标的码位在对应的子集字体里真有字形(直接读 woff2 的 cmap):实心有的进实心、空心有的进空心、品牌进品牌;写成 far 的必须在空心里
//  ③ 字体 preload 的地址和 @font-face 的地址解析后一字不差(含 ?v=,不然字体下两遍);preload 带 as=font / type / crossorigin
//  ④ ?v= 是文件指纹:改了字体或 CSS 却没重跑生成器 → 失败;sw.js 预缓存和页面引用同一个 ?v=,不再预缓存 fontawesome.min.css
//  ⑤ 后台 / 电视版现在不用 FA;以后要用就得自己引完整的 fontawesome.min.css(完整文件留在仓库里)
// 失败多半是页面加了新图标:跑 node scripts/build-fa-subset.mjs 再提交。
import fs from 'node:fs';
import path from 'node:path';
import {
    ROOT, FULL_CSS, SUB_CSS, INDEX_HTML, SW_JS, FONTS, BASE_CLASSES,
    scanUsed, parseFullCss, classify, woff2Cmap, fingerprint, cssFingerprint, splitBlocks,
} from './build-fa-subset.mjs';

let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra).slice(0, 400))); } };

const full = parseFullCss(fs.readFileSync(FULL_CSS, 'utf8'));
const subText = fs.readFileSync(SUB_CSS, 'utf8');
const sub = parseFullCss(subText);
const HTML = fs.readFileSync(INDEX_HTML, 'utf8');
const SW = fs.readFileSync(SW_JS, 'utf8');

// ---------- ① 类名 ----------
const used = scanUsed();
const cls = classify(used.names, full);
ok(used.names.size > 100, '扫到的 fa- 类名太少(扫描坏了?)', used.names.size);
ok(cls.unknown.length === 0, 'Font Awesome 6.4 里没有这些类名(拼错了?)', cls.unknown);
const missIcon = cls.icons.filter(n => sub.icons.get(n) !== full.icons.get(n));
ok(missIcon.length === 0, 'fa-sub.css 少了这些图标(或码位不对),重跑 build-fa-subset', missIcon);
const missUtil = cls.utils.filter(n => !sub.utilities.has(n));
ok(missUtil.length === 0, 'fa-sub.css 少了这些工具类', missUtil);
for (const b of ['fa', 'fas', 'far', 'fab', 'fa-solid', 'fa-regular', 'fa-brands']) {
    ok(new RegExp('(^|[,}\\n])[^{}]*\\.' + b + '[,{]').test(subText), '基础类 .' + b + ' 不在 fa-sub.css 里');
}
ok(/\.fas\b[^{]*\{[^}]*font-weight:900/.test(subText) || /\.fa-solid,\.fas\{font-weight:900\}/.test(subText), '.fas 没有 font-weight:900');
ok(/\.fa-regular,\.far\{font-weight:400\}/.test(subText), '.far 没有 font-weight:400');
if (cls.utils.includes('fa-spin')) {
    ok(/@keyframes fa-spin\{/.test(subText), '用了 fa-spin 但 fa-sub.css 没有 @keyframes fa-spin');
    ok(/\.fa-spin\{[^}]*animation-name:fa-spin/.test(subText), '.fa-spin 没有 animation-name');
}
// 子集里不该混进没用到的图标(说明过滤失效,子集白裁了)
const extra = [...sub.icons.keys()].filter(n => !used.names.has(n));
ok(extra.length === 0, 'fa-sub.css 里有页面没用到的图标', extra.slice(0, 20));
ok(subText.length < 20000, 'fa-sub.css 太大了(过滤失效?)', subText.length);
ok(/Font Awesome Free 6\.4\.0[\s\S]*License/.test(subText.slice(0, 400)), 'fa-sub.css 头上要保留 Font Awesome 的许可声明');

// ---------- ② 字形 ----------
const fullCmap = {}, subCmap = {};
for (const [k, f] of Object.entries(FONTS)) {
    fullCmap[k] = woff2Cmap(fs.readFileSync(f.full));
    ok(fs.existsSync(f.sub), '子集字体不存在:' + f.file);
    subCmap[k] = fs.existsSync(f.sub) ? woff2Cmap(fs.readFileSync(f.sub)) : new Set();
    ok(fs.statSync(f.sub).size < fs.statSync(f.full).size / 4, f.file + ' 没怎么变小(裁剪失效?)', fs.statSync(f.sub).size);
}
const noGlyph = [];
for (const n of cls.icons) {
    const cp = full.icons.get(n);
    const inSolid = fullCmap.solid.has(cp), inReg = fullCmap.regular.has(cp);
    const brandOnly = !inSolid && !inReg && fullCmap.brands.has(cp);
    if (!inSolid && !inReg && !brandOnly) { noGlyph.push(n + '(完整字体里也没有)'); continue; }
    if (inSolid && !subCmap.solid.has(cp)) noGlyph.push(n + ' 实心');
    if (inReg && !subCmap.regular.has(cp)) noGlyph.push(n + ' 空心');
    if (brandOnly && !subCmap.brands.has(cp)) noGlyph.push(n + ' 品牌');
}
ok(noGlyph.length === 0, '子集字体里缺字形', noGlyph);
const regMiss = [...used.regular].filter(n => !subCmap.regular.has(full.icons.get(n)));
ok(used.regular.size > 0 && regMiss.length === 0, '写成 far 的图标空心子集里没有', { regular: [...used.regular], regMiss });
// 子集 CSS 里每个图标都得有字形(写了规则却没字形 = 显示空白)
const allSub = new Set([...subCmap.solid, ...subCmap.regular, ...subCmap.brands]);
const ruleNoGlyph = [...sub.icons].filter(([, cp]) => !allSub.has(cp)).map(([n]) => n);
ok(ruleNoGlyph.length === 0, 'fa-sub.css 里有图标在三个子集字体里都没字形', ruleNoGlyph);

// ---------- ③ preload 与 @font-face 地址 ----------
const PAGE = 'https://e.show/';
const cssHref = (HTML.match(/<link rel="stylesheet" href="(libs\/css\/fa-sub\.css\?v=[^"]+)">/) || [])[1];
ok(!!cssHref, 'index.html 没有引 libs/css/fa-sub.css?v=…');
ok(!/fontawesome\.min\.css/.test(HTML), 'index.html 还在引完整的 fontawesome.min.css');
const preloads = [...HTML.matchAll(/<link rel="preload"[^>]*>/g)].map(m => m[0]).filter(x => /fa-[\w-]+\.woff2/.test(x));
ok(preloads.length === 1, '应当只 preload 实心子集一个字体', preloads);
const pre = preloads[0] || '';
ok(/\bas="font"/.test(pre) && /\btype="font\/woff2"/.test(pre) && /\scrossorigin(?=[\s>=])/.test(pre), '字体 preload 要带 as="font" type="font/woff2" crossorigin', pre);
const preHref = (pre.match(/href="([^"]+)"/) || [])[1] || '';
const faces = splitBlocks(subText.replace(/\/\*[\s\S]*?\*\//g, '')).filter(b => b.prelude === '@font-face');
ok(faces.length === 3, '@font-face 应当是 3 条(实心 / 空心 / 品牌)', faces.length);
ok(faces.every(f => /font-display:block/.test(f.body)), '@font-face 要保持 font-display:block(换 swap 会先露出乱码)');
const cssUrl = new URL(cssHref || 'libs/css/fa-sub.css', PAGE);
const faceUrl = {};
for (const f of faces) {
    const u = (f.body.match(/url\(([^)]+)\)/) || [])[1];
    const file = Object.values(FONTS).find(x => u && u.includes(x.file));
    ok(!!file, '@font-face 指向了不认识的字体', u);
    if (file) faceUrl[file.file] = new URL(u, cssUrl).href;
    ok(/format\("woff2"\)/.test(f.body), '@font-face 要写 format("woff2")', f.body);
}
ok(!!preHref && new URL(preHref, PAGE).href === faceUrl[FONTS.solid.file], 'preload 的地址和 @font-face 的地址不一致(字体会下两遍)', { preload: preHref && new URL(preHref, PAGE).href, face: faceUrl[FONTS.solid.file] });

// ---------- ④ 指纹 + sw.js ----------
for (const [k, f] of Object.entries(FONTS)) {
    const want = fingerprint(fs.readFileSync(f.sub));
    ok((faceUrl[f.file] || '').endsWith(f.file + '?v=' + want), `@font-face 里 ${f.file} 的 ?v= 不是文件指纹(改了字体没重跑生成器?)`, { url: faceUrl[f.file], want });
}
const cssV = cssFingerprint(subText);
ok(cssHref === 'libs/css/fa-sub.css?v=' + cssV, 'index.html 里 fa-sub.css 的 ?v= 不是文件指纹(改了 CSS 没重跑生成器?)', { cssHref, want: cssV });
const swList = (SW.match(/const STATIC_URLS = \[([\s\S]*?)\];/) || [])[1] || '';
ok(swList.includes("'./" + cssHref + "'"), 'sw.js 预缓存的 fa-sub.css 和页面不是同一个 ?v=', cssHref);
ok(swList.includes("'./" + preHref + "'"), 'sw.js 预缓存的实心子集字体和页面 preload 不是同一个 ?v=', preHref);
ok(!/fontawesome\.min\.css/.test(swList.replace(/\/\/[^\n]*/g, '')), 'sw.js 还在预缓存 fontawesome.min.css');

// ---------- ⑤ 其他页面 / 完整文件 ----------
ok(fs.existsSync(FULL_CSS) && Object.values(FONTS).every(f => fs.existsSync(f.full) && fs.existsSync(f.ttf)), '完整的 fontawesome.min.css / webfonts 要留在仓库里');
const others = [path.join(ROOT, 'public/admin.html'), path.join(ROOT, 'public/clear-cache.html'),
    ...fs.readdirSync(path.join(ROOT, 'public/tv')).map(f => path.join(ROOT, 'public/tv', f))];
for (const f of others) {
    const s = fs.readFileSync(f, 'utf8');
    const usesFa = /class="[^"]*\bfa[srb]?\s+fa-/.test(s) || /['"]fa[srb]? fa-[a-z]/.test(s);
    if (usesFa) ok(/fontawesome\.min\.css/.test(s) || /fa-sub\.css/.test(s), path.relative(ROOT, f) + ' 用了 FA 图标却没引样式表');
}
ok(BASE_CLASSES.every(b => !full.icons.has(b)), '基础类名和图标名撞了(BASE_CLASSES 写错?)');

console.log(`fa-subset: ${pass} 通过, ${fail} 失败(图标 ${cls.icons.length} 个,实心子集 ${subCmap.solid.size} 字,空心 ${subCmap.regular.size},品牌 ${subCmap.brands.size})`);
process.exit(fail ? 1 : 0);
