// 🔥 热门片单回归(离线、零网络):node scripts/hot-playlists-test.mjs
//  ① lib/hot-playlists 纯函数:标签白名单、快照条目(海报只认 TMDB、外链一律丢)、粘贴片名解析、片库挑名、TMDB 挑海报、豆瓣链接 / 副标题解析
//  ② 路由(SQLite 内存库 + 假 app + 假片库 / TMDB / 豆瓣):种子只加一次(删了不回来)、对片库(对不上的不显示、换成站内片名、片库不能用照常显示)、
//     首页 / 片单页(只给 approved、少于 4 部不上)、打开次数去重、私密站要令牌、
//     投稿(要同步账号 / 封禁 / 只能投自己的 / 至少 5 部 / 同时 3 个审核中 / 每天 5 次 / 重投覆盖回到审核 / 撤回)、投的人删了原片单首页就不显示、
//     站长(鉴权 / 通过 / 驳回带原因 / 下架再上架回原位 / 排序 / 编辑 / 删种子不回来 / 开关 / 粘贴导入 / 豆瓣导入)
//  ③ seeds.json 形状:每个种子有 key / 名字 / 标签都在白名单 / 至少 12 部 / key 不重复
import { createRequire } from 'module';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const dep = (m) => { try { return require(path.join(ROOT, 'node_modules', m)); } catch (e) { return require(m); } };
const Database = dep('better-sqlite3');
const H = require(path.join(ROOT, 'lib/hot-playlists'));
const DB = require(path.join(ROOT, 'lib/hot-playlists/douban.js'));
const { createPlaylists } = require(path.join(ROOT, 'lib/playlists'));

let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra !== undefined ? '  ->  ' + JSON.stringify(extra).slice(0, 600) : '')); } };

function mkApp() {
    const routes = new Map();
    const reg = (m) => (p, ...hs) => { routes.set(m + ' ' + p, hs); };
    return { routes, get: reg('GET'), post: reg('POST') };
}
async function call(app, method, p, o) {
    o = o || {};
    const hs = app.routes.get(method + ' ' + p);
    if (!hs) throw new Error('no route ' + method + ' ' + p);
    const req = { method, body: o.body || {}, query: o.query || {}, params: o.params || {}, headers: o.headers || {}, ip: o.ip || '1.1.1.1' };
    const res = {
        statusCode: 200, body: undefined, headers: {}, headersSent: false,
        status(c) { this.statusCode = c; return this; }, set(k, v) { this.headers[k] = v; return this; },
        json(x) { this.body = x; this.headersSent = true; return this; }
    };
    let i = 0;
    const next = () => { const h = hs[i++]; if (h) return h(req, res, next); };
    await next();
    return res;
}

