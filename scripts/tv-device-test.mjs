#!/usr/bin/env node
// 电视版真机冒烟测试:adb 连电视盒子 / Google TV,装着「E视界 调试」(debug 包,包名 com.ednovas.donguatv.debug,WebView 可远程调试)。
// 按真遥控器键(adb input keyevent)走一遍:开 App → 首页方向键 → 搜索 → 结果 → 详情 → 播放(画面时间真在走)→ 控制栏 → 下一集
// → 主页键(退到桌面声音要停)→ 回到 App → 一路按返回直到退出。每一步截屏,出错的那步停下。
//
//   node scripts/tv-device-test.mjs --serial 192.168.4.26:38885
//   可选:--pkg 包名(默认 com.ednovas.donguatv.debug)  --q 搜索首字母(默认 QYN)  --out 截图目录  --url 换成别的地址(比如局域网里的开发服务器)
//
// 打 debug 包:见 android-build-ci 记的本机打包流程,gradlew assembleDebug;android/app/build.gradle 的 debug 加了 .debug 后缀,能和正式版并存。
// 电视上第一次连:设置 → 系统 → 关于 → 连按「Android TV OS 版本」7 次 → 开发者选项 → 打开 USB 调试 / 无线调试。
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const args = {};
for (let i = 2; i < process.argv.length; i++) { const a = process.argv[i]; if (a.startsWith('--')) { const v = process.argv[i + 1]; if (v && !v.startsWith('--')) { args[a.slice(2)] = v; i++; } else args[a.slice(2)] = true; } }
const SERIAL = args.serial || process.env.TV_SERIAL || '';
const PKG = args.pkg || 'com.ednovas.donguatv.debug';
const ACT = PKG + '/com.ednovas.donguatv.MainActivity';
const Q = String(args.q || 'QYN').toUpperCase();
const PICK = String(args.pick || '庆余年');   // 联想 / 结果里优先选含这几个字的(多线路、多集,换线路 / 下一集那几步才测得到)
const PORT = +(args.port || 9334);
const OUT = args.out || path.join(os.tmpdir(), 'tv-device-test', new Date().toISOString().replace(/[:.]/g, '-'));
const ADB = process.env.ADB || path.join(process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData/Local'), 'Android/Sdk/platform-tools', process.platform === 'win32' ? 'adb.exe' : 'adb');
fs.mkdirSync(OUT, { recursive: true });

const sleep = ms => new Promise(r => setTimeout(r, ms));
const adb = (...a) => execFileSync(ADB, (SERIAL ? ['-s', SERIAL] : []).concat(a), { encoding: 'utf8', maxBuffer: 64 << 20, timeout: 60000 }).trim();
const KEY = { up: 19, down: 20, left: 21, right: 22, ok: 23, back: 4, home: 3, menu: 82 };
async function key(name, n = 1) { for (let i = 0; i < n; i++) { adb('shell', 'input', 'keyevent', String(KEY[name])); await sleep(350); } }
let shotN = 0;
function shot(name) {
    const f = path.join(OUT, String(++shotN).padStart(2, '0') + '-' + name + '.png');
    try { fs.writeFileSync(f, execFileSync(ADB, (SERIAL ? ['-s', SERIAL] : []).concat(['exec-out', 'screencap', '-p']), { maxBuffer: 64 << 20, timeout: 30000 })); } catch (e) { return '(截屏失败 ' + e.message + ')'; }
    return f;
}
function resumedActivity() {
    const s = adb('shell', 'dumpsys', 'activity', 'activities');
    const m = s.match(/(?:topResumedActivity|mResumedActivity|ResumedActivity)[:=]\s*ActivityRecord\{[^}]*?\s(\S+\/\S+)/);
    return m ? m[1] : '';
}

// ---------- CDP(连 App 里 WebView 的 DevTools)----------
const errors = [];
let ws = null, wsUrl = '', cid = 0;
const pending = new Map();
async function connect() {
    for (let i = 0; i < 60; i++) {
        try {
            const list = await (await fetch('http://127.0.0.1:' + PORT + '/json')).json();
            const page = list.find(p => p.type === 'page' && /\/tv\//.test(p.url)) || list.find(p => p.type === 'page');
            if (page) {
                if (ws && wsUrl === page.webSocketDebuggerUrl && ws.readyState === 1) return;
                if (ws) try { ws.close(); } catch (e) { }
                wsUrl = page.webSocketDebuggerUrl;
                ws = new WebSocket(wsUrl);
                await new Promise((r, j) => { ws.onopen = r; ws.onerror = j; });
                ws.onmessage = ev => {
                    const m = JSON.parse(ev.data);
                    if (m.id && pending.has(m.id)) { pending.get(m.id)(m); pending.delete(m.id); return; }
                    if (m.method === 'Runtime.exceptionThrown') errors.push('[异常] ' + ((m.params.exceptionDetails.exception || {}).description || m.params.exceptionDetails.text).split('\n')[0]);
                    if (m.method === 'Runtime.consoleAPICalled' && m.params.type === 'error') errors.push('[console.error] ' + m.params.args.map(a => a.value != null ? a.value : a.description || '').join(' ').slice(0, 200));
                };
                ws.onclose = () => { ws = null; };
                await send('Runtime.enable');
                return;
            }
        } catch (e) { }
        await sleep(500);
    }
    throw new Error('连不上 WebView 的 DevTools(App 是 debug 包吗?)');
}
function send(method, params) { return new Promise((r, j) => { const i = ++cid; const t = setTimeout(() => { pending.delete(i); j(new Error('CDP 超时 ' + method)); }, 20000); pending.set(i, m => { clearTimeout(t); r(m); }); ws.send(JSON.stringify({ id: i, method, params })); }); }
async function js(expr) {
    for (let k = 0; k < 3; k++) {
        try {
            if (!ws || ws.readyState !== 1) await connect();
            const res = await send('Runtime.evaluate', { expression: '(function(){' + expr + '})()', returnByValue: true });
            if (res.result && res.result.exceptionDetails) return { __err: res.result.exceptionDetails.exception ? res.result.exceptionDetails.exception.description : res.result.exceptionDetails.text };
            return res.result && res.result.result ? res.result.result.value : undefined;
        } catch (e) { ws = null; await sleep(800); }
    }
    return { __err: 'evaluate 失败' };
}
async function waitFor(expr, ms, label) {
    const end = Date.now() + ms; let last;
    while (Date.now() < end) { last = await js(expr); if (last && !last.__err) return last; await sleep(700); }
    throw new Error('等不到:' + label + (last && last.__err ? '(' + last.__err + ')' : ''));
}
// 当前屏幕 / 焦点 / 焦点在不在画面里
const STATE = `var s=TV.current(),f=TV.focused(),r=f&&f.getBoundingClientRect();
return {scr:s&&s.name,stack:TV.stack().map(function(x){return x.name}),
 focus:f?(f.className+' '+(f.textContent||'').replace(/\\s+/g,' ').slice(0,30)):null,
 inView:!!(r&&r.width>0&&r.left>=-2&&r.top>=-2&&r.right<=innerWidth+2&&r.bottom<=innerHeight+2)};`;
const state = () => js(STATE);
// 模拟器(ro.kernel.qemu=1):安卓 7.1 电视镜像的 audioserver 一放声音就崩(AudioTrackShared Assertion failed),播放时钟走不动 ——
// 那里只能查「解码帧数在涨、没报错」,真机上查 currentTime 真在走
let EMU = false;
const PROG = 'var v=TV.$(".ply-v");return v?{t:v.currentTime,d:v.webkitDecodedFrameCount||0,p:v.paused,e:v.error&&v.error.code,w:v.videoWidth,h:v.videoHeight}:null';
async function waitPlaying(ms, label) {
    if (!EMU) return waitFor('var v=TV.$(".ply-v");return v&&v.currentTime>1&&!v.paused', ms, label);
    const d0 = (await js(PROG) || {}).d || 0;   // 换集时新的媒体管线会从 0 重新数
    return waitFor('var v=TV.$(".ply-v"),d=v&&(v.webkitDecodedFrameCount||0);return v&&!v.error&&(' + d0 + '>d?d>30:d>' + (d0 + 30) + ')', ms, label + '(模拟器:再解出 30 帧)');
}
const moved = (a, b) => EMU ? b.d - a.d : b.t - a.t;   // 真机:秒;模拟器:帧
const TV_fmt = s => Math.floor(s / 60) + ':' + String(Math.floor(s % 60)).padStart(2, '0');

// ---------- 步骤 ----------
const results = [];
let stepName = '';
async function step(name, fn) {
    stepName = name;
    const t0 = Date.now(), e0 = errors.length;
    try {
        const note = await fn();
        const f = shot(name.replace(/[\\/:*?"<>|\s]+/g, '_'));
        results.push({ name, ok: true, ms: Date.now() - t0, note: note || '', shot: f, errs: errors.slice(e0) });
        console.log('  ✓ ' + name + (note ? '  — ' + note : '') + '  (' + ((Date.now() - t0) / 1000).toFixed(1) + 's)');
        return true;
    } catch (e) {
        const f = shot('FAIL-' + name.replace(/[\\/:*?"<>|\s]+/g, '_'));
        const st = await state().catch(() => null);
        results.push({ name, ok: false, ms: Date.now() - t0, note: e.message, shot: f, state: st, errs: errors.slice(e0) });
        console.log('  ✗ ' + name + '  — ' + e.message + '\n    状态:' + JSON.stringify(st) + '\n    截图:' + f);
        return false;
    }
}
const expectScr = async (name, ms = 8000) => waitFor('var s=TV.current();return s&&s.name===' + JSON.stringify(name) + '&&s.name', ms, '屏幕变成 ' + name);

// 步骤之间传的东西
let GUEST = false, N_LINES = 0, DETAIL_LINE = -1, SPEED = false, PLAYER_SWITCHED = false, RESUME = null, WORK_TITLE = '';
// 直播页(都限定在 [data-scr=live] 里:点播播放器也有 .ply-v)
const LIVE_PLAYING = `var e=TV.$('[data-scr=live]'),v=e&&TV.$('.ply-v',e),s=TV.play.status(),wt=e?TV.$('.ply-wait-t',e).textContent:'';if(e&&/放不了|没有可用的源/.test(wt))return {fail:wt};return v&&s&&s.live&&s.started&&!v.paused&&!v.error&&v.readyState>=2&&{t:v.currentTime,d:v.webkitDecodedFrameCount||0,w:v.videoWidth,h:v.videoHeight,name:TV.$('.lvp-name',e).textContent,line:TV.$('.lvp-src',e).textContent}`;
const LIVE_PROG = `var e=TV.$('[data-scr=live]'),v=e&&TV.$('.ply-v',e);return v?{t:v.currentTime,d:v.webkitDecodedFrameCount||0,p:v.paused}:null`;
// 等直播台出画面:放不了 / 45 秒没起来 → ↓ 换下一个台,最多换 3 次;返回 {ok, name, tried}
async function livePlay() {
    const tried = [];
    for (let k = 0; k < 4; k++) {
        const r = await waitFor(LIVE_PLAYING, 45000, '直播出画面').catch(e => ({ fail: e.message }));
        const name = await js(`return TV.$('[data-scr=live] .lvp-name').textContent`);
        if (!r.fail) {
            const a = await js(LIVE_PROG); await sleep(8000); const b = await js(LIVE_PROG);
            if (EMU ? moved(a, b) >= 40 : moved(a, b) >= 5) return { ok: true, name, r, tried, dt: moved(a, b) };
            tried.push(name + '(8 秒只走了 ' + moved(a, b).toFixed(1) + ')');
        } else tried.push(name + '(' + r.fail + ')');
        await key('down');   // 直播页上 ↓ = 下一个台
    }
    return { ok: false, tried };
}

async function main() {
    if (SERIAL && SERIAL.indexOf(':') > 0) { try { execFileSync(ADB, ['connect', SERIAL], { encoding: 'utf8', timeout: 15000 }); } catch (e) { } }
    console.log('设备:' + adb('shell', 'getprop', 'ro.product.model') + ' · Android ' + adb('shell', 'getprop', 'ro.build.version.release'));
    const wv = (adb('shell', 'dumpsys', 'webviewupdate').match(/Current WebView package \(name, version\): \(([^)]+)\)/) || [])[1];
    try { EMU = adb('shell', 'getprop', 'ro.kernel.qemu') === '1'; } catch (e) { }
    console.log('WebView:' + (wv || '?(安卓 7 读不到,看「启动 App」那行)') + ' · 包:' + PKG + ' · 截图:' + OUT + '\n');

    let ok = await step('启动 App', async () => {
        adb('shell', 'am', 'force-stop', PKG);
        adb('shell', 'am', 'start', '-n', ACT);
        let pid = '';
        for (let i = 0; i < 40 && !pid; i++) { await sleep(500); try { pid = adb('shell', 'pidof', PKG); } catch (e) { } }
        if (!pid) throw new Error('App 没起来');
        // 偶尔起来了却被桌面盖住(WebView 刚自动更新过 / 屏保):不在前台就再拉一次
        for (let i = 0; i < 3 && resumedActivity().indexOf(PKG + '/') !== 0; i++) { await sleep(2000); adb('shell', 'am', 'start', '-n', ACT); }
        execFileSync(ADB, (SERIAL ? ['-s', SERIAL] : []).concat(['forward', 'tcp:' + PORT, 'localabstract:webview_devtools_remote_' + pid.split(/\s+/)[0]]));
        await connect();
        if (args.url) { await js('location.href=' + JSON.stringify(args.url) + ';return 1'); await sleep(1500); ws = null; await connect(); }
        const v = await waitFor('return window.TV&&TV.current()&&TV.current().name', 30000, '电视版启动(TV.current())');
        const app = await js('return {dgApp:!!window.DgApp,ver:window.DgApp&&DgApp.version&&DgApp.version(),noBackKey:TV.noBackKey,url:location.href,chrome:(navigator.userAgent.match(RegExp("Chrome.[0-9.]+"))||[""])[0]}');
        if (v !== 'home') throw new Error('起来的是「' + v + '」不是首页' + (v === 'login' ? '(要先在电视上登录调试版)' : ''));
        return 'App ' + app.ver + ' · WebView ' + app.chrome + ' · ' + app.url;
    });
    if (!ok) return;

    await step('首页:海报出来', async () => {
        const n = await waitFor('var n=TV.$$(\'[data-scr="home"] .card\').length;return n>=6&&n', 30000, '首页至少 6 张海报');
        return n + ' 张';
    });

    await step('首页:方向键走海报,焦点一直在画面里', async () => {
        const seen = [];
        for (const k of ['down', 'right', 'right', 'down', 'down', 'left', 'up', 'up', 'up']) {
            await key(k); await sleep(250);
            const s = await state();
            if (!s.focus) throw new Error('按 ' + k + ' 后没有焦点');
            if (!s.inView) throw new Error('按 ' + k + ' 后焦点跑出画面:' + s.focus);
            seen.push(s.focus.split(' ').slice(0, 2).join(' '));
        }
        const s = await state();
        if (!/\btab\b/.test(s.focus)) throw new Error('上到顶没回到顶栏:' + s.focus);
        return '';
    });

    ok = await step('进搜索(顶栏「搜索」+ OK)', async () => {
        await js('var t=TV.$(\'.tab[data-tab="search"]\');TV.focus(t);return 1');
        await key('ok');
        await expectScr('search');
    });
    if (!ok) return;

    await step('搜索:打首字母 ' + Q + ' 出联想', async () => {
        adb('shell', 'input', 'text', Q);
        const n = await waitFor('var a=TV.$$(\'[data-scr="search"] .sug-wait .sl-i\');return a.length&&a.map(function(x){return x.getAttribute("data-w")}).slice(0,3).join(" / ")', 20000, '联想列表');
        return n;
    });

    ok = await step('搜索:选第一个联想,出结果', async () => {
        await js(`var a=TV.$$('[data-scr="search"] .sug-wait .sl-i'),p=null;for(var i=0;i<a.length&&!p;i++)if((a[i].getAttribute('data-w')||'').indexOf(${JSON.stringify(PICK)})>=0)p=a[i];TV.focus(p||a[0]||TV.$('[data-scr="search"] .sl-go'));return 1`);
        await key('ok');
        const n = await waitFor('var t=TV.$(\'[data-scr="search"] .sres-t .dim\');return t&&/共/.test(t.textContent)&&t.textContent', 60000, '搜索结果(「共 N 部」)');
        return n;
    });
    if (!ok) return;

    // 打开一部片直接开播(app.js TV.openWork 带 autoplay);返回键回到详情页挑集数、换线路
    ok = await step('结果第一部 → 直接开播,返回到详情有线路', async () => {
        await js(`var a=TV.$$('[data-scr="search"] .card'),p=null;for(var i=0;i<a.length&&!p;i++)if((a[i].textContent||'').indexOf(${JSON.stringify(PICK)})>=0)p=a[i];TV.focus(p||a[0]);return 1`);
        await key('ok');
        await expectScr('player', 20000);
        await key('back');
        await expectScr('detail', 8000);
        const r = await waitFor('var e=TV.$(\'[data-scr="detail"]\'),w=TV.$(".dt-warn",e),p=TV.$(\'[data-act="play"]\',e);return w?{warn:w.textContent}:p?{play:p.textContent,eps:TV.$$(".ep",e).length}:null', 30000, '播放按钮或提示');
        if (r.warn) throw new Error('详情页说:' + r.warn);
        return '直接开播 → 返回详情 · ' + r.play + (r.eps ? ' · ' + r.eps + ' 集' : '');
    });
    if (!ok) return;

    // ---- 详情页换线路:线路按钮 → 面板 → 方向键走到一条测过速、能用的别的线路 → OK ----
    await step('详情:换线路(选一条测过速的)', async () => {
        await sleep(4000);   // 详情页头 3.5 秒可能自己换到测速最好的线路
        const env = await js(`var w=TV.current().params.work;return {n:w.lines.length,guest:!!(TV.api.isGuest&&TV.api.isGuest())}`);
        GUEST = env.guest; N_LINES = env.n;
        if (env.n < 2) return '只有 ' + env.n + ' 条线路,跳过';
        await js(`TV.focus(TV.$('[data-scr="detail"] [data-act="play"]'));return 1`);
        await key('right', 2);
        const f = await js(`var f=TV.focused();return f&&f.getAttribute('data-act')`);
        if (f !== 'lines') throw new Error('从播放按钮右移两下没到「线路」按钮:' + f);
        await key('ok');
        const on = await waitFor(`var p=TV.$('.lyr.lp'),f=TV.focused();if(!p||!f||!p.contains(f))return null;var o=TV.$('.lp-i.on',p);return {on:o?+o.getAttribute('data-l'):-1,rows:TV.$$('.lp-i',p).length}`, 4000, '线路面板');
        const pick = await waitFor(`var p=TV.$('.lyr.lp');if(!p)return null;var w=TV.current().params.work,o=TV.$('.lp-i.on',p),on=o?+o.getAttribute('data-l'):-1,T=-1,sc=1e9;for(var i=0;i<w.lines.length;i++){var l=w.lines[i];if(i===on||l.kz||l.test==='kz'||!l.test||l.srvOnly||!(l.latency<9000)||TV.api.hdLocked(l))continue;var s=(l.test==='direct'?0:5000)+l.latency;if(s<sc){sc=s;T=i;}}return T>=0&&{T:T,name:w.lines[T].name,ms:w.lines[T].latency}`, 45000, '一条测过速、能用的别的线路').catch(() => null);
        if (!pick) { await key('back'); return '别的线路都没测出来能用,跳过'; }
        for (let i = 0; i < 40; i++) {   // 面板 4 条一行:按格子在屏幕上的位置一步步走(每 1.5 秒重画一次,每步现看)
            const dir = await js(`var f=TV.focused(),t=TV.$('.lyr.lp .lp-i[data-l="${pick.T}"]');if(!f||!t||f===t)return '';var a=f.getBoundingClientRect(),b=t.getBoundingClientRect();return b.top>a.bottom-4?'down':b.bottom<a.top+4?'up':b.left>a.left?'right':'left'`);
            if (!dir) break;
            await key(dir);
        }
        const at = await js(`var f=TV.focused();return f&&f.getAttribute('data-l')`);
        if (+at !== pick.T) throw new Error('方向键没走到第 ' + (pick.T + 1) + ' 条(停在 ' + at + ')');
        await key('ok');
        await waitFor(`var s=TV.current(),w=s.params.work,d=s.el,b=TV.$('[data-act=lines]',d);if(s.name!=='detail'||TV.$('.lyr.lp')||TV.$('.dt-eps .loading',d))return null;return b.textContent.indexOf('线路:'+w.lines[${pick.T}].name)===0&&b.textContent`, 25000, '线路按钮换成「' + pick.name + '」');
        DETAIL_LINE = pick.T;
        return '第 ' + (on.on + 1) + ' 条 → 第 ' + (pick.T + 1) + ' 条「' + pick.name + '」' + pick.ms + 'ms' + (GUEST ? ' · 游客' : '');
    });

    ok = await step('播放:画面时间在走', async () => {
        await js('TV.focus(TV.$(\'[data-scr="detail"] [data-act="play"]\'));return 1');
        await key('ok');
        await expectScr('player', 15000);
        await waitPlaying(60000, '开始播放(currentTime>1)');
        const a = await js(PROG);
        await sleep(8000);
        const b = await js(PROG), ttl = await js('return TV.$(".ply-ttl").textContent');
        if (b.e) throw new Error('video.error = ' + b.e);
        if (EMU ? moved(a, b) < 40 : moved(a, b) < 5) throw new Error('8 秒只走了 ' + moved(a, b).toFixed(1) + (EMU ? ' 帧' : ' 秒') + '(卡住了?)');
        if (!b.w) throw new Error('没有画面(videoWidth=0)');
        const st = await js(`var s=TV.play.status();return {line:s&&s.line,title:TV.current().params.work.title}`);
        WORK_TITLE = st.title;
        const lineNote = DETAIL_LINE >= 0 && st.line !== DETAIL_LINE ? ' · 选的第 ' + (DETAIL_LINE + 1) + ' 条放不了,自动换到第 ' + (st.line + 1) + ' 条' : '';
        return ttl + ' · ' + b.w + 'x' + b.h + ' · 8 秒' + (EMU ? '解码 ' + moved(a, b) + ' 帧(模拟器只查解码)' : '走了 ' + moved(a, b).toFixed(1) + ' 秒') + lineNote;
    });
    if (!ok) return;

    // ---- 倍速(游客锁着):↓ 控制栏 → 倍速 → OK 进到「正常」→ →→ 1.5x → OK → 返回收起 ----
    if (!GUEST) await step('控制栏:倍速 1.5x', async () => {
        await key('down');
        await waitFor(`var p=TV.$('.lyr.pnl'),f=TV.focused();return p&&f&&p.contains(f)`, 4000, '控制栏');
        await js(`TV.focus(TV.$('.lyr.pnl .pnl-tab[data-t="speed"]'));return 1`);
        await key('ok'); await key('right', 2); await key('ok');
        await waitFor(`var v=TV.$('.ply-v',TV.current().el);return v.playbackRate===1.5`, 3000, '倍速变成 1.5');
        await key('back');
        await waitFor(`return !TV.$('.lyr.pnl')`, 4000, '返回收起控制栏');
        SPEED = true;
        return '1.5x';
    });

    await step('控制栏:↓ 打开', async () => {
        await waitFor(`return !TV.$('.lyr.pnl')&&!TV.$('.lyr.mnu')`, 5000, '前一个弹层收掉');
        await key('down');
        await waitFor('return TV.$(".ply").classList.contains("pnl-on")&&TV.focused()&&TV.focused().textContent', 4000, '控制栏');
        return (await js('return TV.$$(".pnl-tab").map(function(x){return x.textContent}).join(" · ")'));
    });

    const hasNext = await js('return !!TV.$(\'.pnl-tab[data-t="next"]\')');
    if (hasNext) {
        await step('控制栏:下一集', async () => {
            const t0 = await js('return TV.$(".ply-ttl").textContent');
            await js('TV.focus(TV.$(\'.pnl-tab[data-t="next"]\'));return 1');
            await key('ok');
            await waitFor('return TV.$(".ply-ttl").textContent!==' + JSON.stringify(t0) + '&&TV.$(".ply-ttl").textContent', 10000, '标题换到下一集');
            await waitPlaying(60000, '下一集开始播放');
            const rate = await js(`return TV.$('.ply-v',TV.current().el).playbackRate`);
            if (SPEED && rate !== 1.5) throw new Error('换到下一集后倍速丢了(画面是 ' + rate + 'x,控制栏还写着 1.5x)');
            return t0 + ' → ' + (await js('return TV.$(".ply-ttl").textContent')) + (SPEED ? ' · 倍速还是 1.5x' : '');
        });
    } else {
        await step('控制栏:返回键收起', async () => {
            await key('back');
            await waitFor('return !TV.$(".ply").classList.contains("pnl-on")&&TV.current().name==="player"', 4000, '控制栏收起、还在播放页');
        });
    }

    // ---- 播放器里换线路:↓ → 「线路」标签 → ↓ 进到当前线路 → 走到别的线路 → OK;要同一集、接着刚才的位置、倍速不丢 ----
    if (N_LINES >= 2) await step('控制栏:换线路(同一集、接着播)', async () => {
        await waitFor(`return !TV.$('.lyr.pnl')&&!TV.$('.lyr.mnu')`, 5000, '前一个弹层收掉');
        await key('down');
        await waitFor(`var p=TV.$('.lyr.pnl'),f=TV.focused();return p&&f&&p.contains(f)`, 4000, '控制栏');
        const off = await js(`var tabs=TV.$$('.lyr.pnl .pnl-tab'),a=tabs.indexOf(TV.focused()),b=-1;for(var i=0;i<tabs.length;i++)if(tabs[i].getAttribute('data-t')==='lines')b=i;return {a:a,b:b}`);
        if (off.b < 0) { await key('back'); return '控制栏没有「线路」,跳过'; }
        if (off.b !== off.a) await key(off.b > off.a ? 'right' : 'left', Math.abs(off.b - off.a));
        const pick = await js(`var st=TV.play.status(),w=TV.current().params.work,nm=w.lines[st.line].eps[st.ep].name,K=-1,sc=1e9;for(var i=0;i<w.lines.length;i++){var l=w.lines[i];if(i===st.line||l.kz||l.test==='kz'||!l.test||l.srvOnly||!(l.latency<9000)||TV.api.hdLocked(l)||TV.api.hasEp(l,nm)===false)continue;var s=(l.test==='direct'?0:5000)+l.latency;if(s<sc){sc=s;K=i;}}return {K:K,cur:st.line,name:K>=0?w.lines[K].name:''}`);
        if (!pick || pick.K < 0) { await key('back'); return '没有别的能用、也有这一集的线路,跳过'; }
        await key('down');   // 标签上 ↓ = 进到当前线路那个按钮(OK 是铺满屏幕展开)
        let cur = +(await js(`var f=TV.focused();return f&&f.getAttribute('data-line')`));
        if (cur !== pick.K) await key(pick.K > cur ? 'right' : 'left', Math.abs(pick.K - cur));
        cur = +(await js(`var f=TV.focused();return f&&f.getAttribute('data-line')`));
        if (cur !== pick.K) throw new Error('没走到第 ' + (pick.K + 1) + ' 条线路的按钮(停在 ' + (cur + 1) + ')');
        const b0 = await js(`var e=TV.current().el,v=TV.$('.ply-v',e),st=TV.play.status(),w=TV.current().params.work,ep=w.lines[st.line].eps[st.ep];return {t:v.currentTime,url:st.url,line:st.line,epKey:TV.api._pure.epMatchKey(ep.name),ep:ep.name}`);
        await key('ok');
        await waitFor(`var st=TV.play.status();return st&&!st.idle&&st.url!==${JSON.stringify(b0.url)}`, 30000, '换到别的线路');
        await waitPlaying(90000, '新线路开始播放');
        const c = await js(`var e=TV.current().el,v=TV.$('.ply-v',e),st=TV.play.status(),w=TV.current().params.work,ep=w.lines[st.line].eps[st.ep];return {line:st.line,ep:ep.name,same:TV.api._pure.epMatchKey(ep.name)===${JSON.stringify(b0.epKey)},t:v.currentTime,rate:v.playbackRate}`);
        PLAYER_SWITCHED = c.line !== b0.line;
        if (!c.same) throw new Error('换线路后集数变了:' + b0.ep + ' → ' + c.ep);
        if (b0.t > 5 && (c.t < b0.t - 5 || c.t > b0.t + 60)) throw new Error('换线路后位置不对:' + b0.t.toFixed(0) + ' 秒 → ' + c.t.toFixed(0) + ' 秒');
        if (SPEED && c.rate !== 1.5) throw new Error('换线路后倍速丢了(画面是 ' + c.rate + 'x,控制栏还写着 1.5x)');
        return '第 ' + (b0.line + 1) + ' 条 → 第 ' + (c.line + 1) + ' 条' + (c.line !== pick.K ? '(选的第 ' + (pick.K + 1) + ' 条放不了,自动又换了)' : '「' + pick.name + '」') + ' · ' + c.ep + ' · ' + b0.t.toFixed(0) + 's → ' + c.t.toFixed(0) + 's';
    });

    // ---- 存进度:跳到 200 秒,等 15 秒一次的自动保存(进度 ≤60 秒不存)----
    await step('播放:跳到 200 秒,进度存进历史', async () => {
        const d = await js(`var v=TV.$('.ply-v',TV.current().el);if(!(v.duration>600))return v.duration;v.currentTime=200;return v.duration`);
        if (!(d > 600)) return '这集太短(' + d + ' 秒),跳过';
        await waitFor(`var v=TV.$('.ply-v',TV.current().el);return !v.seeking&&v.readyState>=3&&v.currentTime>150&&v.currentTime`, 30000, '跳到 200 秒');
        // 要等跳过去以后的那次自动保存(15 秒一次):历史里可能还留着之前看的那条线路 / 那一集的进度(打开直接开播会接着上次的位置放),
        //   >120 秒不够,还要和现在的位置对得上
        const r = await waitFor(`var w=TV.current().params.work,st=TV.play.status(),lw=TV.api.lastWatch(w),v=TV.$('.ply-v',TV.current().el);return lw&&lw.time>150&&Math.abs(lw.time-v.currentTime)<40&&{lw:lw,key:w.lines[st.line].key}`, 30000, '自动保存(历史里是跳过去以后的进度)');
        if (r.lw.lineKey !== r.key) throw new Error('历史里记的线路不是正在播的这条:' + r.lw.lineKey + ' ≠ ' + r.key);
        RESUME = { title: WORK_TITLE, ep: r.lw.epName };
        return (r.lw.epName || '电影') + ' · ' + TV_fmt(r.lw.time);
    });

    await step('主页键:退到桌面,声音停', async () => {
        await key('home'); await sleep(3000);
        const act = resumedActivity();
        if (act.indexOf(PKG + '/') === 0) throw new Error('按主页键后前台还是 App:' + act);
        const a = await js(PROG);
        await sleep(4000);
        const b = await js(PROG);
        if (a && b && !b.p && moved(a, b) > (EMU ? 20 : 2)) throw new Error('退到桌面后视频还在播(4 秒走了 ' + moved(a, b).toFixed(1) + (EMU ? ' 帧' : ' 秒') + ',声音会继续)');
        return '前台:' + act + ' · paused=' + (b && b.p);
    });

    await step('回到 App:还在播放页', async () => {
        adb('shell', 'am', 'start', '-n', ACT); await sleep(2500);
        const act = resumedActivity();
        if (act.indexOf(PKG + '/') !== 0) throw new Error('App 没回到前台:' + act);
        const s = await state();
        if (s.scr !== 'player') throw new Error('回来不是播放页:' + JSON.stringify(s.stack));
        return s.stack.join(' > ');
    });

    await step('返回:播放 → 详情', async () => {
        await key('back');
        let s = await state();
        if (s.scr === 'player') { await key('back'); s = await state(); }   // 第一下可能是收起控制栏
        await expectScr('detail', 5000);
        // 播放器里换过线路:详情页的「线路」按钮 / 「继续」要跟着换(否则按继续又回到刚换掉的旧线路)
        const r = await waitFor(`var w=TV.current().params.work,lw=TV.api.lastWatch(w),d=TV.current().el,b=TV.$('[data-act=lines]',d),p=TV.$('[data-act=play]',d),hn='';if(!b||!p)return null;for(var i=0;i<w.lines.length;i++)if(lw&&w.lines[i].key===lw.lineKey)hn=w.lines[i].name;return {hist:hn,btn:b.textContent,play:p.textContent}`, 4000, '详情页按钮');
        if (PLAYER_SWITCHED && r.hist && r.btn.indexOf('线路:' + r.hist) !== 0) throw new Error('详情页没跟上播放器里换的线路:按钮还是「' + r.btn + '」,刚才播的是「' + r.hist + '」(按「继续」会回到旧线路)');
        return (await state()).stack.join(' > ') + ' · ' + r.play + ' · ' + r.btn;
    });
    await step('返回:详情 → 搜索结果', async () => {
        await key('back'); await expectScr('search', 5000);
        if (!(await js('return !!TV.$(\'[data-scr="search"] .card\')'))) throw new Error('搜索结果没了');
    });
    await step('返回:搜索结果 → 联想', async () => {
        await key('back'); await sleep(800);
        const r = await js('return {scr:TV.current().name,cards:!!TV.$(\'[data-scr="search"] .card\')}');
        if (r.scr !== 'search' || r.cards) throw new Error(JSON.stringify(r));
    });
    await step('返回:搜索 → 首页', async () => { await key('back'); await expectScr('home', 5000); });

    // ---- 继续观看:首页第一张是刚看的那集 → OK → 自动从存的位置接着播 → 返回回首页,焦点停在那张卡上 ----
    if (GUEST) {
        await step('首页:游客没有「继续观看」(设计如此)', async () => {
            if (await js(`return !!TV.$('[data-scr="home"] .row[data-row="hist"]')`)) throw new Error('游客也出现了继续观看');
        });
    } else if (RESUME) {
        await step('首页:继续观看第一张是刚看的', async () => {
            const r = await waitFor(`var r=TV.$('[data-scr="home"] .row[data-row="hist"]');if(!r||!r._items||!r._items.length)return null;var it=r._items[0],c=TV.$('.card[data-i="0"]',r),s=c&&TV.$('.sub',c);return {title:it.title,ep:it.hist&&it.hist.episode,sub:s&&s.textContent}`, 6000, '继续观看这一排');
            if (r.title !== RESUME.title) throw new Error('第一张是「' + r.title + '」,刚看的是「' + RESUME.title + '」');
            if (RESUME.ep && r.ep !== RESUME.ep) throw new Error('第一张记的是 ' + r.ep + ',刚看的是 ' + RESUME.ep);
            return r.title + ' · ' + r.sub;
        });
        await step('继续观看 → 从上次的位置接着播', async () => {
            const sv = await js(`var h=TV.api.historyItems()[0],k=TV.api.progressKey(h.name,h.episode,!h.episode),p=TV.store.get(k,null);return {name:h.name,ep:h.episode,time:p&&p.time}`);
            if (!(sv.time > 60)) throw new Error('本机没存下进度(' + JSON.stringify(sv) + ')');
            await js(`TV.focus(TV.$('[data-scr="home"] .row[data-row="hist"] .card[data-i="0"]'));return 1`);
            await key('ok');
            await waitFor(`return TV.stack().map(function(x){return x.name}).join('>')==='home>detail>player'`, 25000, '自动进到播放页');
            await waitFor(`var v=TV.$('.ply-v',TV.current().el);return v&&v.currentTime>1&&!v.seeking&&v.readyState>=2`, 60000, '开始播放');
            const r = await js(`var e=TV.current().el,v=TV.$('.ply-v',e);return {t:v.currentTime,msg:TV.$('.ply-msg',e).textContent,ttl:TV.$('.ply-ttl',e).textContent}`);
            if (r.t < 30) throw new Error('从头播了(' + r.t.toFixed(0) + ' 秒),存的是 ' + sv.time + ' 秒');
            if (r.t < sv.time - 3 || (r.t > sv.time + 15 && !/跳过/.test(r.msg))) throw new Error('接着播的位置不对:存的 ' + sv.time + ' 秒,从 ' + r.t.toFixed(0) + ' 秒开始');
            return r.ttl + ' · 存的 ' + TV_fmt(sv.time) + ' → 从 ' + TV_fmt(r.t) + ' 开始';
        });
        await step('返回:继续观看 → 首页,焦点还在那张卡上', async () => {
            await key('back');
            if ((await state()).scr === 'player') await key('back');
            await expectScr('detail', 5000);
            await key('back');
            await expectScr('home', 5000);
            await sleep(500);
            const f = await js(`var f=TV.focused();if(!f)return null;var r=f.parentNode;while(r&&r!==document.body&&!(r.classList&&r.classList.contains('row')))r=r.parentNode;return {row:r&&r!==document.body?r.getAttribute('data-row'):'',tab:f.getAttribute('data-tab'),txt:(f.textContent||'').slice(0,20)}`);
            if (!f || f.tab) throw new Error('焦点跳到顶栏「' + (f && f.txt) + '」了,应该停在继续观看那张卡上');
            return '焦点:' + f.row + ' · ' + f.txt;
        });
    }

    // ---- 直播:顶栏「直播」→ 分组 / 频道墙 → 开一个台(放不了自动换下一个)→ ↓↑ 换台 → OK 频道列表 → 返回关列表 → 返回退出直播 ----
    let liveName = '', liveOk = false;
    const histBefore = await js(`return TV.api.historyItems().map(function(x){return x.name})`) || [];
    ok = await step('直播:打开直播页,频道出来', async () => {
        // 像人一样:焦点停到「直播」标签上(160ms 后切页),不按 OK(OK = 直接进第一个台)
        await js(`TV.focus(TV.$('[data-scr="home"] .tab[data-tab="live"]'));return 1`);
        const r = await waitFor(`var pg=TV.$('[data-scr=home] [data-fg=pg-live]');if(!pg||pg.style.display==='none'||!pg.classList.contains('cur'))return null;var em=TV.$('.lv-w .empty',pg);if(em)return {empty:em.textContent};var cs=TV.$$('.lv-w .lc',pg);if(!cs.length)return null;return {cards:cs.length,chips:TV.$$('.lv-g .chip',pg).map(function(c){return c.getAttribute('data-g')})}`, 25000, '频道墙');
        if (r.empty) throw new Error('直播页说:' + r.empty);
        return r.cards + ' 个台 · 分组:' + r.chips.slice(0, 8).join(' ') + (r.chips.length > 8 ? ' …' : '');
    });
    if (ok) {
        await step('直播:↓ 分组 → 换分组 → ↓ 频道,焦点在画面里', async () => {
            await key('down');
            const g0 = await js(`var f=TV.focused();return f&&f.classList.contains('chip')&&f.getAttribute('data-g')`);
            if (!g0) throw new Error('↓ 没到分组:' + JSON.stringify(await state()));
            await key('right');
            const g1 = await waitFor(`var f=TV.focused(),pg=TV.$('[data-scr=home] [data-fg=pg-live]'),on=TV.$('.lv-g .chip.on',pg);return f&&on&&f===on&&on.getAttribute('data-g')!==${JSON.stringify(g0)}&&TV.$$('.lv-w .lc',pg).length&&on.getAttribute('data-g')`, 3000, '→ 换到下一个分组');
            await key('down');
            const s = await state();
            if (!/\blc\b/.test(s.focus || '')) throw new Error('↓ 没进到频道墙:' + s.focus);
            if (!s.inView) throw new Error('频道卡片在画面外:' + s.focus);
            return g0 + ' → ' + g1 + ' · ' + s.focus.replace(/^\S+\s+\S+\s+/, '');
        });
        liveOk = await step('直播:开一个台,画面在走(放不了换下一个)', async () => {
            const p = await js(`var pg=TV.$('[data-scr=home] [data-fg=pg-live]'),W=[['体育','CCTV5'],['体育','CCTV5+'],['央视','CGTN']];for(var k=0;k<W.length;k++){var c=TV.$('.chip[data-g="'+W[k][0]+'"]',pg);if(!c)continue;TV.focus(c);var cs=TV.$$('.lv-w .lc',pg);for(var i=0;i<cs.length;i++){var n=TV.$('.lc-n',cs[i]).textContent;if(n===W[k][1]||(W[k][1]==='CGTN'&&n.indexOf('CGTN')===0)){TV.focus(cs[i]);return {g:W[k][0],name:n};}}}var c0=TV.$('.lv-w .lc',pg);TV.focus(c0);return {g:'',name:TV.$('.lc-n',c0).textContent}`);
            await key('ok');
            await expectScr('live', 5000);
            const r = await livePlay();
            if (!r.ok) throw new Error('连换 4 个台都放不了:' + r.tried.join(' / '));
            liveName = r.name;
            return '选了 ' + p.g + '·' + p.name + (r.tried.length ? '(先试了 ' + r.tried.join(' / ') + ')' : '') + ' → ' + r.name + ' ' + r.r.w + 'x' + r.r.h + (r.r.line ? ' · ' + r.r.line : '') + ' · 8 秒' + (EMU ? '解码 ' + r.dt + ' 帧' : '走了 ' + r.dt.toFixed(1) + ' 秒');
        });
    }
    if (liveOk) {
        await step('直播:↓ 下一个台 → ↑ 回来,还在放', async () => {
            const n0 = await js(`var e=TV.$('[data-scr=live]');return {no:TV.$('.lvp-no',e).textContent,name:TV.$('.lvp-name',e).textContent}`);
            await key('down');
            const n1 = await waitFor(`var e=TV.$('[data-scr=live]');var no=TV.$('.lvp-no',e).textContent;return no!==${JSON.stringify(n0.no)}&&{no:no,name:TV.$('.lvp-name',e).textContent}`, 3000, '换到下一个台');
            await sleep(2500);
            await key('up');
            await waitFor(`var e=TV.$('[data-scr=live]');return TV.$('.lvp-no',e).textContent===${JSON.stringify(n0.no)}&&TV.$('.lvp-name',e).textContent===${JSON.stringify(n0.name)}`, 3000, '↑ 回到原来的台');
            const r = await waitFor(LIVE_PLAYING, 45000, '原来的台重新出画面');
            if (r.fail) throw new Error('回到 ' + n0.name + ' 后放不了:' + r.fail);
            return n0.no + ' ' + n0.name + ' → ' + n1.no + ' ' + n1.name + ' → 回来';
        });
        await step('直播:OK 频道列表 → ↓ 选下一个台', async () => {
            await key('ok');
            const L = await waitFor(`var L=TV.$('.lvl.lyr'),f=TV.focused(),e=TV.$('[data-scr=live]');return L&&f&&L.contains(f)&&f.classList.contains('lvl-i')&&{i:+f.getAttribute('data-i'),no:+TV.$('.lvp-no',e).textContent,n:TV.$$('.lvl-i',L).length,playing:!TV.$('.ply-v',e).paused}`, 5000, '频道列表,焦点在当前台');
            if (L.i !== L.no - 1) throw new Error('列表焦点在第 ' + (L.i + 1) + ' 个,正在放的是第 ' + L.no + ' 个');
            const T = L.i < L.n - 1 ? L.i + 1 : L.i - 1;
            await key(T > L.i ? 'down' : 'up');
            const fi = await js(`var f=TV.focused();return f&&+f.getAttribute('data-i')`);
            if (fi !== T) throw new Error('列表里方向键没动(焦点 ' + fi + ')');
            await key('ok');
            await waitFor(`return !TV.$('.lvl')&&TV.current().name==='live'&&TV.$('[data-scr=live] .lvp-no').textContent===${JSON.stringify(String(T + 1))}`, 4000, '关列表、换到第 ' + (T + 1) + ' 个台');
            return '列表 ' + L.n + ' 个台 · 第 ' + L.no + ' → 第 ' + (T + 1) + ' 个';
        });
        await step('直播:返回先关列表,再返回退出直播', async () => {
            await key('ok');
            await waitFor(`return !!TV.$('.lvl.lyr')`, 4000, '频道列表');
            await key('back');
            await waitFor(`return !TV.$('.lvl')&&TV.current().name==='live'`, 4000, '返回只关列表、还在直播');
            await sleep(800);
            await key('back');
            await expectScr('home', 5000);
            await sleep(800);
            const r = await js(`var vs=TV.$$('video'),pl=0;for(var i=0;i<vs.length;i++)if(!vs[i].paused)pl++;var f=TV.focused();return {stack:TV.stack().length,playing:pl,status:TV.play.status(),focus:f?(f.classList.contains('lc')?'频道卡 '+(TV.$('.lc-n',f)||{}).textContent:'顶栏 '+f.getAttribute('data-tab')):null}`);
            if (r.playing) throw new Error('退出直播后还有 ' + r.playing + ' 个视频在放');
            if (r.status) throw new Error('退出直播后播放会话没销毁:' + JSON.stringify(r.status));
            if (!/频道卡/.test(r.focus || '')) throw new Error('退出直播后焦点不在刚才那个频道上:' + r.focus);
            return '焦点:' + r.focus;
        });
        await step('直播:不写进「继续观看」,「最近看过」分组出现', async () => {
            const r = await js(`var pg=TV.$('[data-scr=home] [data-fg=pg-live]'),h=TV.api.historyItems().map(function(x){return x.name}),rc=TV.api.liveRecent();return {hist:h,recent:rc.map(function(c){return c.name}).slice(0,3),chip:!!TV.$('.chip[data-g="最近看过"]',pg)}`);
            const added = r.hist.filter(n => histBefore.indexOf(n) < 0);
            if (added.length) throw new Error('直播写进了观看历史:' + added.join(' / '));
            if (!r.recent.length) throw new Error('最近看过是空的');
            if (!r.chip) throw new Error('看过直播回来没有「最近看过」分组(要重启 App 才出现)· 最近看过:' + r.recent.join(' / '));
            return '最近看过:' + r.recent.join(' / ');
        });
    }
    // 回到「首页」标签(退出那步要焦点在顶栏当前标签上)
    await js(`TV.focus(TV.$('[data-scr=home] .tab[data-tab=home]'));return 1`);
    await waitFor(`var t=TV.$('[data-scr=home] .tab.on');return t&&t.getAttribute('data-tab')==='home'`, 3000, '回到首页标签').catch(() => { });
    // 首页:焦点不在顶栏先回顶栏;在顶栏按一下 = 提示「再按一次返回键退出」,2.5 秒内再按 = 退出(像人一样连按,别隔太久)
    await step('返回:首页 → 提示再按一次 → 退出 App', async () => {
        await js('var t=TV.$(\'[data-scr="home"] .tab.on\');TV.focus(t);return 1');
        await key('back');
        const toast = await waitFor('var t=TV.$(".toast.show");return t&&t.textContent', 2000, '「再按一次返回键退出」提示');
        await key('back'); await sleep(2000);
        const act = resumedActivity();
        if (act.indexOf(PKG + '/') === 0) throw new Error('提示「' + toast + '」后再按返回还在 App 里');
        return toast + ' → 前台:' + act;
    });
}

main().catch(e => { console.log('脚本出错(' + stepName + '):' + e.stack); results.push({ name: stepName, ok: false, note: e.message }); }).finally(() => {
    const bad = results.filter(r => !r.ok);
    const allErrs = [...new Set(errors)];
    if (allErrs.length) console.log('\n页面报错 ' + allErrs.length + ' 条:\n' + allErrs.slice(0, 15).map(e => '  ' + e).join('\n'));
    fs.writeFileSync(path.join(OUT, 'report.json'), JSON.stringify({ serial: SERIAL, pkg: PKG, results, errors: allErrs }, null, 2));
    console.log((bad.length ? '\nFAILED: ' : '\nALL PASSED: ') + (results.length - bad.length) + ' passed, ' + bad.length + ' failed · 截图和 report.json 在 ' + OUT);
    try { ws && ws.close(); } catch (e) { }
    process.exit(bad.length ? 1 : 0);
});
