// ⭐ lib/scores:哪些站的分能用 / 后台查分 / 存取;网页版和电视版挑分的规则要一样
import { createRequire } from 'module';
import fs from 'fs';
import vm from 'vm';
const require = createRequire(import.meta.url);
const { createScores, itemScores, agree } = require('../lib/scores');
let n = 0, bad = 0;
const ok = (c, m) => { n++; if (!c) { bad++; console.log('✗', m); } };
const D = 'https://caiji.dyttzyapi.com/api.php/provide/vod/', F = 'https://api.ffzyapi.com/api.php/provide/vod/', M = 'https://caiji.maotaizy.cc/api.php/provide/vod/';
const v = (name, score, year = '2024', type = '动作片') => ({ vod_name: name, vod_douban_score: score, vod_year: year, type_name: type });

ok(JSON.stringify(itemScores([v('甲', '7.2'), v('乙', '0.0'), v('丙', '10.0')], D)) === '[{"dbs":7.2},{},{}]', '准的站;0 和 10 不要');
ok(JSON.stringify(itemScores([v('甲', '7.2')], F)) === '[{"dbx":7.2}]', '旧一点的站');
ok(JSON.stringify(itemScores([v('甲', '5.0')], M)) === '[{}]', '乱填的站不要');
ok(itemScores([1, 2, 3, 4, 5].map((i) => v('片' + i, '5.0')), 'https://x.example/').every((x) => !x.dbx), '整批同一个分 = 默认值');
ok(itemScores([], D).length === 0 && itemScores([v('甲', '7')], '坏地址')[0].dbx === 7, '空 / 坏地址不出错');

