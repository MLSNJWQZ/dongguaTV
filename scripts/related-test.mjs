// 🎯 lib/related:选对豆瓣条目 / 片库筛选换写法 / 豆瓣拉不到退回 TMDB / 缓存
import { createRequire } from 'module';
const require = createRequire(import.meta.url);
const { createRelated, split, sameTitle } = require('../lib/related');
let n = 0, bad = 0;
const ok = (c, m) => { n++; if (!c) { bad++; console.log('✗', m); } };

ok(sameTitle('庆余年第二季', '庆余年 第2季'), '季号写法');
ok(sameTitle('杀人者的购物中心2', '杀人者的购物中心第二季'), '尾数字 = 第二季');
ok(!sameTitle('鱿鱼游戏 第二季', '鱿鱼游戏 第三季'), '不同季');
ok(sameTitle('鱿鱼游戏 第一季', '鱿鱼游戏'), '第一季 = 没写');
ok(sameTitle('星际穿越(普通话版)', '星际穿越'), '语言尾巴');
ok(!sameTitle('唐探1900', '唐探'), '年份样的数字不当季号');
ok(split('星际穿越(普通话版)').clean === '星际穿越', 'clean');
ok(split('第三季').base !== '', '片名只有季号也不空');

const subj = (id, type, title, year) => ({ target_type: type, target_id: id, target: { id, title, year } });
const rec = (title, year, type, v) => ({ title, type, card_subtitle: year + ' / 中国大陆 / 动作 犯罪 / 某导演', rating: { value: v } });
function make(o) {
    const store = new Map(), calls = [];
    const r = createRelated(Object.assign({
        httpGet: async (url) => {
            calls.push(url);
            if (o.fail) throw Object.assign(new Error('x'), o.fail === 'net' ? {} : { response: { status: o.fail } });
            if (url.includes('/search/')) return { status: 200, data: { subjects: { items: o.search || [] } } };
            return { status: 200, data: o.recs || [] };
        },
        cacheGet: (k) => store.get(k), cacheSet: (k, v) => store.set(k, v), sleep: (ms) => new Promise((go) => setTimeout(go, ms > 1000 ? 60 : 0)), log: () => { },
    }, o.extra || {}));
    return { r, store, calls };
}
{
    const recs = ['片甲', '片乙', '片丙', '片丁', '片戊'].map((t, i) => rec(t, '202' + i, 'movie', 7 + i / 10));
    const { r, calls } = make({ search: [subj('11111', 'tv', '捕风追影', '2010'), subj('36600459', 'movie', '捕风追影', '2025')], recs });
    const a = await r.find({ name: '捕风追影', year: '2025', kind: 'movie' });
    ok(a.from === 'douban' && a.items.length === 5, '豆瓣结果');
    ok(calls[1].includes('/subject/36600459/'), '同名按年份和类型选对');
    ok(a.items[0].name === '片甲' && a.items[0].sub === '动作 犯罪' && a.items[0].year === 2020 && a.items[0].score === 7, '字段');
    await r.find({ name: '捕风追影', year: '2025', kind: 'movie' });
    ok(calls.length === 2, '第二次走缓存');
}
{
    const { r } = make({ search: [subj('22222', 'movie', '同名片', '1990')], recs: [rec('甲', 2000, 'movie', 8)] });
    const a = await r.find({ name: '同名片', year: '2024', kind: 'movie' });
    ok(!a.items.length, '年份差很多 = 另一部,不认');
}
{
    const { r } = make({
        search: [subj('33333', 'tv', '某剧', '2024')],
        recs: [rec('杀人者的购物中心2', 2026, 'tv', 7), rec('没有的片', 2026, 'tv', 7), rec('某剧', 2024, 'tv', 7), rec('恶缘', 2025, 'tv', 8), rec('有戊', 2025, 'tv', 8), rec('有己', 2025, 'tv', 8)],
        extra: { titleNames: async (b) => ({ 杀人者的购物中心: ['杀人者的购物中心', '杀人者的购物中心第二季'], 恶缘: ['恶缘[电影解说]', '恶缘'], 有戊: ['有戊'], 有己: ['有己'] })[b] || [] },
    });
    const a = await r.find({ name: '某剧', year: '2024', kind: 'tv' });
    ok(a.items.map((x) => x.name).join() === '杀人者的购物中心2,恶缘,有戊,有己', '片库没有的 / 自己不给:' + a.items.map((x) => x.name));
    ok(a.items[0].q === '杀人者的购物中心第二季', '换成资源站的写法');
}
{
    const tmdbGet = async (p) => p.startsWith('/search/') ? { results: [{ id: 1, title: '某片', release_date: '2025-01-01', genre_ids: [28, 80], original_language: 'zh', poster_path: '/me.jpg' }] }
        : p.endsWith('/recommendations') ? { results: [{ id: 2, title: '像的', genre_ids: [28], original_language: 'zh', poster_path: '/a.jpg' }, { id: 3, title: '不像的', genre_ids: [99], original_language: 'zh', poster_path: '/b.jpg' }] }
            : { results: [{ id: 4, title: '补的', genre_ids: [28, 80], original_language: 'zh', release_date: '2024-01-01', poster_path: '/c.jpg' }, { id: 5, title: 'English Only', release_date: '2024-01-01', poster_path: '/d.jpg' }] };
    let t = 1e12;
    const { r, calls, store } = make({ fail: 403, extra: { tmdbGet, now: () => t } });
    const a = await r.find({ name: '某片', year: '2025', kind: 'movie' });
    ok(a.from === 'tmdb' && a.items.map((x) => x.name).join() === '像的,补的', '豆瓣拒绝 → TMDB(类型要沾边、要有中文名):' + a.items.map((x) => x.name));
    ok(![...store.keys()].some((k) => k.startsWith('rel:')), '退回的结果不长期存');
    await r.find({ name: '另一部', year: '2025', kind: 'movie' });
    ok(calls.length === 1, '搜索被拒绝后 30 分钟内不再搜');
    t += 31 * 60e3;
    await r.find({ name: '再一部', year: '2025', kind: 'movie' });
    ok(calls.length === 2, '30 分钟后再试');
}
{
    // 搜索被拒(要登录)不连累推荐接口:资源站给了编号的照样问;编号按多数、片名对不上的不认
    const calls = [], recs = ['甲片', '乙片', '丙片', '丁片'].map((x) => rec(x, '2024', 'movie', 7));
    const det = { a: { vod_name: '某片', vod_douban_id: 1234567 }, b: { vod_name: '某片', vod_douban_id: 7654321 }, c: { vod_name: '某片 国语', vod_douban_id: 7654321 }, x: { vod_name: '别的片', vod_douban_id: 5555555 }, z: { vod_name: '某片', vod_douban_id: 0 } };
    const { r } = make({ extra: { detailOf: async (s) => det[s], httpGet: async (u) => { calls.push(u); if (u.includes('/search/')) throw Object.assign(new Error('x'), { response: { status: 403 } }); return { status: 200, data: recs }; } } });
    await r.find({ name: '没编号的', kind: 'movie', srcs: [['z', '1']] });
    const a = await r.find({ name: '某片', kind: 'movie', srcs: [['a', '1'], ['b', '2'], ['c', '3']] });
    ok(a.from === 'douban' && calls[1] && calls[1].includes('/subject/7654321/'), '搜索被拒后有编号的照样问,编号取多数:' + calls);
    await r.find({ name: '某片', kind: 'movie', srcs: [['x', '1'], ['z', '2']] });
    ok(calls.length === 2, '片名对不上的编号不认 / 没写编号 → 不问');
}
{
    // 限速:资源站给了编号只问一次;两次额度用完 → 先给 TMDB 的 + pending,后台问到了存下来
    const recs = ['甲片', '乙片', '丙片', '丁片'].map((x) => rec(x, '2024', 'movie', 7));
    const tmdbGet = async (p) => (p.startsWith('/search/') ? { results: [{ id: 1, title: '某片', release_date: '2025-01-01', genre_ids: [28], original_language: 'zh', poster_path: '/me.jpg' }] }
        : { results: [{ id: 2, title: '先顶着', genre_ids: [28], original_language: 'zh', release_date: '2024-01-01', poster_path: '/a.jpg' }] });
    let t = 1e12; const naps = []; let release = null;
    const { r, calls } = make({ recs, search: [subj('1111111', 'movie', '某片', '2025')], extra: { tmdbGet, detailOf: async (s, id) => ({ vod_name: '某片', vod_douban_id: id }), now: () => t, sleep: (ms) => { naps.push(ms); return new Promise((go) => { if (ms === 10e3) release = () => { t += 10e3; go(); }; else if (ms > 4000) setTimeout(go, 50); else go(); }); } } });
    const a = await r.find({ name: '某片', year: '2025', kind: 'movie', srcs: [['s', '7654321']] });
    ok(a.from === 'douban' && calls.length === 1 && calls[0].includes('/subject/7654321/'), '有编号只问一次');
    await r.find({ name: '某片', year: '2025', kind: 'movie', srcs: [['s', '7654322']] });
    ok(calls.length === 2, '攒的第二次');
    const c = await r.find({ name: '某片', year: '2025', kind: 'movie', srcs: [['s', '7654323']] });
    ok(c.pending && c.from === 'tmdb' && calls.length === 2, '额度用完 → 先给 TMDB 的:' + JSON.stringify(c).slice(0, 80));
    ok(naps.includes(10e3), '等满 10 秒再问');
    release();
    await new Promise((go) => setTimeout(go, 30));
    ok((await r.find({ name: '某片', year: '2025', kind: 'movie', srcs: [['s', '7654323']] })).from === 'douban' && calls.length === 3, '后台问到了,下一次直接用');
}
{
    const { r, calls } = make({});
    ok((await r.find({ name: '某片[电影解说]' })).items.length === 0 && calls.length === 0, '解说 / 预告不问');
    ok((await r.find({ name: '' })).items.length === 0, '空片名');
}
console.log(bad ? `related-test: ${bad}/${n} 失败` : `related-test: ${n} 项全过`);
process.exit(bad ? 1 : 0);
