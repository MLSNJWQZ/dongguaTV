/* E视界 电视版 · 详情页
 * 左海报,右:片名 / 信息 / 简介 / 一排按钮【▶ 继续 第8集 12:30】【♡ 追剧】【线路:量子 · 1080P ›】
 * 下面选集:集数多时上面一排区间(1-30 / 31-60 …,焦点移到哪块就显示哪块),下面集数格(最后一行再按 ↓ 翻到下一块);数字键直接输集号。
 * 返回:焦点在选集里 → 先回到按钮行;在按钮行 → 离开。
 * params(任选其一):
 *   { work }                          搜索结果点进来,线路都在
 *   { title, year, poster, original, media }   首页 / 热门卡片:先按片名找片源
 *   { hist, autoplay }                继续观看:用历史里的线路,autoplay = 直接开播
 *   { fav }                           追剧:按收藏里的线路 / 片名
 *   autoplay:打开一部片一律带(app.js TV.openWork / openItem / resume / ?play=)—— 直接开播,返回键回到这一页挑集数、换线路。
 *     接着上次那条线路 / 开了自动选最快:马上走(自动选最快自己会等测完);没看过的:等测速挑出起播线路(本机测通的快线马上走,最多 3.5 秒)
 */
(function () {
    'use strict';
    var TV = window.TV;

    TV.screen('detail', function (params) {
        var el = TV.el(
            '<div class="dt">' +
            '<div class="dt-bg"></div>' +
            '<div class="dt-wrap sy">' +
            '  <div class="dt-top">' +
            '    <div class="dt-poster"><img alt=""><div class="ph"></div></div>' +
            '    <div class="dt-info">' +
            '      <div class="dt-title"></div><div class="dt-meta"></div><div class="dt-desc"></div>' +
            '      <div class="dt-btns" data-fg="btns"></div>' +
            '      <div class="dt-state"></div>' +
            '    </div>' +
            '  </div>' +
            '  <div class="dt-eps"></div>' +
            '  <div class="dt-rel"></div>' +
            '</div></div>');
        var titleEl = TV.$('.dt-title', el), metaEl = TV.$('.dt-meta', el), descEl = TV.$('.dt-desc', el);
        var btnsEl = TV.$('.dt-btns', el), stateEl = TV.$('.dt-state', el), epsEl = TV.$('.dt-eps', el), relEl = TV.$('.dt-rel', el);
        var posterImg = TV.$('.dt-poster img', el), posterPh = TV.$('.dt-poster .ph', el), bgEl = TV.$('.dt-bg', el);

        var work = null, lineIdx = 0, epIdx = 0, eps = [], tester = null, dead = false, lineChosenByUser = false;
        var fastDone = true, fastWait = null, fastT = 0;   // 自动选最快:测完没有 / 测完前按了播放记下的动作 / 最多等 15 秒
        var autoGo = true;   // 打开时的自动开播还算数:真开播过一次(自动 / 用户按的)就不再自动开
        var rangeSize = 30, rangeIdx = 0, digitBuf = '', digitT = 0, epsSeq = 0;

        // ---------- 头部 ----------
        function paintHead(t, poster, meta, desc) {
            titleEl.textContent = t || '';
            if (poster && posterImg.getAttribute('data-p') !== poster) {
                posterImg.setAttribute('data-p', poster);
                posterImg.className = '';
                // 🖼️ 资源站封面拉不到 → 经 CORS 代理再拉(TV.imgVia / imgRetry,见 core.js);背景跟着换成拉得到的那个地址
                var pu = TV.imgVia ? TV.imgVia(poster) : poster, bg = function (u) { bgEl.style.backgroundImage = 'url("' + String(u).replace(/"/g, '%22') + '")'; };
                posterImg.__dgv = pu !== poster ? 1 : 0;
                posterImg.onload = function () { posterImg.className = 'ld'; if (posterImg.__dgv) bg(posterImg.src); };
                posterImg.onerror = function () { if (posterImg.getAttribute('data-p') === poster && TV.imgRetry) TV.imgRetry(posterImg, poster); };
                posterImg.src = pu;
                bg(pu);
            }
            posterPh.textContent = (t || '').slice(0, 8);
            if (meta != null) metaEl.textContent = meta;
            if (desc != null) descEl.textContent = desc;
        }
        function metaOf(w) {
            var a = [];
            if (w.year) a.push(w.year);
            if (w.area) a.push(w.area);
            if (w.type) a.push(w.type);
            if (w.remarks) a.push(w.remarks);
            if (w.label) a.push(w.label);
            return a.join(' · ');
        }
        function cleanDesc(s) { return String(s || '').replace(/<[^>]+>/g, '').replace(/&nbsp;/g, ' ').replace(/\s+/g, ' ').replace(/^\s+|\s+$/g, ''); }

        // ---------- 按钮行 ----------
        function curLine() { return work && work.lines[lineIdx]; }
        function playLabel() {
            var lw = work ? TV.api.lastWatch(work) : null;
            var line = curLine();
            var multi = eps.length > 1;
            if (lw && lw.time > 5) {
                var i = line ? TV.api.matchEp(line, lw.epName, -1) : -1;
                if (i >= 0 || !multi) return '▶ 继续 ' + (multi && eps[i] ? eps[i].name + ' ' : '') + TV.fmtTime(lw.time);
            }
            if (lw && lw.epName && multi) {
                var j = TV.api.matchEp(line, lw.epName, -1);
                if (j >= 0) return '▶ 继续 ' + eps[j].name;
            }
            return '▶ 播放' + (multi && eps[0] ? ' ' + eps[0].name : '');
        }
        function lineLabel() {
            var l = curLine();
            if (!l) return '线路';
            var bits = [l.name];
            if (l.res) bits.push(l.res);
            if (l.tag) bits.push(l.tag);
            return '线路:' + bits.join(' · ') + (work.lines.length > 1 ? '  ›' : '');
        }
        function paintBtns() {
            if (!work) { btnsEl.innerHTML = ''; return; }
            var focusAct = TV.focused() && btnsEl.contains(TV.focused()) ? TV.focused().getAttribute('data-act') : '';
            var fav = TV.api.isFav(work);
            btnsEl.innerHTML =
                '<div class="btn pri f" data-act="play" data-first>' + TV.esc(playLabel()) + '</div>' +
                '<div class="btn f' + (fav ? ' on' : '') + '" data-act="fav">' + (fav ? '♥ 已追剧' : '♡ 追剧') + '</div>' +
                '<div class="btn f" data-act="lines">' + TV.esc(lineLabel()) + '</div>' +
                (TV.noBackKey ? '<div class="btn f" data-act="back">返回</div>' : '');   // 旧版 App 返回键用不了(见 core.js TV.noBackKey)
            if (focusAct) { var b = TV.$('[data-act="' + focusAct + '"]', btnsEl); if (b) TV.focus(b, { noScroll: true }); }
        }
        TV.on(btnsEl, 'tvok', function (e) {
            var act = e.target.getAttribute('data-act');
            if (act === 'play') playResume();
            else if (act === 'fav') {
                TV.api.toggleFav(work).then(function (on) { TV.toast(on ? '已加入追剧,有更新会出现在首页「我的追剧」' : '已取消追剧'); paintBtns(); }, function () { TV.toast('操作失败,稍后再试'); });
            } else if (act === 'lines') openLines();
        });

        // ---------- 选集 ----------
        function paintEps() {
            var my = ++epsSeq;
            var line = curLine();
            if (!line) { epsEl.innerHTML = ''; return; }
            epsEl.innerHTML = '<div class="dt-eps-t">选集</div>' + TV.ui.loading('正在读取集数');
            TV.api.loadEps(line).then(function (list) {
                if (my !== epsSeq || dead) return;
                eps = list || [];
                if (epIdx >= eps.length) epIdx = 0;
                drawEps();
                paintBtns();
            }, function () {
                if (my !== epsSeq || dead) return;
                eps = [];
                epsEl.innerHTML = '<div class="dt-eps-t">选集</div><div class="empty">这条线路读不到集数,换一条线路试试</div>';
                paintBtns();
            });
        }
        function drawEps() {
            if (eps.length <= 1) { epsEl.innerHTML = ''; return; }
            var n = eps.length;
            rangeSize = n <= 40 ? n : n <= 300 ? 30 : n <= 600 ? 60 : 120;
            var longNames = eps.some(function (e) { return String(e.name).length > 6; });
            var cur = currentEpGuess();
            rangeIdx = Math.floor(Math.max(0, cur) / rangeSize);
            var h = '<div class="dt-eps-t">选集 <span class="dim">共 ' + n + ' 集 · 遥控器数字键可直接输集号</span></div>';
            if (n > rangeSize) {
                h += '<div class="chips sx dt-ranges" data-fg="ranges">';
                for (var r = 0; r * rangeSize < n; r++) {
                    var a = r * rangeSize + 1, b = Math.min(n, (r + 1) * rangeSize);
                    h += '<div class="chip f' + (r === rangeIdx ? ' on' : '') + '" data-r="' + r + '">' + a + '-' + b + '</div>';
                }
                h += '</div>';
            }
            h += '<div class="dt-grid' + (longNames ? ' long' : '') + '" data-fg="eps" data-enter="first"></div>';
            epsEl.innerHTML = h;
            drawRange();
        }
        function drawRange() {
            var grid = TV.$('.dt-grid', epsEl);
            if (!grid) return;
            var cur = currentEpGuess();
            var a = rangeIdx * rangeSize, b = Math.min(eps.length, a + rangeSize), h = '';
            for (var i = a; i < b; i++) {
                var nm = String(eps[i].name || ('第' + (i + 1) + '集'));
                var short = nm.replace(/^第0*(\d+)[集话期]$/, '$1');
                h += '<div class="ep f' + (i === cur ? ' on' : '') + '" data-ep="' + i + '">' + TV.esc(short) + '</div>';
            }
            grid.innerHTML = h;
            TV.each(TV.$$('.dt-ranges .chip', epsEl), function (c) { c.classList.toggle('on', +c.getAttribute('data-r') === rangeIdx); });
        }
        function currentEpGuess() {
            var lw = work ? TV.api.lastWatch(work) : null;
            if (lw && lw.epName && curLine()) { var i = TV.api.matchEp(curLine(), lw.epName, -1); if (i >= 0) return i; }
            return -1;
        }
        TV.on(epsEl, 'tvfocus', function (e) {
            var r = e.target.getAttribute('data-r');
            if (r != null && +r !== rangeIdx) { rangeIdx = +r; drawRange(); }
        });
        TV.on(epsEl, 'tvok', function (e) {
            var i = e.target.getAttribute('data-ep');
            if (i != null) { playEp(+i, true); return; }
            var r = e.target.getAttribute('data-r');
            if (r != null) { var g = TV.$('.dt-grid .ep', epsEl); if (g) TV.focus(g); }
        });

        // ---------- 线路面板(铺满屏幕,见 ui.js linePanel) ----------
        function openLines() {
            if (!work || !work.lines.length) return;
            TV.ui.linePanel({
                lines: work.lines, cur: lineIdx, testing: true,
                onPick: function (i) {
                    if (dead || !work || i === lineIdx) return;
                    // 开放访问没登录:2K / 4K 线路是登录福利 —— 问要不要登录,留在现在的线路;登录好了再换过去
                    if (TV.api.hdLocked && TV.api.hdLocked(work.lines[i])) {
                        if (TV.hdAsk) TV.hdAsk(function () { if (dead || !work) return; if (TV.api.refreshTags) TV.api.refreshTags(work.lines); lineChosenByUser = true; switchLine(i); });
                        return;
                    }
                    lineChosenByUser = true; switchLine(i);
                }
            });
        }
        // epName:按这一集对位(从播放器回来时用历史里记的那集);不给 = 当前选中的那集。then:集数读完(或没读到)后调
        function switchLine(i, epName, then) {
            var oldEpName = epName || (eps[epIdx] ? eps[epIdx].name : '');
            var my = ++epsSeq;   // 和 paintEps 共用序号:前一次没读完的集数晚到了也不会盖掉这条线路的
            // 焦点在选集里(集数 / 区间):格子要重画,先记下在哪,读完放回去(不然焦点跟着旧格子没了:OK 没反应、方向键跳回播放键)
            var f0 = TV.focused(), inEps = !!(f0 && epsEl.contains(f0)), fe = inEps ? f0.getAttribute('data-ep') : null;
            var fName = fe != null && eps[+fe] ? eps[+fe].name : '', fr = inEps ? f0.getAttribute('data-r') : null;
            var fR = fr != null ? +fr * rangeSize : -1;   // 在区间标签上:记那块的第一集(按旧的每块集数),重画后回到盖住它的那块,不跳回「当前集」那块
            lineIdx = i;
            var line = curLine();
            paintBtns();
            epsEl.innerHTML = TV.ui.loading('正在读取集数');
            function drawn() {
                drawEps();
                paintBtns();
                if (inEps) refocusEps(line, fName, fR);
                if (then) then();
            }
            TV.api.loadEps(line).then(function (list) {
                if (dead || my !== epsSeq) return;
                eps = list || [];
                epIdx = Math.max(0, TV.api.matchEp(line, oldEpName, 0));
                drawn();
            }, function () { if (dead || my !== epsSeq) return; eps = []; drawn(); });
        }
        // 换线前焦点在选集里:放回同名的那集(新线路没有 → 选中的那集;只有一集 → 播放键);
        //   在区间标签上(fR = 那块的第一集)→ 回到新线路上盖住那一集的区间标签,格子跟着切过去;读集数时用户已经挪开了就不抢
        function refocusEps(line, name, fR) {
            if (TV.focused()) return;
            var x = null;
            if (fR >= 0 && eps.length > rangeSize) {
                var r = Math.floor(Math.min(fR, eps.length - 1) / rangeSize);
                if (r !== rangeIdx) { rangeIdx = r; drawRange(); }
                x = TV.$('.dt-ranges .chip[data-r="' + r + '"]', epsEl);
            }
            if (!x) {
                var k = name ? TV.api.matchEp(line, name, -1) : -1;
                if (k < 0) k = epIdx;
                if (eps.length > 1 && Math.floor(k / rangeSize) !== rangeIdx) { rangeIdx = Math.floor(k / rangeSize); drawRange(); }
                x = TV.$('.dt-grid .ep[data-ep="' + k + '"]', epsEl) || TV.$('.dt-grid .ep', epsEl) || TV.$('[data-act="play"]', btnsEl);
            }
            if (x) TV.focus(x);
        }

        // ---------- 自动选最快(我的 → 设置里开;网页版「刷新线路」旁的同一个开关,随账号走) ----------
        //   开着时:按视频速度挑(1 小时内测过的直接用;可能更快的线路测完视频,最多 6 条),换到挑出来的那条;挑完前按了播放,先记下,挑完(最多 15 秒)换好再播。
        //   继续观看接着上次那条、用户自己挑了线路:不管
        function onFastest() {
            if (dead || fastDone) return;
            fastDone = true; clearTimeout(fastT);
            var b = lineChosenByUser ? -1 : TV.api.fastestLine(work);
            if (b >= 0 && b !== lineIdx) {
                if (fastWait) TV.toast('换到最快的线路「' + work.lines[b].name + '」', 2000);
                switchLine(b, null, runFastWait);
            } else runFastWait();
        }
        function runFastWait() {
            var w = fastWait;
            fastWait = null;
            if (!w || dead) return;
            if (w.kind === 'resume') playResume();
            else { var k = TV.api.matchEp(curLine(), w.name, -1); playEp(k >= 0 ? k : 0); }
        }
        function waitFastest(w) {
            if (fastDone || lineChosenByUser) return false;
            fastWait = w;
            TV.toast('正在找最快的线路…', 3000);
            clearTimeout(fastT);
            fastT = setTimeout(function () { if (!dead && !fastDone) { fastDone = true; runFastWait(); } }, 15000);
            return true;
        }

        // ---------- 播放 ----------
        function playEp(i, fromGrid) {
            if (!work) return;
            if (waitFastest({ kind: 'ep', name: eps[i] ? eps[i].name : '' })) return;
            var line = curLine();
            if (!line) { TV.toast('没有可用的线路'); return; }
            if (!eps.length) { TV.toast('这条线路读不到集数,换一条试试'); openLines(); return; }
            epIdx = Math.max(0, Math.min(eps.length - 1, i));
            var at = TV.api.getResume(work, eps[epIdx].name, eps.length === 1);   // 单集与否按这条线路算(同 saveProgress)
            fastWait = null;   // 已经开播:测完前记下的那次(等的时候自己挑了线路、直接播了)别等测完再开一个播放器
            autoGo = false;    // 同理:等起播线路的 waitPick 还在轮询,别到 3.5 秒再开一个(返回到这页也不再自动开)
            // autoLine:线路不是用户自己挑的(继续观看接着上次那条 / 测速自动选的)→ 播放器发现本机早测出它连不上就直接换,不先等超时
            TV.go('player', { work: work, line: lineIdx, ep: epIdx, at: at, autoLine: !lineChosenByUser });
        }
        function playResume() {
            if (!work) return;
            if (waitFastest({ kind: 'resume' })) return;
            if (!eps.length && curLine()) {
                // 集数还没读完:读完马上播
                TV.api.loadEps(curLine()).then(function (list) { if (dead) return; eps = list || []; if (eps.length) playResume(); else { TV.toast('这条线路读不到集数,换一条试试'); openLines(); } });   // 读的时候退出了详情:别再弹出播放器
                return;
            }
            var lw = TV.api.lastWatch(work), i = 0;
            if (lw && lw.epName) { i = TV.api.matchEp(curLine(), lw.epName, 0); if (i < 0) i = 0; }
            playEp(i);
        }

        // ---------- 数据 ----------
        function setWork(w) {
            work = w;
            if (!work.lines.length) { stateEl.innerHTML = '<div class="dt-warn">这部片子暂时没有能播的线路</div>'; return; }
            TV.api.orderLines(work);
            // 起始线路:历史里上次用的 > 测速最好的(先按顺序第一条,测完再换,除非用户自己选过)
            var lw = TV.api.lastWatch(work);
            lineIdx = 0;
            if (lw && lw.lineKey) TV.each(work.lines, function (l, i) { if (l.key === lw.lineKey) lineIdx = i; });
            var fromHistory = !!(lw && lw.lineKey && work.lines[lineIdx] && work.lines[lineIdx].key === lw.lineKey);
            paintHead(work.title, work.poster || params.poster, metaOf(work), cleanDesc(work.desc) || descEl.textContent);
            stateEl.innerHTML = '';
            paintBtns();
            paintEps();
            loadRelated();
            if (!TV.focused() || !el.contains(TV.focused())) TV.focusFirst(btnsEl);
            // 测速(和网页版共用测速缓存);没用过的片子测完换到最好的线路
            var picked = fromHistory;
            //   清单测完再拉几条线路的一小段视频(清单在国内、视频在国外的线路晚高峰会卡);开播 / 离开详情页就停
            //   开了「自动选最快」(继续观看接着上次那条时不管):按视频速度挑,可能更快的线路都测视频(最多 6 条),挑好换过去(onFastest)
            var fastest = !fromHistory && !!(TV.api.autoFastest && TV.api.autoFastest());
            fastDone = !fastest;
            tester = TV.api.testLines(work, function () {
                if (dead) return;
                // 自动选最快已经挑好了(onFastest)就不再按延迟换:会把最快那条换回去,还会让等着换好再播的那次落空
                if (!picked && !lineChosenByUser && !(fastest && fastDone)) {
                    var b = TV.api.bestLine(work);
                    if (b >= 0 && b !== lineIdx && work.lines[b].latency < 9000) { switchLine(b); }
                }
                paintBtns();
            }, { video: true, fastest: fastest, onFastest: onFastest, alive: function () { var c = TV.current(); return !dead && !!c && c.name === 'detail'; } });
            setTimeout(function () { picked = true; }, 3500);   // 3.5 秒后不再自动换线路,免得用户正要按 OK 时按钮变了
            if (params.autoplay) {
                params.autoplay = false;   // 只开一次:从播放器返回到这一页不再自动开播
                if (fromHistory || fastest) playResume();
                else (function waitPick() {
                    // 起播线路定下来再开播:选中的是本机测通(直连 / 代理)的快线(清单 <600ms,或 1 小时内测过视频、够快 ≥码率×3.4)就走;
                    //   否则等到 3.5 秒自动挑线结束
                    if (dead || !autoGo) return;   // 等的时候用户自己按了播放:已经开播了
                    var l = work.lines[lineIdx];
                    if (picked || (l && (l.test === 'direct' || l.test === 'proxy') && (l.latency < 600 || TV.api.segFull(l)) && TV.api.bestLine(work) === lineIdx)) { playResume(); return; }
                    setTimeout(waitPick, 200);
                })();
            }
        }
        // ---------- 相关推荐(服务器 /api/related):选集下面一排,点了打开那一部;返回键回到这一部 ----------
        function loadRelated() {
            if (!TV.api.related) return;
            TV.api.related(work).then(function (list) {
                if (dead || !list.length) return;
                relEl.innerHTML = '';
                relEl.appendChild(TV.ui.row('相关推荐', list, function (it) { TV.openItem(it); }, { id: 'rel' }));
            }, function () { });
        }
        function notFound(title) {
            stateEl.innerHTML = '<div class="dt-warn">没找到「' + TV.esc(title) + '」的片源</div>';
            btnsEl.innerHTML = '<div class="btn pri f" data-act="research" data-first>换个名字搜</div><div class="btn f" data-act="back">返回</div>';
            TV.focusFirst(btnsEl);
        }
        TV.on(btnsEl, 'tvok', function (e) {
            var act = e.target.getAttribute('data-act');
            if (act === 'research') TV.go('search', { q: titleEl.textContent.replace(/\s*第.+季$/, '') }, { replace: true });
            else if (act === 'back') TV.back();
        });

        function load() {
            if (params.work) { setWork(params.work); return; }
            if (params.hist) {
                var w = TV.api.workFromHistory(params.hist);
                if (w && w.lines.length) { setWork(w); return; }
                params.title = params.hist.name;
            }
            var t = params.title || (params.fav && (params.fav.data && params.fav.data.name)) || '';
            if (params.fav && params.fav.data) {
                var fw = TV.api.workFromFav ? TV.api.workFromFav(params.fav) : null;
                if (fw && fw.lines.length) { setWork(fw); return; }
            }
            paintHead(t, params.poster, params.year ? String(params.year) : '', '');
            stateEl.innerHTML = TV.ui.loading('正在各个资源站里找「' + t + '」');
            btnsEl.innerHTML = '<div class="btn f" data-act="back" data-first>返回</div>';
            TV.focusFirst(btnsEl);
            TV.api.findWork(t, { year: params.year, original: params.original, media: params.media }).then(function (w) {
                if (dead) return;
                if (!w) { notFound(t); return; }
                if (!w.poster && params.poster) w.poster = params.poster;
                TV.focus(null);
                setWork(w);
                TV.focusFirst(btnsEl);
            }, function () { if (!dead) notFound(t); });
        }
        load();

        // 数字键:输集号,停 1 秒跳过去
        function digit(d) {
            if (eps.length <= 1) return false;
            digitBuf = (digitBuf + d).slice(-4);
            TV.toast('跳到第 ' + digitBuf + ' 集', 1200);
            clearTimeout(digitT);
            digitT = setTimeout(function () {
                var n = parseInt(digitBuf, 10); digitBuf = '';
                var i = TV.ui.epAt(eps, n);
                if (i < 0) { TV.toast('没有第 ' + n + ' 集'); return; }
                goCell(i);
            }, 1000);
            return true;
        }
        function goCell(i) {
            var p = Math.floor(i / rangeSize);
            if (p !== rangeIdx) { rangeIdx = p; drawRange(); }
            var x = TV.$('.dt-grid .ep[data-ep="' + i + '"]', epsEl);
            if (x) TV.focus(x);
        }

        return {
            el: el,
            onKey: function (k) {
                if (/^d\d$/.test(k.name)) return digit(k.name.slice(1));
                return TV.ui.epKeys(k.name, {
                    grid: TV.$('.dt-grid', epsEl), n: eps.length, size: rangeSize, page: function () { return rangeIdx; }, go: goCell,
                    up: function () { var c = TV.$('.dt-ranges .chip.on', epsEl); if (!c) return false; TV.focus(c); return true; }
                });
            },
            onBack: function () {
                var f = TV.focused();
                if (f && (epsEl.contains(f) || relEl.contains(f))) { var b = TV.$('[data-act="play"]', btnsEl); if (b) { TV.focus(b); var w = TV.$('.dt-wrap', el); if (w) w.scrollTop = 0; return true; } }
                return false;
            },
            onShow: function (back) {
                if (back && work) {
                    // 从播放器回来:进度、当前集都可能变了;播放器里换过线路(手动 / 放不了自动换)→ 详情页跟着换,
                    // 否则「▶ 继续」又回到刚换掉的旧线路(常常就是放不了的那条)
                    var lw = TV.api.lastWatch(work), li = -1;
                    if (lw && lw.lineKey && curLine() && curLine().key !== lw.lineKey) TV.each(work.lines, function (l, i) { if (l.key === lw.lineKey) li = i; });
                    if (li >= 0) { lineChosenByUser = true; switchLine(li, lw.epName); }
                    else { paintBtns(); if (eps.length > 1) drawRange(); }
                    var b = TV.$('[data-act="play"]', btnsEl);
                    if (b) TV.focus(b, { noScroll: true });
                }
            },
            destroy: function () { dead = true; clearTimeout(digitT); clearTimeout(fastT); if (tester && tester.cancel) tester.cancel(); }
        };
    });
})();
