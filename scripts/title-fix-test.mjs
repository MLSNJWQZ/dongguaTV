// 搜索纠错(lib/title-fix):打错字也搜得到。不联网:node scripts/title-fix-test.mjs
//   ① 线上真实搜不到的词(2026-12 日志)→ 该纠成哪部;② 不该纠的(片名库里本来就有 / 只是像);③ 后台线程 + 片库读表;④ 网页 / 电视版接上了
import { createRequire } from 'module';
import fs from 'fs';
import os from 'os';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const core = require('../lib/title-fix/core');
let pass = 0, fail = 0;
const ok = (c, m, x) => { if (c) pass++; else { fail++; console.log('  ✗', m, x === undefined ? '' : JSON.stringify(x)); } };

// 小片名库:要找的那部 + 容易认错的(n = 几个站有)
const TITLES = [
    ['海贼王', 30], ['海贼王：狂热行动', 8], ['海盗战记', 5], ['冬城猎凶', 6], ['东城夜话', 2], ['天才眼镜狗', 9], ['完美的骗子', 4],
    ['综艺玩很大', 5], ['斗罗大陆2：绝世唐门', 12], ['斗罗大陆', 20], ['汪汪队立大功大电影3：勇闯恐龙岛', 3], ['汪汪队立大功', 15],
    ['在西虹市当外卖员', 2], ['西虹市首富', 14], ['琅琊榜之风起长林', 11], ['神探狄仁杰4', 7], ['神探狄仁杰', 9],
    ['辛普森一家 第三十七季', 3], ['喜人奇妙夜3', 6], ['喜人奇妙夜', 10], ['再婚皇后', 5], ['我们这一家', 4], ['妖神记 第一季', 6],
    ['青蛙王子历险记', 3], ['圆满之日', 2], ['逼我退赛开始', 2], ['皇家律师 第三季', 3], ['最高利益', 4], ['大明第一纨绔', 3],
    ['一次花开的时间', 2], ['女犯罪史【影视解说】', 9], ['星辰变 第四季', 8],
    ['花轿喜事', 10], ['花椒之味', 11], ['我的师姐是大佬', 3], ['外婆的新世界', 2], ['杀人鲸2', 3], ['湖南卫视跨年晚会', 4],
];
const F = core.createFixer(TITLES.map(([name, n]) => ({ name, n })));
const to = (kw, variants) => { const r = F.suggest(kw, variants); return r ? r.to : null; };

console.log('① 打错字 → 纠成哪部');
const CASES = [
    ['海贼玩', '海贼王', '同音字(3 个字只认片名开头)'],
    ['东城猎凶', '冬城猎凶', '同音字'],
    ['天才眼睛', '天才眼镜', '返回片名里对上的那一段,资源站搜它也能出「天才眼镜狗」'],
    ['完美骗子', '完美的骗子', '少打一个字'],
    ['綜藝玩很大', '综艺玩很大', '繁体'],
    ['斗罗大陆II绝世唐门', '斗罗大陆2：绝世唐门', 'ASCII 罗马数字'],
    ['斗罗大陆Ⅱ绝世唐门', '斗罗大陆2：绝世唐门', 'Unicode 罗马数字'],
    ['汪汪队 恐龙岛', '汪汪队立大功大电影3：勇闯恐龙岛', '用户打了空格的地方片名可以跳过一段'],
    ['xihongshi', '西虹市', '纯拼音'],
    ['fenqichanlin', '风起长林', '拼音省 g / h'],
    ['dong城猎凶', '冬城猎凶', '拼音和汉字混着打'],
    ['神探狄仁杰第四', '神探狄仁杰4', '「第四」在词尾也是季数'],
    ['辛普森37', '辛普森一家 第三十七季', '数字写法 + 停在「第37」上要带上「季」'],
    ['喜人奇妙夜第三季', null, '变体「喜人奇妙夜」片库里有 → 不纠(服务器本来就会搜它)', ['喜人奇妙夜']],
    ['再婚皇后韩剧', '再婚皇后', '后面带的杂词'],
    ['我们这一家国语', '我们这一家', '后面带的杂词'],
    ['妖神记第1季', '妖神记 第一季', '数字写法'],
    ['星辰变第嗣季', '星辰变 第四季', '数字的同音字'],
    ['花椒西施', '花轿喜事', '整个词读音一样(三个同音字)'],
    ['华娇喜事', '花轿喜事', '整个词读音一样(两个同音字)'],
    ['福南卫视跨年晚会', '湖南卫视跨年晚会', '模糊音 f/h'],
];
for (const [kw, want, why, variants] of CASES) {
    const got = to(kw, variants);
    ok(got === want, `${kw} → ${want}(${why})`, got);
}

