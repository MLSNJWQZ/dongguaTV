'use strict';
// 搜索纠错的计算线程:只读打开片名索引库(title-index.db),读出全部片名建纠错表(服务器上读 ~3 秒 + 建 ~1.5 秒),
// 之后收 { id, kw, variants } 回 { id, r };收 { op: 'reload' } 重读一遍(片库每 6 小时有新片)。
// 建表 / 查询都在这个线程里,不卡主线程;建不出来(库还没有 / 坏了)回 { type: 'fail' },旧表照用。
const { parentPort, workerData } = require('worker_threads');
const { createFixer } = require('./core');

let fixer = null;

function build() {
    let db = null;
    const t0 = Date.now();
    try {
        const Database = require('better-sqlite3');
        db = new Database(workerData.dbFile, { readonly: true, fileMustExist: true });
        // 同一个归一片名只要一行:n = 几个站有(越多越像大家要找的那部),t = 分类(认「解说」视频用)
        const rows = db.prepare('SELECT MAX(name) AS name, COUNT(DISTINCT site) AS n, MAX(tname) AS t FROM ti_titles GROUP BY norm').all();
        if (rows.length < (workerData.minRows || 0)) throw new Error('片库只有 ' + rows.length + ' 部,先不建');
        const next = createFixer(rows);
        fixer = next;
        parentPort.postMessage({ type: 'ready', size: next.size, ms: Date.now() - t0 });
    } catch (e) {
        parentPort.postMessage({ type: 'fail', error: String(e && e.message || e) });
    } finally {
        try { if (db) db.close(); } catch (e) { /* 忽略 */ }
    }
}

parentPort.on('message', (m) => {
    if (m && m.op === 'reload') return build();
    let r = null;
    try { r = fixer ? fixer.suggest(m.kw, m.variants) : null; } catch (e) { r = null; }
    parentPort.postMessage({ id: m.id, r });
});

build();
