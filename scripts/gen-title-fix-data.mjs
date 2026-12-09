// 生成 lib/title-fix/data.js:字 → 全部读音(不带声调)+ 繁 → 简 单字表。
//   要先装两个只在生成时用的包:npm i --no-save pinyin-pro opencc-js
//   node scripts/gen-title-fix-data.mjs
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const { pinyin } = require('pinyin-pro');
const OpenCC = require('opencc-js');
const hk = OpenCC.Converter({ from: 'hk', to: 'cn' });
const tw = OpenCC.Converter({ from: 'tw', to: 'cn' });

const by = new Map();   // 读音 → 字串
const t2s = [];
for (let cp = 0x3400; cp <= 0x9FFF; cp++) {
    if (cp > 0x4DBF && cp < 0x4E00) continue;
    const c = String.fromCodePoint(cp);
    const r = [...new Set(pinyin(c, { multiple: true, type: 'array', toneType: 'none' })
        .map((s) => s.replace(/ü/g, 'v').toLowerCase()).filter((s) => /^[a-z]+$/.test(s) && s !== c))];
    for (const s of r) by.set(s, (by.get(s) || '') + c);
    const a = hk(c), b = tw(c), s = a !== c ? a : b;
    if (s !== c && [...s].length === 1) t2s.push(c + s);
}
const PY = [...by].sort((a, b) => (a[0] < b[0] ? -1 : 1)).map(([k, v]) => k + ':' + v).join(';');
const head = "'use strict';\n// 自动生成,别手改:node scripts/gen-title-fix-data.mjs(要先 npm i --no-save pinyin-pro opencc-js)\n" +
    '// PY:读音 → 有这个读音的字(不带声调,ü 写成 v;多音字每个读音都列),数据来自 pinyin-pro(MIT)\n' +
    '// T2S:繁体字 + 对应的简体字,两个一组,数据来自 OpenCC(Apache-2.0)\n';
const out = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'lib', 'title-fix', 'data.js');
fs.writeFileSync(out, head + 'module.exports = {\n    PY: ' + JSON.stringify(PY) + ',\n    T2S: ' + JSON.stringify(t2s.join('')) + '\n};\n');
console.log(`读音 ${by.size} 个,繁简 ${t2s.length} 对 → ${out}`);