console.log('② 不该纠的');
const NEG = [
    ['海贼王', '片名库里本来就有'],
    ['海贼', '本来就是片名的一段(LIKE 搜得到)'],
    ['满星之日', '不许随便扔掉查询里的字(≠ 圆满之日)'],
    ['比赛开始', '短词只许错一处(≠ 逼我退赛开始)'],
    ['次第花开', '「第」不挨着数字就不是季数,不能当多打的字扔掉'],
    ['仔仔历险记', '从片名中间开始对的,第一个字得一模一样(≠ 青蛙王子历险记)'],
    ['皇家律师 第一季', '季数对不上不许换(≠ 第三季)'],
    ['至高利益', '4 个字以内不许整字换掉(≠ 最高利益)'],
    ['大梁第一纨绔', '7 个字以内不许整字换掉(≠ 大明第一纨绔)'],
    ['女犯罪史', '解说视频不算那部片'],
    ['SILO', '全大写的英文不当拼音'],
    ['ab', '太短'],
    ['我的世界', '整词同音的短词要对上整个片名(≠ 我的师姐是大佬)'],
    ['地心世界', '整词同音从片名中间开始的第一个字要一样(≠ 外婆的新世界)'],
    ['鲨人警儿', '整词同音里数字只认一模一样(≠ 杀人鲸2)'],
];
for (const [kw, why] of NEG) { const r = F.suggest(kw); ok(r === null, `${kw} 不纠(${why})`, r); }
{
    const r = F.suggest('东城猎凶');
    ok(r && r.how === 'fuzzy' && r.title === '冬城猎凶' && r.cost > 0, '返回 how / title / cost', r);
    const s = F.suggest('綜藝玩很大');
    ok(s && s.how === 'same' && s.cost === 0, '繁简不同 = same', s);
    const h = F.suggest('花椒西施');
    ok(h && h.how === 'sound' && h.cost === 0.9, '整词同音 = sound', h);
    const p = F.suggest('xihongshi');
    ok(p && p.how === 'pinyin', '拼音 = pinyin', p);
}
{
    // 同样像的几部取站多的那部
    const G = core.createFixer([{ name: '琉璃美人煞', n: 12 }, { name: '琉璃美人沙', n: 1 }]);
    const r = G.suggest('琉璃美人杀');
    ok(r && r.to === '琉璃美人煞', '一样像的取站多的', r);
}
{
    // 归一:零宽字符 / 全角 / 大小写
    ok(core.simpleNorm('​我真没想重生啊·动态漫​') === '我真没想重生啊动态漫', 'simpleNorm 去零宽字符');
    ok(core.prep('第三十七季').s === '第37季' && core.prep('斗罗大陆Ⅱ').s === '斗罗大陆2', 'prep 数字写法');
}
{
    // 速度:20 万片名的库里一次查询要在几十毫秒内(这里只用小库测接口,不测速)
    ok(typeof F.size === 'number' && F.size === TITLES.length - 1, 'size 不算解说视频', F.size);
}

