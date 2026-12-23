#!/usr/bin/env node
/*
 * Reolink2WebOS bridge.
 *
 * Runs on the TV (as root, started at boot) and is the only part that knows the NVR password:
 *   - keeps one logged-in session with the NVR's HTTP API (HTTPS, self-signed certificate accepted),
 *     and spaces requests out, because the NVR answers 502 and drops the token under bursts;
 *   - serves camera snapshots and the channel list to the app;
 *   - writes go2rtc's config (one RTSP source per channel and quality) and keeps go2rtc running.
 *
 * Listens on 127.0.0.1 only. No npm dependencies.
 *
 *   GET  /api/health          state of the NVR session and of go2rtc
 *   GET  /api/config          connection settings, without the password
 *   POST /api/config          { host, port, user, pass, rtspPort }: test the login, then save
 *   GET  /api/channels        [{ ch, name, online }]
 *   GET  /api/snap/<ch>       JPEG, at most maxAge ms old (default 1500)
 *   GET  /api/log             recent log lines
 */
'use strict';

var http = require('http');
var https = require('https');
var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');
var urlMod = require('url');

var VERSION = '0.1.0';
var DIR = process.env.R2W_DIR || __dirname;
var CONFIG_FILE = process.env.R2W_CONFIG || path.join(DIR, 'config.json');
var GO2RTC_BIN = process.env.R2W_GO2RTC || path.join(DIR, 'go2rtc');
var GO2RTC_CFG = process.env.R2W_GO2RTC_CFG || path.join(DIR, 'go2rtc.yaml');
var GO2RTC_API = process.env.R2W_GO2RTC_API || '127.0.0.1:1984';
var PORT = parseInt(process.env.R2W_PORT, 10) || 8130;
var LISTEN = process.env.R2W_LISTEN || '127.0.0.1';

var MIN_GAP_MS = 700;          // between two NVR requests
var BACKOFF_MS = 3000;         // after a 502 or a network error
var REQUEST_TIMEOUT_MS = 8000;
var CHANNELS_TTL_MS = 30000;
var MAX_CHANNELS = 32;

/* ------------------------------------------------------------------ log */

var LOGS = [];
function log() {
    var line = new Date().toISOString() + ' ' + Array.prototype.slice.call(arguments).map(function (a) {
        return typeof a === 'string' ? a : JSON.stringify(a);
    }).join(' ');
    LOGS.push(line);
    if (LOGS.length > 300) LOGS.shift();
    if (!process.env.R2W_QUIET) console.log(line);
}

/* ------------------------------------------------------------------ config */

function loadConfig() {
    try {
        var c = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8'));
        return c && typeof c === 'object' ? c : {};
    } catch (e) {
        return {};
    }
}

function saveConfig(c) {
    var tmp = CONFIG_FILE + '.tmp';
    fs.writeFileSync(tmp, JSON.stringify(c, null, 2), { mode: 384 });   // 0600
    fs.renameSync(tmp, CONFIG_FILE);
    try { fs.chmodSync(CONFIG_FILE, 384); } catch (e) {}
}

// Host names and IPv4/IPv6 literals only: the value ends up inside URLs.
function validHost(h) {
    return typeof h === 'string' && /^[A-Za-z0-9.\-:\[\]]{1,253}$/.test(h);
}
function validPort(p) {
    p = parseInt(p, 10);
    return p > 0 && p < 65536 ? p : 0;
}

/* ------------------------------------------------------------------ NVR client */

function Nvr(opts) {
    this.host = opts.host;
    this.port = validPort(opts.port) || 443;
    this.user = opts.user;
    this.pass = opts.pass;
    this.token = null;
    this.tokenUntil = 0;
    this.queue = [];
    this.busy = false;
    this.nextAt = 0;
    this.state = 'idle';            // idle | ok | auth_failed | unreachable
    this.error = '';
    this.snapSize = true;           // ask for a smaller snapshot until the NVR refuses it
    this.agent = new https.Agent({ keepAlive: true, maxSockets: 1, rejectUnauthorized: false });
    this.closed = false;
}

// Every NVR request goes through here, one at a time and MIN_GAP_MS apart.
Nvr.prototype.enqueue = function (fn) {
    var self = this;
    return new Promise(function (resolve, reject) {
        self.queue.push({ fn: fn, resolve: resolve, reject: reject });
        self.pump();
    });
};

