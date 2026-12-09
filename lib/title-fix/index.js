'use strict';
// 🔤 搜索纠错(打错字也搜得到):资源站的搜索是 LIKE '%词%',差一个字就什么都没有。
//   拿本地片库(lib/title-index 爬下来的 20 多万个片名)找「用户其实想搜的那部」:同音字 / 繁体 / 数字写法 / 多字少字 / 拼音 / 后面带杂词。
//   算法在 core.js(纯计算);这里只管后台线程:建表和查询都在 worker.js 里,主线程只发消息、等最多 timeoutMs,等不到就当没有。
//
// createTitleFix({ dbFile, enabled?, log?, opts? }) → { start(), suggest(kw, variants) → Promise<null | { to, title, how, cost }>, status(), stop() }
//   variants = 服务器本来就会一起搜的写法(generateSearchKeywords 出来的),任何一个在片库里对得上就不纠
//   线程第一次建表前 / 建不出来 / 超时 → null(照常搜原词,不影响搜索)
const path = require('path');

const DEF = Object.freeze({ startDelayMs: 30e3, reloadMs: 6 * 3600e3, timeoutMs: 400, cacheMax: 2000, cacheMs: 3600e3, minRows: 1000 });

function createTitleFix(o) {
    const opts = Object.assign({}, DEF, o.opts || {});
    const log = o.log || (() => { });
    const enabled = o.enabled || (() => true);
    let worker = null, dead = false, stopped = false, ready = false, size = 0, builtAt = 0, buildMs = 0, lastErr = '';
    let seq = 0, timer = null, reloadTimer = null;
    const pending = new Map();
    const cache = new Map();   // 词 → { r, at }

    function spawn() {
        if (worker || dead || stopped) return worker;
        try {
            const { Worker } = require('worker_threads');
            worker = new Worker(path.join(__dirname, 'worker.js'), { workerData: { dbFile: o.dbFile, minRows: opts.minRows } });
            worker.unref();
            worker.on('message', (m) => {
                if (m && m.type === 'ready') { ready = true; size = m.size; builtAt = Date.now(); buildMs = m.ms; lastErr = ''; cache.clear(); log(`纠错表建好:${m.size} 个片名,${m.ms}ms`); return; }
                if (m && m.type === 'fail') { lastErr = m.error; log('纠错表没建成(下次重读再试):', m.error); return; }
                const p = pending.get(m.id);
                if (p) { pending.delete(m.id); p(m.r || null); }
            });
            const fail = (e) => {
                log('纠错线程退出,搜索纠错关掉:', e && e.message ? e.message : e);
                dead = true; worker = null; ready = false;
                for (const [, p] of pending) p(null);
                pending.clear();
            };
            worker.on('error', fail);
            worker.on('exit', (code) => { if (!stopped && code !== 0) fail(new Error('exit ' + code)); });
        } catch (e) { dead = true; worker = null; log('纠错线程起不来:', e.message); }
        return worker;
    }

    function start() {
        if (timer || stopped) return;
        timer = setTimeout(() => { if (enabled()) spawn(); }, opts.startDelayMs);
        if (timer.unref) timer.unref();
        reloadTimer = setInterval(() => { if (worker && enabled()) worker.postMessage({ op: 'reload' }); }, opts.reloadMs);
        if (reloadTimer.unref) reloadTimer.unref();
    }

    async function suggest(kw, variants) {
        if (stopped || dead || !enabled()) return null;
        const k = String(kw == null ? '' : kw).trim();
        if (!k || k.length > 60) return null;
        const vs = (Array.isArray(variants) ? variants : []).map((v) => String(v == null ? '' : v)).filter(Boolean).slice(0, 12);
        if (!worker) { spawn(); return null; }
        if (!ready) return null;
        const ck = k + '\u0001' + vs.join('\u0002');
        const hit = cache.get(ck);
        if (hit && Date.now() - hit.at < opts.cacheMs) return hit.r;
        const w = worker;
        const r = await new Promise((resolve) => {
            const id = ++seq;
            let t = null;
            pending.set(id, (v) => { if (t) clearTimeout(t); resolve(v); });
            t = setTimeout(() => { if (pending.has(id)) { pending.delete(id); resolve(undefined); } }, opts.timeoutMs);
            try { w.postMessage({ id, kw: k, variants: vs }); } catch (e) { pending.delete(id); clearTimeout(t); resolve(undefined); }
        });
        if (r === undefined) return null;   // 超时不记,下次再问
        if (cache.size >= opts.cacheMax) cache.delete(cache.keys().next().value);
        cache.set(ck, { r, at: Date.now() });
        return r;
    }

    function status() {
        return { enabled: !!enabled(), ready, dead, size, builtAt, buildMs, error: lastErr || undefined };
    }

    function stop() {
        stopped = true;
        if (timer) clearTimeout(timer);
        if (reloadTimer) clearInterval(reloadTimer);
        for (const [, p] of pending) p(null);
        pending.clear();
        if (worker) { try { worker.terminate(); } catch (e) { /* 忽略 */ } }
        worker = null;
    }

    return { start, suggest, status, stop };
}

module.exports = { createTitleFix };