console.log('① 纯函数');
{
    ok(JSON.stringify(H.normTags(['hk', 'zzz', 'hk', 'jp', 'kr', 'classic'])) === '["hk","jp","kr"]' && H.normTags('suspense,__proto__,crime').join() === 'suspense,crime', 'normTags:只认白名单、去重、最多 3 个、逗号串也认');
    ok(H.TAGS.length === 22 && H.TAGS[0][0] === 'cn' && H.TAGS.some((t) => t[0] === 'variety'), '固定 22 个标签(国产在最前)');
    ok(H.tmdbPath('/abc123.jpg') === '/abc123.jpg' && H.tmdbPath('https://image.tmdb.org/t/p/w342/abc.jpg') === '/abc.jpg' && H.tmdbPath('/api/tmdb-image/w185/xyz.png') === '/xyz.png'
        && H.tmdbPath('https://evil.example/a.jpg') === '' && H.tmdbPath('//image.tmdb.org/t/p/w342/a.jpg') === '' && H.tmdbPath('/a/../b.jpg') === '', 'tmdbPath:只认 TMDB 的海报,外链 / 协议相对 / 怪路径一律空');
    const it = H.snapItem({ t: '  霸王别姬\n ', y: 1993, ty: 'movie', p: 'https://img.someresource.com/x.jpg', tm: 10997, s: 9.66, db: '1291546', ot: '霸王别姬', k: 'x', evil: 1 });
    ok(JSON.stringify(it) === '{"t":"霸王别姬","y":"1993","ty":"movie","tm":10997,"s":9.7,"db":"1291546"}', 'snapItem:清洗片名、外链海报丢掉、原名同片名不留、多余字段不要', it);
    ok(H.snapItem({ t: 'A', p: 'https://image.tmdb.org/t/p/w342/q.jpg' }).pp === '/q.jpg' && H.snapItem({ t: '' }) === null && H.snapItem(null) === null && H.snapItem([1]) === null, 'snapItem:TMDB 海报转成路径;没片名 / 不是对象 → null');
    const sn = H.snapItems([{ t: 'A', y: '2001' }, { t: ' a ', y: '2001' }, { t: 'A', y: '2002' }, null, { t: 'B' }], 3);
    ok(sn.map(x => x.t + (x.y || '')).join() === 'A2001,A2002,B', 'snapItems:同名同年去重、翻拍留着、上限', sn);
    const pp = H.parsePasted('1. 霸王别姬 1993\n2、《无间道》(2002)\n- 花样年华（2000）豆瓣8.8\n《重庆森林》《堕落天使》\n星际穿越 9.4分\nTop10: 千与千寻\n\n这是一段很长很长的说明文字不是片名不是片名不是片名不是片名不是片名不是片名\n东京爱情故事 (1991年)\n霸王别姬 1993');
    ok(pp.map(x => x.t + (x.y ? '/' + x.y : '')).join() === '霸王别姬/1993,无间道/2002,花样年华/2000,重庆森林,堕落天使,星际穿越,千与千寻,东京爱情故事/1991', 'parsePasted:序号 / 《》/ 年份 / 豆瓣分都认,太长的说明丢掉,重复的只留一个', pp);
    ok(H.pickName('请回答1988', ['请回答1988', '请回答1988粤语版']) === '请回答1988' && H.pickName('无间道', ['无间道2', '无间道国语版', '无间道粤语']) === '无间道粤语'
        && H.pickName('绝命毒师 第一季', ['绝命毒师第一季', '绝命毒师第二季']) === '绝命毒师第一季' && H.pickName('不存在', ['别的']) === '' && H.pickName('x', null) === null,
        'pickName:一模一样优先、其次最短的同名(季号要对)、没有 → 空、片库不能用 → null');
    const res = [{ media_type: 'movie', title: '无间道', release_date: '2002-12-12', poster_path: '/a.jpg' }, { media_type: 'tv', name: '无间道', first_air_date: '2016-01-01', poster_path: '/b.jpg' },
        { media_type: 'movie', title: '别的', release_date: '2002-01-01', poster_path: '/c.jpg' }, { media_type: 'person', name: '无间道', poster_path: '/d.jpg' }];
    ok(H.pickTmdb({ t: '无间道', y: '2002', ty: 'movie' }, res) === '/a.jpg' && H.pickTmdb({ t: '无间道', y: '2016', ty: 'tv' }, res) === '/b.jpg' && H.pickTmdb({ t: '完全不同', ty: 'movie' }, res) === '', 'pickTmdb:片名 + 年份 + 类型挑;都对不上不给');
    ok(JSON.stringify(DB.parseUrl('https://www.douban.com/doulist/240962/?start=25')) === '{"kind":"doulist","id":"240962"}' && DB.parseUrl('https://m.douban.com/subject_collection/movie_top250').id === 'movie_top250'
        && DB.parseUrl('240962').kind === 'doulist' && DB.parseUrl('https://evil.com/doulist/123') === null && DB.parseUrl('javascript:alert(1)') === null, '豆瓣链接:豆列 / 榜单 / 纯数字认,别的站不认');
    const di = DB.itemOf({ type: 'tv', title: '请回答1988', target_id: '26302614', subtitle: '2015 / 韩国 / 剧情 喜剧 爱情 / 申元浩 / 成东日', rating: { value: 9.7 } });
    ok(di && di.t === '请回答1988' && di.y === '2015' && di.ty === 'tv' && di.db === '26302614' && di.s === 9.7 && di.reg === '韩国' && /喜剧/.test(di.gen) && DB.itemOf({ type: 'book', title: 'x' }) === null, '豆瓣条目:片名 / 年份 / 类型 / 编号 / 分 / 地区 / 类型词;书之类的不要', di);
}