Nvr.prototype.pump = function () {
    var self = this;
    if (this.busy || !this.queue.length) return;
    var wait = this.nextAt - Date.now();
    if (wait > 0) {
        if (!this.pumpTimer) this.pumpTimer = setTimeout(function () { self.pumpTimer = null; self.pump(); }, wait);
        return;
    }
    var job = this.queue.shift();
    this.busy = true;
    job.fn().then(function (v) {
        self.busy = false;
        self.nextAt = Date.now() + MIN_GAP_MS;
        job.resolve(v);
        self.pump();
    }, function (e) {
        self.busy = false;
        self.nextAt = Date.now() + (e && e.backoff ? BACKOFF_MS : MIN_GAP_MS);
        job.reject(e);
        self.pump();
    });
};

// One raw HTTPS request. Resolves { status, type, body (Buffer) }.
Nvr.prototype.raw = function (method, pathAndQuery, json) {
    var self = this;
    return new Promise(function (resolve, reject) {
        if (self.closed) return reject(new Error('closed'));
        var body = json ? Buffer.from(JSON.stringify(json)) : null;
        var req = https.request({
            host: self.host, port: self.port, method: method, path: pathAndQuery, agent: self.agent,
            rejectUnauthorized: false, timeout: REQUEST_TIMEOUT_MS,
            headers: body ? { 'Content-Type': 'application/json', 'Content-Length': body.length } : {}
        }, function (res) {
            var chunks = [];
            // Cut half way: older Node calls it the end of the answer, newer Node says nothing more.
            var cut = function () { var e = new Error('the NVR closed the connection'); e.backoff = true; reject(e); };
            res.on('aborted', cut);
            res.on('error', cut);
            res.on('data', function (c) { chunks.push(c); });
            res.on('end', function () {
                var out = { status: res.statusCode, type: String(res.headers['content-type'] || ''), body: Buffer.concat(chunks) };
                if (res.statusCode >= 500) {
                    var e = new Error('NVR answered HTTP ' + res.statusCode);
                    e.backoff = true;
                    e.relogin = true;               // a 502 also drops the token
                    return reject(e);
                }
                resolve(out);
            });
        });
        req.on('timeout', function () { req.destroy(new Error('NVR did not answer in time')); });
        req.on('error', function (e) { e.backoff = true; reject(e); });
        if (body) req.write(body);
        req.end();
    });
};

function parseApiReply(res) {
    var data;
    try { data = JSON.parse(res.body.toString('utf8')); } catch (e) { return null; }
    return Array.isArray(data) ? data[0] : data;
}

function apiError(reply) {
    var err = reply && reply.error ? reply.error : {};
    var e = new Error(err.detail || 'NVR error ' + (err.rspCode || '?'));
    e.rspCode = err.rspCode;
    // -6: please login first; -5 / -12: token invalid or expired (seen on several firmwares)
    e.relogin = err.rspCode === -6 || err.rspCode === -5 || err.rspCode === -12 || /login/i.test(err.detail || '');
    return e;
}

Nvr.prototype.login = function () {
    var self = this;
    return this.raw('POST', '/api.cgi?cmd=Login', [{
        cmd: 'Login', param: { User: { Version: '0', userName: this.user, password: this.pass } }
    }]).then(function (res) {
        var reply = parseApiReply(res);
        if (reply && reply.code === 0 && reply.value && reply.value.Token) {
            self.token = reply.value.Token.name;
            var lease = (parseInt(reply.value.Token.leaseTime, 10) || 3600) * 1000;
            self.tokenUntil = Date.now() + lease - 60000;
            self.state = 'ok';
            self.error = '';
            log('NVR_LOGIN_OK', self.host);
            return self.token;
        }
        var e = apiError(reply);
        e.relogin = false;
        // No word on the password: the NVR is still starting, or has no free session. Worth another try later.
        if (!reply || !reply.error || /max session/i.test(e.message)) {
            if (!reply) e.message = 'NVR answered HTTP ' + res.status + ' to the login';
            e.backoff = true;
            throw e;
        }
        e.auth = true;
        self.state = 'auth_failed';
        self.error = e.message;
        log('NVR_LOGIN_FAILED', self.host, e.message);
        throw e;
    });
};

