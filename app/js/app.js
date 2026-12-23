/*
 * Reolink2WebOS - app logic: boot, camera grid, full screen player, settings.
 *
 * The app never sees the NVR password. It talks to two services on the TV itself:
 *   bridge  127.0.0.1:8130  NVR login, channel list, snapshots, connection settings
 *   go2rtc  127.0.0.1:1984  live video (MSE over WebSocket, or HLS)
 * For testing in a desktop browser both can be overridden: index.html?bridge=host:port&go2rtc=host:port
 */
(function () {
    'use strict';

    var VERSION = '0.1.0';
    var query = parseQuery(location.search);
    var BRIDGE = 'http://' + (query.bridge || '127.0.0.1:8130');
    var GO2RTC = query.go2rtc || '127.0.0.1:1984';
    var PREFS_KEY = 'r2w.prefs';
    var T = window.I18N.T;

    var LAYOUTS = ['auto', '1+5', '2x2', '3x3', '4x2', '4x3', '4x4', '1x1'];
    var REFRESH_GAP = { fast: 0, normal: 400, slow: 3000 };      // pause between two snapshots
    var REFRESH_AGE = { fast: 800, normal: 1500, slow: 4000 };   // a cached snapshot this fresh is fine
    var OSD_MS = 5000;

    var KEY = {
        LEFT: [37], UP: [38], RIGHT: [39], DOWN: [40], OK: [13],
        BACK: [461, 8, 27], RED: [403, 82], GREEN: [404], YELLOW: [405], BLUE: [406],
        CH_UP: [33, 427], CH_DOWN: [34, 428]
    };
    function is(k, name) { return KEY[name].indexOf(k) >= 0; }

    var DEFAULT_PREFS = {
        selected: null,       // channels to show, in channel order; null = all
        layout: 'auto',
        quality: 'main',      // full screen: main | sub
        refresh: 'normal',
        labels: true,
        fit: 'fit',           // grid pictures: fit (whole picture) | fill (cropped to the cell)
        audio: false,
        lang: 'en',
        modeFor: {}           // '<ch>:<quality>' -> 'hls' when MSE could not play it
    };

    var prefs = loadPrefs();
    window.I18N.set(prefs.lang);

    var state = {
        view: 'boot',
        configured: false,
        channels: [],         // [{ ch, name, online }]
        guessed: false,       // made up from the saved count, because the NVR did not answer
        page: 0,
        focusKey: null
    };

    var $ = function (id) { return document.getElementById(id); };

    /* ================================================================ utilities */

    function parseQuery(s) {
        var out = {};
        s.replace(/^\?/, '').split('&').forEach(function (p) {
            if (!p) return;
            var i = p.indexOf('=');
            out[decodeURIComponent(i < 0 ? p : p.slice(0, i))] = i < 0 ? '' : decodeURIComponent(p.slice(i + 1));
        });
        return out;
    }

    function loadPrefs() {
        var p = {};
        try { p = JSON.parse(localStorage.getItem(PREFS_KEY) || '{}') || {}; } catch (e) {}
        var out = {};
        for (var k in DEFAULT_PREFS) out[k] = p.hasOwnProperty(k) ? p[k] : DEFAULT_PREFS[k];
        if (!out.modeFor || typeof out.modeFor !== 'object') out.modeFor = {};
        return out;
    }
    function savePrefs() { try { localStorage.setItem(PREFS_KEY, JSON.stringify(prefs)); } catch (e) {} }

    function request(method, path, body, timeoutMs) {
        return new Promise(function (resolve, reject) {
            var xhr = new XMLHttpRequest();
            xhr.open(method, BRIDGE + path, true);
            xhr.timeout = timeoutMs || 15000;
            xhr.onload = function () {
                var data = null;
                try { data = JSON.parse(xhr.responseText); } catch (e) {}
                if (xhr.status >= 200 && xhr.status < 300 && data) return resolve(data);
                var err = new Error((data && data.error) || ('HTTP ' + xhr.status));
                err.status = xhr.status;
                err.auth = !!(data && data.auth) || xhr.status === 401;
                reject(err);
            };
            xhr.onerror = function () { var e = new Error('bridge unreachable'); e.down = true; reject(e); };
            xhr.ontimeout = function () { var e = new Error('timeout'); e.down = true; reject(e); };
            if (body) {
                xhr.setRequestHeader('Content-Type', 'application/json');
                xhr.send(JSON.stringify(body));
            } else xhr.send();
        });
    }

    function pad(n) { return n < 10 ? '0' + n : String(n); }
    function clock() { var d = new Date(); return pad(d.getHours()) + ':' + pad(d.getMinutes()) + ':' + pad(d.getSeconds()); }

    function applyTexts() {
        var nodes = document.querySelectorAll('[data-t]');
        for (var i = 0; i < nodes.length; i++) nodes[i].textContent = T(nodes[i].getAttribute('data-t'));
        $('grid-hint').textContent = T('hintGrid');
        $('in-pass').placeholder = state.hasPassword ? T('passwordSaved') : '';
        $('version').textContent = 'Reolink2WebOS ' + VERSION;
    }

    function exitApp() {
        stopGrid();
        player.stop();
        try {
            if (window.webOSSystem && window.webOSSystem.platformBack) return window.webOSSystem.platformBack();
            if (window.PalmSystem && window.PalmSystem.platformBack) return window.PalmSystem.platformBack();
        } catch (e) {}
        window.close();
    }

    function channelName(ch) {
        for (var i = 0; i < state.channels.length; i++) if (state.channels[i].ch === ch) return state.channels[i].name;
        return 'Camera ' + (ch + 1);
    }
    function channelInfo(ch) {
        for (var i = 0; i < state.channels.length; i++) if (state.channels[i].ch === ch) return state.channels[i];
        return null;
    }
    function shownChannels() {
        var all = state.channels.map(function (c) { return c.ch; });
        if (!prefs.selected) return all;
        return all.filter(function (ch) { return prefs.selected.indexOf(ch) >= 0; });
    }

    /* ================================================================ focus */

    function focusables() {
        var list = document.querySelectorAll('#v-' + state.view + ' .focusable');
        var out = [];
        for (var i = 0; i < list.length; i++) if (list[i].offsetParent !== null) out.push(list[i]);
        return out;
    }

    function current() { return document.querySelector('#v-' + state.view + ' .focused'); }

    function setFocus(el) {
        var old = document.querySelectorAll('.focused');
        for (var i = 0; i < old.length; i++) old[i].classList.remove('focused');
        if (!el) return;
        el.classList.add('focused');
        if (state.view === 'settings' && el.scrollIntoView) el.scrollIntoView({ block: 'nearest' });
        state.focusKey = el.getAttribute('data-key') || el.id || null;
    }

    // Spatial navigation: the nearest focusable element in the arrow's direction.
    function moveFocus(dx, dy) {
        var cur = current(), list = focusables();
        if (!cur) { setFocus(list[0]); return true; }
        var a = cur.getBoundingClientRect();
        var ax = a.left + a.width / 2, ay = a.top + a.height / 2;
        var best = null, bestScore = Infinity;
        list.forEach(function (el) {
            if (el === cur) return;
            var b = el.getBoundingClientRect();
            var bx = b.left + b.width / 2, by = b.top + b.height / 2;
            var main = dx ? (bx - ax) * dx : (by - ay) * dy;
            if (main <= 1) return;
            var side = dx ? Math.abs(by - ay) : Math.abs(bx - ax);
            // Prefer elements that overlap on the other axis (same row / same column).
            var overlap = dx ? (b.top < a.bottom && b.bottom > a.top) : (b.left < a.right && b.right > a.left);
            var score = main + side * (overlap ? 0.5 : 3);
            if (score < bestScore) { bestScore = score; best = el; }
        });
        if (best) { setFocus(best); return true; }
        return false;
    }

    /* ================================================================ views */

    function show(view) {
        if (state.view === 'grid' && view !== 'grid') stopGrid();
        if (state.view === 'player' && view !== 'player') player.stop();
        state.view = view;
        ['boot', 'grid', 'player', 'settings'].forEach(function (v) { $('v-' + v).classList.toggle('hidden', v !== view); });
    }

    /* ================================================================ boot */

    var bootTimer = null;

    function boot() {
        clearTimeout(bootTimer);
        show('boot');
        $('boot-msg').textContent = T('loading');
        $('boot-hint').textContent = '';
        request('GET', '/api/health', null, 4000).then(function (h) {
            state.configured = !!h.configured;
            if (!h.configured) return openSettings(T('notConfigured'));
            return loadChannels().then(function () { openGrid(); }, function (e) {
                if (e.auth) return openSettings(T('loginFailed', e.message), true);
                // The NVR is not answering: show the grid anyway with what the bridge knows.
                return request('GET', '/api/config').then(function (c) {
                    state.channels = [];
                    state.guessed = true;
                    for (var ch = 0; ch < (c.channelCount || 8); ch++) state.channels.push({ ch: ch, name: 'Camera ' + (ch + 1), online: true });
                    openGrid(T('connectFailed', e.message));
                });
            });
        }).catch(function () {
            $('boot-msg').textContent = T('bridgeDown');
            $('boot-hint').textContent = T('bridgeDownHint');
            bootTimer = setTimeout(boot, 4000);
        });
    }

    function loadChannels(refresh) {
        return request('GET', '/api/channels' + (refresh ? '?refresh=1' : '')).then(function (r) {
            state.channels = r.channels || [];
            state.guessed = false;
            return state.channels;
        });
    }

    /* ================================================================ grid */

    var grid = { token: 0, timer: null, ageTimer: null, urls: {}, at: {}, refreshTimer: null };

    function layoutSpec(n) {
        var l = prefs.layout;
        if (l === 'auto') {
            if (n <= 1) l = '1x1';
            else if (n === 2) return { cols: 2, rows: 1, per: 2 };
            else if (n <= 4) l = '2x2';
            else if (n <= 6) l = '1+5';
            else if (n <= 9) l = '3x3';
            else if (n <= 12) l = '4x3';
            else l = '4x4';
        }
        if (l === '1+5') return { cols: 3, rows: 3, per: 6, big: true };
        var m = /^(\d)x(\d)$/.exec(l);
        var cols = parseInt(m[1], 10), rows = parseInt(m[2], 10);
        return { cols: cols, rows: rows, per: cols * rows };
    }

    function openGrid(status) {
        show('grid');
        applyTexts();
        $('grid-status').textContent = status || '';
        renderGrid();
        startGrid();
        watchChannels();
    }

    // Names, and which cameras are on, change while the app stays open; and at start the NVR may not have
    // answered yet, so the list is a guess: that one is asked again sooner.
    function watchChannels() {
        clearTimeout(grid.refreshTimer);
        grid.refreshTimer = setTimeout(function () {
            if (state.view !== 'grid' || document.hidden) return watchChannels();
            var before = JSON.stringify(state.channels);
            loadChannels(true).then(function () {
                if (state.view === 'grid' && JSON.stringify(state.channels) !== before) {
                    $('grid-status').textContent = '';
                    renderGrid();
                    startGrid();
                }
            }, function () {}).then(watchChannels);
        }, state.guessed ? 15000 : 60000);
    }

    function renderGrid() {
        var shown = shownChannels(), spec = layoutSpec(shown.length);
        var pages = Math.max(1, Math.ceil(shown.length / spec.per));
        if (state.page >= pages) state.page = pages - 1;
        var onPage = shown.slice(state.page * spec.per, (state.page + 1) * spec.per);
        var tiles = $('tiles');
        // 16:9 cells, as large as the screen allows, centred.
        tiles.innerHTML = '';
        var gap = 6, W = tiles.clientWidth - 2 * gap, H = tiles.clientHeight - 2 * gap;
        var w = Math.floor(Math.min((W - gap * (spec.cols - 1)) / spec.cols, (H - gap * (spec.rows - 1)) / spec.rows * 16 / 9));
        tiles.style.gridTemplateColumns = 'repeat(' + spec.cols + ', ' + w + 'px)';
        tiles.style.gridTemplateRows = 'repeat(' + spec.rows + ', ' + Math.floor(w * 9 / 16) + 'px)';
        $('grid-page').textContent = pages > 1 ? T('page', state.page + 1, pages) : '';

        if (!shown.length) {
            var empty = document.createElement('div');
            empty.className = 'empty';
            empty.textContent = T('noSelection');
            tiles.appendChild(empty);
            setFocus($('btn-settings'));
            return;
        }

        var focusEl = null;
        onPage.forEach(function (ch, i) {
            var info = channelInfo(ch);
            var t = document.createElement('div');
            t.className = 'tile focusable' + (spec.big && i === 0 ? ' big' : '') + (prefs.labels ? '' : ' nolabels') + (prefs.fit === 'fill' ? ' fill' : '') +
                (info && !info.online ? ' offline' : '');
            t.setAttribute('data-key', 'tile:' + ch);
            t.setAttribute('data-ch', ch);
            t.innerHTML = '<img alt=""><div class="ph"></div><div class="label"><span class="name"></span><span class="age"></span></div>';
            t.querySelector('.name').textContent = channelName(ch);
            var img = t.querySelector('img');
            if (grid.urls[ch]) img.src = grid.urls[ch];
            else t.querySelector('.ph').textContent = info && !info.online ? T('offline') : '';
            t.addEventListener('click', function () { openPlayer(ch); });
            t.addEventListener('mouseenter', function () { setFocus(t); });
            tiles.appendChild(t);
            if (state.focusKey === 'tile:' + ch) focusEl = t;
        });
        setFocus(focusEl || (state.focusKey === 'btn-settings' ? $('btn-settings') : tiles.querySelector('.tile')));
    }

    function startGrid() {
        stopGrid();
        var token = ++grid.token;
        var queue = [];

        function next() {
            if (token !== grid.token || state.view !== 'grid' || document.hidden) return;
            if (!queue.length) {
                var tiles = document.querySelectorAll('#tiles .tile');
                for (var i = 0; i < tiles.length; i++) queue.push(parseInt(tiles[i].getAttribute('data-ch'), 10));
                if (!queue.length) return;
            }
            var ch = queue.shift();
            fetchSnap(ch).then(function (url) {
                if (token !== grid.token) { URL.revokeObjectURL(url); return; }
                var old = grid.urls[ch];
                grid.urls[ch] = url;
                grid.at[ch] = Date.now();
                var t = document.querySelector('#tiles .tile[data-ch="' + ch + '"]');
                if (t) {
                    t.querySelector('img').src = url;
                    t.querySelector('.ph').textContent = '';
                    var info = channelInfo(ch);
                    t.classList.toggle('offline', !!(info && !info.online));
                }
                if (old) setTimeout(function () { URL.revokeObjectURL(old); }, 1000);
                if (state.view === 'grid') $('grid-status').textContent = '';
                grid.timer = setTimeout(next, REFRESH_GAP[prefs.refresh] || 400);
            }, function (e) {
                if (token !== grid.token) return;
                var t = document.querySelector('#tiles .tile[data-ch="' + ch + '"]');
                if (t) {
                    t.classList.add('offline');
                    if (!grid.urls[ch]) t.querySelector('.ph').textContent = T('noSignal');
                }
                if (e.auth) $('grid-status').textContent = T('loginFailed', e.message);
                else if (e.down) $('grid-status').textContent = T('bridgeDown');
                grid.timer = setTimeout(next, e.down ? 4000 : 1000);
            });
        }

        next();
        grid.ageTimer = setInterval(function () {
            $('grid-clock').textContent = clock();
            var tiles = document.querySelectorAll('#tiles .tile');
            for (var i = 0; i < tiles.length; i++) {
                var ch = tiles[i].getAttribute('data-ch'), at = grid.at[ch];
                var age = at ? Math.round((Date.now() - at) / 1000) : null;
                tiles[i].querySelector('.age').textContent = age !== null && age >= 5 ? age + ' s' : '';
            }
        }, 1000);
        $('grid-clock').textContent = clock();
    }

    function stopGrid() {
        grid.token += 1;
        clearTimeout(grid.timer);
        clearInterval(grid.ageTimer);
    }

    function fetchSnap(ch) {
        return new Promise(function (resolve, reject) {
            var xhr = new XMLHttpRequest();
            xhr.open('GET', BRIDGE + '/api/snap/' + ch + '?maxAge=' + (REFRESH_AGE[prefs.refresh] || 1500), true);
            xhr.responseType = 'blob';
            xhr.timeout = 20000;
            xhr.onload = function () {
                if (xhr.status === 200 && xhr.response && /image/.test(xhr.response.type)) return resolve(URL.createObjectURL(xhr.response));
                var e = new Error('HTTP ' + xhr.status);
                e.auth = xhr.status === 401;
                reject(e);
            };
            xhr.onerror = xhr.ontimeout = function () { var e = new Error('bridge unreachable'); e.down = true; reject(e); };
            xhr.send();
        });
    }

    function changePage(d) {
        var shown = shownChannels(), spec = layoutSpec(shown.length);
        var pages = Math.max(1, Math.ceil(shown.length / spec.per));
        var p = Math.max(0, Math.min(pages - 1, state.page + d));
        if (p === state.page) return false;
        state.page = p;
        state.focusKey = null;
        renderGrid();
        startGrid();
        return true;
    }

    function gridKey(k) {
        var cur = current();
        if (is(k, 'OK')) {
            if (cur && cur.id === 'btn-settings') return openSettings();
            if (cur && cur.hasAttribute('data-ch')) return openPlayer(parseInt(cur.getAttribute('data-ch'), 10));
            return;
        }
        if (is(k, 'LEFT') && !moveFocus(-1, 0)) { if (changePage(-1)) focusEdge(true); return; }
        if (is(k, 'RIGHT') && !moveFocus(1, 0)) { if (changePage(1)) focusEdge(false); return; }
        if (is(k, 'UP')) return moveFocus(0, -1);
        if (is(k, 'DOWN')) return moveFocus(0, 1);
        if (is(k, 'CH_UP')) return changePage(1);
        if (is(k, 'CH_DOWN')) return changePage(-1);
        if (is(k, 'RED')) return openSettings();
        if (is(k, 'BACK')) return exitApp();
    }

    function focusEdge(last) {
        var tiles = document.querySelectorAll('#tiles .tile');
        if (tiles.length) setFocus(tiles[last ? tiles.length - 1 : 0]);
    }

    /* ================================================================ player */

    var play = { ch: null, quality: 'main', mainFails: {}, mode: 'mse', retries: 0, retryTimer: null, osdTimer: null, clockTimer: null, info: null };

    var player = new window.LivePlayer($('video'), GO2RTC, {
        onState: function (s, info) {
            if (s === 'opening') { message(T('opening', channelName(play.ch))); return; }
            if (s === 'playing') { play.retries = 0; message(''); }
            play.info = info;
            renderOsd();
        },
        onFail: function (kind, msg) {
            if (state.view !== 'player') return;
            var q = streamQuality(), key = play.ch + ':' + q;
            if (kind === 'codec' && play.mode === 'mse') {
                // Remember it: next time this camera and quality go straight to the TV's player.
                prefs.modeFor[key] = 'hls';
                savePrefs();
                play.mode = 'hls';
                message(T('fallbackHls'));
                play.retryTimer = setTimeout(startStream, 800);     // cleared on leaving, like a retry
                return;
            }
            if (kind === 'codec' && q === 'main') {
                // Only this camera drops to the sub stream; the others keep the chosen quality.
                play.mainFails[play.ch] = true;
                message(T('fallbackSub'));
                play.retryTimer = setTimeout(startStream, 800);     // cleared on leaving, like a retry
                return;
            }
            play.retries += 1;
            var delay = Math.min(30, Math.pow(2, Math.min(play.retries, 5)));
            var reason = kind === 'codec' ? T('errCodec') : kind === 'stalled' ? T('errStalled') : T('errStream');
            var left = delay;
            message(T('retry', reason, left));
            clearInterval(play.retryTimer);
            play.retryTimer = setInterval(function () {
                left -= 1;
                if (left > 0) return message(T('retry', reason, left));
                clearInterval(play.retryTimer);
                if (state.view === 'player') startStream();
            }, 1000);
            if (window.console) console.warn('stream failed', kind, msg);
        }
    });

    function message(text) {
        var m = $('player-msg');
        m.textContent = text;
        m.classList.toggle('hidden', !text);
    }

    function openPlayer(ch) {
        state.focusKey = 'tile:' + ch;
        show('player');
        applyTexts();
        play.quality = prefs.quality;
        play.ch = ch;
        play.retries = 0;
        startStream();
        clearInterval(play.clockTimer);
        play.clockTimer = setInterval(function () { $('osd-clock').textContent = clock(); renderOsd(); }, 1000);
        $('osd-clock').textContent = clock();
    }

    // The quality this camera is really opened in: the chosen one, unless this TV failed its main stream.
    function streamQuality() {
        return play.quality === 'main' && play.mainFails[play.ch] ? 'sub' : play.quality;
    }

    function startStream() {
        clearInterval(play.retryTimer);
        var q = streamQuality();
        play.mode = prefs.modeFor[play.ch + ':' + q] || 'mse';
        play.info = null;
        $('osd-name').textContent = channelName(play.ch);
        showOsd();
        player.start('ch' + play.ch + '_' + q, play.mode, prefs.audio);
        $('video').muted = !prefs.audio;
    }

    function renderOsd() {
        var i = play.info, parts = [streamQuality() === 'main' ? T('high') : T('low')];
        if (i) {
            if (i.codec) parts.push(/hvc|hev/i.test(i.codec) ? 'H.265' : /avc/i.test(i.codec) ? 'H.264' : i.codec);
            if (i.width) parts.push(i.width + '×' + i.height);
            parts.push(i.mode === 'hls' ? 'HLS' : 'MSE');
            if (i.lag !== null && i.lag !== undefined) parts.push(T('latency', i.lag.toFixed(1)));
        }
        $('osd-info').textContent = parts.join('  ·  ');
    }

    function showOsd() {
        var o = $('osd');
        o.classList.remove('dim');
        clearTimeout(play.osdTimer);
        play.osdTimer = setTimeout(function () { o.classList.add('dim'); }, OSD_MS);
    }

    function stepCamera(d) {
        var list = shownChannels();
        if (!list.length) return;
        var i = list.indexOf(play.ch);
        play.ch = list[((i < 0 ? 0 : i) + d + list.length) % list.length];
        state.focusKey = 'tile:' + play.ch;
        play.retries = 0;
        startStream();
    }

    function playerKey(k) {
        if (is(k, 'LEFT') || is(k, 'CH_DOWN')) return stepCamera(-1);
        if (is(k, 'RIGHT') || is(k, 'CH_UP')) return stepCamera(1);
        if (is(k, 'UP') || is(k, 'DOWN')) {
            // Asking for High again on a camera that failed it gives it another try.
            if (streamQuality() === 'sub' && play.quality === 'main') delete play.mainFails[play.ch];
            else play.quality = play.quality === 'main' ? 'sub' : 'main';
            play.retries = 0;
            return startStream();
        }
        if (is(k, 'OK')) {
            var o = $('osd');
            if (o.classList.contains('dim')) showOsd();
            else { clearTimeout(play.osdTimer); o.classList.add('dim'); }
            return;
        }
        if (is(k, 'BACK')) {
            clearInterval(play.retryTimer);
            clearInterval(play.clockTimer);
            message('');
            return openGrid();
        }
    }

    /* ================================================================ settings */

    var OPTIONS = {
        layout: { values: LAYOUTS, label: function (v) { return v === 'auto' ? T('layoutAuto') : v.replace('x', ' × '); } },
        quality: { values: ['main', 'sub'], label: function (v) { return T(v === 'main' ? 'qualityMain' : 'qualitySub'); } },
        refresh: { values: ['fast', 'normal', 'slow'], label: function (v) { return T('refresh' + v.charAt(0).toUpperCase() + v.slice(1)); } },
        fit: { values: ['fit', 'fill'], label: function (v) { return T(v === 'fit' ? 'fitWhole' : 'fitFill'); } },
        labels: { values: [true, false], label: function (v) { return T(v ? 'on' : 'off'); } },
        audio: { values: [false, true], label: function (v) { return T(v ? 'on' : 'off'); } },
        lang: {
            values: window.I18N.languages.map(function (l) { return l[0]; }),
            label: function (v) { var l = window.I18N.languages.filter(function (x) { return x[0] === v; })[0]; return l ? l[1] : v; }
        }
    };

    function openSettings(statusText, isError) {
        show('settings');
        applyTexts();
        renderOptions();
        renderCameras();
        setStatus(statusText || '', isError ? 'err' : '');
        request('GET', '/api/config').then(function (c) {
            state.configured = c.configured;
            state.hasPassword = c.hasPassword;
            $('in-host').value = c.host || '';
            $('in-port').value = c.configured ? String(c.port) : '';
            $('in-rtspPort').value = c.configured ? String(c.rtspPort) : '';
            $('in-user').value = c.user || '';
            $('in-pass').value = '';
            applyTexts();
        }, function () {});
        var first = state.configured ? $('btn-done') : document.querySelector('[data-input="host"]');
        setFocus(first);
        $('v-settings').scrollTop = 0;
    }

    function setStatus(text, cls) {
        var s = $('conn-status');
        s.textContent = text;
        s.className = 'status-line' + (cls ? ' ' + cls : '');
    }

    function renderOptions() {
        var rows = document.querySelectorAll('[data-option]');
        for (var i = 0; i < rows.length; i++) {
            var name = rows[i].getAttribute('data-option');
            rows[i].querySelector('.value').textContent = OPTIONS[name].label(prefs[name]);
        }
    }

    function cycleOption(row, d) {
        var name = row.getAttribute('data-option'), o = OPTIONS[name];
        var i = o.values.indexOf(prefs[name]);
        prefs[name] = o.values[(i + d + o.values.length) % o.values.length];
        savePrefs();
        if (name === 'lang') { window.I18N.set(prefs.lang); applyTexts(); renderCameras(); }
        if (name === 'layout') state.page = 0;
        renderOptions();
    }

    function renderCameras() {
        var box = $('cam-list');
        var keep = state.focusKey;
        box.innerHTML = '';
        if (!state.channels.length) {
            var n = document.createElement('div');
            n.className = 'note';
            n.textContent = T('noCameras');
            box.appendChild(n);
            return;
        }
        state.channels.forEach(function (c) {
            var on = !prefs.selected || prefs.selected.indexOf(c.ch) >= 0;
            var r = document.createElement('div');
            r.className = 'row focusable cam-row' + (on ? ' on' : '');
            r.setAttribute('data-key', 'cam:' + c.ch);
            r.setAttribute('data-ch', c.ch);
            r.innerHTML = '<span class="check"></span><span class="cam-name"></span><span class="cam-state"></span>';
            r.querySelector('.cam-name').textContent = pad(c.ch + 1) + '  ' + c.name;
            r.querySelector('.cam-state').textContent = c.online ? '' : T('offline');
            r.addEventListener('click', function () { toggleCamera(c.ch); });
            r.addEventListener('mouseenter', function () { setFocus(r); });
            box.appendChild(r);
            if (keep === 'cam:' + c.ch && state.view === 'settings') setFocus(r);
        });
    }

    function toggleCamera(ch) {
        var all = state.channels.map(function (c) { return c.ch; });
        var sel = prefs.selected ? prefs.selected.slice() : all.slice();
        var i = sel.indexOf(ch);
        if (i >= 0) sel.splice(i, 1); else sel.push(ch);
        sel.sort(function (a, b) { return a - b; });
        prefs.selected = sel.length === all.length ? null : sel;
        state.page = 0;
        savePrefs();
        renderCameras();
    }

    function connect() {
        var body = {
            host: $('in-host').value.trim(),
            port: $('in-port').value.trim() || 443,
            rtspPort: $('in-rtspPort').value.trim() || 554,
            user: $('in-user').value.trim(),
            pass: $('in-pass').value
        };
        setStatus(T('connecting'), '');
        request('POST', '/api/config', body, 30000).then(function (r) {
            state.configured = true;
            state.hasPassword = true;
            state.channels = r.channels || [];
            state.guessed = false;
            $('in-pass').value = '';
            applyTexts();
            renderCameras();
            setStatus(T('connected', state.channels.length), 'ok');
        }, function (e) {
            if (e.down) setStatus(T('bridgeDown'), 'err');
            else if (e.auth) setStatus(T('loginFailed', e.message), 'err');
            else setStatus(T('connectFailed', e.message), 'err');
        });
    }

    function leaveSettings() {
        if (!state.configured) return exitApp();
        state.page = 0;
        if (!state.channels.length) return boot();
        openGrid();
    }

    function settingsKey(k, ev) {
        var cur = current();
        if (is(k, 'UP')) return moveFocus(0, -1);
        if (is(k, 'DOWN')) return moveFocus(0, 1);
        if (cur && cur.hasAttribute('data-option')) {
            if (is(k, 'LEFT')) return cycleOption(cur, -1);
            if (is(k, 'RIGHT') || is(k, 'OK')) return cycleOption(cur, 1);
        }
        if (is(k, 'LEFT')) return moveFocus(-1, 0);
        if (is(k, 'RIGHT')) return moveFocus(1, 0);
        if (is(k, 'OK') && cur) {
            ev.preventDefault();
            if (cur.hasAttribute('data-input')) { cur.querySelector('input').focus(); return; }
            if (cur.hasAttribute('data-ch')) return toggleCamera(parseInt(cur.getAttribute('data-ch'), 10));
            if (cur.id === 'btn-connect') return connect();
            if (cur.id === 'btn-all') { prefs.selected = null; savePrefs(); return renderCameras(); }
            if (cur.id === 'btn-none') { prefs.selected = []; savePrefs(); return renderCameras(); }
            if (cur.id === 'btn-done') return leaveSettings();
        }
        if (is(k, 'BACK')) return leaveSettings();
    }

    // While a text field has the keyboard, only Enter, Back and Up/Down leave it.
    function inputKey(k, ev) {
        var input = document.activeElement;
        if (is(k, 'OK') || (k === 461) || k === 27) {
            ev.preventDefault();
            input.blur();
            if (input.id === 'in-pass' && is(k, 'OK')) setFocus($('btn-connect'));
            return true;
        }
        if (is(k, 'UP') || is(k, 'DOWN')) {
            ev.preventDefault();
            input.blur();
            moveFocus(0, is(k, 'UP') ? -1 : 1);
            return true;
        }
        return false;     // typing, Left/Right inside the text
    }

    /* ================================================================ keys */

    document.addEventListener('keydown', function (ev) {
        var k = ev.keyCode;
        var a = document.activeElement;
        if (a && a.tagName === 'INPUT') { if (inputKey(k, ev)) ev.stopPropagation(); return; }
        var handled = true;
        if (state.view === 'grid') gridKey(k);
        else if (state.view === 'player') playerKey(k);
        else if (state.view === 'settings') settingsKey(k, ev);
        else if (state.view === 'boot' && is(k, 'BACK')) exitApp();
        else handled = false;
        if (handled && (k === 8 || k === 461 || (k >= 33 && k <= 40))) ev.preventDefault();
    });

    // Magic Remote pointer: hover moves the focus, a click acts like OK.
    Array.prototype.forEach.call(document.querySelectorAll('.focusable'), function (el) {
        el.addEventListener('mouseenter', function () { setFocus(el); });
    });
    $('btn-settings').addEventListener('click', function () { openSettings(); });
    $('btn-connect').addEventListener('click', connect);
    $('btn-done').addEventListener('click', leaveSettings);
    $('btn-all').addEventListener('click', function () { prefs.selected = null; savePrefs(); renderCameras(); });
    $('btn-none').addEventListener('click', function () { prefs.selected = []; savePrefs(); renderCameras(); });
    Array.prototype.forEach.call(document.querySelectorAll('[data-option]'), function (row) {
        row.addEventListener('click', function () { cycleOption(row, 1); });
    });
    $('v-player').addEventListener('click', function () { showOsd(); });

    // The TV app goes to the background: stop every stream, resume when it comes back.
    document.addEventListener('visibilitychange', function () {
        if (document.hidden) {
            stopGrid();
            player.stop();
            clearInterval(play.retryTimer);
        } else if (state.view === 'grid') startGrid();
        else if (state.view === 'player') { play.retries = 0; startStream(); }
    });

    applyTexts();
    boot();
}());