console.log('③ 后台线程:从片库(title-index.db)读表');
{
    let Database = null;
    try { Database = require('better-sqlite3'); } catch (e) { console.log('  (没装 better-sqlite3,跳过)'); }
    if (Database) {
        const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'tfix-'));
        const dbFile = path.join(dir, 'title-index.db');
        const db = new Database(dbFile);
        db.exec(`CREATE TABLE ti_titles (site TEXT NOT NULL, vod_id TEXT NOT NULL, name TEXT NOT NULL, norm TEXT NOT NULL, tname TEXT NOT NULL DEFAULT '', t INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (site, vod_id)) WITHOUT ROWID;`);
        const ins = db.prepare('INSERT INTO ti_titles (site, vod_id, name, norm, tname) VALUES (?, ?, ?, ?, ?)');
        const norm = (s) => s.normalize('NFKC').toLowerCase().replace(/[\s\p{P}\p{S}]+/gu, '');
        let id = 0;
        for (const [name, n] of TITLES) for (let k = 0; k < Math.min(n, 3); k++) ins.run('s' + k, String(++id), name, norm(name), /解说/.test(name) ? '影视解说' : '剧集');
        db.close();
        const { createTitleFix } = require('../lib/title-fix');
        let on = true;
        const tf = createTitleFix({ dbFile, enabled: () => on, opts: { startDelayMs: 0, minRows: 1, timeoutMs: 3000 } });
        ok((await tf.suggest('东城猎凶')) === null, '线程起来之前 → null(照常搜)');
        tf.start();
        const t0 = Date.now();
        while (!tf.status().ready && Date.now() - t0 < 15000) await new Promise((r) => setTimeout(r, 50));
        ok(tf.status().ready && tf.status().size > 20, '建好表', tf.status());
        const r = await tf.suggest('东城猎凶', []);
        ok(r && r.to === '冬城猎凶', '线程里纠错', r);
        ok((await tf.suggest('东城猎凶', [])) === r, '同一个词第二次走缓存');
        ok((await tf.suggest('海贼王', [])) === null, '片库里有的不纠');
        on = false;
        ok((await tf.suggest('东城猎凶', [])) === null, 'TITLE_FIX_DISABLE → null');
        tf.stop();
        // 库文件不存在:线程报 fail,不崩,suggest 一直 null
        const tf2 = createTitleFix({ dbFile: path.join(dir, 'nope.db'), opts: { startDelayMs: 0, timeoutMs: 500 } });
        tf2.start();
        await new Promise((r) => setTimeout(r, 1500));
        ok(!tf2.status().ready && tf2.status().error, '没有片库:不崩,不纠', tf2.status());
        ok((await tf2.suggest('东城猎凶', [])) === null, '没有片库 → null');
        tf2.stop();
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch (e) { /* Windows 上 worker 可能还占着文件 */ }
    }
}

console.log('④ 网页 / 电视版 / 服务器接上了');
{
    const server = fs.readFileSync(path.join(ROOT, 'server.js'), 'utf8');
    ok(/req\.query\.fix === '1'/.test(server) && /event: fix\\n/.test(server), 'server.js:?fix=1 才纠,发 event: fix');
    ok(/searchKeywords\.splice\(1, 0/.test(server), 'server.js:纠出来的词插在原词后面一起搜');
    ok(/envFlag\('TITLE_FIX_DISABLE'\)/.test(server), 'server.js:TITLE_FIX_DISABLE 走 envFlag');
    const page = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8');
    ok(page.includes("url += '&fix=1'") && page.includes("addEventListener('fix'") && page.includes('searchNoFix'), '网页:带 fix=1、接 fix 事件、有「只搜原词」');
    const fill = page.slice(page.indexOf('this._fillEs = new EventSource'), page.indexOf('this._fillEs = new EventSource') + 200);
    ok(fill && !fill.includes('fix=1'), '网页:后台按片名补线路(_srcFill)不纠错');
    const tvApi = fs.readFileSync(path.join(ROOT, 'public/tv/api.js'), 'utf8');
    const tvSearch = fs.readFileSync(path.join(ROOT, 'public/tv/search.js'), 'utf8');
    ok(tvApi.includes("(opt.fix ? '&fix=1' : '')") && tvApi.includes("addEventListener('fix'"), '电视版 api:opt.fix / onFix');
    ok(tvSearch.includes('fix: !noFix') && tvSearch.includes("data-op=\"nofix\""), '电视版搜索页:提示 + 只搜原词');
}

console.log(`\n${fail ? '❌' : '✅'} ${pass} 通过, ${fail} 失败`);
process.exit(fail ? 1 : 0);