// Runs fn(token) with a valid token, logging in again once if the NVR says the token is gone.
// The login is a queued request of its own, so it is spaced out from the request that follows it.
// After a refused login it does not retry by itself: the NVR locks the account after 10 wrong tries.
Nvr.prototype.ensureToken = function () {
    var self = this;
    if (this.state === 'auth_failed') {
        var e = new Error(this.error || 'login refused');
        e.auth = true;
        return Promise.reject(e);
    }
    if (this.token && Date.now() < this.tokenUntil) return Promise.resolve(this.token);
    if (!this.loginPending) {
        this.loginPending = this.enqueue(function () { return self.login(); }).then(function (t) {
            self.loginPending = null;
            return t;
        }, function (e) {
            self.loginPending = null;
            if (e && !e.auth && e.backoff) { self.state = 'unreachable'; self.error = e.message; }
            throw e;
        });
    }
    return this.loginPending;
};

Nvr.prototype.withToken = function (fn) {
    var self = this;
    function attempt(retried) {
        return self.ensureToken().then(function (token) {
            return self.enqueue(function () {
                // Another request may have renewed the token while this one waited.
                return fn(self.token || token);
            });
        }).then(function (v) {
            if (self.state !== 'auth_failed') { self.state = 'ok'; self.error = ''; }
            return v;
        }, function (e) {
            if (e && e.relogin && !retried) {
                self.token = null;
                return attempt(true);
            }
            if (e && !e.auth && e.backoff) { self.state = 'unreachable'; self.error = e.message; }
            throw e;
        });
    }
    return attempt(false);
};

Nvr.prototype.command = function (cmd, param) {
    var self = this;
    return this.withToken(function (token) {
        return self.raw('POST', '/api.cgi?cmd=' + cmd + '&token=' + encodeURIComponent(token),
            [{ cmd: cmd, action: 0, param: param || {} }]).then(function (res) {
            var reply = parseApiReply(res);
            if (reply && reply.code === 0) return reply.value || {};
            throw apiError(reply);
        });
    });
};

Nvr.prototype.channels = function () {
    return this.command('GetChannelstatus').then(function (value) {
        var list = (value.status || []).map(function (s) {
            return { ch: s.channel, name: s.name || ('Camera ' + (s.channel + 1)), online: s.online === 1, model: s.typeInfo || '' };
        });
        list.sort(function (a, b) { return a.ch - b.ch; });
        return list;
    });
};

// Snapshots are asked at 640x360 to keep them small. Firmware that refuses the size gets the full picture,
// but only after the same channel works without it: a non-image reply can also mean an offline camera.
// Each try is a separate queued request, so the NVR never sees two in a row.
Nvr.prototype.snap = function (ch) {
    var self = this;
    this.tryFull = this.tryFull || {};
    return this.withToken(function (token) {
        var sized = self.snapSize && !self.tryFull[ch];
        var q = '/cgi-bin/api.cgi?cmd=Snap&channel=' + ch + '&rs=' + Date.now().toString(36) + '&token=' + encodeURIComponent(token) +
            (sized ? '&width=640&height=360' : '');
        return self.raw('GET', q).then(function (res) {
            if (/image\//.test(res.type) && res.body.length) {
                if (!sized && self.tryFull[ch] && self.snapSize) {
                    self.snapSize = false;
                    log('NVR_SNAP_NO_RESIZE', 'channel ' + ch + ' works only without width/height');
                }
                delete self.tryFull[ch];
                return res.body;
            }
            var reply = parseApiReply(res), e = apiError(reply);
            if (!e.relogin) {
                if (sized) self.tryFull[ch] = true;
                else delete self.tryFull[ch];
            }
            throw e;
        });
    });
};

Nvr.prototype.close = function () {
    var self = this;
    if (this.closed) return Promise.resolve();
    var token = this.token;
    var done = function () { self.closed = true; self.queue = []; self.agent.destroy(); };
    if (!token) { done(); return Promise.resolve(); }
    return this.raw('POST', '/api.cgi?cmd=Logout&token=' + encodeURIComponent(token), [{ cmd: 'Logout', param: {} }])
        .then(done, done);
};

