'use strict';
// 📶 各国视频测速共享(server.js 用;纯内存、无依赖)。
//
// 为什么:浏览器给每个资源站测「视频真实下载速度 kbps / 这条线的码率需要 need」(都是 KB/s),本机记 1 小时(donggua_seg_speed)。
//   第一次来的人什么都没记,挑最快的线路要先花 ~2 秒挨个测。同一个国家的人走的网络差不多 → 大家把测到的交上来,
//   服务器按国家汇总,新来的人打开剧就能直接挑。服务器自己【绝不】去拉清单 / 测视频(本项目铁律),只汇总客户端交上来的数。
// 规则:
//   · 国家:server.js 只在请求真是 Cloudflare 转来的时候才把 CF-IPCountry 传进来;不是两位大写字母(没走 CF / 本机开发 / Tor 的 T1)一律 'XX'
//   · 上报者:调用方给的身份串(server.js 给 ipKey —— 真实 IP,IPv6 归到子网)加【本进程随机盐】做 sha256 取前 16 位。
//     盐只在内存、重启就换;不落盘,原始 IP 一个字都不存(反正样本 1 小时也就过期了)
//   · 每个 国家 × 站 每个上报者只留最新一条(后报的盖掉先报的);超过 ttl(默认 1 小时,跟浏览器本机缓存一样)的不算、定期删掉
//   · 对外给的值 = 各上报者的中位数,而且至少 minReporters(默认 2)个【不同】上报者才给。为什么这样:
//     一个人(一个 IP)不管报多少次、报得多离谱,都只占一票;票数一多,中位数下一票拉不动结果(平均数一票就能拉飞)。
//     偶数票时速度取中间偏低那个、码率需要取中间偏高那个 —— 宁可说慢,不能说快:两票里一票乱报,也只能把这条线说慢、说不快;
//     说慢了顶多让客户端自己测一下,说快了会让人直接选上一条其实卡的线。三票起单票连「说慢」都做不到(结果落在老实票之间)。
//   · 内存封顶:国家 ≤ 300、每国站 ≤ 500、每站上报者 ≤ 50、全部样本 ≤ 20 万(≈ 30MB);超了先丢最久没人报的
//     (server.js 还只收站点表里有的站,实际远小于这个数)
const crypto = require('crypto');
const DEF = {
    ttlMs: 3600e3,         // 样本有效期(同浏览器本机缓存)
    minReporters: 2,       // 至少几个不同上报者才给出这个站的值
    maxItems: 60,          // 一次上报最多看前多少条
    maxCountries: 300,
    maxSites: 500,         // 每个国家最多记多少个站
    maxReporters: 50,      // 每个 国家 × 站 最多记多少个上报者(多了丢最早报的)
    maxSamples: 200000,    // 全部样本总数上限
    pruneEveryMs: 60e3,    // 多久顺手把过期样本整体扫一遍
};
const NEED_DEFAULT = 250;  // 码率需要拿不到 / 不像样 → 按 250KB/s(同前端 _segProbe 拿不到大小时的假设)
const COUNTRY_RE = /^[A-Z]{2}$/;
const KEY_RE = /^[A-Za-z0-9_.-]{1,64}$/;

// 国家码:两位大写字母,别的一律 'XX'(小写先转大写)
function normCountry(c) {
    const s = typeof c === 'string' ? c.trim().toUpperCase() : '';
    return COUNTRY_RE.test(s) ? s : 'XX';
}
// 一条上报 → { k, kbps, need, src } / null(不像样的整条丢掉;need 不像样只换成默认值)。数字只认真 number,不认字符串
function cleanItem(it) {
    if (!it || typeof it !== 'object') return null;
    const k = it.k, kbps = it.kbps;
    if (typeof k !== 'string' || !KEY_RE.test(k)) return null;
    if (typeof kbps !== 'number' || !Number.isFinite(kbps) || kbps < 1 || kbps > 200000) return null;
    const need = (typeof it.need === 'number' && Number.isFinite(it.need) && it.need >= 30 && it.need <= 5000) ? it.need : NEED_DEFAULT;
    return { k, kbps, need, src: it.src === 'play' ? 'play' : 'probe' };
}
// 中位数:奇数个取正中;偶数个 low=true 取中间偏小的那个、否则取偏大的那个(不取两数平均:平均会被一票拉过去一半)
function median(arr, low) {
    const a = arr.slice().sort((x, y) => x - y), n = a.length;
    if (!n) return NaN;
    return n % 2 ? a[(n - 1) >> 1] : a[low ? n / 2 - 1 : n / 2];
}

