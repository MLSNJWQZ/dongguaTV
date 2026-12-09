// 安卓 App 返回键:MainActivity.BACK_JS 能不能解析、各种页面状态下回什么
// 2026-11-30 之前那段 JS 拼成一行后第一个 // 注释把后面全注释掉了,一直是语法错误 → 所有版本的 App 按返回都没反应。
// 用法:node scripts/apk-back-test.mjs
import fs from 'node:fs';
import vm from 'node:vm';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const javaFile = path.join(root, 'android/app/src/main/java/com/ednovas/donguatv/MainActivity.java');
const src = fs.readFileSync(javaFile, 'utf8');

let pass = 0, fail = 0;
function ok(cond, name) { if (cond) { pass++; } else { fail++; console.log('✗ ' + name); } }

// 取出 BACK_JS = "..." + "..." ...; 按 Java 规则拼起来
const m = src.match(/String BACK_JS\s*=\s*([\s\S]*?);\s*\r?\n/);
ok(!!m, 'MainActivity 里有 BACK_JS');
const BS = String.fromCharCode(92);
const parts = [];
const re = /"((?:[^"\\]|\\.)*)"/g;
let x;
while (m && (x = re.exec(m[1]))) {
    let s = '';
    for (let i = 0; i < x[1].length; i++) {
        const c = x[1][i];
        if (c === BS) { const n = x[1][++i]; s += n === 'n' ? '\n' : n === 't' ? '\t' : n; } else s += c;
    }
    parts.push(s);
}
const js = parts.join('');
ok(js.length > 100, 'BACK_JS 拼出来了');
ok(!/(^|[^:'"])\/\//.test(js), 'BACK_JS 里没有 // 注释(拼成一行会把后面全注释掉)');
ok(!/\/\*/.test(js), 'BACK_JS 里没有 /* */ 注释');
let parsed = true;
try { new vm.Script(js); } catch (e) { parsed = false; console.log('  语法错误:', e.message); }
ok(parsed, 'BACK_JS 能解析');

// 旧版能不能解析(对照:确认测试本身能认出那种错)
const legacy = '(function() {' + '  try {' + '    // 1. 关闭选集弹窗' + '    return 1;' + '  } catch(e) { return 0; }' + '})()';
let legacyBroken = false;
try { new vm.Script(legacy); } catch (e) { legacyBroken = true; }
ok(legacyBroken, '对照:旧版那种写法确实解析不了');

function run(win) {
    const ctx = vm.createContext({ window: win });
    for (const k of Object.keys(win)) ctx[k] = win[k];
    return vm.runInContext(js, ctx);
}
if (parsed) {
    // 1. 网页定义了 __dgAppBack → 用它的结果
    ok(run({ __dgAppBack: () => 'handled' }) === 'handled', '__dgAppBack → handled');
    ok(run({ __dgAppBack: () => 'exit' }) === 'exit', '__dgAppBack → exit');
    ok(run({ __dgAppBack: () => undefined }) === '', '__dgAppBack 没返回 → 空(App 按历史退)');
    ok(run({ __dgAppBack: () => { throw new Error('x'); } }) === 'history', '__dgAppBack 出错 → history');
    // 2. 旧约定 vueApp
    let closed = 0, home = 0;
    ok(run({ vueApp: { showDetail: true, closeDetail: () => closed++, searched: true, goHome: () => home++ } }) === 'handled' && closed === 1 && home === 0, 'vueApp.showDetail → closeDetail');
    ok(run({ vueApp: { showDetail: false, closeDetail: () => closed++, searched: true, goHome: () => home++ } }) === 'handled' && home === 1, 'vueApp.searched → goHome');
    ok(run({ vueApp: { showDetail: false, searched: false } }) === 'exit', 'vueApp 没东西可关 → exit');
    // 全屏的播放器先退全屏
    let cancelled = 0;
    ok(run({ vueApp: { showDetail: true, closeDetail: () => { } }, dp: { fullScreen: { cancel: () => cancelled++ } } }) === 'handled' && cancelled === 1, '播放器全屏时先退全屏');
    // 3. 什么都没有(登录页 / 出错页 / 还没加载出来)→ history
    ok(run({}) === 'history', '网页没有接口 → history');
    // 4. 电视版的真壳:core.js 的 __dgAppBack 优先于 vueApp
    ok(run({ __dgAppBack: () => 'handled', vueApp: { showDetail: false, searched: false } }) === 'handled', '__dgAppBack 优先于 vueApp');
}

// 原生那边:返回键不能再靠重写 onBackPressed()(安卓 16 / targetSdk 36 起系统不调它)
ok(!/void onBackPressed\s*\(/.test(src), '没有重写 onBackPressed()');
ok(/getOnBackPressedDispatcher\(\)\.addCallback/.test(src), '用 OnBackPressedCallback');
ok(/addJavascriptInterface\(new AppInterface\(\), "DgApp"\)/.test(src), '注入 window.DgApp(网页靠它认出新版 App)');

// 电视版:core.js 定义 __dgAppBack、按有没有 DgApp 认旧版
const core = fs.readFileSync(path.join(root, 'public/tv/core.js'), 'utf8');
ok(/window\.__dgAppBack\s*=/.test(core), 'tv/core.js 定义 __dgAppBack');
ok(/TV\.noBackKey\s*=\s*!!window\.AndroidFullscreen\s*&&\s*!window\.DgApp/.test(core), 'tv/core.js 认旧版 App');

console.log(`apk-back-test: ${pass} pass, ${fail} fail`);
process.exit(fail ? 1 : 0);