/* ------------------------------------------------------------------ go2rtc */

function rtspUrl(cfg, ch, quality) {
    var auth = encodeURIComponent(cfg.user) + ':' + encodeURIComponent(cfg.pass) + '@';
    var n = ch + 1 < 10 ? '0' + (ch + 1) : String(ch + 1);
    // Reolink keeps the h264Preview_ name for H.265 streams too.
    return 'rtsp://' + auth + cfg.host + ':' + (validPort(cfg.rtspPort) || 554) + '/h264Preview_' + n + '_' + quality;
}

function go2rtcConfig(cfg) {
    var streams = {};
    if (cfg.host) {
        var count = Math.min(parseInt(cfg.channelCount, 10) || 8, MAX_CHANNELS);
        for (var ch = 0; ch < count; ch++) {
            streams['ch' + ch + '_main'] = rtspUrl(cfg, ch, 'main');
            streams['ch' + ch + '_sub'] = rtspUrl(cfg, ch, 'sub');
        }
    }
    // JSON is valid YAML. Only the API is enabled, on loopback, and of it only what the player opens. Any page
    // in the TV's browser can reach it too: the rest would hand out the password (/api/config) and run
    // commands as root (exec sources).
    return JSON.stringify({
        app: { modules: ['api', 'ws', 'rtsp', 'mp4', 'hls'] },
        api: {
            listen: GO2RTC_API, origin: '*',
            allow_paths: ['/api/ws', '/api/stream.m3u8', '/api/hls/playlist.m3u8', '/api/hls/init.mp4', '/api/hls/segment.m4s', '/api/hls/segment.ts']
        },
        rtsp: { listen: '' },
        webrtc: { listen: '' },
        srtp: { listen: '' },
        log: { level: 'info' },
        streams: streams
    }, null, 2);
}

var go2rtc = { proc: null, restarts: 0, stopping: false, timer: null, lastExit: '' };

function startGo2rtc() {
    clearTimeout(go2rtc.timer);
    if (go2rtc.proc) return;
    if (!fs.existsSync(GO2RTC_BIN)) {
        go2rtc.lastExit = 'binary not found: ' + GO2RTC_BIN;
        log('GO2RTC_MISSING', GO2RTC_BIN);
        return;
    }
    go2rtc.startedAt = Date.now();
    var p;
    try {
        p = childProcess.spawn(GO2RTC_BIN, ['-config', GO2RTC_CFG], { stdio: ['ignore', 'pipe', 'pipe'] });
    } catch (e) { return ended('cannot start: ' + e.message); }
    go2rtc.proc = p;
    var onLine = function (d) {
        String(d).split('\n').forEach(function (l) { if (l.trim()) log('go2rtc:', l.trim()); });
    };
    p.stdout.on('data', onLine);
    p.stderr.on('data', onLine);
    p.on('error', function (e) {
        log('GO2RTC_SPAWN_ERROR', e.message);
        if (!p.pid) ended('cannot start: ' + e.message);     // no 'exit' follows
    });
    p.on('exit', function (code, sig) { ended('exit ' + code + (sig ? ' ' + sig : '')); });
    function ended(how) {
        go2rtc.proc = null;
        go2rtc.lastExit = how;
        log('GO2RTC_EXIT', go2rtc.lastExit);
        if (go2rtc.stopping) return;
        go2rtc.restarts += 1;
        go2rtc.timer = setTimeout(startGo2rtc, Date.now() - go2rtc.startedAt < 10000 ? 10000 : 2000);
    }
    log('GO2RTC_START', GO2RTC_BIN);
}

function stopGo2rtc() {
    return new Promise(function (resolve) {
        clearTimeout(go2rtc.timer);
        var p = go2rtc.proc;
        if (!p) return resolve();
        go2rtc.stopping = true;
        var t = setTimeout(function () { try { p.kill('SIGKILL'); } catch (e) {} }, 4000);
        p.once('exit', function () { clearTimeout(t); go2rtc.stopping = false; resolve(); });
        try { p.kill('SIGTERM'); } catch (e) { clearTimeout(t); go2rtc.stopping = false; resolve(); }
    });
}