function createSegSpeedStore(opts) {
    const o = Object.assign({}, DEF, opts || {});
    const now = typeof o.now === 'function' ? o.now : Date.now;
    const isSite = typeof o.isSite === 'function' ? o.isSite : null;   // 可选:只收站点表里有的站(k → true/false)
    const posInt = (v, d) => (Number.isFinite(v) && v >= 1 ? Math.floor(v) : d);
    const ttlMs = Number.isFinite(o.ttlMs) && o.ttlMs > 0 ? o.ttlMs : DEF.ttlMs;
    const minReporters = posInt(o.minReporters, DEF.minReporters);
    const maxItems = posInt(o.maxItems, DEF.maxItems);
    const maxCountries = posInt(o.maxCountries, DEF.maxCountries);
    const maxSites = posInt(o.maxSites, DEF.maxSites);
    const maxReporters = posInt(o.maxReporters, DEF.maxReporters);
    const maxSamples = posInt(o.maxSamples, DEF.maxSamples);
    const pruneEveryMs = Number.isFinite(o.pruneEveryMs) && o.pruneEveryMs >= 0 ? o.pruneEveryMs : DEF.pruneEveryMs;
    const salt = crypto.randomBytes(16);
    const hashId = (r) => crypto.createHash('sha256').update(salt).update(String(r == null ? '' : r)).digest('hex').slice(0, 16);

    // 国家 → 站 → 上报者 → { kbps, need, src, ts }。三层都是 Map,插入顺序 = 最近一次报的顺序(更新时先删再放回队尾),
    //   所以每层第一个就是最久没动的,封顶时从头上丢
    const countries = new Map();
    let total = 0, lastPrune = 0;

    // 封顶时丢最久没人报的站 / 国家,返回连带丢掉的样本数
    function dropOldestSite(sites) {
        const e = sites.entries().next().value;
        sites.delete(e[0]);
        return e[1].size;
    }
    function dropOldestCountry() {
        const e = countries.entries().next().value;
        countries.delete(e[0]);
        let n = 0;
        for (const reps of e[1].values()) n += reps.size;
        return n;
    }
    function evictOldestSample() {   // 全部样本超上限:从最久没人报的国家里最久没人报的站,丢它最早的那条
        const c = countries.entries().next().value;
        if (!c) return false;
        const sites = c[1], s = sites.entries().next().value;
        if (!s) { countries.delete(c[0]); return true; }
        const reps = s[1];
        reps.delete(reps.keys().next().value);
        total--;
        if (!reps.size) sites.delete(s[0]);
        if (!sites.size) countries.delete(c[0]);
        return true;
    }
    function prune(t) {
        const at = t === undefined ? now() : t;
        lastPrune = at;
        for (const [c, sites] of countries) {
            for (const [k, reps] of sites) {
                for (const [id, smp] of reps) if (!(at - smp.ts < ttlMs)) { reps.delete(id); total--; }
                if (!reps.size) sites.delete(k);
            }
            if (!sites.size) countries.delete(c);
        }
    }
    function maybePrune(t) { if (t - lastPrune >= pruneEveryMs || t < lastPrune) prune(t); }

    // 收一批上报;返回收下了几条(不像样的、站点表里没有的不算)
    function report(country, reporter, items) {
        if (!Array.isArray(items) || !items.length) return 0;
        const t = now();
        maybePrune(t);
        const c = normCountry(country), id = hashId(reporter);
        let sites = null, got = 0;
        for (const raw of items.slice(0, maxItems)) {
            const it = cleanItem(raw);
            if (!it) continue;
            if (isSite) { let known = false; try { known = !!isSite(it.k); } catch (e) { known = false; } if (!known) continue; }
            if (!sites) {
                sites = countries.get(c);
                if (sites) countries.delete(c); else sites = new Map();
                countries.set(c, sites);   // 放回队尾 = 最近有人报
                while (countries.size > maxCountries) total -= dropOldestCountry();
            }
            let reps = sites.get(it.k);
            if (reps) sites.delete(it.k); else reps = new Map();
            sites.set(it.k, reps);
            if (reps.has(id)) { reps.delete(id); total--; }   // 同一上报者:后报的盖掉先报的
            reps.set(id, { kbps: it.kbps, need: it.need, src: it.src, ts: t });
            total++;
            while (reps.size > maxReporters) { reps.delete(reps.keys().next().value); total--; }
            while (sites.size > maxSites) total -= dropOldestSite(sites);
            got++;
        }
        while (total > maxSamples && evictOldestSample()) { /* 丢到不超为止 */ }
        return got;
    }

    // 某个国家的汇总:{ 站: { kbps, need, n } },只含 1 小时内至少 minReporters 个不同上报者的站。
    //   返回无原型对象(站名就算是 __proto__ 也只是普通键);res.json 照常序列化
    function snapshot(country) {
        const t = now();
        maybePrune(t);
        const out = Object.create(null);
        const sites = countries.get(normCountry(country));
        if (!sites) return out;
        for (const [k, reps] of sites) {
            const ks = [], ns = [];
            for (const smp of reps.values()) if (t - smp.ts < ttlMs) { ks.push(smp.kbps); ns.push(smp.need); }
            if (ks.length < minReporters) continue;
            out[k] = { kbps: Math.round(median(ks, true)), need: Math.round(median(ns, false)), n: ks.length };
        }
        return out;
    }

    function stats() {
        let s = 0;
        for (const sites of countries.values()) s += sites.size;
        return { countries: countries.size, sites: s, samples: total };
    }
    // 测试用:把内部存的东西原样倒出来(核对没存原始 IP、封顶丢的是谁)
    function _dump() {
        const out = {};
        for (const [c, sites] of countries) {
            out[c] = {};
            for (const [k, reps] of sites) { out[c][k] = {}; for (const [id, smp] of reps) out[c][k][id] = Object.assign({}, smp); }
        }
        return out;
    }

    return { report, snapshot, prune, stats, _dump, ttlMs, minReporters };
}

module.exports = { createSegSpeedStore, normCountry, cleanItem, median, DEF, NEED_DEFAULT };
