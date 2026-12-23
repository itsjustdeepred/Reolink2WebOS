/*
 * A fake Reolink NVR for the tests: the HTTPS API (Login, GetChannelstatus, Snap, Logout) with a
 * self-signed certificate, and the same bad habits as the real one:
 *   - two requests closer than BURST_MS: HTTP 502 and the token is dropped;
 *   - an expired or unknown token: rspCode -6 "please login first";
 *   - with noSession set, a login gets rspCode -5 "max session";
 *   - with cutNext set, the next snapshot stops half way and the connection drops.
 * Records every request so the test can check how the bridge behaves. With R2W_DEMO set to a folder of
 * chN.jpg (test/make-scenes.py), the snapshots are those pictures instead of a test pattern.
 */
'use strict';

var https = require('https');
var fs = require('fs');
var path = require('path');
var childProcess = require('child_process');

var BURST_MS = 300;

function makeCert(dir) {
    var key = path.join(dir, 'key.pem'), cert = path.join(dir, 'cert.pem');
    childProcess.execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-keyout', key, '-out', cert,
        '-days', '2', '-subj', '/CN=mock-nvr'], { stdio: 'ignore' });
    return { key: fs.readFileSync(key), cert: fs.readFileSync(cert) };
}

function makeSnaps(dir, count) {
    var out = [];
    for (var ch = 0; ch < count; ch++) {
        var f = path.join(dir, 'snap' + ch + '.jpg');
        var demo = process.env.R2W_DEMO && path.join(process.env.R2W_DEMO, 'ch' + (ch + 1) + '.jpg');
        if (demo && fs.existsSync(demo)) {
            childProcess.execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-i', demo, '-vf', 'scale=640:360', f], { stdio: 'ignore' });
            out.push(fs.readFileSync(f));
            continue;
        }
        childProcess.execFileSync('ffmpeg', ['-loglevel', 'error', '-y', '-f', 'lavfi', '-i',
            'testsrc2=size=640x360:rate=1,drawtext=text=\'SNAP CH' + (ch + 1) + '\':fontsize=64:fontcolor=white:x=40:y=40:box=1:boxcolor=black',
            '-frames:v', '1', f], { stdio: 'ignore' });
        out.push(fs.readFileSync(f));
    }
    return out;
}

function MockNvr(opts) {
    this.user = opts.user;
    this.pass = opts.pass;
    this.channels = opts.channels;       // [{ name, online }]
    this.tokens = {};
    this.log = [];                       // { at, cmd, status }
    this.lastAt = 0;
    this.leaseSeconds = opts.leaseSeconds || 3600;
    var tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'mock-nvr-'));
    this.snaps = makeSnaps(tmp, this.channels.length);
    this.server = https.createServer(makeCert(tmp), this.handle.bind(this));
}

MockNvr.prototype.listen = function (port) {
    var s = this.server;
    return new Promise(function (resolve) { s.listen(port, '127.0.0.1', resolve); });
};
MockNvr.prototype.close = function () { this.server.close(); };

MockNvr.prototype.handle = function (req, res) {
    var self = this;
    var u = new URL(req.url, 'https://x');
    var cmd = u.searchParams.get('cmd');
    var now = Date.now();
    var entry = { at: now, cmd: cmd, status: 200 };
    this.log.push(entry);

    function json(obj, status) {
        entry.status = status || 200;
        var b = JSON.stringify(obj);
        res.writeHead(entry.status, { 'Content-Type': 'application/json' });
        res.end(b);
    }
    function err(code, detail) { json([{ cmd: cmd, code: 1, error: { rspCode: code, detail: detail } }]); }

    if (now - this.lastAt < BURST_MS) {
        this.lastAt = now;
        this.tokens = {};
        entry.status = 502;
        res.writeHead(502); res.end('Bad Gateway');
        return;
    }
    this.lastAt = now;

    var body = '';
    req.on('data', function (c) { body += c; });
    req.on('end', function () {
        if (cmd === 'Login') {
            var p = {};
            try { p = JSON.parse(body)[0].param.User; } catch (e) {}
            if (self.noSession) return err(-5, 'max session');
            if (p.userName !== self.user || p.password !== self.pass) return err(-7, 'login failed');
            var t = Math.random().toString(16).slice(2, 14);
            self.tokens[t] = Date.now() + self.leaseSeconds * 1000;
            return json([{ cmd: 'Login', code: 0, value: { Token: { leaseTime: self.leaseSeconds, name: t } } }]);
        }
        var token = u.searchParams.get('token');
        if (!token || !self.tokens[token] || self.tokens[token] < Date.now()) return err(-6, 'please login first');
        if (cmd === 'Logout') { delete self.tokens[token]; return json([{ cmd: 'Logout', code: 0, value: { rspCode: 200 } }]); }
        if (cmd === 'GetChannelstatus') {
            return json([{ cmd: cmd, code: 0, value: {
                count: self.channels.length,
                status: self.channels.map(function (c, i) { return { channel: i, name: c.name, online: c.online ? 1 : 0, typeInfo: 'RLC-811A' }; })
            } }]);
        }
        if (cmd === 'Snap') {
            var ch = parseInt(u.searchParams.get('channel'), 10);
            if (!(ch >= 0 && ch < self.channels.length) || !self.channels[ch].online) return err(-1, 'channel offline');
            if (self.cutNext) {
                self.cutNext = false;
                res.writeHead(200, { 'Content-Type': 'image/jpeg', 'Content-Length': self.snaps[ch].length });
                res.write(self.snaps[ch].subarray(0, 2000));
                return setTimeout(function () { req.socket.destroy(); }, 100);
            }
            res.writeHead(200, { 'Content-Type': 'image/jpeg' });
            return res.end(self.snaps[ch]);
        }
        err(-9, 'not supported');
    });
};

module.exports = MockNvr;
