/* E视界 电视版 · 通用界面块(海报卡 / 横排 / 海报墙 / 顶栏)
 * 统一的条目格式(各接口的数据先转成这个再画):
 *   { title, poster, year, note(右下角小字,如"更新至20集"), badge(右上角,如评分), sub(片名下一行), progress(0~1,继续观看进度条),
 *     wide(横版卡), ...其它字段原样带着,点开时交回给调用方 }
 */
(function () {
    'use strict';
    var TV = window.TV;
    var ui = TV.ui = {};

    ui.card = function (it, i, opt) {
        opt = opt || {};
        var cls = 'card f' + (it.wide ? ' wide' : '') + (it.more ? ' more' : '') + (opt.cls ? ' ' + opt.cls : '');
        var h = '<div class="' + cls + '" data-i="' + i + '"' + (opt.attrs || '') + '><div class="pic">';
        if (it.poster) h += '<img data-src="' + TV.esc(it.poster) + '" alt="">';
        h += '<div class="ph">' + TV.esc(it.more ? it.title : (it.title || '').slice(0, 12)) + '</div>';
        if (it.badge) h += '<span class="badge">' + TV.esc(it.badge) + '</span>';
        if (it.flag) h += '<span class="badge l">' + TV.esc(it.flag) + '</span>';
        if (it.progress > 0) h += '<div class="prog"><i style="width:' + Math.min(100, Math.round(it.progress * 100)) + '%"></i></div>';
        else if (it.note) h += '<div class="note">' + TV.esc(it.note) + '</div>';
        h += '</div>';
        if (!it.more) {
            h += '<div class="nm">' + TV.esc(it.title) + '</div>';
            if (it.sub) h += '<div class="sub">' + TV.esc(it.sub) + '</div>';
        }
        return h + '</div>';
    };

    // TMDB 卡片画好以后把 TMDB 分换成豆瓣分(问到才换)
    function scoreLater(el, items) {
        if (!TV.api || !TV.api.scoreCards) return;
        TV.api.scoreCards(items, function (i, text, it) {
            if (items[i] !== it) return;   // 海报墙已经换了一批
            var c = TV.$('.card[data-i="' + i + '"]', el), pic = c && TV.$('.pic', c), b = pic && TV.$('.badge', pic);
            if (!pic) return;
            if (!b) { b = TV.el('<span class="badge"></span>'); pic.appendChild(b); }
            b.textContent = text;
        });
    }

    // 一个横排:标题 + 可横向滚动的卡片。返回 DOM;onPick(item, index) 在 OK 时调用
    ui.row = function (title, items, onPick, opt) {
        opt = opt || {};
        var h = '<div class="row" data-fg="row"' + (opt.id ? ' data-row="' + TV.esc(opt.id) + '"' : '') + '>' +
            '<div class="row-t">' + TV.esc(title) + (opt.hint ? '<span class="dim">' + TV.esc(opt.hint) + '</span>' : '') + '</div>' +
            '<div class="row-s sx">';
        TV.each(items, function (it, i) { h += ui.card(it, i); });
        h += '</div></div>';
        var el = TV.el(h);
        el._items = items;
        TV.on(el, 'tvok', function (e) {
            var c = e.target.closest ? e.target.closest('.card') : e.target;
            if (!c) return;
            var it = items[+c.getAttribute('data-i')];
            if (it && onPick) onPick(it, +c.getAttribute('data-i'), c);
        });
        TV.lazy(el);
        scoreLater(el, items);
        return el;
    };

    // 海报墙(一行 6 张),可以不断 append 下一页
    ui.wall = function (onPick, opt) {
        opt = opt || {};
        var el = TV.el('<div class="wall" data-fg="wall"></div>');
        var items = [];
        el._items = items;
        el.add = function (more) {
            var h = '';
            TV.each(more, function (it) { h += ui.card(it, items.length); items.push(it); });
            var tmp = document.createElement('div');
            tmp.innerHTML = h;
            while (tmp.firstChild) el.appendChild(tmp.firstChild);
            TV.lazy(el);
            scoreLater(el, items);
        };
        el.clear = function () { items.length = 0; el.innerHTML = ''; };
        TV.on(el, 'tvok', function (e) {
            var c = e.target.closest ? e.target.closest('.card') : e.target;
            if (!c || !el.contains(c)) return;
            var idx = +c.getAttribute('data-i');
            if (items[idx] && onPick) onPick(items[idx], idx, c);
        });
        // 焦点走到倒数两行时要下一页
        if (opt.onNearEnd) TV.on(el, 'tvfocus', function (e) {
            var c = e.target;
            if (!c.classList || !c.classList.contains('card')) return;
            if (+c.getAttribute('data-i') >= items.length - 12) opt.onNearEnd();
        });
        return el;
    };

    ui.loading = function (text) { return '<div class="loading"><span class="spin"></span>' + TV.esc(text || '加载中') + '</div>'; };
    ui.empty = function (text) { return '<div class="empty">' + TV.esc(text || '这里还没有内容') + '</div>'; };

    // ---------- 铺满屏幕的选择面板(选集 / 线路):几百集、几十个资源站时不用一个个按 ----------
    // 一块放多少集(面板 10 集一行 → 50 集 5 行,一屏放得下)
    ui.epPage = function (n) { return n <= 60 ? Math.max(n, 1) : n <= 600 ? 50 : 100; };
    ui.epShort = function (name, i) { return String(name || ('第' + (i + 1) + '集')).replace(/^第0*(\d+)[集话期]$/, '$1'); };
    // 输的集号 → 下标:先找集名就是这个数的(前面有预告 / 先导片时第 5 集不是第 5 格),再按第几格;没有 = -1
    ui.epAt = function (eps, num) {
        for (var i = 0; i < eps.length; i++) { var m = /^第?0*(\d{1,4})[集话期]?$/.exec(String(eps[i].name || '').replace(/^\s+|\s+$/g, '')); if (m && +m[1] === num) return i; }
        return num >= 1 && num <= eps.length ? num - 1 : -1;
    };
    // 集数格里的方向键:← → 按集的顺序走(行尾接下一行);最后一行再按 ↓ 翻到下一块;第一行按 ↑ 交给 o.up(去区间那一排)
    //   o:{ grid, n, size, page(), go(下标), up() };焦点不在格子里 / 不归这里管 → false
    ui.epKeys = function (dir, o) {
        var f = TV.focused(), at = f && o.grid && o.grid.contains(f) ? f.getAttribute('data-ep') : null;
        if (at == null) return false;
        var i = +at, j = i, a = o.page() * o.size, b = Math.min(o.n, a + o.size) - 1, cells = o.grid.querySelectorAll('.ep'), cols = 1;
        while (cols < cells.length && cells[cols].offsetTop === cells[0].offsetTop) cols++;
        if (dir === 'left') j = i - 1;
        else if (dir === 'right') j = i + 1;
        else if (dir === 'down') {
            if (i + cols <= b) j = i + cols;
            else if (Math.floor((i - a) / cols) < Math.floor((b - a) / cols)) j = b;      // 下面那行没满
            else j = b + 1 < o.n ? Math.min(b + 1 + (i - a) % cols, o.n - 1) : i;
        } else if (dir === 'up') {
            if (i - cols < a) return !!(o.up && o.up());
            j = i - cols;
        } else return false;
        if (j >= 0 && j < o.n && j !== i) o.go(j);
        return true;
    };
    // 选集面板。opt:{ eps, cur, title, onPick(下标), onClose }
    ui.epPanel = function (opt) {
        var eps = opt.eps || [], n = eps.length, size = ui.epPage(n), page = Math.floor(Math.max(0, opt.cur) / size), buf = '', bufT = 0;
        var big = eps.some(function (e) { return String(e.name).length > 6; });
        var h = '<div class="xp"><div class="xp-h">' + TV.esc(opt.title || '选集') + '<span class="dim">共 ' + n + ' 集 · 数字键直接输集号' + (n > size ? ' · 最后一行再按 ↓ 翻页' : '') + '</span></div>';
        if (n > size) {
            h += '<div class="xp-r" data-fg="xr">';
            for (var r = 0; r * size < n; r++) h += '<div class="chip f" data-r="' + r + '">' + (r * size + 1) + '-' + Math.min(n, (r + 1) * size) + '</div>';
            h += '</div>';
        }
        var el = TV.el(h + '<div class="xp-b sy"><div class="xp-eps' + (big ? ' long' : '') + '" data-fg="xe" data-enter="first"></div></div></div>');
        var grid = TV.$('.xp-eps', el);
        function draw() {
            var s = '', a = page * size, b = Math.min(n, a + size);
            for (var i = a; i < b; i++) s += '<div class="ep f' + (i === opt.cur ? ' on' : '') + '" data-ep="' + i + '">' + TV.esc(ui.epShort(eps[i].name, i)) + '</div>';
            grid.innerHTML = s;
            TV.$('.xp-b', el).scrollTop = 0;
            TV.each(TV.$$('.xp-r .chip', el), function (c) { c.classList.toggle('on', +c.getAttribute('data-r') === page); });
        }
        function go(i) {
            var p = Math.floor(i / size);
            if (p !== page) { page = p; draw(); }
            var x = TV.$('.ep[data-ep="' + i + '"]', grid);
            if (x) TV.focus(x);
        }
        function flip(d) { var p = page + d; if (p >= 0 && p * size < n) go(p * size); return true; }
        function digit(d) {
            buf = (buf + d).slice(-4);
            TV.toast('跳到第 ' + buf + ' 集', 1200);
            clearTimeout(bufT);
            bufT = setTimeout(function () {
                var k = ui.epAt(eps, parseInt(buf, 10));
                if (k < 0) TV.toast('没有第 ' + parseInt(buf, 10) + ' 集'); else if (L.state !== 'gone') go(k);
                buf = '';
            }, 900);
            return true;
        }
        var keys = { grid: grid, n: n, size: size, page: function () { return page; }, go: go, up: function () { var c = TV.$('.xp-r .chip.on', el); if (c) TV.focus(c); return true; } };
        draw();   // 先画好再挂上去:挂上去时 onOpen 可能当场就跑(焦点要落在当前集)
        var L = TV.layer(el, {
            onOpen: function () { go(Math.max(0, Math.min(n - 1, opt.cur))); },
            onClose: function () { clearTimeout(bufT); if (opt.onClose) opt.onClose(); },
            onKey: function (k) {
                if (/^d\d$/.test(k.name)) return digit(k.name.slice(1));
                if (k.name === 'chdown' || k.name === 'next') return flip(1);
                if (k.name === 'chup' || k.name === 'prev') return flip(-1);
                return ui.epKeys(k.name, keys);
            }
        });
        TV.on(el, 'tvfocus', function (e) { var r = e.target.getAttribute('data-r'); if (r != null && +r !== page) { page = +r; draw(); } });
        TV.on(el, 'tvok', function (e) {
            var r = e.target.getAttribute('data-r'), i = e.target.getAttribute('data-ep');
            if (r != null) { var c = TV.$('.ep.on', grid) || TV.$('.ep', grid); if (c) TV.focus(c); return; }
            if (i == null) return;
            L.close();
            TV.whenSettled(function () { opt.onPick(+i); });
        });
        return L;
    };
    // 线路面板。opt:{ lines, cur, testing(还在测速:没测到的写「测速中」), onPick(下标), onClose(选了没有) }
    ui.linePanel = function (opt) {
        var api = TV.api, picked = false, last = '', t = 0;
        function locked(l) { return !!(api.hdLocked && api.hdLocked(l)); }
        function cell(l, i) {
            // 延迟和这一小时实测的视频速度合成一段(546ms · 8.5M/s);视频跟不上画质时速度标红
            var vs = api.speedText ? api.speedText(l) : '';
            var sp = l.latency >= 9000 ? '<span class="lp-bad">连不上</span>' :
                l.test ? '<span class="lp-ms">' + (l.test === 'server' ? '可能放不了' : l.latency + 'ms' + (vs ? ' · <b class="' + (api.speedClass ? api.speedClass(l) : '') + '">' + TV.esc(vs) + '</b>' : (l.segNa ? ' · <b class="spd-na">视频测不通</b>' : ''))) + '</span>' :
                    opt.testing ? '<span class="lp-ms dim">测速中</span>' : vs ? '<span class="lp-ms"><b class="' + (api.speedClass ? api.speedClass(l) : '') + '">' + TV.esc(vs) + '</b></span>' : '';
            return '<div class="lp-i f' + (i === opt.cur ? ' on' : '') + '" data-l="' + i + '"><div class="lp-n">' + TV.esc(l.name) +
                (l.tag ? '<span class="tg ' + (l.tagCls || '') + '">' + TV.esc(l.tag) + '</span>' : '') + (l.res ? '<span class="tg">' + TV.esc(l.res) + '</span>' : '') +
                (locked(l) ? '<span class="tg vip">会员</span>' : '') +
                '</div><div class="lp-s">' + sp + (i === opt.cur ? '<span class="lp-ck">正在用</span>' : '') + '</div></div>';
        }
        var el = TV.el('<div class="xp lp"><div class="xp-h">选择线路<span class="dim">共 ' + opt.lines.length + ' 条</span></div><div class="xp-b sy"><div class="lp-l" data-fg="xl"></div></div></div>');
        var list = TV.$('.lp-l', el);
        function fill() {
            var h = '';
            TV.each(opt.lines, function (l, i) { h += cell(l, i); });
            if (h === last) return;
            last = h;
            var f = TV.focused(), fi = f && list.contains(f) ? f.getAttribute('data-l') : null;
            list.innerHTML = h;
            if (fi != null) { var x = TV.$('[data-l="' + fi + '"]', list); if (x) TV.focus(x, { noScroll: true }); }
        }
        fill();
        var L = TV.layer(el, {
            onOpen: function () { var on = TV.$('.lp-i.on', list); if (on) TV.focus(on); },
            onClose: function () { clearInterval(t); if (opt.onClose) opt.onClose(picked); }
        });
        t = setInterval(fill, 1500);     // 测速结果陆续回来,面板跟着刷新
        TV.on(el, 'tvok', function (e) {
            var x = e.target.closest ? e.target.closest('.lp-i') : e.target;
            if (!x) return;
            var i = +x.getAttribute('data-l');
            picked = true;
            L.close();
            TV.whenSettled(function () { opt.onPick(i); });
        });
        return L;
    };

    // 卡片在屏幕上的位置(做"跟随"动画、找附近的卡用)
    ui.indexOf = function (el) { return el ? +el.getAttribute('data-i') : -1; };
})();
