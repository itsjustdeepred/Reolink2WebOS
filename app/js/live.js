/*
 * Reolink2WebOS - live player.
 *
 * Plays a go2rtc stream in a <video> element, two ways:
 *   mse  WebSocket /api/ws, fMP4 fragments appended to Media Source Extensions (low delay)
 *   hls  /api/stream.m3u8 (fMP4) handed to the TV's own player (higher delay, widest codec support)
 *
 * The caller gets onState(state, info) and onFail(kind, message) and decides what to try next.
 * kind: 'codec' (the TV cannot decode it), 'stream' (connection or source problem), 'stalled'.
 */
(function () {
    'use strict';

    var VIDEO_CODECS = ['avc1.640029', 'avc1.64002A', 'avc1.640033', 'hvc1.1.6.L153.B0'];
    var AUDIO_CODECS = ['mp4a.40.2', 'mp4a.40.5', 'flac', 'opus'];
    var FIRST_FRAME_MS = 20000;     // a camera can take a while to send its first keyframe
    var STALL_MS = 10000;
    var JUMP_GAP_S = 3;             // further behind live than this: jump
    var CHASE_GAP_S = 1.2;          // further than this: play a little faster

    function supported(list) {
        var MS = window.MediaSource;
        return list.filter(function (c) {
            try { return MS && MS.isTypeSupported('video/mp4; codecs="' + c + '"'); } catch (e) { return false; }
        });
    }

    function LivePlayer(video, base, handlers) {
        this.video = video;
        this.base = base;               // go2rtc API host:port
        this.onState = handlers.onState || function () {};
        this.onFail = handlers.onFail || function () {};
        this.gen = 0;
        this.mode = '';
        this.codec = '';
        this.ws = null;
        this.ms = null;
        this.sb = null;
        this.pending = [];
        this.watchTimer = null;
    }

    LivePlayer.canMse = function (h265) {
        if (!window.MediaSource) return false;
        return supported(h265 ? ['hvc1.1.6.L153.B0'] : ['avc1.640029']).length > 0;
    };

    LivePlayer.prototype.start = function (src, mode, audio) {
        this.stop();
        var gen = ++this.gen;
        this.mode = mode;
        this.codec = '';
        this.lastTime = -1;
        this.lastProgress = Date.now();
        this.started = false;
        this.onState('opening', {});
        if (mode === 'hls') this.startHls(src, gen);
        else this.startMse(src, audio, gen);
        this.startWatchdog(gen);
    };

    LivePlayer.prototype.startMse = function (src, audio, gen) {
        var self = this, video = this.video;
        if (!window.MediaSource) return this.fail(gen, 'codec', 'MSE not available');
        var ms = new window.MediaSource();
        this.ms = ms;
        this.pending = [];
        var msOpen = false, wsOpen = false;
        var ws = new WebSocket('ws://' + this.base + '/api/ws?src=' + encodeURIComponent(src));
        ws.binaryType = 'arraybuffer';
        this.ws = ws;

        function ready() {
            if (!msOpen || !wsOpen || gen !== self.gen) return;
            var codecs = supported(VIDEO_CODECS).concat(audio ? supported(AUDIO_CODECS) : []);
            ws.send(JSON.stringify({ type: 'mse', value: codecs.join(',') }));
        }

        ms.addEventListener('sourceopen', function () {
            if (gen !== self.gen) return;
            try { URL.revokeObjectURL(video.src); } catch (e) {}
            msOpen = true;
            ready();
        }, { once: true });
        video.src = URL.createObjectURL(ms);

        ws.onopen = function () { wsOpen = true; ready(); };
        ws.onclose = function () { self.fail(gen, 'stream', 'connection closed'); };
        ws.onerror = function () {};
        ws.onmessage = function (ev) {
            if (gen !== self.gen) return;
            if (typeof ev.data === 'string') {
                var msg;
                try { msg = JSON.parse(ev.data); } catch (e) { return; }
                if (msg.type === 'mse') self.openBuffer(msg.value, gen);
                else if (msg.type === 'error') {
                    var text = String(msg.value || '');
                    self.fail(gen, /codec/i.test(text) ? 'codec' : 'stream', text);
                }
                return;
            }
            self.appendData(ev.data, gen);
        };
        this.playVideo(gen);
    };

    LivePlayer.prototype.openBuffer = function (mime, gen) {
        var self = this;
        try {
            var sb = this.ms.addSourceBuffer(mime);
            sb.mode = 'segments';
            sb.addEventListener('updateend', function () { self.onUpdateEnd(gen); });
            sb.addEventListener('error', function () { self.fail(gen, 'codec', 'SourceBuffer error'); });
            this.sb = sb;
            this.codec = mime;
            this.onState('connected', this.info());
        } catch (e) {
            this.fail(gen, 'codec', e.message || String(e));
        }
    };

    LivePlayer.prototype.appendData = function (data, gen) {
        var sb = this.sb;
        if (!sb || gen !== this.gen) return;
        if (sb.updating || this.pending.length) {
            this.pending.push(data);
            if (this.pending.length > 200) this.fail(gen, 'stalled', 'too much data queued');
            return;
        }
        this.append(data, gen);
    };

    LivePlayer.prototype.append = function (data, gen) {
        var sb = this.sb;
        try {
            sb.appendBuffer(data);
        } catch (e) {
            if (e.name === 'QuotaExceededError' && sb.buffered.length) {
                // Drop old data and try again on the next updateend.
                this.pending.unshift(data);
                var cut = this.video.currentTime - 5;
                if (cut > sb.buffered.start(0)) sb.remove(sb.buffered.start(0), cut);
                else this.fail(gen, 'stalled', 'buffer full');
                return;
            }
            this.fail(gen, 'codec', e.message || String(e));
        }
    };

    LivePlayer.prototype.onUpdateEnd = function (gen) {
        var sb = this.sb, video = this.video;
        if (gen !== this.gen || !sb || sb.updating) return;
        var r = sb.buffered;
        if (r.length) {
            var start = r.start(0), end = r.end(r.length - 1);
            // Keep about 10 s behind the playhead.
            if (video.currentTime - start > 20) { try { sb.remove(start, video.currentTime - 10); } catch (e) {} return; }
            if (!video.paused) {
                if (video.currentTime < r.start(r.length - 1) && end - r.start(r.length - 1) > 0.2) {
                    video.currentTime = r.start(r.length - 1);       // timestamp gap
                }
                var gap = end - video.currentTime;
                if (gap > JUMP_GAP_S) video.currentTime = end - 0.3;
                else {
                    try { video.playbackRate = gap > CHASE_GAP_S ? 1.1 : 1; } catch (e) {}
                }
            }
        }
        if (this.pending.length && !sb.updating) {
            var parts = this.pending, total = 0, i;
            this.pending = [];
            for (i = 0; i < parts.length; i++) total += parts[i].byteLength;
            var all = new Uint8Array(total), off = 0;
            for (i = 0; i < parts.length; i++) { all.set(new Uint8Array(parts[i]), off); off += parts[i].byteLength; }
            this.append(all, gen);
        }
    };

    LivePlayer.prototype.startHls = function (src, gen) {
        var self = this, video = this.video;
        video.onerror = function () {
            if (gen !== self.gen) return;
            self.fail(gen, video.error && video.error.code === 4 ? 'codec' : 'stream', 'video error ' + (video.error ? video.error.code : ''));
        };
        this.codec = 'hls';
        video.src = 'http://' + this.base + '/api/stream.m3u8?src=' + encodeURIComponent(src) + '&mp4';
        this.playVideo(gen);
    };

    LivePlayer.prototype.playVideo = function (gen) {
        var self = this, p;
        try { p = this.video.play(); } catch (e) {}
        if (p && p.catch) p.catch(function (e) {
            if (gen === self.gen && e && e.name === 'NotSupportedError') self.fail(gen, 'codec', e.message);
        });
    };

    LivePlayer.prototype.startWatchdog = function (gen) {
        var self = this;
        clearInterval(this.watchTimer);
        this.watchTimer = setInterval(function () {
            if (gen !== self.gen) return;
            var v = self.video, now = Date.now();
            if (v.currentTime !== self.lastTime) {
                if (self.lastTime >= 0 || v.currentTime > 0) {
                    if (!self.started) { self.started = true; self.onState('playing', self.info()); }
                }
                self.lastTime = v.currentTime;
                self.lastProgress = now;
            } else if (!v.paused || !self.started) {
                var limit = self.started ? STALL_MS : FIRST_FRAME_MS;
                if (now - self.lastProgress > limit) self.fail(gen, 'stalled', 'no progress');
            }
            if (self.started) self.onState('tick', self.info());
        }, 1000);
    };

    LivePlayer.prototype.info = function () {
        var v = this.video, lag = null;
        if (v.buffered && v.buffered.length) lag = Math.max(0, v.buffered.end(v.buffered.length - 1) - v.currentTime);
        var m = /codecs="?([^"]+)"?/.exec(this.codec || '');
        return {
            mode: this.mode,
            codec: m ? m[1] : this.codec,
            width: v.videoWidth,
            height: v.videoHeight,
            lag: this.mode === 'mse' ? lag : null
        };
    };

    LivePlayer.prototype.fail = function (gen, kind, message) {
        if (gen !== this.gen) return;
        this.stop();
        this.onFail(kind, message);
    };

    LivePlayer.prototype.stop = function () {
        this.gen += 1;
        clearInterval(this.watchTimer);
        var ws = this.ws;
        this.ws = null;
        if (ws) { ws.onclose = ws.onmessage = ws.onopen = null; try { ws.close(); } catch (e) {} }
        if (this.ms && this.ms.readyState === 'open') { try { this.ms.endOfStream(); } catch (e) {} }
        this.ms = null;
        this.sb = null;
        this.pending = [];
        var v = this.video;
        v.onerror = null;
        try { v.pause(); } catch (e) {}
        v.removeAttribute('src');
        try { v.load(); } catch (e) {}
        try { v.playbackRate = 1; } catch (e) {}
    };

    window.LivePlayer = LivePlayer;
}());