function applyGo2rtc(cfg) {
    var text = go2rtcConfig(cfg);
    var old = '';
    try { old = fs.readFileSync(GO2RTC_CFG, 'utf8'); } catch (e) {}
    if (text !== old) {
        var tmp = GO2RTC_CFG + '.tmp';
        fs.writeFileSync(tmp, text, { mode: 384 });     // holds the RTSP password
        fs.renameSync(tmp, GO2RTC_CFG);
        return stopGo2rtc().then(startGo2rtc);
    }
    if (!go2rtc.proc) startGo2rtc();
    return Promise.resolve();
}

/* ------------------------------------------------------------------ state */

var config = loadConfig();
var nvr = null;
var channelCache = { at: 0, list: null, pending: null };
var snaps = {};          // ch -> { at, buf, pending }

function connect(cfg) {
    if (nvr) nvr.close();
    nvr = cfg.host ? new Nvr(cfg) : null;
    channelCache = { at: 0, list: null, pending: null };
    snaps = {};
}

function getChannels(force) {
    if (!nvr) return Promise.reject(new Error('not configured'));
    if (!force && channelCache.list && Date.now() - channelCache.at < CHANNELS_TTL_MS) return Promise.resolve(channelCache.list);
    if (channelCache.pending) return channelCache.pending;
    var mine = nvr;
    channelCache.pending = nvr.channels().then(function (list) {
        if (mine !== nvr) return list;
        channelCache = { at: Date.now(), list: list, pending: null };
        // The NVR decides how many channels exist: keep go2rtc's sources in step.
        if (list.length && list.length !== config.channelCount) {
            config.channelCount = list.length;
            saveConfig(config);
            applyGo2rtc(config);
        }
        return list;
    }, function (e) {
        if (mine === nvr) channelCache.pending = null;
        throw e;
    });
    return channelCache.pending;
}

function getSnap(ch, maxAge) {
    if (!nvr) return Promise.reject(new Error('not configured'));
    var s = snaps[ch] || (snaps[ch] = { at: 0, buf: null, pending: null });
    if (s.buf && Date.now() - s.at <= maxAge) return Promise.resolve(s.buf);
    if (s.pending) return s.pending;
    var mine = nvr;
    s.pending = nvr.snap(ch).then(function (buf) {
        if (mine === nvr) { s.buf = buf; s.at = Date.now(); s.pending = null; }
        return buf;
    }, function (e) {
        s.pending = null;
        throw e;
    });
    return s.pending;
}

/* ------------------------------------------------------------------ HTTP */

function send(res, status, type, body, extra) {
    var h = {
        'Content-Type': type,
        'Cache-Control': 'no-store',
        'Access-Control-Allow-Origin': '*',
        'Access-Control-Allow-Methods': 'GET, POST, OPTIONS',
        'Access-Control-Allow-Headers': 'Content-Type'
    };
    for (var k in (extra || {})) h[k] = extra[k];
    if (body != null) h['Content-Length'] = Buffer.byteLength(body);
    res.writeHead(status, h);
    res.end(body);
}
function sendJson(res, status, obj) { send(res, status, 'application/json', JSON.stringify(obj)); }

function readJson(req) {
    return new Promise(function (resolve, reject) {
        var raw = '';
        req.on('data', function (c) { raw += c; if (raw.length > 16384) req.destroy(); });
        req.on('end', function () {
            try { resolve(JSON.parse(raw || '{}')); } catch (e) { reject(new Error('bad json')); }
        });
        req.on('error', reject);
    });
}

function publicConfig() {
    return {
        configured: !!config.host,
        host: config.host || '',
        port: config.port || 443,
        user: config.user || '',
        rtspPort: config.rtspPort || 554,
        hasPassword: !!config.pass,
        channelCount: config.channelCount || 0
    };
}

function errorStatus(e) { return e && e.auth ? 401 : 502; }