const wait = (ms) => new Promise((go) => setTimeout(go, ms));
{
    const asked = []; let saved = null;
    const s = createScores({
        sites: () => [{ key: 'ff', api: F }, { key: 'dy', api: D }, { key: 'mt', api: M }], save: (d) => { saved = d; }, opts: { gapMs: 1, saveMs: 5 },
        fetchList: async (site, name) => { asked.push(site.key + ':' + name); return [v(name + '[电影解说]', '9.9'), v(name, '6.1', '2010'), v(name, '8.8', '2024', '国产剧'), v(name, '7.2')]; },
    });
    ok(s.get([{ name: '误判', year: '2024', type: 'movie' }, { name: 'English Only', year: '2024', type: 'movie' }, { name: '' }]).join() === '0,0,0', '第一次没有,排队');
    await wait(40);
    ok(asked.join() === 'dy:误判', '只问准的站、英文名不问:' + asked);
    ok(s.get([{ name: '误判', year: '2025', type: 'movie' }])[0] === 7.2, '解说 / 年份差太多 / 电视剧都不算;差一年算同一部');
    ok(s.get([{ name: '误判', year: '2024', type: 'tv' }])[0] === 0, '电影和剧分开');
    s.learn({ name: '周处除三害', year: 2023, type: 'movie' }, 8.1);
    ok(s.get([{ name: '周处除三害', year: '2023', type: 'movie' }])[0] === 8.1, 'learn');
    await wait(30);
    ok(saved && Object.keys(saved).length >= 2, '存盘');
    const s2 = createScores({ sites: () => [], fetchList: async () => [], load: () => saved });
    ok(s2.get([{ name: '周处除三害', year: '2023', type: 'movie' }])[0] === 8.1, '读回来');
}
{
    const mk = (sites, rows) => createScores({ sites: () => sites, opts: { gapMs: 1, perKey: 3 }, fetchList: async (s) => rows[s.key] });
    const ask = async (s, w) => { s.get([w]); await wait(25); return s.get([w])[0]; };
    const dy = [{ key: 'dy', api: D }];
    ok(await ask(mk(dy, { dy: [v('三大队', '7.7', '2023', '剧情片')] }), { name: '三大队', year: '2023', type: 'tv' }) === 0, '剧情片的分不给同名电视剧');
    ok(await ask(mk(dy, { dy: [v('三大队', '7.7', '2023', '剧情片')] }), { name: '三大队', year: '2023', type: 'movie' }) === 7.7, '剧情片是电影');
    ok(await ask(mk(dy, { dy: [v('三大队', '7.1', '2023', '国产剧')] }), { name: '三大队', year: '2023', type: 'tv' }) === 7.1, '国产剧是剧');
    ok(await ask(mk(dy, { dy: [v('某新片', '8.5', '1998')] }), { name: '某新片', year: '', type: 'movie' }) === 0, '没年份不查');
    const two = [{ key: 'a', api: F }, { key: 'b', api: 'https://cj.lziapi.com/x' }];
    ok(await ask(mk(two, { a: [v('甲', '3.7')], b: [v('甲', '8.7')] }), { name: '甲', year: '2024', type: 'movie' }) === 0, '没有准的站:两家对不上不要');
    ok(await ask(mk(two, { a: [v('甲', '7.2')], b: [v('甲', '7.4')] }), { name: '甲', year: '2024', type: 'movie' }) === 7.4, '没有准的站:两家差不多才要');
    const q = mk(dy, { dy: [] });
    q.get(['甲', '乙', '丙', '丁', '戊'].map((x) => ({ name: x + '片', year: '2024', type: 'movie' })), 'ip');
    ok(q._queue.length <= 3, '一个人最多排几部');
}
{
    let k = 0;
    const s = createScores({ sites: () => [{ key: 'dy', api: D }], opts: { gapMs: 1 }, fetchList: async () => { k++; throw new Error('x'); } });
    s.get([{ name: '甲片', year: '2024', type: 'movie' }]);
    await wait(20);
    ok(k === 1 && s.size() === 0, '拉不到不记成没有');
    s.get([{ name: '甲片', year: '2024', type: 'movie' }]); await wait(20);
    s.get([{ name: '甲片', year: '2024', type: 'movie' }]); await wait(20);
    s.get([{ name: '甲片', year: '2024', type: 'movie' }]); await wait(20);
    ok(k === 3, '连着 3 次拉不到先歇着:' + k);
}
{
    // 网页版 DgScores.of 和电视版 dbsOf 同一个结果
    const html = fs.readFileSync(new URL('../public/index.html', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const a = html.indexOf('        window.DgScores = (() => {'), b = html.indexOf('        window.DgRate = {', a);
    const w = {}; vm.runInNewContext(html.slice(a, b), { window: w, Vue: {}, localStorage: {}, setTimeout, Date, Math, Set });
    const tv = fs.readFileSync(new URL('../public/tv/api.js', import.meta.url), 'utf8').replace(/\r\n/g, '\n');
    const c = tv.indexOf('    function dbsOf(sources) {'), e = tv.indexOf('    P.dbsOf = dbsOf;', c);
    const box = { TV: { each: (l, f) => l.forEach(f) }, Math }; vm.runInNewContext(tv.slice(c, e) + ';this.f = dbsOf;', box);
    const cases = [[[], 0], [[{ dbs: 6.9 }, { dbs: 6.9 }, { dbx: 7.2 }, { dbx: 7.2 }, { dbx: 7.2 }], 6.9], [[{ dbx: 3.7 }], 0], [[{ dbx: 7.2 }, { dbx: 7.4 }], 7.4], [[{ dbx: 3.7 }, { dbx: 8.7 }], 0], [[{ dbs: 1.4 + 6 }, {}], 7.4], [[{ dbx: 2.5 }, { dbx: 2.5 }, { dbx: 8.3 }], 0], [[{ dbx: 6.5 }, { dbx: 6.5 }, { dbx: 7.6 }], 0], [[{ dbx: 6.6 }, { dbx: 6.6 }, { dbx: 6 }], 6.6]];
    for (const [l, r] of cases) if (!l.some((x) => x.dbs)) ok(agree(l.map((x) => x.dbx)) === r, 'agree ' + JSON.stringify(l));
    for (const [l, r] of cases) ok(Math.abs(w.DgScores.of(l) - r) < 1e-9 && Math.abs(box.f(l) - r) < 1e-9, JSON.stringify(l) + ' → ' + w.DgScores.of(l) + ' / ' + box.f(l));
}
console.log(bad ? `scores-test: ${bad}/${n} 失败` : `scores-test: ${n} 项全过`);
process.exit(bad ? 1 : 0);
