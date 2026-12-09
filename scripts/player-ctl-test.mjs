#!/usr/bin/env node
// 播放器小功能(<dg-player-ctl-core>)纯函数回归(离线、零网络):
//   node scripts/player-ctl-test.mjs
//  ① 编码名 / 码率 / 速度怎么写、线路信息一行字(不知道的项不写)
//  ② 按分片估码率(多码率只算在播那档、凑不够 6 秒不说)
//  ③ 进度条标记:只画已确认的片头结束 / 片尾开始,剪插播后的时间换算,超出 0~1 不画
//  ④ 接线:新建播放器时 install、每个 hls 实例 hookHls、两处触屏白名单放行选集面板和锁
// 改 <dg-player-ctl> / 片头片尾标记格式后跑。
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const HTML = fs.readFileSync(path.join(ROOT, 'public/index.html'), 'utf8').split('\r\n').join('\n');
const AC = require(path.join(ROOT, 'public/libs/js/ad-clip-core.js'));
let pass = 0, fail = 0;
const ok = (c, msg, extra) => { if (c) pass++; else { fail++; console.log('  ✗ ' + msg + (extra === undefined ? '' : '  ->  ' + JSON.stringify(extra))); } };
const grab = (name) => {
    const m = new RegExp('// <' + name + '>\\n([\\s\\S]*?)\\n\\s*// </' + name + '>').exec(HTML);
    if (!m) { console.log('✗ index.html 里找不到 <' + name + '> 段'); process.exit(1); }
    return m[1];
};
const X = vm.runInNewContext(grab('dg-intro-core') + '\n' + grab('dg-player-ctl-core') +
    '\n;({ IntroCore, dgCodecName, dgFmtBitrate, dgFmtSpeed, DG_RES_LABEL, dgLineInfoText, dgFragBitrate, dgBarMarkList });', { console });
const { IntroCore, dgCodecName, dgFmtBitrate, dgFmtSpeed, DG_RES_LABEL, dgLineInfoText, dgFragBitrate, dgBarMarkList } = X;

console.log('① 线路信息一行字');
{
    ok(dgCodecName('avc1.64001f,mp4a.40.2') === 'H.264', 'avc1 → H.264');
    ok(dgCodecName('mp4a.40.2, avc3.4d401f') === 'H.264', '音频在前也认得出视频编码');
    ok(dgCodecName('hvc1.1.6.L120.90') === 'H.265' && dgCodecName('hev1.1.6.L93.B0') === 'H.265', 'hvc1 / hev1 → H.265');
    ok(dgCodecName('av01.0.05M.08') === 'AV1' && dgCodecName('vp09.00.10.08') === 'VP9', 'AV1 / VP9');
    ok(dgCodecName('mp4a.40.2') === '' && dgCodecName(undefined) === '' && dgCodecName('') === '', '只有音频 / 没有 → 空');
    ok(dgFmtBitrate(4.1e6) === '4.1 Mbps', '4.1 Mbps', dgFmtBitrate(4.1e6));
    ok(dgFmtBitrate(12.4e6) === '12 Mbps', '≥10 Mbps 不带小数', dgFmtBitrate(12.4e6));
    ok(dgFmtBitrate(850000) === '850 Kbps', '850 Kbps', dgFmtBitrate(850000));
    ok(dgFmtBitrate(0) === '' && dgFmtBitrate(NaN) === '' && dgFmtBitrate(undefined) === '', '没码率 → 空');
    ok(dgFmtSpeed(3.2 * 1024) === '3.2 M/s', '3.2 M/s', dgFmtSpeed(3.2 * 1024));
    ok(dgFmtSpeed(640) === '640 K/s', '640 K/s', dgFmtSpeed(640));
    ok(dgFmtSpeed(12 * 1024) === '12 M/s', '≥10 M/s 不带小数', dgFmtSpeed(12 * 1024));
    ok(dgFmtSpeed(null) === '' && dgFmtSpeed(0) === '' && dgFmtSpeed('3') === '', '没速度 → 空');
    ok(DG_RES_LABEL['1080p'] === '1080P' && DG_RES_LABEL['4k'] === '4K' && DG_RES_LABEL.sd === '标清', '分辨率档 → 角标写法');
    const full = dgLineInfoText({ res: '1080P', codec: 'avc1.640028', bps: 4.1e6, kBps: 3.2 * 1024 });
    ok(full === '1080P · H.264 · 4.1 Mbps · 3.2 M/s', '四项都知道', full);
    ok(dgLineInfoText({ res: '720P', codec: '', bps: 0, kBps: 640 }) === '720P · 640 K/s', '不知道的项不写');
    ok(dgLineInfoText({ codec: 'hvc1.1.6.L120.90' }) === 'H.265', '只知道编码');
    ok(dgLineInfoText({}) === '' && dgLineInfoText(null) === '', '全不知道 → 空(隐藏)');
}

