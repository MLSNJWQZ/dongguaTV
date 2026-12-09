#!/usr/bin/env node
// Font Awesome 子集生成器:主站(public/index.html)只用到一百多个图标,完整的 fa-solid-900.woff2 有 147KB、
// fontawesome.min.css 有 100KB,PageSpeed 里两样都在挡首屏。这里只裁出用到的字形和类名:
//   node scripts/build-fa-subset.mjs
// 做的事:
//   ① 扫主站源码(public/index.html + public/libs/js/*.js)里出现的 fa-xxx 类名
//   ② 对照完整的 fontawesome.min.css 找出每个图标的码位;认不出的类名直接报错(多半是拼错了)
//   ③ 用 python fontTools 从完整字体裁出 fa-solid-sub / fa-regular-sub / fa-brands-sub.woff2
//      (实心放所有非品牌图标;空心字体里有的也放一份,'far fa-xxx' 才不会空白;品牌只放品牌图标)
//   ④ 生成 public/libs/css/fa-sub.css:基础类 + 用到的图标 + 用到的动画(fa-spin)+ 三条 @font-face(font-display:block 不变)
//   ⑤ 把 index.html(样式表 + 字体 preload)和 sw.js 预缓存里的 ?v= 换成新文件的指纹
// 页面里加了新图标 → 重新跑一遍本脚本;scripts/fa-subset-test.mjs 会拦住忘了跑的情况。
// 完整的 fontawesome.min.css 和 webfonts/fa-*.woff2 留在仓库里不动(电视版 / 后台现在都不用,以后要用直接引完整版)。
// 需要:python 3 + fonttools + brotli(pip install --user fonttools brotli),只是生成时用,线上不需要。
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import zlib from 'node:zlib';
import { spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

export const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const P = (...a) => path.join(ROOT, ...a);
export const FULL_CSS = P('public/libs/css/fontawesome.min.css');
export const SUB_CSS = P('public/libs/css/fa-sub.css');
export const INDEX_HTML = P('public/index.html');
export const SW_JS = P('public/sw.js');
export const FONTS = {
    solid: { full: P('public/libs/webfonts/fa-solid-900.woff2'), ttf: P('public/libs/webfonts/fa-solid-900.ttf'), sub: P('public/libs/webfonts/fa-solid-sub.woff2'), file: 'fa-solid-sub.woff2', family: 'Font Awesome 6 Free', weight: 900 },
    regular: { full: P('public/libs/webfonts/fa-regular-400.woff2'), ttf: P('public/libs/webfonts/fa-regular-400.ttf'), sub: P('public/libs/webfonts/fa-regular-sub.woff2'), file: 'fa-regular-sub.woff2', family: 'Font Awesome 6 Free', weight: 400 },
    brands: { full: P('public/libs/webfonts/fa-brands-400.woff2'), ttf: P('public/libs/webfonts/fa-brands-400.ttf'), sub: P('public/libs/webfonts/fa-brands-sub.woff2'), file: 'fa-brands-sub.woff2', family: 'Font Awesome 6 Brands', weight: 400 },
};
// 写在元素上的「字体」类(不是图标):.fa-sharp 是付费版,不要
export const BASE_CLASSES = ['fa', 'fas', 'far', 'fab', 'fa-solid', 'fa-regular', 'fa-brands', 'fa-classic'];

// ---------- ① 扫主站用到的类名 ----------
export function mainSources() {
    const js = fs.readdirSync(P('public/libs/js')).filter(f => f.endsWith('.js')).map(f => P('public/libs/js', f));
    return [INDEX_HTML, ...js];
}
// 返回 { names: Set(全部 fa-xxx), regular: Set(写成 'far fa-xxx' / 'fa-regular fa-xxx' 的图标) }
export function scanUsed(files = mainSources()) {
    const names = new Set(), regular = new Set();
    for (const f of files) {
        const s = fs.readFileSync(f, 'utf8');
        // 文件名(libs/css/fa-sub.css、webfonts/fa-solid-sub.woff2)不算类名
        for (const m of s.matchAll(/(?<![\w/-])fa-[a-z0-9]+(?:-[a-z0-9]+)*(?![\w-]|\.(?:css|woff2?|ttf)\b)/g)) names.add(m[0]);
        for (const m of s.matchAll(/(?<![\w-])(?:far|fa-regular)\s+(fa-[a-z0-9]+(?:-[a-z0-9]+)*)(?![\w-])/g)) regular.add(m[1]);
    }
    return { names, regular };
}

// ---------- ② 读完整 CSS ----------
// 只拆最外层(@media / @keyframes 的花括号整块留着),字符串里的内容跳过
export function splitBlocks(s) {
    const out = [];
    let depth = 0, start = 0, open = -1;
    for (let i = 0; i < s.length; i++) {
        const c = s[i];
        if (c === '"' || c === "'") { i++; while (i < s.length && s[i] !== c) { if (s[i] === '\\') i++; i++; } continue; }
        if (c === '{') { if (depth === 0) open = i; depth++; }
        else if (c === '}') { depth--; if (depth === 0) { out.push({ prelude: s.slice(start, open).trim(), body: s.slice(open + 1, i) }); start = i + 1; } }
    }
    return out;
}
const selList = (prelude) => prelude.split(',').map(x => x.trim()).filter(Boolean);
const classesOf = (sel) => [...sel.matchAll(/\.([\w-]+)/g)].map(m => m[1]);

// 返回 { icons: Map(类名 → 码位), utilities: Set(其他规则里出现的类名), license: 头注释, blocks }
export function parseFullCss(text) {
    text = text.replace(/^\uFEFF/, '');
    const license = (text.match(/\/\*![\s\S]*?\*\//) || [''])[0];
    const blocks = splitBlocks(text.replace(/\/\*[\s\S]*?\*\//g, ''));
    const icons = new Map(), utilities = new Set();
    const walk = (list) => {
        for (const b of list) {
            if (b.prelude.startsWith('@media')) { walk(splitBlocks(b.body)); continue; }
            if (b.prelude.startsWith('@')) continue;
            const sels = selList(b.prelude);
            const cm = b.body.match(/^\s*content:\s*"\\([0-9a-fA-F]+)"\s*;?\s*$/);
            if (cm && sels.every(x => /^\.fa-[\w-]+::?before$/.test(x))) {
                for (const x of sels) icons.set(x.slice(1).replace(/::?before$/, ''), parseInt(cm[1], 16));
            } else {
                for (const x of sels) for (const c of classesOf(x)) utilities.add(c);
            }
        }
    };
    walk(blocks);
    return { icons, utilities, license, blocks };
}

// ---------- 读 woff2 里的 cmap(纯 node,测试也用) ----------
const WOFF2_TAGS = ['cmap', 'head', 'hhea', 'hmtx', 'maxp', 'name', 'OS/2', 'post', 'cvt ', 'fpgm', 'glyf', 'loca', 'prep', 'CFF ', 'VORG', 'EBDT', 'EBLC', 'gasp', 'hdmx', 'kern', 'LTSH', 'PCLT', 'VDMX', 'vhea', 'vmtx', 'BASE', 'GDEF', 'GPOS', 'GSUB', 'EBSC', 'JSTF', 'MATH', 'CBDT', 'CBLC', 'COLR', 'CPAL', 'SVG ', 'sbix', 'acnt', 'avar', 'bdat', 'bloc', 'bsln', 'cvar', 'fdsc', 'feat', 'fmtx', 'fvar', 'gvar', 'hsty', 'just', 'lcar', 'mort', 'morx', 'opbd', 'prop', 'trak', 'Zapf', 'Silf', 'Glat', 'Gloc', 'Feat', 'Sill'];
// 返回 Set(映射到非 0 字形的码位)
export function woff2Cmap(buf) {
    if (buf.toString('latin1', 0, 4) !== 'wOF2') throw new Error('不是 woff2');
    const numTables = buf.readUInt16BE(12);
    const compLen = buf.readUInt32BE(20);
    let p = 48;
    const base128 = () => { let v = 0; for (let k = 0; k < 5; k++) { const b = buf[p++]; v = v * 128 + (b & 0x7f); if (!(b & 0x80)) return v; } throw new Error('UIntBase128 太长'); };
    const dir = [];
    for (let t = 0; t < numTables; t++) {
        const flags = buf[p++];
        let tag = WOFF2_TAGS[flags & 0x3f];
        if ((flags & 0x3f) === 0x3f) { tag = buf.toString('latin1', p, p + 4); p += 4; }
        const ver = flags >> 6;
        const orig = base128();
        const transformed = (tag === 'glyf' || tag === 'loca') ? ver !== 3 : ver !== 0;
        dir.push({ tag, len: transformed ? base128() : orig });
    }
    const data = zlib.brotliDecompressSync(buf.subarray(p, p + compLen));
    let off = 0, cmap = null;
    for (const d of dir) { if (d.tag === 'cmap') cmap = data.subarray(off, off + d.len); off += d.len; }
    if (!cmap) throw new Error('woff2 里没有 cmap');
    const n = cmap.readUInt16BE(2);
    const recs = [];
    for (let i = 0; i < n; i++) recs.push({ pid: cmap.readUInt16BE(4 + i * 8), eid: cmap.readUInt16BE(6 + i * 8), off: cmap.readUInt32BE(8 + i * 8) });
    const out = new Set();
    for (const r of recs) {
        if (!(r.pid === 3 && (r.eid === 1 || r.eid === 10)) && r.pid !== 0) continue;
        const t = cmap.subarray(r.off);
        const fmt = t.readUInt16BE(0);
        if (fmt === 4) {
            const seg = t.readUInt16BE(6) / 2;
            const endA = 14, startA = endA + seg * 2 + 2, deltaA = startA + seg * 2, rangeA = deltaA + seg * 2;
            for (let i = 0; i < seg; i++) {
                const end = t.readUInt16BE(endA + i * 2), start = t.readUInt16BE(startA + i * 2);
                const delta = t.readInt16BE(deltaA + i * 2), ro = t.readUInt16BE(rangeA + i * 2);
                for (let c = start; c <= end && c !== 0xffff; c++) {
                    let g;
                    if (ro === 0) g = (c + delta) & 0xffff;
                    else { g = t.readUInt16BE(rangeA + i * 2 + ro + (c - start) * 2); if (g) g = (g + delta) & 0xffff; }
                    if (g) out.add(c);
                }
            }
        } else if (fmt === 12) {
            const groups = t.readUInt32BE(12);
            for (let i = 0; i < groups; i++) {
                const s = t.readUInt32BE(16 + i * 12), e = t.readUInt32BE(20 + i * 12), g0 = t.readUInt32BE(24 + i * 12);
                for (let c = s; c <= e; c++) if (g0 + (c - s)) out.add(c);
            }
        }
    }
    return out;
}

export const fingerprint = (buf) => crypto.createHash('sha256').update(buf).digest('hex').slice(0, 8);
// CSS 按 LF 算指纹:工作区是 CRLF 还是 LF(core.autocrlf)都得到同一个 ?v=
export const cssFingerprint = (text) => fingerprint(Buffer.from(text.replace(/\r\n/g, '\n'), 'utf8'));

// 把扫到的类名分成 基础类 / 工具类 / 图标;认不出的列出来
export function classify(names, full) {
    const base = [], utils = [], icons = [], unknown = [];
    for (const n of [...names].sort()) {
        if (BASE_CLASSES.includes(n)) base.push(n);
        else if (full.icons.has(n)) icons.push(n);
        else if (full.utilities.has(n)) utils.push(n);
        else unknown.push(n);
    }
    return { base, utils, icons, unknown };
}

// ---------- ④ 生成子集 CSS ----------
function buildCss(full, allowed, versions) {
    const keepSel = (prelude) => selList(prelude).filter(sel => {
        if (sel === ':root' || sel === ':host') return true;
        if (/:not\(/.test(sel)) return false;
        const cs = classesOf(sel);
        return cs.length > 0 && cs.every(c => allowed.has(c));
    });
    const anims = new Set();
    const filter = (list) => {
        const out = [];
        for (const b of list) {
            if (b.prelude.startsWith('@media')) {
                const inner = filter(splitBlocks(b.body));
                if (inner.length) out.push({ media: b.prelude, inner });
                continue;
            }
            if (b.prelude.startsWith('@')) { out.push({ at: b }); continue; }
            const sels = keepSel(b.prelude);
            if (!sels.length) continue;
            for (const m of b.body.matchAll(/animation-name:\s*([\w-]+)/g)) anims.add(m[1]);
            out.push({ rule: sels.join(',') + '{' + b.body + '}' });
        }
        return out;
    };
    const kept = filter(full.blocks);
    const emit = (list) => list.map(x => {
        if (x.rule) return x.rule;
        if (x.media) return x.media + '{' + emit(x.inner).join('') + '}';
        const m = x.at.prelude.match(/^@(?:-webkit-)?keyframes\s+([\w-]+)$/);
        if (m && anims.has(m[1])) return x.at.prelude + '{' + x.at.body + '}';
        return '';   // @font-face(下面重写)、没用到的动画
    }).filter(Boolean);
    const faces = Object.entries(FONTS).map(([k, f]) =>
        `@font-face{font-family:"${f.family}";font-style:normal;font-weight:${f.weight};font-display:block;src:url(../webfonts/${f.file}?v=${versions[k]}) format("woff2")}`);
    return [
        full.license,
        '/* 主站用的子集:由 scripts/build-fa-subset.mjs 生成,别手改;页面加了新图标就重跑那个脚本。完整版见 fontawesome.min.css */',
        ...faces,
        ...emit(kept),
    ].join('\n') + '\n';
}

// ---------- ③ 调 fontTools 裁字体 ----------
function findPython() {
    const cands = process.env.PYTHON ? [process.env.PYTHON] : ['python3', 'python', 'py'];
    for (const c of cands) {
        const r = spawnSync(c, ['-c', 'import fontTools.subset, brotli'], { encoding: 'utf8' });
        if (r.status === 0) return c;
    }
    throw new Error('找不到装了 fonttools + brotli 的 python(pip install --user fonttools brotli,或用 PYTHON=路径 指定)');
}
function subsetFont(py, src, dst, cps) {
    const r = spawnSync(py, ['-m', 'fontTools.subset', src,
        '--unicodes=' + cps.map(c => c.toString(16)).join(','),
        '--flavor=woff2', '--output-file=' + dst], { encoding: 'utf8' });
    if (r.status !== 0) throw new Error('fontTools.subset 失败:' + (r.stderr || r.stdout));
}

// 把文本里 `<前缀>?v=xxx` 换成新指纹;一处都没找到就报错(防止页面 / sw.js 悄悄没跟上)
function bumpQuery(file, prefix, v) {
    const raw = fs.readFileSync(file, 'utf8');
    const re = new RegExp(prefix.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&') + '\\?v=[0-9a-z.-]+', 'g');
    let n = 0;
    const next = raw.replace(re, () => { n++; return prefix + '?v=' + v; });
    if (!n) throw new Error(path.relative(ROOT, file) + ' 里找不到 ' + prefix + '?v=…');
    if (next !== raw) fs.writeFileSync(file, next);
    return n;
}

function main() {
    const full = parseFullCss(fs.readFileSync(FULL_CSS, 'utf8'));
    const used = scanUsed();
    const cls = classify(used.names, full);
    if (cls.unknown.length) throw new Error('这些类名在 Font Awesome 6.4 里没有(拼错了?):' + cls.unknown.join(' '));

    const cmaps = Object.fromEntries(Object.entries(FONTS).map(([k, f]) => [k, woff2Cmap(fs.readFileSync(f.full))]));
    const pick = { solid: new Set(), regular: new Set(), brands: new Set() };
    for (const n of cls.icons) {
        const cp = full.icons.get(n);
        let any = false;
        for (const k of Object.keys(pick)) {
            if (!cmaps[k].has(cp)) continue;
            if (k === 'brands' && (cmaps.solid.has(cp) || cmaps.regular.has(cp))) continue;   // 品牌字体里也有 '+'(U+2B)之类,不是品牌图标就不放
            pick[k].add(cp); any = true;
        }
        if (!any) throw new Error(`图标 ${n}(U+${cp.toString(16)})三个字体里都没有字形`);
    }
    for (const n of used.regular) {
        if (!cmaps.regular.has(full.icons.get(n))) throw new Error(`far ${n}:免费版没有空心样式,会显示空白,改用 fas`);
    }

    const py = findPython();
    const versions = {};
    for (const [k, f] of Object.entries(FONTS)) {
        const cps = [...pick[k]].sort((a, b) => a - b);
        if (!cps.length) throw new Error(k + ' 子集是空的(页面不再用这一套字体的话,删掉 FONTS 里这一项)');
        subsetFont(py, f.ttf, f.sub, cps);   // 从 .ttf 裁:fontTools 读不了官方 woff2 的 glyf(报 not enough glyf data);两者码位和字宽核对过完全一样
        versions[k] = fingerprint(fs.readFileSync(f.sub));
    }
    const allowed = new Set([...BASE_CLASSES, ...cls.utils, ...cls.icons]);
    const css = buildCss(full, allowed, versions);
    fs.writeFileSync(SUB_CSS, css);
    const cssV = cssFingerprint(css);

    bumpQuery(INDEX_HTML, 'libs/css/fa-sub.css', cssV);
    bumpQuery(INDEX_HTML, 'libs/webfonts/fa-solid-sub.woff2', versions.solid);
    bumpQuery(SW_JS, 'libs/css/fa-sub.css', cssV);
    bumpQuery(SW_JS, 'libs/webfonts/fa-solid-sub.woff2', versions.solid);

    const br = (b) => zlib.brotliCompressSync(b, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 11 } }).length;
    console.log(`图标 ${cls.icons.length} 个(实心 ${pick.solid.size} / 空心 ${pick.regular.size} / 品牌 ${pick.brands.size}),工具类 ${cls.utils.join(' ') || '无'}`);
    for (const [k, f] of Object.entries(FONTS)) {
        console.log(`  ${f.file}  ${fs.statSync(f.full).size} → ${fs.statSync(f.sub).size} B   ?v=${versions[k]}`);
    }
    const fullCss = fs.readFileSync(FULL_CSS);
    console.log(`  fa-sub.css  ${fullCss.length} → ${Buffer.byteLength(css)} B(br ${br(fullCss)} → ${br(Buffer.from(css))})   ?v=${cssV}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
    try { main(); } catch (e) { console.error('✗ ' + e.message); process.exit(1); }
}
