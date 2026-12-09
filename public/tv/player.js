/* E视界 电视版 · 播放器(画面 + 按键;地址怎么来、去广告、出错换线在 TV.play,见 play.js)
 * 遥控器:
 *   OK 暂停 / 继续 · ←→ 快退 / 快进:连按或按住会累加,越久越快(10 秒 → 30 秒 → 60 秒),屏幕上先显示目标时间,松手 0.6 秒后才真跳
 *   ↓ 控制栏【上一集】【下一集】【选集】【线路】【倍速】【片头】,焦点在哪个就在下面显示它的内容;
 *     在【选集】【线路】上按 OK、或在它们的内容里再按 ↓ = 铺满屏幕全部展开(ui.js epPanel / linePanel) · 菜单键 直接展开选集
 *   ↑ 看片名 / 进度 / 时间 · 频道键 / 上下一曲键 = 上 / 下一集
 *   返回:先取消快进预览 / 收起控制栏,再按退出播放(回到详情页)
 * params: { work, line(线路下标), ep(集下标), at(从第几秒开始) }
 */
(function () {
    'use strict';
    var TV = window.TV;
    var SPEEDS = [0.75, 1, 1.25, 1.5, 2];

    TV.screen('player', function (params) {
        var work = params.work;
        var lineIdx = params.line || 0, epIdx = params.ep || 0;
        var el = TV.el(
            '<div class="ply">' +
            '<video class="ply-v" preload="auto" playsinline webkit-playsinline x5-playsinline></video>' +
            '<div class="ply-wait"><span class="spin"></span><span class="ply-wait-t">正在连接</span></div>' +
            '<div class="ply-top"><div class="ply-ttl"></div><div class="ply-clock"></div></div>' +
            '<div class="ply-bot">' +
            '  <div class="ply-seek"><span class="ply-cur">0:00</span><div class="ply-bar"><i class="ply-buf"></i><i class="ply-pos"></i><b class="ply-dot"></b></div><span class="ply-dur">--:--</span></div>' +
            '  <div class="ply-hint">OK 暂停 · ←→ 快退快进(按住更快)· ' + (TV.noBackKey ? '↓ 选集 / 线路 / 退出播放' : '↓ 选集 / 线路 / 倍速 · 返回 退出') + '</div>' +
            '</div>' +
            '<div class="ply-jump"></div>' +
            '<div class="ply-big"></div>' +
            '<div class="ply-msg"></div>' +
            '</div>');
        var v = TV.$('.ply-v', el), waitEl = TV.$('.ply-wait', el), waitT = TV.$('.ply-wait-t', el);
        var msgEl = TV.$('.ply-msg', el), bigEl = TV.$('.ply-big', el), jumpEl = TV.$('.ply-jump', el);
        var curEl = TV.$('.ply-cur', el), durEl = TV.$('.ply-dur', el), posEl = TV.$('.ply-pos', el), bufEl = TV.$('.ply-buf', el), dotEl = TV.$('.ply-dot', el);
        var ttlEl = TV.$('.ply-ttl', el), clockEl = TV.$('.ply-clock', el);
        var session = null, panel = null, nextCard = null;
        var osdT = 0, seekTarget = -1, seekT = 0, seekSeqAt = 0, seekLastAt = 0, saveT = 0, clockT = 0, msgT = 0, nextT = 0;
        var destroyed = false, rate = 1, started = false, quitting = false, lineSeq = 0, halted = false;
        var skipDeadOnce = !!params.autoLine;   // 只管第一次开播;之后换集 / 换线 / 重试都按用户眼前这条来

        function line() { return work.lines[lineIdx]; }
        function eps() { var l = line(); return (l && l.eps) || []; }
        function title() { var e = eps()[epIdx]; return work.title + (eps().length > 1 && e ? '  ' + e.name : ''); }
        function showOsd(ms) {
            el.classList.add('osd');
            clearTimeout(osdT);
            if (!panel && (!v.paused || ms)) osdT = setTimeout(function () { if (!panel && !v.paused && seekTarget < 0) el.classList.remove('osd'); }, ms || 4000);
        }
        function hideOsd() { clearTimeout(osdT); el.classList.remove('osd'); }
        function msg(t, ms) { msgEl.textContent = t; msgEl.classList.add('show'); clearTimeout(msgT); msgT = setTimeout(function () { msgEl.classList.remove('show'); }, ms || 2600); }
        function big(icon) { bigEl.textContent = icon; bigEl.classList.add('show'); setTimeout(function () { bigEl.classList.remove('show'); }, 600); }
        // 进度条上显示清单时间(hls.js 连着播会把时间轴拉长,看到电影后段多十几到三十秒;见 play.js clockWatch)。拖动 / 快进快退的 seekTarget 仍是播放时间,只换算显示
        function lt(t) { try { return session && session.listTime ? session.listTime(t) : t; } catch (e) { return t; } }
        function tick() {
            var d = v.duration, c = seekTarget >= 0 ? seekTarget : v.currentTime;
            var ok = isFinite(d) && d > 0;
            if (ok && session && session.listDur) { try { d = session.listDur(d); } catch (e) { } }
            c = lt(c);
            durEl.textContent = ok ? TV.fmtTime(d) : '--:--';
            curEl.textContent = TV.fmtTime(c);
            var p = ok ? Math.max(0, Math.min(1, c / d)) : 0;
            posEl.style.width = (p * 100) + '%';
            dotEl.style.left = (p * 100) + '%';
            try { if (ok && v.buffered.length) bufEl.style.width = Math.min(100, lt(v.buffered.end(v.buffered.length - 1)) / d * 100) + '%'; } catch (e) { }
        }
        function clock() { var d = new Date(); clockEl.textContent = TV.pad2(d.getHours()) + ':' + TV.pad2(d.getMinutes()); }

        // ---------- 开播 ----------
        function start(at) {
            if (session) { session.destroy(); session = null; }
            started = false; halted = false;
            closeNext();
            ttlEl.textContent = title();
            waitEl.style.display = ''; waitT.textContent = '正在连接';
            var skipDead = skipDeadOnce; skipDeadOnce = false;
            session = TV.play.open(v, {
                work: work, line: line(), lineIdx: lineIdx, ep: epIdx, at: at || 0, skipDead: skipDead,
                onStatus: function (t) { if (!destroyed) waitT.textContent = t; },
                onSwitchLine: function (idx, why, newEp) {
                    if (destroyed) return;
                    lineIdx = idx;
                    if (newEp >= 0) epIdx = newEp;          // 同一集在别的线路上下标可能不一样
                    ttlEl.textContent = title();
                    msg(why || ('换到线路「' + line().name + '」'), 4000);
                },
                onStarted: function () { if (destroyed) return; started = true; waitEl.style.display = 'none'; },
                onFail: function (why) { if (destroyed) return; halted = true; waitEl.style.display = 'none'; failBox(why); },
                onSkip: function (info) { if (!destroyed && info && info.text) msg(info.text, info.done ? 2600 : 4000); }
            });
            try { TV.api.markWatching(work, lineIdx, epIdx); } catch (e) { }
        }
        function failBox(why) {
            var items = [];
            TV.each(work.lines, function (l, i) { if (i !== lineIdx) items.push({ label: '换线路:' + l.name, sub: [l.tag, l.res].filter(Boolean).join(' · '), line: i }); });
            if (items.length > 6) { items.length = 6; items.unshift({ label: '展开全部 ' + work.lines.length + ' 条线路', all: true }); }
            items.unshift({ label: '重试这条线路', retry: true });
            items.push({ label: '退出播放', quit: true });
            TV.menu('播放失败' + (why ? ':' + why : ''), items, function (it) {
                if (it.quit) TV.back();
                else if (it.all) openLines(function () { if (!destroyed && halted) failBox(why); });
                else if (it.retry) start((session && session.time && session.time()) || v.currentTime || params.at || 0);
                else switchLine(it.line);
            }, { wide: true });
        }
        function switchLine(i) {
            manualLine = true;   // 这一部手动选过线路:换集时不再自动换到更快的(gotoEp)
            if (TV.api.setPrefLine) TV.api.setPrefLine(work.lines[i]);
            var oldName = eps()[epIdx] ? eps()[epIdx].name : '';
            // 位置用会话记的(还没播起来 / 失败菜单里换线路时 currentTime 已经是 0,src 被清掉了)
            var at = (session && session.time && session.time()) || v.currentTime || 0;
            var L = work.lines[i], my = ++lineSeq;
            save(false);
            waitEl.style.display = ''; waitT.textContent = '正在切换线路';
            // 新线路的集数读完才真换:读的这段时间(最多 20 秒)旧线路照常播,进度也照旧记在旧线路上
            TV.api.loadEps(L).then(function (list) {
                if (destroyed || my !== lineSeq) return;
                if (list && list.length) L.eps = list;
                var leps = L.eps || [];
                if (!leps.length || (oldName && leps.length > 1 && TV.api.hasEp(L, oldName) === false)) {
                    // 读不到集数 / 这条线路没有这一集:留在原来的线路,别悄悄换成别的集
                    if (started) waitEl.style.display = 'none';
                    if (halted) { failBox(leps.length ? '「' + L.name + '」没有' + oldName : '这条线路读不到集数'); return; }
                    msg(leps.length ? '「' + L.name + '」没有' + oldName + ',换一条试试' : '「' + L.name + '」读不到集数,换一条试试', 4000);
                    return;
                }
                lineIdx = i;
                var j = TV.api.matchEp(L, oldName, epIdx);
                epIdx = j >= 0 ? j : 0;
                start(at);
            });
        }

        TV.on(v, 'playing', function () {
            started = true; waitEl.style.display = 'none'; showOsd(2500);
            // 换集 / 换线路是新的播放会话,换地址时内核把倍速重置回 1:补回用户选的(控制栏上还写着它)
            if (rate !== 1 && v.playbackRate !== rate) { try { v.playbackRate = rate; } catch (e) { } }
        });
        TV.on(v, 'waiting', function () { if (started) { waitEl.style.display = ''; waitT.textContent = '缓冲中'; } });
        TV.on(v, 'pause', function () { if (!destroyed) showOsd(); });
        TV.on(v, 'timeupdate', function () { if (seekTarget < 0) tick(); if (!v.paused && v.readyState >= 3) waitEl.style.display = 'none'; });
        TV.on(v, 'durationchange', tick);
        TV.on(v, 'ended', function () { save(true); askNext(); });

        // ---------- 快进快退:按"这一串按了多久"加速(有的遥控器按住不连发,只能靠连按),松手 0.6 秒后才 seek ----------
        function seekBy(dir) {
            var d = v.duration;
            if (!(d > 0) || !isFinite(d)) return;
            var now = TV.now();
            if (seekTarget < 0 || now - seekLastAt > 900) { seekTarget = seekTarget < 0 ? v.currentTime : seekTarget; seekSeqAt = now; }
            seekLastAt = now;
            var held = now - seekSeqAt;
            var step = held < 1500 ? 10 : held < 4000 ? 30 : held < 8000 ? 60 : (d > 5400 ? 180 : 90);
            seekTarget = Math.max(0, Math.min(d - 3, seekTarget + dir * step));
            var delta = seekTarget - v.currentTime;
            var dl = d; if (session && session.listDur) { try { dl = session.listDur(d); } catch (e) { } }   // 目标 / 总长按清单时间显示(同 tick)
            jumpEl.innerHTML = '<b>' + (delta >= 0 ? '+' : '−') + TV.fmtTime(Math.abs(delta)) + '</b>  ' + TV.fmtTime(lt(seekTarget)) + ' / ' + TV.fmtTime(dl);
            jumpEl.classList.add('show');
            el.classList.add('seeking');
            showOsd(6000);
            tick();
            clearTimeout(seekT);
            seekT = setTimeout(commitSeek, 650);
        }
        function cancelSeek() { clearTimeout(seekT); seekTarget = -1; el.classList.remove('seeking'); jumpEl.classList.remove('show'); tick(); }
        function commitSeek() {
            if (seekTarget < 0) return;
            var t = seekTarget;
            cancelSeek();
            if (session) session.seek(t); else v.currentTime = t;
            showOsd(2500);
        }
        function togglePlay() {
            if (seekTarget >= 0) { commitSeek(); return; }
            if (v.paused) { var p = v.play(); if (p && p.catch) p.catch(function () { }); big('▶'); showOsd(2000); }
            else { v.pause(); big('❚❚'); showOsd(); }
        }

        // ---------- 换集 ----------
        var manualLine = false;
        function gotoEp(i, at) {
            if (i < 0 || i >= eps().length) return false;
            save(false);
            // 开着自动选最快、这一部没手动选过线路:现在这条勉强跟得上、另一条有这一集且测过够快 → 下一集在它上面放(TV.api.fasterLine)
            var nm = eps()[i].name, fl = (!manualLine && TV.api.fasterLine) ? TV.api.fasterLine(work, lineIdx, nm) : -1;
            if (fl >= 0 && work.lines[fl].eps && work.lines[fl].eps.length) {
                var j = TV.api.matchEp(work.lines[fl], nm, i);
                if (j >= 0) {
                    msg('换到更快的线路「' + work.lines[fl].name + '」', 4000);
                    lineIdx = fl; epIdx = j;
                    start(at != null ? at : TV.api.getResume(work, nm, eps().length === 1));
                    return true;
                }
            }
            epIdx = i;
            start(at != null ? at : TV.api.getResume(work, eps()[i].name, eps().length === 1));   // 单集与否按这条线路算(同 saveProgress),别让 api 去猜
            return true;
        }
        function nextEp() {
            if (epIdx + 1 < eps().length) { msg('下一集:' + eps()[epIdx + 1].name); gotoEp(epIdx + 1, 0); return true; }
            msg('已经是最后一集了');
            return false;
        }
        function prevEp() {
            if (epIdx > 0) { msg('上一集:' + eps()[epIdx - 1].name); gotoEp(epIdx - 1, 0); return true; }
            msg('已经是第一集了');
            return false;
        }
        // 一集放完:5 秒倒计时卡片,OK 立刻播、返回取消
        function askNext() {
            if (epIdx + 1 >= eps().length) { msg('全部播完了', 5000); showOsd(8000); return; }
            var n = 5, nm = eps()[epIdx + 1].name;
            var card = TV.el('<div class="mnu"><div class="mnu-box cfm"><div class="mnu-t">即将播放 ' + TV.esc(nm) + '</div><div class="cfm-x nx-n">5 秒后自动播放</div>' +
                '<div class="cfm-b"><div class="btn pri f" data-first data-v="1">立即播放</div><div class="btn f" data-v="0">取消</div></div></div></div>');
            nextCard = TV.layer(card, { onClose: function () { clearInterval(nextT); nextCard = null; } });
            nextT = setInterval(function () {
                n--;
                var x = TV.$('.nx-n', card); if (x) x.textContent = n + ' 秒后自动播放';
                if (n <= 0) { clearInterval(nextT); if (nextCard) { nextCard.close(); setTimeout(nextEp, 0); } }
            }, 1000);
            TV.on(card, 'tvok', function (e) { var go = e.target.getAttribute('data-v') === '1'; if (nextCard) nextCard.close(); if (go) setTimeout(nextEp, 0); });
        }
        function closeNext() { clearInterval(nextT); if (nextCard) nextCard.close(); }

        // 线路块里的内容:名字 · 分级 · 分辨率 · 视频速度
        function lineChip(l) {
            return TV.esc(l.name) +
                (l.tag ? '<span class="tg ' + (l.tagCls || '') + '">' + TV.esc(l.tag) + '</span>' : '') + (l.res ? '<small>' + TV.esc(l.res) + '</small>' : '') +
                (TV.api.speedText && TV.api.speedText(l) ? '<small class="' + (TV.api.speedClass ? TV.api.speedClass(l) : '') + '">' + TV.esc(TV.api.speedText(l)) + '</small>' : (l.segNa ? '<small class="spd-na">视频测不通</small>' : ''));
        }
        var lineSpeedUpd = null;
        // 放起来以后在后台给其余线路测视频速度(TV.api.segBackground,让着播放;规则见 play.js segBgGate,和网页版同一条)。
        //   在播的那条不测;session 每次开播都换,这里随时问当前的
        var segBg = (TV.api.segBackground && work.lines.length > 1) ? TV.api.segBackground(work.lines, {
            gate: function (warmOnly) { return !!session && !!session.bgGate && session.bgGate(warmOnly); },
            keep: function () { return !!session && !!session.bgKeep && session.bgKeep(); },
            busy: function () { return (session && session.bgBusy) ? session.bgBusy() : 0; },
            skip: function (l) { return l === line(); },
            onLine: function (l) { if (lineSpeedUpd) lineSpeedUpd(work.lines.indexOf(l)); }
        }) : null;

        // ---------- 全部展开(铺满屏幕) ----------
        function openEps() {
            var list = eps(), l0 = line();
            if (list.length < 2) return false;
            TV.ui.epPanel({
                eps: list, cur: epIdx, title: work.title,
                onPick: function (i) {
                    if (destroyed) return;
                    var j = line() === l0 ? i : TV.api.matchEp(line(), list[i].name, -1);   // 展开着的时候自动换了线路:按集名认
                    if (j < 0) { msg('「' + line().name + '」没有' + list[i].name); return; }
                    if (j !== epIdx) gotoEp(j);
                },
                onClose: function () { if (!destroyed) showOsd(2500); }
            });
            return true;
        }
        function openLines(onCancel) {
            TV.ui.linePanel({
                lines: work.lines, cur: lineIdx,
                onPick: function (i) { if (destroyed) return; if (i !== lineIdx) switchLine(i); else if (onCancel) onCancel(); },
                onClose: function (picked) { if (destroyed) return; showOsd(2500); if (!picked && onCancel) TV.whenSettled(onCancel); }
            });
        }

        // ---------- 控制栏(底部):上面一排按钮,下面是焦点所在按钮的内容 ----------
        function openPanel(focusWhat) {
            if (panel) return;
            var hasEps = eps().length > 1;
            var acts = [];
            if (hasEps) { acts.push(['prev', '⏮ 上一集']); acts.push(['next', '下一集 ⏭']); acts.push(['eps', '选集']); }
            if (work.lines.length > 1) acts.push(['lines', '线路']);
            acts.push(['speed', '倍速' + (rate !== 1 ? ' ' + rate + 'x' : '')]);
            acts.push(['skip', '片头片尾']);
            if (TV.noBackKey) acts.push(['quit', '退出播放']);   // 旧版 App 返回键用不了(见 core.js TV.noBackKey)
            var h ='<div class="pnl"><div class="pnl-tabs" data-fg="ptabs">';
            TV.each(acts, function (a) { h += '<div class="pnl-tab f" data-t="' + a[0] + '">' + a[1] + '</div>'; });
            h += '<span class="pnl-tip"></span></div><div class="pnl-body sx" data-fg="pbody"></div></div>';
            var p = TV.el(h), body = TV.$('.pnl-body', p), tip = TV.$('.pnl-tip', p), shown = '';
            function expand(t) { panel.close(); if (t === 'lines') openLines(); else openEps(); }
            function fill(t) {
                if (t === 'prev' || t === 'next') t = hasEps ? 'eps' : 'speed';
                if (t === shown) return;
                shown = t;
                var b = '';
                if (t === 'eps') TV.each(eps(), function (e, i) { b += '<div class="chip f' + (i === epIdx ? ' on' : '') + '" data-ep="' + i + '">' + TV.esc(e.name) + '</div>'; });
                else if (t === 'lines') TV.each(work.lines, function (l, i) {
                    b += '<div class="chip f' + (i === lineIdx ? ' on' : '') + '" data-line="' + i + '">' + lineChip(l) + '</div>';
                });
                else if (t === 'speed') TV.each(SPEEDS, function (s) { b += '<div class="chip f' + (s === rate ? ' on' : '') + '" data-rate="' + s + '">' + (s === 1 ? '正常' : s + 'x') + '</div>'; });
                else if (t === 'skip') {
                    var on = TV.store.get('tv_skip_intro', true) !== false;
                    b += '<div class="chip f' + (on ? ' on' : '') + '" data-skip="1">自动跳过片头:' + (on ? '开' : '关') + '</div>';
                    b += '<div class="chip f" data-skipnow="1">快进 90 秒</div>';
                }
                else if (t === 'quit') b += '<div class="chip">按 OK 退出播放</div>';
                body.innerHTML = b;
                tip.textContent = t === 'eps' ? '再按 ↓ 展开全部 ' + eps().length + ' 集' : t === 'lines' ? '再按 ↓ 展开全部 ' + work.lines.length + ' 条线路' : '';
                body.scrollLeft = 0;
                var on0 = TV.$('.chip.on', body);
                if (on0) TV.reveal(on0);
            }
            // 后台视频测速测出一条:线路这一页开着就只改那一块的内容(块本身不换,遥控器焦点不丢)
            lineSpeedUpd = function (i) {
                if (shown !== 'lines' || i < 0) return;
                var c = TV.$('[data-line="' + i + '"]', body);
                if (!c) return;
                c.innerHTML = lineChip(work.lines[i]);
                if (c.classList.contains('fo') && TV.reveal) TV.reveal(c);   // 焦点块变宽了:还在可见范围里
            };
            el.classList.add('osd', 'pnl-on');
            clearTimeout(osdT);
            panel = TV.layer(p, { onClose: function () { panel = null; lineSpeedUpd = null; el.classList.remove('pnl-on'); showOsd(2500); } });
            panel.el.classList.add('pnl-l');
            var first = TV.$('[data-t="' + (focusWhat === 'eps' && hasEps ? 'eps' : hasEps ? 'next' : 'speed') + '"]', p) || TV.$('.pnl-tab', p);
            fill(first.getAttribute('data-t'));
            if (focusWhat === 'eps' && hasEps) { var c = TV.$('.chip.on', body) || TV.$('.chip', body); TV.focus(c || first); }
            else TV.focus(first);
            TV.on(p, 'tvfocus', function (e) { var t = e.target.getAttribute('data-t'); if (t) fill(t); });
            // 选集 / 线路那一条里再按 ↓(下面没有东西了)= 全部展开
            TV.on(p, 'tvedge', function (e) { if (e.detail && e.detail.dir === 'down' && body.contains(e.target) && (shown === 'eps' || shown === 'lines')) expand(shown); });
            TV.on(p, 'tvok', function (e) {
                var x = e.target, t = x.getAttribute('data-t');
                if (t === 'prev') { panel.close(); prevEp(); return; }
                if (t === 'next') { panel.close(); nextEp(); return; }
                if (t === 'quit') { quitting = true; panel.close(); TV.back(); return; }   // 关控制栏 + 退出播放:两次后退排队(TV.back);quitting 让 onBack 别只收起控制栏
                if (t === 'eps' || t === 'lines') { expand(t); return; }
                if (t) { var f = TV.$('.chip.on', body) || TV.$('.chip', body); if (f) TV.focus(f); return; }
                if (x.hasAttribute('data-ep')) { var ei = +x.getAttribute('data-ep'); panel.close(); if (ei !== epIdx) gotoEp(ei); return; }
                if (x.hasAttribute('data-line')) { var li = +x.getAttribute('data-line'); panel.close(); if (li !== lineIdx) switchLine(li); return; }
                if (x.hasAttribute('data-rate')) { rate = +x.getAttribute('data-rate'); try { v.defaultPlaybackRate = rate; } catch (e) { } v.playbackRate = rate; shown = ''; fill('speed'); TV.focus(TV.$('.chip.on', body)); msg('倍速 ' + (rate === 1 ? '正常' : rate + 'x')); return; }
                if (x.hasAttribute('data-skip')) { TV.store.set('tv_skip_intro', !(TV.store.get('tv_skip_intro', true) !== false)); shown = ''; fill('skip'); TV.focus(TV.$('.chip', body)); return; }
                if (x.hasAttribute('data-skipnow')) { panel.close(); var to = Math.min((v.duration || 1e9) - 3, v.currentTime + 90); if (session) session.seek(to); else v.currentTime = to; return; }
            });
        }

        // ---------- 历史 ----------
        function save(ended) {
            var d = v.duration;
            if (!d || !isFinite(d) || !started) return;
            var t = v.currentTime;
            // 按清单时间存(hls.js 连着播会把时间轴拉长,网页同一口径;见 play.js clockWatch)
            if (session && session.listTime) { try { t = session.listTime(t); d = session.listDur(d); } catch (e) { } }
            try { TV.api.saveProgress(work, lineIdx, epIdx, ended ? d : t, d); } catch (e) { TV.log('save', e); }
        }

        start(params.at || 0);
        clock();
        clockT = setInterval(clock, 15000);
        saveT = setInterval(function () { if (!v.paused) save(false); }, 15000);
        // 切到后台 / 关屏也存一下
        function onVis() { if (document.hidden) { save(false); try { TV.api.flushHistory(); } catch (e) { } } }
        TV.on(document, 'visibilitychange', onVis);

        return {
            el: el,
            onBack: function () {
                if (quitting) return false;
                if (seekTarget >= 0) { cancelSeek(); return true; }
                if (el.classList.contains('osd') && !v.paused) { hideOsd(); return true; }
                return false;
            },
            onKey: function (k) {
                var n = k.name;
                if (n === 'ok' || n === 'playpause') { togglePlay(); return true; }
                if (n === 'play') { if (v.paused) togglePlay(); return true; }
                if (n === 'pause') { if (!v.paused) togglePlay(); return true; }
                if (n === 'left' || n === 'rew') { seekBy(-1); return true; }
                if (n === 'right' || n === 'ff') {
                    // 正处在片头 / 片尾提示的区间:第一下 ▶▶ = 跳过片头 / 下一集(提示里就是这么说的)
                    if (seekTarget < 0 && session && session.skipIntroNow) {
                        var r = session.skipIntroNow();
                        if (r === 'outro') { if (!nextEp()) seekBy(1); return true; }
                        if (r) { msg(r === 'bump' ? '已跳过开头的贴片' : '已跳过片头'); return true; }
                    }
                    seekBy(1);
                    return true;
                }
                if (n === 'down') { if (seekTarget >= 0) commitSeek(); openPanel(); return true; }
                if (n === 'menu') { if (!openEps()) openPanel(); return true; }
                if (n === 'up') { showOsd(5000); return true; }
                if (n === 'next' || n === 'chdown') { nextEp(); return true; }
                if (n === 'prev' || n === 'chup') { prevEp(); return true; }
                return false;
            },
            onHide: function () { save(false); try { v.pause(); } catch (e) { } },
            destroy: function () {
                destroyed = true;
                save(false);
                document.removeEventListener('visibilitychange', onVis, false);
                clearInterval(clockT); clearInterval(saveT); clearTimeout(osdT); clearTimeout(seekT); clearTimeout(msgT); clearInterval(nextT);
                if (segBg) { segBg.stop(); segBg = null; }
                if (session) { session.destroy(); session = null; }
                try { v.pause(); v.removeAttribute('src'); v.load(); } catch (e) { }
                try { TV.api.flushHistory(); } catch (e) { }
            }
        };
    });
})();
