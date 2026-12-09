// 搜索结果相关度(lib/search-relevance)+ 片名索引的「不理会搜索词」探测。不联网:node scripts/search-relevance-test.mjs
import { createRequire } from 'module';
import fs from 'fs';
import path from 'path';
import { fileURLToPath } from 'url';
const require = createRequire(import.meta.url);
const ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const R = require('../lib/search-relevance');
let pass = 0, fail = 0;
const ok = (c, m, x) => { if (c) pass++; else { fail++; console.log('  ✗', m, x === undefined ? '' : JSON.stringify(x)); } };
const eq = (a, b, m) => ok(JSON.stringify(a) === JSON.stringify(b), m, a);
let id = 0;
const it = (site_key, vod_name, o = {}) => ({ vod_id: ++id, vod_name, site_key, ...o, ...(o.x ? { _x: o.x } : {}), x: undefined });
const names = (a) => a.map((i) => i.vod_name);
const run = (list, kw, ...more) => { R._reset(); return names(R.filter(list, R.keywords(kw, ...more))); };
const good = (n, kw) => Array.from({ length: n }, (_, i) => it('g' + i, kw));

console.log('① 截图那次:喜人奇妙夜');
{
    const list = [...good(5, '喜人奇妙夜'), it('g0', '喜人奇妙夜2'), it('g1', '喜人奇妙夜第三季（预告片）'),
        it('bfzy', '漫长的阴影', { vod_content: '喜人的消息' }), it('bfzy', '马上有喜人'), it('bfzy', '喜剧之王2026', { vod_content: '喜人' }),
        ...['12月02日 26-27赛季NBA常规赛', '女人我最大', '娱乐百分百', '步步惊心', '老板的露骨取向', '命运好好玩', '筑爱于心', '金牌调解', '人气美食', '文成传奇'].map((n) => it('zuid', n))];
    eq(run(list, '喜人奇妙夜').sort(), [...Array(5).fill('喜人奇妙夜'), '喜人奇妙夜2', '喜人奇妙夜第三季（预告片）'].sort(), '只留喜人奇妙夜那几部');
}
console.log('② 对得上的各种写法');
eq(run([it('a', '后宫·甄嬛传'), it('b', '甄嬛 传')], '甄嬛传'), ['后宫·甄嬛传', '甄嬛 传'], '夹标点 / 空格 / 前面多字');
eq(run([it('a', '海贼王', { x: { s: '航海王 / One Piece' } }), it('b', '海贼王')], '航海王'), ['海贼王', '海贼王'], '别名对上;别的站没写别名也跟着放行');
eq(run([it('b', '海贼王'), it('a', '海贼王', { x: { s: '航海王' } })], '航海王'), ['海贼王', '海贼王'], '没写别名的先到,后面补上');
eq(run([it('a', '最后生还者'), it('b', 'The Fight Before Christmas')], 'the last of us', ['最后生还者']), ['最后生还者'], '英文词 + 中文译名,带 the 的不要');
eq(run([it('a', '喜人奇妙夜3'), it('b', '女人我最大')], '喜人奇妙夜第三季', ['喜人奇妙夜第三季', '喜人奇妙夜']), ['喜人奇妙夜3'], '带季数的词:去掉季数也算');
eq(run([it('a', '斗罗大陆', { x: { e: 'douluodalu' } }), it('b', '狂飙')], 'douluodalu'), ['斗罗大陆'], '拼音');
eq(run([it('a', 'It'), it('b', 'Little Women'), it('c', '007：大破天幕')], 'it'), ['It'], '两三个字母要整个词对上');
eq(run([it('a', '007：大破天幕'), it('b', '10078')], '007'), ['007：大破天幕'], '短数字同理');
eq(run([it('a', 'Re：从零开始的异世界生活'), it('b', 'Fire Country')], 'Re：从零开始的异世界生活', ['Re：从零开始的异世界生活', 'Re']), ['Re：从零开始的异世界生活'], '冒号前半截太短不拿来比');
eq(run([it('a', '铁石心肠', { type_name: '泰剧' }), it('b', '日出东方', { type_name: '国产剧' })], '泰剧'), ['铁石心肠'], '分类名');
console.log('③ 模糊搜索有用的地方留着');
eq(run([it('l', '权力的游戏第六季'), it('l', '马可波罗第一季', { vod_content: '权利的游戏' }), it('l', '假面骑士极狐')], '权利的游戏'), ['权力的游戏第六季'], '错别字 → 只给像的');
eq(run(['功夫', '大话西游', '唐伯虎点秋香', '他来自江湖'].map((n) => it('l', n, { x: { a: '周星驰,吴孟达' } })).concat(it('l', '女孩冲冲冲', { vod_content: '向周星驰致敬' }), ...['y', 'z', 'w', 'v'].map((s) => it(s, '济公（周星驰版）'))), '周星驰').length, 8, '搜演员:片名里带他名字的站再多,他演的也照给');
eq(run([...good(4, '安娜'), it('l', '别的片', { x: { a: '安娜,张三' } })], '安娜'), Array(4).fill('安娜'), '个别演员同名不算搜人');
eq(run([it('l', '某纪录片', { vod_content: '讲郑和下西洋沿线' }), it('l', '乱入')], '郑和下西洋'), ['某纪录片'], '什么都没有时才给简介提到的');
eq(run([it('l', '影之地带'), it('l', '拳王国语')], '葉問'), [], '中文词、一点关系没有 → 不给');
eq(run([it('l', '斗罗大陆'), it('l', '斗罗大陆2')], 'dldl'), ['斗罗大陆', '斗罗大陆2'], '拼音首字母:没有别的就给');
{
    R._reset();
    const latest = (n) => Array.from({ length: 20 }, (_, i) => ({ vod_id: 9000 + i + n, vod_name: '新片' + i, site_key: 'zuid' }));
    R.filter(latest(0), R.keywords('abcd'));
    eq(R.filter(latest(2), R.keywords('dldl')), [], '不理会搜索词的站(换个词还是那一批)→ 拼音也不给');
}
console.log('④ 流式:顺序和时机');
{
    const T = []; const g0 = (kw, ...m) => { R._reset(); T.length = 0; const o = []; const g = R.createGate({ K: R.keywords(kw, ...m), send: (a) => o.push(names(a).join()), setTimeout: (f) => T.push(f) && null, clearTimeout: () => { } }); return { o, g }; };
    let { o, g } = g0('喜人奇妙夜');
    g.push('b', [it('b', '漫长的阴影', { vod_content: '喜人奇妙夜' })]); eq(o, [], '只有简介提到的先压着');
    g.push('a', [it('a', '喜人奇妙夜', { x: { a: '某某' } })]); eq(o, ['喜人奇妙夜'], '对得上的马上发');
    T.forEach((f) => f()); g.end(); eq(o, ['喜人奇妙夜'], '有对得上的就不再给不相干的');
    ({ o, g } = g0('权利的游戏'));
    g.push('l', [it('l', '权力的游戏'), it('l', '狂飙', { vod_content: '权利的游戏' })]); eq(o, [], '像的先压着');
    T[0](); eq(o, ['权力的游戏'], '3 秒没有对得上的 → 给像的');
    g.push('m', [it('m', '权力的游戏第二季')]); eq(o.length, 2, '之后像的直接给');
    T[1](); g.end(); g.push('n', [it('n', '权利的游戏')]); eq(o.length, 2, '结束以后不再发;简介提到的不给');
    const sentX = []; R.createGate({ K: R.keywords('甲乙'), send: (a) => sentX.push(...a), setTimeout: () => null, clearTimeout: () => { } }).push('a', [it('a', '甲乙', { x: { a: '丙' } })]);
    ok(sentX.length === 1 && !('_x' in sentX[0]), '演员 / 别名这些字段不发给前端');
}
console.log('⑤ 逗号');
eq([R.fragment('你好，李焕英'), R.fragment('狂飙'), R.fragment('爱，死亡和机器人'), R.fragment('啊，哦')], ['李焕英', '', '死亡和机器人', ''], '最长的一段');
console.log('⑥ 接线');
for (const f of ['server.js', 'api/index.js']) {
    const s = fs.readFileSync(path.join(ROOT, f), 'utf8').replace(/\r/g, '');
    const a = s.slice(s.indexOf("app.get('/api/search'")), b = a.slice(0, a.indexOf("event: done\\ndata: {}\\n\\n');\n    res.end();"));
    ok(/gate\.end\(\);/.test(b) && (b.match(/gate\.push\(site\.key/g) || []).length === 2 && /relevance\.filter\(allResults, relK\)/.test(b), f + ':流式 / 一次性都走相关度');
    ok(!/res\.write\(`data: \$\{JSON\.stringify\((items|list|newItems)\)\}/.test(b.replace(/const sseSend = .*\n/, '')), f + ':没有绕过相关度直接发的');
}
console.log(fail ? `\nFAILED: ${fail} / ${pass + fail}` : `\nALL PASSED: ${pass} passed, 0 failed`);
process.exit(fail ? 1 : 0);
