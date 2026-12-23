/*
 * End-to-end test on a PC: fake NVR (HTTPS API + RTSP cameras made by ffmpeg through a go2rtc instance),
 * the real bridge and go2rtc, and the app in headless Chrome driven with the arrow keys like a TV remote.
 *
 *   cd test && npm install && node e2e.js
 * Screenshots go to test/out/.
 */
'use strict';

var path = require('path');
var fs = require('fs');
var os = require('os');
var childProcess = require('child_process');
var puppeteer = require('puppeteer-core');
var MockNvr = require('./mock-nvr');

var ROOT = path.resolve(__dirname, '..');
var GO2RTC = process.env.GO2RTC_BIN || path.join(ROOT, 'cache', 'go2rtc_v1.10.0_linux_amd64');
var CHROME = process.env.CHROME_BIN || '/usr/bin/google-chrome';
var OUT = path.join(__dirname, 'out');

var USER = 'admin', PASS = 'p@ss w/rd:1';
var PORTS = { nvr: 18443, rtsp: 18554, camApi: 11985, bridge: 18130, go2rtc: 11984 };
var CHANNELS = [
    { name: 'Front gate', online: true }, { name: 'Garden', online: true }, { name: 'Garage', online: true },
    { name: 'Back door', online: true }, { name: 'Hallway', online: true }, { name: 'Shed', online: false },
    { name: 'Entrance', online: true }, { name: 'Side', online: true }
];

var procs = [];
var failures = 0;
function check(ok, what) {
    console.log((ok ? '  ok   ' : '  FAIL ') + what);
    if (!ok) failures += 1;
}
function sleep(ms) { return new Promise(function (r) { setTimeout(r, ms); }); }
async function until(fn, ms, what) {
    var end = Date.now() + ms;
    while (Date.now() < end) {
        try { var v = await fn(); if (v) return v; } catch (e) {}
        await sleep(250);
    }
    throw new Error('timed out: ' + what);
}

function spawn(name, cmd, args, env) {
    var log = fs.openSync(path.join(OUT, name + '.log'), 'w');
    var p = childProcess.spawn(cmd, args, { env: Object.assign({}, process.env, env || {}), stdio: ['ignore', log, log] });
    procs.push(p);
    return p;
}

// The fake cameras: one go2rtc serving RTSP with the NVR's paths. Channel 2's main stream is H.265,
// to exercise the fallbacks on a browser that may not decode it.
function cameraConfig(dir) {
    var streams = {};
    CHANNELS.forEach(function (c, i) {
        var n = (i + 1 < 10 ? '0' : '') + (i + 1);
        ['main', 'sub'].forEach(function (q) {
            var size = q === 'main' ? '1920x1080' : '640x360';
            var codec = (i === 1 && q === 'main') ? '-c:v libx265 -preset ultrafast -x265-params log-level=error' : '-c:v libx264 -preset ultrafast -tune zerolatency';
            var demo = process.env.R2W_DEMO && path.join(process.env.R2W_DEMO, 'ch' + (i + 1) + '.jpg');
            var input = demo && fs.existsSync(demo)
                ? '-re -loop 1 -framerate 25 -i ' + demo + ' -vf scale=' + size.replace('x', ':') + ',format=yuv420p '
                : '-re -f lavfi -i testsrc2=size=' + size + ':rate=25 -vf drawtext=text=CH' + (i + 1) + '_' + q.toUpperCase() +
                  ':fontsize=72:fontcolor=white:x=40:y=40:box=1:boxcolor=black ';
            streams['h264Preview_' + n + '_' + q] = 'exec:ffmpeg -hide_banner -loglevel error ' + input + codec + ' -g 25 -bf 0 -an -f rtsp {output}';
        });
    });
    var f = path.join(dir, 'cameras.yaml');
    fs.writeFileSync(f, JSON.stringify({
        api: { listen: '127.0.0.1:' + PORTS.camApi },
        rtsp: { listen: '127.0.0.1:' + PORTS.rtsp, username: USER, password: PASS },
        webrtc: { listen: '' }, srtp: { listen: '' },
        streams: streams
    }));
    return f;
}