function handle(req, res) {
    var u = urlMod.parse(req.url, true);
    var p = u.pathname;
    if (req.method === 'OPTIONS') return send(res, 204, 'text/plain', '');

    if (p === '/api/health') {
        return sendJson(res, 200, {
            ok: true, version: VERSION, configured: !!config.host,
            nvr: nvr ? { state: nvr.state, error: nvr.error, host: nvr.host } : null,
            go2rtc: { running: !!go2rtc.proc, restarts: go2rtc.restarts, lastExit: go2rtc.lastExit, api: GO2RTC_API }
        });
    }
    if (p === '/api/log') return sendJson(res, 200, { ok: true, log: LOGS });

    if (p === '/api/config' && req.method === 'GET') return sendJson(res, 200, publicConfig());

    if (p === '/api/config' && req.method === 'POST') {
        return readJson(req).then(function (b) {
            var host = String(b.host || '').trim();
            var user = String(b.user || '').trim();
            var port = validPort(b.port) || 443;
            var rtspPort = validPort(b.rtspPort) || 554;
            if (!validHost(host)) return sendJson(res, 400, { ok: false, error: 'invalid address' });
            if (!user) return sendJson(res, 400, { ok: false, error: 'user name required' });
            // An empty password keeps the saved one, if the NVR and the user are the same.
            var pass = typeof b.pass === 'string' && b.pass !== '' ? b.pass
                : (host === config.host && user === config.user ? config.pass : '');
            if (!pass) return sendJson(res, 400, { ok: false, error: 'password required' });

            var test = new Nvr({ host: host, port: port, user: user, pass: pass });
            return test.channels().then(function (list) {
                var next = { host: host, port: port, user: user, pass: pass, rtspPort: rtspPort, channelCount: list.length || 8 };
                config = next;
                saveConfig(config);
                if (nvr) nvr.close();
                nvr = test;
                snaps = {};
                channelCache = { at: Date.now(), list: list, pending: null };
                log('CONFIG_SAVED', host, user, list.length + ' channels');
                return applyGo2rtc(config).then(function () {
                    sendJson(res, 200, { ok: true, config: publicConfig(), channels: list });
                });
            }, function (e) {
                test.close();
                sendJson(res, errorStatus(e), { ok: false, error: e.message, auth: !!e.auth });
            });
        }).catch(function (e) {
            sendJson(res, 400, { ok: false, error: e.message });
        });
    }

    if (p === '/api/channels') {
        return getChannels(u.query.refresh === '1').then(function (list) {
            sendJson(res, 200, { ok: true, channels: list });
        }, function (e) {
            sendJson(res, config.host ? errorStatus(e) : 409, { ok: false, error: e.message, auth: !!(e && e.auth) });
        });
    }

    var m = /^\/api\/snap\/(\d+)$/.exec(p);
    if (m) {
        var ch = parseInt(m[1], 10);
        if (ch >= MAX_CHANNELS) return sendJson(res, 404, { ok: false, error: 'no such channel' });
        var maxAge = Math.max(0, Math.min(parseInt(u.query.maxAge, 10) || 1500, 60000));
        return getSnap(ch, maxAge).then(function (buf) {
            res.writeHead(200, {
                'Content-Type': 'image/jpeg', 'Content-Length': buf.length,
                'Cache-Control': 'no-store', 'Access-Control-Allow-Origin': '*'
            });
            res.end(buf);
        }, function (e) {
            sendJson(res, config.host ? errorStatus(e) : 409, { ok: false, error: e.message });
        });
    }

    sendJson(res, 404, { ok: false, error: 'not found' });
}

/* ------------------------------------------------------------------ main */

var server = http.createServer(handle);

function main() {
    connect(config);
    applyGo2rtc(config);
    server.listen(PORT, LISTEN, function () { log('BRIDGE_LISTENING', LISTEN + ':' + PORT, 'v' + VERSION); });
    server.on('error', function (e) { log('HTTP_ERROR', e.message); process.exit(1); });

    var quit = function () {
        log('BRIDGE_STOP');
        server.close();
        Promise.all([nvr ? nvr.close() : null, stopGo2rtc()]).then(function () { process.exit(0); });
        setTimeout(function () { process.exit(0); }, 5000);
    };
    process.on('SIGTERM', quit);
    process.on('SIGINT', quit);
    process.on('uncaughtException', function (e) { log('UNCAUGHT', e && e.stack ? e.stack.split('\n').slice(0, 4).join(' | ') : String(e)); });
}

if (require.main === module) main();

module.exports = { Nvr: Nvr, go2rtcConfig: go2rtcConfig, rtspUrl: rtspUrl, validHost: validHost, handle: handle };