console.log('② 按分片估码率');
{
    const fr = [{ b: 2.5e6, d: 5, l: 0 }, { b: 2.5e6, d: 5, l: 0 }, { b: 1e6, d: 5, l: 1 }];
    ok(Math.round(dgFragBitrate(fr, 0)) === 4e6, '在播那档:5MB / 10 秒 = 4 Mbps', dgFragBitrate(fr, 0));
    ok(Math.round(dgFragBitrate(fr, null)) === Math.round(6e6 * 8 / 15), '不分档:全部算');
    ok(dgFragBitrate(fr, 1) === 0, '那档不够 6 秒 → 0');
    ok(dgFragBitrate([], null) === 0 && dgFragBitrate(undefined, null) === 0, '没分片 → 0');
}

console.log('③ 进度条标记');
{
    const M = IntroCore.MARK_V;
    const id = (t) => t;
    const conf = { os: 0, oe: 90, ed: 2580, mv: M, emv: M };
    let r = dgBarMarkList(conf, IntroCore, id, 2700);
    ok(r.length === 2 && r[0].kind === 'op' && r[0].label === '片头结束' && r[1].kind === 'ed' && r[1].label === '片尾开始', '新算法确认的片头 + 片尾都画', r);
    ok(Math.abs(r[0].f - 90 / 2700) < 1e-9 && Math.abs(r[1].f - 2580 / 2700) < 1e-9, '位置 = 时间 / 总长');
    ok(dgBarMarkList({ ...conf, pend: 1 }, IntroCore, id, 2700).map(m => m.kind).join() === 'ed', '片头待确认(pend)不画片头');
    ok(dgBarMarkList({ ...conf, miss: 1 }, IntroCore, id, 2700).map(m => m.kind).join() === 'ed', '片头墓碑(miss)不画片头');
    ok(dgBarMarkList({ ...conf, mv: 1, emv: 1 }, IntroCore, id, 2700).length === 0, '旧算法的值都不画');
    ok(dgBarMarkList({ os: 0, oe: 85, src: 'afp' }, IntroCore, id, 2700).map(m => m.kind).join() === 'op', '本机刚确认的(afp)片头画');
    ok(dgBarMarkList({ os: 0, oe: 0, ed: 0, mv: M, emv: M }, IntroCore, id, 2700).length === 0, '没有片头片尾 → 不画');
    ok(dgBarMarkList({ ...conf, ed: 2800 }, IntroCore, id, 2700).map(m => m.kind).join() === 'op', '超出总长的不画');
    ok(dgBarMarkList(conf, IntroCore, id, 0).length === 0 && dgBarMarkList(null, IntroCore, id, 2700).length === 0, '没总长 / 没标记 → 空');
    // 剪掉 [600, 660) 一段插播:片尾 2580 在剪后时间轴上是 2520,总长 2640
    const cuts = [{ start: 600, end: 660, dur: 60 }];
    const toList = (t) => AC.toCutTime(t, cuts);
    ok(toList(2580) === 2520 && toList(90) === 90, 'ad-clip-core toCutTime 换算前提', [toList(2580), toList(90)]);
    r = dgBarMarkList(conf, IntroCore, toList, 2640);
    ok(r.length === 2 && Math.abs(r[1].f - 2520 / 2640) < 1e-9 && Math.abs(r[0].f - 90 / 2640) < 1e-9, '剪过插播:按剪后时间 / 剪后总长画', r);
}

console.log('④ 接线');
{
    ok(/try \{ dgPlayerCtl\.install\(dp, dplayerContainer, this\); \}/.test(HTML), '新建播放器后 install');
    ok(/h\._offErrHooked = true;\n\s*try \{ dgPlayerCtl\.hookHls\(h\); \}/.test(HTML), '_attachHlsErrorHook 里给每个 hls 实例 hookHls');
    ok(/\.dplayer-bar-wrap, \.dg-eps-panel, \.dg-lock-btn'\)\) return;/.test(HTML), '亮度音量手势放行选集面板和锁');
    ok(/e\.target\.closest\('\.dg-eps-panel'\) \|\|\s*e\.target\.closest\('\.dg-lock-btn'\)\) \{/.test(HTML), '单击 / 双击检测放行选集面板和锁');
    const ctl = grab('dg-player-ctl');
    ok(!/fa-(?!lock\b|unlock\b|xmark\b)[a-z-]+/.test(ctl.replace(/'fas /g, '')), '只用 fa-sub 里有的图标(fa-lock / fa-unlock / fa-xmark)');
}

console.log(`\n${fail ? '✗' : '✓'} ${pass} 过 / ${fail} 不过`);
process.exit(fail ? 1 : 0);