console.log('② 路由');
const seeds = { v: 1, lists: [
    { key: 's1', name: '高分港片', desc: '港片', tags: ['hk', 'zzz'], items: [{ t: '无间道', y: '2002', ty: 'movie', db: '1307914', s: 9.3 }, { t: '霸王别姬', y: '1993', ty: 'movie' }, { t: '重庆森林', y: '1994' }, { t: '花样年华', y: '2000' }, { t: '站内没有的片', y: '1990' }, { t: '英雄本色', y: '1986' }] },
    { key: 's2', name: '太少', items: [{ t: '无间道' }, { t: '站内没有的片' }, { t: '另一个没有的' }] },
] };
const CATALOG = ['无间道', '无间道2', '霸王别姬', '重庆森林', '花样年华', '英雄本色', '请回答1988', '千与千寻', '龙猫', '天空之城', '幽灵公主', '红猪', '星际穿越'];
let indexUp = true, t0 = 1_800_000_000_000;
const now = () => t0;
const tokens = new Set(['tokA', 'tokB', 'tokBan']);
const banned = new Set(['tokBan']);
let wall = false;
const db = new Database(':memory:');
const plApp = mkApp();
const pl = createPlaylists({ db: () => db, tokenOk: t => tokens.has(t), isBanned: t => banned.has(t), authRequired: () => false, now });
pl.registerRoutes(plApp);
const app = mkApp();
const tmdbCalls = [];
const doubanCalls = [];
const hp = H.createHotPlaylists({
    db: () => db, seeds, now, sleep: async () => { }, firstDelayMs: 1e9,
    tokenOk: t => tokens.has(t), isBanned: t => banned.has(t), authRequired: () => wall,
    adminOk: req => req.headers['x-admin-token'] === 'adm',
    identity: t => 'user:' + t,
    userList: (t, id) => { const r = pl._ops.publicView(id, t); return r.status === 200 && r.body.mine ? r.body.list : null; },
    titleNames: async (b) => (indexUp ? CATALOG.filter(n => n.replace(/\s/g, '').toLowerCase().includes(b)) : null),
    tmdbGet: async (p, q) => { tmdbCalls.push(p + ' ' + (q && q.query || '')); return { results: [{ media_type: 'movie', title: q && q.query, release_date: '2000-01-01', poster_path: '/p' + tmdbCalls.length + '.jpg' }] }; },
    httpGet: async (url) => {
        doubanCalls.push(url);
        if (/doulist\/999\/items/.test(url)) return { status: 200, data: { total: 3, items: [{ type: 'movie', title: '千与千寻', target_id: '1291561', subtitle: '2001 / 日本 / 剧情 动画 / 宫崎骏', rating: { value: 9.4 } }, { type: 'movie', title: '龙猫', target_id: '1291560', subtitle: '1988 / 日本 / 动画' }, { type: 'book', title: '书' }] } };
        if (/doulist\/999$/.test(url)) return { status: 200, data: { title: '宫崎骏全集', desc: '吉卜力' } };
        if (/doulist\/403/.test(url)) return { status: 403, data: {} };
        return { status: 404, data: {} };
    },
    ipHash: req => 'ip:' + req.ip,
});
hp.registerRoutes(app);
await new Promise(r => setImmediate(r));
const runTicks = async (n) => { for (let i = 0; i < (n || 3); i++) { await hp.tick(); t0 += 1; } };
const adm = (body) => call(app, 'POST', '/api/admin/hot-playlists', { body, headers: { 'x-admin-token': 'adm' } });
const admList = async () => (await call(app, 'GET', '/api/admin/hot-playlists', { headers: { 'x-admin-token': 'adm' } })).body;
{
    let r = await call(app, 'GET', '/api/hot-playlists');
    ok(r.body.enabled === true && r.body.submit === true && r.body.tags.length === 22, '首页接口:开着、能投稿、带标签表', r.body);
    let a = await admList();
    ok(a.lists.length === 2 && a.lists.every(l => l.kind === 'seed' && l.status === 'approved') && a.lists[0].tags.join() === 'hk' && a.lists[0].unchecked === 6, '种子加进来了(标签过滤、还没查)', a.lists.map(l => [l.name, l.tags, l.unchecked]));
    ok(r.body.lists.length === 1 && r.body.lists[0].n === 6, '还没对片库时照常显示(不知道 ≠ 没有);太少的种子(3 部)不上首页', r.body.lists);
    await runTicks(2);
    a = await admList();
    const s1 = a.lists.find(l => l.name === '高分港片');
    ok(s1.matched === 5 && s1.unmatched === 1 && s1.unchecked === 0 && a.titleIndex === true, '对完片库:5 部对上、1 部没对上;片库能用', [s1.matched, s1.unmatched, a.titleIndex]);
    ok(s1.items.find(x => x.t === '无间道').q === '无间道' && s1.items.every(x => x.st !== 2 || x.t === '站内没有的片'), '后台看得到每部的对片库结果');
    r = await call(app, 'GET', '/api/hot-playlists');
    const b1 = r.body.lists[0];
    ok(b1.n === 5 && b1.covers.length === 4 && b1.covers.every(c => /^\/p\d+\.jpg$/.test(c)) && b1.by === 'pick' && b1.tags.join() === 'hk', '首页:没对上的不算、封面是 TMDB 海报路径', b1);
    ok(tmdbCalls.length >= 5 && !tmdbCalls.some(c => /站内没有/.test(c)), '站内没有的不去查海报', tmdbCalls);
    r = await call(app, 'GET', '/api/hot-playlists/:id', { params: { id: b1.id } });
    ok(r.body.ok && r.body.list.items.length === 5 && !r.body.list.items.some(x => x.t === '站内没有的片') && r.body.list.items[0].pp, '片单页:只给站内有的、带海报', r.body.list && r.body.list.items);
    ok((await call(app, 'GET', '/api/hot-playlists/:id', { params: { id: 'hp00000000' } })).statusCode === 404 && (await call(app, 'GET', '/api/hot-playlists/:id', { params: { id: '../etc' } })).statusCode === 404, '不存在 / 乱写的 id → 404');
    await call(app, 'GET', '/api/hot-playlists/:id', { params: { id: b1.id } });
    await call(app, 'GET', '/api/hot-playlists/:id', { params: { id: b1.id }, ip: '2.2.2.2' });
    a = await admList();
    ok(a.lists.find(l => l.id === b1.id).opens === 2, '打开次数:同一个 IP 6 小时内只算一次', a.lists.find(l => l.id === b1.id).opens);

    // 片库不能用:不知道 → 照常显示
    indexUp = false;
    await adm({ action: 'rematch', id: b1.id });
    await runTicks(1);
    r = await call(app, 'GET', '/api/hot-playlists/:id', { params: { id: b1.id } });
    a = await admList();
    ok(r.body.list.items.length === 6 && a.titleIndex === false, '片库不能用:全显示(不知道有没有),后台标出来', [r.body.list.items.length, a.titleIndex]);
    indexUp = true;
    await adm({ action: 'rematch', id: b1.id });
    await runTicks(1);

    // 私密站
    wall = true;
    ok((await call(app, 'GET', '/api/hot-playlists')).statusCode === 401 && (await call(app, 'GET', '/api/hot-playlists', { query: { token: 'tokA' } })).body.lists.length === 1, '整站登录墙开着:要有效令牌');
    wall = false;

    // 投稿
    const mk = async (tok, name, n) => {
        const c = await call(plApp, 'POST', '/api/playlists/create', { body: { token: tok, name, desc: '我的' } });
        const id = c.body.list.id;
        for (let i = 0; i < n; i++) await call(plApp, 'POST', '/api/playlists/add', { body: { token: tok, id, item: { t: CATALOG[i], y: '2000', p: i === 0 ? 'https://evil.example/track.gif' : 'https://image.tmdb.org/t/p/w342/u' + i + '.jpg' } } });
        return id;
    };
    const L1 = await mk('tokA', '我的港片', 6);
    const Lsmall = await mk('tokA', '太少的', 3);
    const sub = (tok, id, tags) => call(app, 'POST', '/api/hot-playlists/submit', { body: { token: tok, id, tags } });
    ok((await sub('nope', L1)).statusCode === 401 && (await sub('tokBan', L1)).statusCode === 403, '投稿:没登录 401、封禁 403');
    ok((await sub('tokB', L1)).body.error === 'not_found', '投稿:只能投自己的片单');
    ok((await sub('tokA', Lsmall)).body.error === 'min', '投稿:少于 5 部不收');
    r = await sub('tokA', L1, ['hk', 'bad']);
    ok(r.body.ok && r.body.sub.status === 'pending' && r.body.sub.tags.join() === 'hk' && r.body.sub.n === 6, '投稿成功:待审核、标签过滤', r.body);
    a = await admList();
    const u1 = a.lists.find(l => l.kind === 'user');
    ok(u1 && u1.identity === 'user:tokA' && u1.items.every(x => !x.pp || /^\/u\d\.jpg$/.test(x.pp)) && !JSON.stringify(u1).includes('evil.example'), '快照:外链海报丢掉、TMDB 海报留路径;后台看得到是谁投的', u1 && u1.items);
    ok(!(await call(app, 'GET', '/api/hot-playlists')).body.lists.some(l => l.by === 'user'), '没审核的不上首页');
    const mine = (await call(app, 'GET', '/api/hot-playlists/mine', { query: { token: 'tokA' } })).body;
    ok(mine.ok && mine.subs.length === 1 && mine.subs[0].src === L1 && mine.subs[0].status === 'pending' && !('user_token' in mine.subs[0]), '我的投稿:看得到状态,不带令牌', mine);
    // 驳回 → 重投 → 通过
    r = await adm({ action: 'reject', id: u1.id, reason: '片子太少' });
    ok(r.body.ok && r.body.list.status === 'rejected', '驳回');
    ok((await call(app, 'GET', '/api/hot-playlists/mine', { query: { token: 'tokA' } })).body.subs[0].reason === '片子太少', '用户看到驳回原因');
    r = await sub('tokA', L1, ['hk', 'classic']);
    a = await admList();
    ok(r.body.ok && a.lists.filter(l => l.kind === 'user').length === 1 && a.lists.find(l => l.kind === 'user').status === 'pending' && a.lists.find(l => l.kind === 'user').reason === '', '重投:覆盖原来那条、回到待审核、原因清掉');
    r = await adm({ action: 'approve', id: u1.id, name: '网友的港片', tags: ['hk', 'kr'] });
    await runTicks(2);
    let bl = (await call(app, 'GET', '/api/hot-playlists')).body.lists;
    ok(r.body.ok && bl.length === 2 && bl[0].by === 'user' && bl[0].name === '网友的港片' && bl[0].tags.join() === 'hk,kr', '通过:排到最前(首页那排看得见)、站长改的名字 / 标签生效', bl);
    // 限制
    const L2 = await mk('tokA', '二', 5), L3 = await mk('tokA', '三', 5), L4 = await mk('tokA', '四', 5), L5 = await mk('tokA', '五', 5);
    ok((await sub('tokA', L2)).body.ok && (await sub('tokA', L3)).body.ok && (await sub('tokA', L4)).body.ok, '再投三个(同时 3 个审核中)');
    ok((await sub('tokA', L5)).body.error === 'pending_limit', '第 4 个在审核的不收');
    await adm({ action: 'reject', id: (await admList()).lists.find(l => l.src === L2).id, reason: 'x' });
    ok((await sub('tokA', L5)).body.error === 'daily', '一天最多投 5 次(重投也算)');
    t0 += 86400e3 + 10;
    ok((await sub('tokA', L5)).body.ok, '过了一天又能投');
    // 撤回 / 删原片单
    r = await call(app, 'POST', '/api/hot-playlists/withdraw', { body: { token: 'tokA', id: L5 } });
    ok(r.body.ok && r.body.removed === 1 && !(await admList()).lists.some(l => l.src === L5), '撤回:删掉那条');
    ok((await call(app, 'POST', '/api/hot-playlists/withdraw', { body: { token: 'tokB', id: L1 } })).body.removed === 0, '撤回别人的:不动');
    await call(plApp, 'POST', '/api/playlists/delete', { body: { token: 'tokA', id: L1 } });
    hp._ops.adminAct({ action: 'edit', id: u1.id });   // 让首页缓存作废
    bl = (await call(app, 'GET', '/api/hot-playlists')).body.lists;
    ok(bl.length === 1 && (await admList()).lists.find(l => l.id === u1.id).gone === true, '投的人删了原片单:首页不显示,后台标出来');

    // 站长
    ok((await call(app, 'GET', '/api/admin/hot-playlists')).statusCode === 403 && (await call(app, 'POST', '/api/admin/hot-playlists', { body: { action: 'delete', id: b1.id } })).statusCode === 403, '后台接口:没令牌 403');
    const seedIds = (await admList()).lists.filter(l => l.kind === 'seed').map(l => l.id);
    await adm({ action: 'approve', id: seedIds[1] });
    let order = (await admList()).lists.filter(l => l.status === 'approved').map(l => l.id);
    await adm({ action: 'order', ids: order.slice().reverse() });
    let after = (await admList()).lists.filter(l => l.status === 'approved').map(l => l.id);
    ok(JSON.stringify(after) === JSON.stringify(order.slice().reverse()), '排序:按给的顺序', [order, after]);
    await adm({ action: 'remove', id: after[0] });
    ok((await admList()).lists.find(l => l.id === after[0]).status === 'removed', '下架');
    await adm({ action: 'approve', id: after[0] });
    ok(JSON.stringify((await admList()).lists.filter(l => l.status === 'approved').map(l => l.id)) === JSON.stringify(after), '下架再上架:回到原来的位置');
    ok((await adm({ action: 'edit', id: after[0], name: '   ' })).body.error === 'name' && (await adm({ action: 'nope', id: after[0] })).body.error === 'action' && (await adm({ action: 'approve', id: 'hpzzzzzzzz' })).statusCode === 404, '编辑空名字 / 不认得的操作 / 不存在的片单 → 报错');
    await adm({ action: 'delete', id: seedIds[0] });
    const hp2 = H.createHotPlaylists({ db: () => db, seeds, now, firstDelayMs: 1e9, adminOk: () => true });
    await new Promise(r => setImmediate(r));
    ok(!hp2._ops.adminList().lists.some(l => l.id === seedIds[0]) && hp2._ops.adminList().lists.filter(l => l.kind === 'seed').length === 1, '删掉的种子重启后不会再加回来');
    const seeds2 = { v: 2, lists: seeds.lists.concat([{ key: 's3', name: '新种子', tags: [], items: [{ t: '龙猫' }] }]) };
    const hp3 = H.createHotPlaylists({ db: () => db, seeds: seeds2, now, firstDelayMs: 1e9, adminOk: () => true });
    await new Promise(r => setImmediate(r));
    ok(hp3._ops.adminList().lists.filter(l => l.kind === 'seed').map(l => l.name).sort().join() === '太少,新种子', 'seeds.json 新加的 key 会补进来,删过的不回来');
    {
        // 种子顺序 / 种子自带海报 / 先补封面
        const dbS = new Database(':memory:');
        const mkL = (key, name, n, pp) => ({ key, name, tags: ['cn'], items: Array.from({ length: n }, (_, i) => Object.assign({ t: name + '子丑寅卯辰巳'[i], ty: 'movie' }, pp && i === 0 ? { pp: '/seedpp.jpg' } : {})) });
        const nameOrder = (h) => h._ops.adminList().lists.filter(l => l.status === 'approved').sort((a, b) => a.sort - b.sort).map(l => l.name).join();
        const titlesNames = async (b) => [b];   // 片库里什么都有
        const mkH = (sd, extra) => H.createHotPlaylists(Object.assign({ db: () => dbS, seeds: sd, now, sleep: async () => { }, firstDelayMs: 1e9, adminOk: () => true, titleNames: titlesNames }, extra || {}));
        let h = mkH({ built: 'a', lists: [mkL('a', '甲', 6), mkL('b', '乙', 6)] });
        await new Promise(r => setImmediate(r));
        ok(nameOrder(h) === '甲,乙', '种子按文件顺序加');
        h = mkH({ built: 'b', lists: [mkL('c', '丙', 6), mkL('a', '甲', 6, true), mkL('b', '乙', 6)] });
        await new Promise(r => setImmediate(r));
        ok(nameOrder(h) === '丙,甲,乙', '新种子按文件顺序插到前面(站长没排过序)');
        const board = h._ops.boardView();
        const jia = board.find(l => l.name === '甲');
        ok(jia && jia.covers[0] === '/seedpp.jpg', '老种子片单也用上新版 seeds.json 自带的海报', jia);
        const ids = h._ops.adminList().lists.filter(l => l.status === 'approved').sort((a, b) => a.sort - b.sort).map(l => l.id);
        h._ops.adminAct({ action: 'order', ids: [ids[2], ids[1], ids[0]] });
        h = mkH({ built: 'c', lists: [mkL('d', '丁', 6), mkL('c', '丙', 6), mkL('a', '甲', 6), mkL('b', '乙', 6)] });
        await new Promise(r => setImmediate(r));
        ok(nameOrder(h) === '乙,甲,丙,丁', '站长排过序:不再按文件重排,新种子排最后');
        const calls = [];
        h = mkH({ built: 'c', lists: [] }, { opts: { posterPerTick: 8 }, tmdbGet: async (p, q) => { calls.push(q.query); return { results: [] }; } });
        await new Promise(r => setImmediate(r));
        await h.tick();
        const firstOf = (nm) => calls.filter(c => c.startsWith(nm)).length;
        ok(calls.length === 8 && firstOf('乙') === 4 && firstOf('甲') === 3 && firstOf('丙') === 1, '海报先补每个片单的前 4 部(甲子有种子海报不用补)', calls);
        // 🔄 每天自动更新的片单(B站热播榜 / Bangumi 本季新番)
        const F = require(path.join(ROOT, 'lib/hot-playlists/feeds.js'));
        const bi = F.biliItems({ code: 0, data: { list: [{ title: '名侦探柯南（中配）' }, { title: '凡人修仙传' }, { title: '凡人修仙传' }, { title: '' }] } }, 4);
        ok(bi.map(x => x.t).join() === '名侦探柯南,凡人修仙传' && bi[0].ty === 'tv' && F.biliItems({ data: { list: [{ title: '某电影' }] } }, 2)[0].ty === 'movie', 'B站榜:去掉「(中配)」、去重、电影榜算电影');
        const bc = F.bgmCalendarItems([{ items: [{ type: 2, name: 'x', name_cn: '冷门', air_date: '2026-10-01', collection: { doing: 10 } }, { type: 2, name_cn: '热门', air_date: '2026-10-02', collection: { doing: 900 } }] },
            { items: [{ type: 2, name: 'Middle', name_cn: '', air_date: '2026-10-03', collection: { doing: 300 } }, { type: 1, name_cn: '书', collection: { doing: 9999 } }] }]);
        ok(bc.map(x => x.t).join() === '热门,Middle' && bc[0].y === '2026', 'Bangumi 本季新番:按在看人数排、冷门的和不是动画的不要');
        ok(F.parseSrc('bili:4').type === 4 && F.parseSrc('bgm:calendar').kind === 'bgm-calendar' && F.parseSrc('bili:9') === null && F.parseSrc('http://x') === null, '自动来源只认 bili:1~7 / bgm:calendar');
        const dbA = new Database(':memory:');
        const feedSeeds = { built: 'f', lists: [{ key: 'bili-x', name: 'B站榜', tags: ['cn', 'anime'], auto: 'bili:4', items: Array.from({ length: 12 }, (_, i) => ({ t: '旧' + '子丑寅卯辰巳午未申酉戌亥'[i], ty: 'tv' })) }] };
        let feedResp = { status: 200, data: { code: 0, data: { list: Array.from({ length: 10 }, (_, i) => ({ title: '新' + '子丑寅卯辰巳午未申酉'[i] })) } } };
        const feedCalls = [];
        const hA = H.createHotPlaylists({ db: () => dbA, seeds: feedSeeds, now, sleep: async () => { }, firstDelayMs: 1e9, adminOk: () => true,
            httpGet: async (url) => { feedCalls.push(url); return feedResp; } });
        await new Promise(r => setImmediate(r));
        const itemsA = () => hA._ops.adminList().lists[0].items.map(x => x.t);
        await hA.tick();
        ok(feedCalls.length === 1 && /season_type=4/.test(feedCalls[0]) && itemsA()[0] === '新子' && itemsA().length === 10, '自动片单:拿到 B站榜就换成最新的', feedCalls);
        await hA.tick();
        ok(feedCalls.length === 1, '一天只问一次');
        t0 += 25 * 3600e3;
        feedResp = { status: 500, data: {} };
        await hA.tick();
        ok(feedCalls.length === 2 && itemsA()[0] === '新子', '拿不到:沿用上次的内容');
        t0 += 30 * 60e3;
        await hA.tick();
        ok(feedCalls.length === 2, '失败后一小时内不再问');
        t0 += 31 * 60e3;
        feedResp = { status: 200, data: { code: 0, data: { list: [{ title: '太少' }] } } };
        await hA.tick();
        ok(feedCalls.length === 3 && itemsA()[0] === '新子', '拿到的太少(少于 8 部):不覆盖');
        hA._ops.adminAct({ action: 'remove', id: hA._ops.adminList().lists[0].id });
        t0 += 25 * 3600e3;
        await hA.tick();
        ok(feedCalls.length === 3, '站长下架的自动片单不再刷新');
    }
    // 开关
    let s = (await call(app, 'POST', '/api/admin/hot-playlists/settings', { body: { submit: false }, headers: { 'x-admin-token': 'adm' } })).body;
    ok(s.ok && s.settings.submit.on === false && s.settings.submit.saved === false && s.settings.board.on === true, '关投稿');
    ok((await sub('tokA', L4)).body.error === 'off' && (await call(app, 'GET', '/api/hot-playlists')).body.submit === false, '投稿关了:不收,首页接口说不能投');
    s = (await call(app, 'POST', '/api/admin/hot-playlists/settings', { body: { board: false, submit: null }, headers: { 'x-admin-token': 'adm' } })).body;
    ok(s.settings.board.on === false && s.settings.submit.saved === null, '关板块、投稿回到默认');
    r = await call(app, 'GET', '/api/hot-playlists');
    ok(r.body.enabled === false && r.body.lists.length === 0 && (await call(app, 'GET', '/api/hot-playlists/:id', { params: { id: after[0] } })).statusCode === 404 && (await sub('tokA', L4)).body.error === 'off', '板块关了:首页没有、片单页 404、不收投稿');
    ok((await call(app, 'POST', '/api/admin/hot-playlists/settings', { body: { board: 'yes' }, headers: { 'x-admin-token': 'adm' } })).statusCode === 400, '开关只收 true / false / null');
    await call(app, 'POST', '/api/admin/hot-playlists/settings', { body: { board: null }, headers: { 'x-admin-token': 'adm' } });
    const hpOff = H.createHotPlaylists({ db: () => new Database(':memory:'), seeds: { lists: [] }, submitDefault: false, firstDelayMs: 1e9, submitPossible: () => true });
    await new Promise(r => setImmediate(r));
    ok(hpOff.boardOn() === true && hpOff.submitOn() === false, 'main 的默认:板块开、投稿关');
    // 导入
    const imp = (body) => call(app, 'POST', '/api/admin/hot-playlists/import', { body, headers: { 'x-admin-token': 'adm' } });
    r = await imp({ text: '1. 千与千寻 2001\n《龙猫》\n站内没有的片', tags: ['anime', 'jp'] });
    ok(r.body.error === 'name', '粘贴导入:要片单名');
    r = await imp({ text: '1. 千与千寻 2001\n《龙猫》\n站内没有的片', name: '小红书看到的', tags: ['anime', 'jp'] });
    ok(r.body.ok && r.body.list.status === 'pending' && r.body.list.n === 3 && /^paste:/.test(r.body.list.src) && r.body.list.tags.join() === 'anime,jp', '粘贴导入:进待审核', r.body);
    ok((await imp({ text: '\n\n', name: 'x' })).body.error === 'empty' && (await imp({ url: 'https://evil.com/x' })).body.error === 'url', '粘贴空的 / 认不出的链接 → 报错');
    r = await imp({ url: 'https://www.douban.com/doulist/999/', tags: ['anime'] });
    ok(r.body.ok && r.body.list.name === '宫崎骏全集' && r.body.list.n === 2 && r.body.list.items[0].s === 9.4 && r.body.list.items[0].y === '2001' && r.body.list.status === 'pending', '豆瓣导入:片单名 / 片子 / 分 / 年份,进待审核', r.body);
    ok(doubanCalls.every(u => u.startsWith('https://m.douban.com/rexxar/api/v2/doulist/999')), '只按编号问豆瓣 rexxar,不搜索', doubanCalls);
    r = await imp({ url: 'https://www.douban.com/doulist/403/' });
    ok(r.body.ok === false && r.body.error === 'douban' && /拒绝/.test(r.body.message), '豆瓣拒绝:报出来,不重试', r.body);
}

console.log('③ seeds.json');
{
    const S = JSON.parse(fs.readFileSync(path.join(ROOT, 'lib/hot-playlists/seeds.json'), 'utf8'));
    const keys = S.lists.map(l => l.key);
    const tagSet = new Set(H.TAGS.map(t => t[0]));
    ok(S.v >= 1 && S.lists.length >= 12 && new Set(keys).size === keys.length, '至少 12 个种子、key 不重复', keys);
    for (const l of S.lists) {
        ok(/^[a-z0-9-]{2,30}$/.test(l.key) && l.name && l.name.length <= 40 && (l.desc || '').length <= 200 && (l.tags || []).length >= 1 && l.tags.every(t => tagSet.has(t)), '种子 ' + l.key + ':名字 / 简介长度、标签都在白名单', l.tags);
        ok(l.items.length >= 12 && l.items.length <= 100 && l.items.every(x => H.snapItem(x) && x.t && (!x.y || /^(19|20)\d{2}$/.test(x.y))), '种子 ' + l.key + ':12~100 部、条目合格', l.items.length);
    }
}

console.log(`\n${fail ? '✗' : '✓'} ${pass} 过 / ${fail} 不过`);
process.exit(fail ? 1 : 0);