async function main() {
    fs.rmSync(OUT, { recursive: true, force: true });
    fs.mkdirSync(OUT, { recursive: true });
    var tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'r2w-e2e-'));
    var bridgeDir = path.join(tmp, 'bridge');
    fs.mkdirSync(bridgeDir);

    console.log('starting fake NVR, cameras, bridge');
    var nvr = new MockNvr({ user: USER, pass: PASS, channels: CHANNELS });
    await nvr.listen(PORTS.nvr);
    spawn('cameras', GO2RTC, ['-config', cameraConfig(tmp)]);
    spawn('bridge', process.execPath, [path.join(ROOT, 'bridge', 'bridge.js')], {
        R2W_DIR: bridgeDir, R2W_GO2RTC: GO2RTC, R2W_PORT: String(PORTS.bridge), R2W_GO2RTC_API: '127.0.0.1:' + PORTS.go2rtc
    });
    await until(function () { return fetch('http://127.0.0.1:' + PORTS.bridge + '/api/health').then(function (r) { return r.ok; }); }, 10000, 'bridge up');

    var browser = await puppeteer.launch({
        executablePath: CHROME, headless: true,
        args: ['--autoplay-policy=no-user-gesture-required', '--allow-file-access-from-files', '--window-size=1920,1080']
    });
    var page = await browser.newPage();
    await page.setViewport({ width: 1920, height: 1080 });
    var consoleLines = [];
    page.on('console', function (m) { consoleLines.push(m.type() + ': ' + m.text()); });
    page.on('pageerror', function (e) { consoleLines.push('PAGEERROR: ' + e.message); failures += 1; });

    var url = 'file://' + path.join(ROOT, 'app', 'index.html') + '?bridge=127.0.0.1:' + PORTS.bridge + '&go2rtc=127.0.0.1:' + PORTS.go2rtc;
    await page.goto(url);
    var shot = function (name) { return page.screenshot({ path: path.join(OUT, name + '.png') }); };
    var focusedKey = function () { return page.evaluate(function () { var f = document.querySelector('.focused'); return f ? (f.getAttribute('data-key') || f.id || f.getAttribute('data-input') || f.getAttribute('data-option')) : null; }); };
    var visibleView = function () { return page.evaluate(function () { var v = document.querySelector('.view:not(.hidden)'); return v && v.id; }); };
    async function press(key, n) { for (var i = 0; i < (n || 1); i++) { await page.keyboard.press(key); await sleep(120); } }
    // Walks the focus in one direction until it reaches key; when it stops moving, tries the other way.
    async function goTo(key, dir) {
        var dirs = dir ? [dir] : ['ArrowDown', 'ArrowUp'];
        for (var d = 0; d < dirs.length; d++) {
            var last = null;
            for (var i = 0; i < 40; i++) {
                var f = await focusedKey();
                if (f === key) return;
                if (f === last && i > 0) break;
                last = f;
                await press(dirs[d]);
            }
        }
        throw new Error('could not reach ' + key);
    }
    async function typeInto(field, text) {
        await goTo(field);
        await press('Enter');
        await page.keyboard.down('Control'); await page.keyboard.press('KeyA'); await page.keyboard.up('Control');
        await page.keyboard.press('Backspace');
        await page.keyboard.type(text);
        await press('Enter');
    }

    console.log('settings: first start');
    await until(async function () { return await visibleView() === 'v-settings'; }, 8000, 'settings view');
    check(await focusedKey() === 'host', 'focus starts on the address field');
    await shot('01-settings-empty');

    await typeInto('host', '127.0.0.1');
    await typeInto('port', String(PORTS.nvr));
    await typeInto('rtspPort', String(PORTS.rtsp));
    await typeInto('user', USER);
    await typeInto('pass', 'wrong');
    check(await focusedKey() === 'btn-connect', 'Enter in the password field moves to Connect');
    await press('Enter');
    await until(function () { return page.$eval('#conn-status', function (e) { return e.classList.contains('err'); }); }, 15000, 'login error shown');
    var loginsAfterWrong = nvr.log.filter(function (l) { return l.cmd === 'Login'; }).length;
    check(loginsAfterWrong === 1, 'a wrong password is tried once, not retried (' + loginsAfterWrong + ')');
    await shot('02-settings-wrong-password');

    await typeInto('pass', PASS);
    await press('Enter');
    await until(function () { return page.$eval('#conn-status', function (e) { return e.classList.contains('ok'); }); }, 15000, 'connected');
    check(await page.$$eval('.cam-row', function (r) { return r.length; }) === 8, 'eight cameras listed');
    var cfgFile = path.join(bridgeDir, 'config.json');
    check((fs.statSync(cfgFile).mode & 511) === 384, 'config.json is mode 600');
    var g2 = fs.readFileSync(path.join(bridgeDir, 'go2rtc.yaml'), 'utf8');
    check(g2.indexOf(encodeURIComponent(PASS)) > 0 && (fs.statSync(path.join(bridgeDir, 'go2rtc.yaml')).mode & 511) === 384,
        'go2rtc.yaml has the URL-encoded password and is mode 600');
    check(!/p@ss/.test(await page.content()), 'the password is not left in the page');

    await goTo('cam:7');
    await press('Enter');
    check(!(await page.$eval('[data-key="cam:7"]', function (e) { return e.classList.contains('on'); })), 'camera 8 deselected');
    await goTo('layout');
    await shot('03-settings-connected');
    await goTo('btn-done');
    await press('Enter');

    console.log('grid');
    await until(async function () { return await visibleView() === 'v-grid'; }, 5000, 'grid view');
    check(await page.$$eval('#tiles .tile', function (t) { return t.length; }) === 7, 'seven tiles (camera 8 hidden)');
    nvr.log = [];
    await until(function () {
        return page.$$eval('#tiles .tile img', function (imgs) { return imgs.filter(function (i) { return /^blob:/.test(i.src); }).length >= 6; });
    }, 30000, 'six snapshots shown');
    await sleep(1500);
    check(await page.$eval('#tiles .tile[data-ch="5"]', function (t) { return t.classList.contains('offline'); }), 'offline camera marked');
    await shot('04-grid');
    var gaps = [];
    for (var i = 1; i < nvr.log.length; i++) gaps.push(nvr.log[i].at - nvr.log[i - 1].at);
    var bad = nvr.log.filter(function (l) { return l.status === 502; }).length;
    check(bad === 0, 'no 502 from the NVR (' + bad + ')');
    check(Math.min.apply(null, gaps) >= 600, 'NVR requests at least 600 ms apart (min ' + Math.min.apply(null, gaps) + ' ms)');

    console.log('token dropped by the NVR');
    var logins = nvr.log.filter(function (l) { return l.cmd === 'Login'; }).length;
    nvr.tokens = {};
    await sleep(4000);
    check(nvr.log.filter(function (l) { return l.cmd === 'Login'; }).length === logins + 1, 'the bridge logs in again by itself, once');

    console.log('NVR gone in the middle of a snapshot');
    nvr.cutNext = true;
    await until(function () { return !nvr.cutNext; }, 10000, 'a snapshot cut half way');
    nvr.log = [];
    await sleep(8000);
    check(nvr.log.some(function (l) { return l.cmd === 'Snap'; }), 'snapshots go on after it');

    console.log('NVR out of sessions for a while');
    nvr.noSession = true;
    nvr.tokens = {};
    await sleep(5000);
    nvr.noSession = false;
    nvr.log = [];
    await sleep(8000);
    check(nvr.log.some(function (l) { return l.cmd === 'Snap'; }), 'the bridge gets back in by itself');

    console.log('player');
    await goTo('tile:0', 'ArrowLeft');
    await press('Enter');
    await until(async function () { return await visibleView() === 'v-player'; }, 3000, 'player view');
    var playing = function (min) { return page.$eval('#video', function (v, m) { return v.currentTime > m && v.videoWidth > 0; }, min); };
    await until(function () { return playing(2); }, 30000, 'camera 1 playing');
    var info1 = await page.$eval('#osd-info', function (e) { return e.textContent; });
    check(/H\.264/.test(info1) && /MSE/.test(info1) && /1920×1080/.test(info1), 'camera 1 main: ' + info1);
    await shot('05-player-ch1');

    await press('ArrowRight');
    await sleep(500);
    await until(function () { return playing(2); }, 60000, 'camera 2 playing');
    var info2 = await page.$eval('#osd-info', function (e) { return e.textContent; });
    console.log('    camera 2 (H.265 main) ended up as: ' + info2);
    check(/H\.265/.test(info2) || /Low/.test(info2), 'camera 2 plays H.265 or falls back to the sub stream');
    await shot('06-player-ch2');

    await press('ArrowLeft');
    await sleep(500);
    await until(function () { return playing(1); }, 30000, 'back on camera 1');
    var info3 = await page.$eval('#osd-info', function (e) { return e.textContent; });
    check(/High/.test(info3), 'camera 1 keeps High after camera 2 fell back: ' + info3);

    await press('ArrowUp');
    await sleep(500);
    await until(function () { return playing(1); }, 30000, 'quality switch playing');
    var info4 = await page.$eval('#osd-info', function (e) { return e.textContent; });
    check(/Low/.test(info4) && /640×360/.test(info4), 'Up switches camera 1 to Low: ' + info4);

    var lag = await page.$eval('#osd-info', function (e) { var m = /delay ([\d.]+)/.exec(e.textContent); return m ? parseFloat(m[1]) : null; });
    check(lag === null || lag < 3, 'delay behind live under 3 s (' + lag + ')');

    await press('Escape');
    await until(async function () { return await visibleView() === 'v-grid'; }, 3000, 'back to grid');
    check(await focusedKey() !== null, 'grid has focus after returning');
    // The bridge's go2rtc closes a camera when its last viewer leaves; an HLS session lingers until it times out.
    var open = [];
    try {
        await until(async function () {
            var streams = await fetch('http://127.0.0.1:' + PORTS.camApi + '/api/streams').then(function (r) { return r.json(); });
            open = Object.keys(streams).filter(function (k) { return streams[k] && (streams[k].consumers || []).length; });
            return open.length === 0;
        }, 20000, 'consumers closed');
    } catch (e) {}
    check(open.length === 0, 'no stream left open after leaving the player (' + open.join(', ') + ')');

    var closed = [];
    for (var api of ['config', 'streams', 'restart', 'log', 'exit']) {
        closed.push((await fetch('http://127.0.0.1:' + PORTS.go2rtc + '/api/' + api)).status);
    }
    check(closed.every(function (s) { return s === 404; }), 'go2rtc answers only what the player needs (' + closed.join(' ') + ')');

    console.log('language');
    await press('KeyR');
    await until(async function () { return await visibleView() === 'v-settings'; }, 3000, 'settings via Red');
    await goTo('lang');
    await press('ArrowRight');
    check(await page.$eval('#btn-done', function (e) { return e.textContent; }) === 'Fatto', 'Italian applied');
    await press('ArrowLeft');
    check(await page.$eval('#btn-done', function (e) { return e.textContent; }) === 'Done', 'back to English');

    fs.writeFileSync(path.join(OUT, 'console.log'), consoleLines.join('\n'));
    await browser.close();
    nvr.close();
}

main().catch(function (e) {
    console.error('ERROR', e.message);
    failures += 1;
}).then(function () {
    procs.forEach(function (p) { try { p.kill('SIGTERM'); } catch (e) {} });
    setTimeout(function () {
        procs.forEach(function (p) { try { p.kill('SIGKILL'); } catch (e) {} });
        console.log(failures ? failures + ' FAILED' : 'all passed');
        process.exit(failures ? 1 : 0);
    }, 1500);
});
