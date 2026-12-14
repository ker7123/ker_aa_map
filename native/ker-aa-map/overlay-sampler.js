// SPDX-License-Identifier: MPL-2.0
// Overlay sample collection, stage 1 (ker7123).
//
// Off by default. When on, every live capture that is already taken for the map mirror is
// also looked at here (no extra capture). Only two kinds of small crops are kept:
//   sign_*.png  the right sign column (speed, limit, cameras, warnings) when its content changes;
//               for an app whose column is not known yet (Kakao, TMAP): the boxes around sign-like
//               shapes (red rings, yellow signs) found anywhere in the map area
//   card_*.png  the box around a large highway/lane card when one is found and it changes
// The map, the turn card, the ETA card and addresses are never written. Files go to a
// RAM queue first and are written to the USB stick in batches (one remount per batch),
// one folder per map app: ker-aa-overlay/<naver|kakao|tmap>/.
'use strict';

const fs = require('fs');
const path = require('path');
const { execFile } = require('child_process');
const { DEFAULT_PROVIDER, PROVIDER_ORDER, getProvider, canSample } = require('./providers');

const CONFIG_PATH = '/var/opt/ker-aa-map/overlay.json';
const USB_DIR = 'ker-aa-overlay';

// ------------------------------------------------------------------ config (overlay.json)
const ITEM_KEYS = ['speed', 'camera', 'warning', 'highway'];
const OUTPUTS = ['off', 'hud', 'cluster', 'both'];

function defaultConfig() {
    const items = {};
    ITEM_KEYS.forEach((k) => { items[k] = 'off'; });
    return {
        schema: 1,
        provider: DEFAULT_PROVIDER,
        sample: { enabled: false, maxFiles: 600, minIntervalMs: 1500, periodicMs: 30000 },
        items: items          // stage 2: off | hud | cluster | both per item (not used yet)
    };
}

function loadConfig(p) {
    const cfg = defaultConfig();
    let raw = null;
    try { raw = JSON.parse(fs.readFileSync(p || CONFIG_PATH, 'utf8').replace(/^﻿/, '')); } catch (e) { return cfg; }
    if (!raw || typeof raw !== 'object') return cfg;
    if (typeof raw.provider === 'string' && getProvider(raw.provider)) cfg.provider = raw.provider;
    if (raw.sample && typeof raw.sample === 'object') {
        cfg.sample.enabled = raw.sample.enabled === true;
        if (+raw.sample.maxFiles > 0) cfg.sample.maxFiles = Math.min(5000, +raw.sample.maxFiles | 0);
        if (+raw.sample.minIntervalMs >= 300) cfg.sample.minIntervalMs = +raw.sample.minIntervalMs | 0;
        if (+raw.sample.periodicMs >= 5000) cfg.sample.periodicMs = +raw.sample.periodicMs | 0;
    }
    if (raw.items && typeof raw.items === 'object') {
        ITEM_KEYS.forEach((k) => { if (OUTPUTS.indexOf(raw.items[k]) >= 0) cfg.items[k] = raw.items[k]; });
    }
    return cfg;
}

function saveConfig(cfg, p) {
    p = p || CONFIG_PATH;
    try {
        try { fs.mkdirSync(path.dirname(p)); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        fs.writeFileSync(p + '.tmp', JSON.stringify(cfg, null, 2), 'utf8');
        fs.renameSync(p + '.tmp', p);
        return true;
    } catch (e) { return false; }
}

// ------------------------------------------------------------------ pixel classes
const RED = 1, YELLOW = 2, WHITE = 4, GREEN = 8, BLUE = 16;
const CLASSES = [RED, YELLOW, WHITE, GREEN, BLUE];

function classify(r, g, b) {
    const mx = r > g ? (r > b ? r : b) : (g > b ? g : b);
    const mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    let c = 0;
    if (r >= 150 && r - g >= 70 && r - b >= 60) c |= RED;                         // sign rings, camera icons
    if (r >= 180 && g >= 150 && b <= 110 && r - b >= 90) c |= YELLOW;             // warning sign fill
    if (mn >= 215) c |= WHITE;                                                    // sign inside, lane arrows
    if (g >= 100 && g - r >= 45 && g - b >= 20 && mx - mn >= 60) c |= GREEN;      // highway direction boards
    if (b >= 120 && b - r >= 80 && b - g >= 40) c |= BLUE;                        // blue boards / route line
    return c;
}

// Coarse cell grid of one region. Each cell keeps the classes that cover at least `frac` of it.
function cellGrid(img, rect, cell, step, frac) {
    const ch = img.channels, d = img.data, W = img.width, H = img.height;
    const x0 = Math.max(0, rect.x), y0 = Math.max(0, rect.y);
    const x1 = Math.min(W, rect.x + rect.w), y1 = Math.min(H, rect.y + rect.h);
    const cols = Math.max(1, Math.ceil((x1 - x0) / cell)), rows = Math.max(1, Math.ceil((y1 - y0) / cell));
    const counts = new Uint16Array(cols * rows * 5), totals = new Uint16Array(cols * rows);
    const ri = img.bgr ? 2 : 0, bi = img.bgr ? 0 : 2;
    for (let y = y0; y < y1; y += step) {
        const cy = ((y - y0) / cell) | 0;
        let i = (y * W + x0) * ch;
        for (let x = x0; x < x1; x += step, i += step * ch) {
            const k = cy * cols + (((x - x0) / cell) | 0);
            totals[k]++;
            const c = classify(d[i + ri], d[i + 1], d[i + bi]);
            if (c) for (let n = 0; n < 5; n++) if (c & CLASSES[n]) counts[k * 5 + n]++;
        }
    }
    const state = new Uint8Array(cols * rows);
    for (let k = 0; k < state.length; k++) {
        const t = totals[k] || 1;
        let s = 0;
        for (let n = 0; n < 5; n++) if (counts[k * 5 + n] / t >= frac) s |= CLASSES[n];
        state[k] = s;
    }
    return { cols: cols, rows: rows, cell: cell, x0: x0, y0: y0, state: state };
}

function gridDiff(a, b) {
    if (!a || !b || a.state.length !== b.state.length) return Infinity;
    let n = 0;
    for (let i = 0; i < a.state.length; i++) if (a.state[i] !== b.state[i]) n++;
    return n;
}

function countCells(g, mask) {
    let n = 0;
    for (let i = 0; i < g.state.length; i++) if (g.state[i] & mask) n++;
    return n;
}

// Every 4-connected group of `mask` cells with minN..maxN cells, as cell boxes.
function allBlobs(g, mask, minN, maxN) {
    const seen = new Uint8Array(g.state.length), stack = [], out = [];
    for (let s = 0; s < g.state.length; s++) {
        if (seen[s] || !(g.state[s] & mask)) continue;
        let n = 0, cx0 = 1e9, cy0 = 1e9, cx1 = -1, cy1 = -1;
        stack.push(s); seen[s] = 1;
        while (stack.length) {
            const k = stack.pop(), cx = k % g.cols, cy = (k / g.cols) | 0;
            n++;
            if (cx < cx0) cx0 = cx; if (cx > cx1) cx1 = cx; if (cy < cy0) cy0 = cy; if (cy > cy1) cy1 = cy;
            const nb = [cx > 0 ? k - 1 : -1, cx < g.cols - 1 ? k + 1 : -1, cy > 0 ? k - g.cols : -1, cy < g.rows - 1 ? k + g.cols : -1];
            for (let j = 0; j < 4; j++) { const q = nb[j]; if (q >= 0 && !seen[q] && (g.state[q] & mask)) { seen[q] = 1; stack.push(q); } }
        }
        if (n >= minN && n <= maxN) out.push({ n: n, cx0: cx0, cy0: cy0, cx1: cx1, cy1: cy1 });
    }
    return out;
}

// Largest 4-connected group of cells that carry one of `mask`; returns its cell box.
function largestBlob(g, mask) {
    const seen = new Uint8Array(g.state.length), stack = [];
    let best = null;
    for (let s = 0; s < g.state.length; s++) {
        if (seen[s] || !(g.state[s] & mask)) continue;
        let n = 0, cx0 = 1e9, cy0 = 1e9, cx1 = -1, cy1 = -1;
        stack.push(s); seen[s] = 1;
        while (stack.length) {
            const k = stack.pop(), cx = k % g.cols, cy = (k / g.cols) | 0;
            n++;
            if (cx < cx0) cx0 = cx; if (cx > cx1) cx1 = cx; if (cy < cy0) cy0 = cy; if (cy > cy1) cy1 = cy;
            const nb = [cx > 0 ? k - 1 : -1, cx < g.cols - 1 ? k + 1 : -1, cy > 0 ? k - g.cols : -1, cy < g.rows - 1 ? k + g.cols : -1];
            for (let j = 0; j < 4; j++) { const q = nb[j]; if (q >= 0 && !seen[q] && (g.state[q] & mask)) { seen[q] = 1; stack.push(q); } }
        }
        if (!best || n > best.n) best = { n: n, cx0: cx0, cy0: cy0, cx1: cx1, cy1: cy1 };
    }
    return best;
}

function cropRGBA(img, r) {
    const out = Buffer.alloc(r.w * r.h * 4), ch = img.channels, d = img.data, W = img.width;
    const ri = img.bgr ? 2 : 0, bi = img.bgr ? 0 : 2;
    for (let y = 0; y < r.h; y++) {
        let si = ((r.y + y) * W + r.x) * ch, di = y * r.w * 4;
        for (let x = 0; x < r.w; x++, si += ch, di += 4) {
            out[di] = d[si + ri]; out[di + 1] = d[si + 1]; out[di + 2] = d[si + bi]; out[di + 3] = 255;
        }
    }
    return out;
}

function clampRect(r, area) {
    const x = Math.max(area.x, r.x), y = Math.max(area.y, r.y);
    const x1 = Math.min(area.x + area.w, r.x + r.w), y1 = Math.min(area.y + area.h, r.y + r.h);
    return { x: x, y: y, w: Math.max(1, x1 - x), h: Math.max(1, y1 - y) };
}

function stamp(t) {
    const p = (n, l) => String(n).padStart(l || 2, '0'), d = new Date(t);
    return d.getFullYear() + p(d.getMonth() + 1) + p(d.getDate()) + '-' + p(d.getHours()) + p(d.getMinutes()) + p(d.getSeconds()) + '-' + p(d.getMilliseconds(), 3);
}

function usbStick() {
    try {
        const lines = fs.readFileSync('/proc/mounts', 'utf8').split('\n');
        for (const l of lines) {
            const f = l.split(' ');
            if (f.length > 3 && f[0].indexOf('/dev/sd') === 0 && f[1] !== '/') {
                return { mp: f[1].replace(/\\([0-7]{3})/g, (m, o) => String.fromCharCode(parseInt(o, 8))), ro: (',' + f[3] + ',').indexOf(',ro,') >= 0 };
            }
        }
    } catch (e) {}
    return null;
}

// ------------------------------------------------------------------ sampler
const SIGN_CELL = 23, SIGN_STEP = 3, SIGN_FRAC = 0.18, SIGN_MIN_DIFF = 2;
const BLOB_CELL = 16, BLOB_STEP = 3, BLOB_FRAC = 0.18, BLOB_MIN = 3, BLOB_MAX = 60, BLOB_MARGIN = 12, BLOB_MAX_PER_FRAME = 4;
const CARD_CELL = 32, CARD_STEP = 4, CARD_FRAC = 0.35, CARD_MIN_CELLS = 6, CARD_MARGIN = 24;
const QUEUE_MAX_BYTES = 16 * 1024 * 1024, FLUSH_MS = 20000, FLUSH_FILES = 30;

class OverlaySampler {
    // opts: { log, encodePNG, configPath, outDir (offline: write here instead of the USB stick) }
    constructor(opts) {
        this.log = opts.log || (() => {});
        this.encodePNG = opts.encodePNG;
        this.configPath = opts.configPath || CONFIG_PATH;
        this.outDir = opts.outDir || '';
        this.onChange = opts.onChange || (() => {});
        this.cfg = loadConfig(this.configPath);
        this.queue = []; this.queueBytes = 0;
        this.saved = 0; this.dropped = 0; this.flushing = false; this.lastFlush = Date.now();
        this.usbState = 'unknown'; this.full = false; this.seq = 0;
        this.sign = { prev: null, saved: null, lastAt: 0, present: false, prevKey: null, savedKey: null };
        this.card = { prev: null, savedBox: null, savedGrid: null, lastAt: 0, present: false, nearLogAt: 0 };
        this.frames = 0;
        if (this.enabled) this.log('overlay sampler: ON at start (' + this.cfg.provider + ')');
    }

    get enabled() { return this.cfg.sample.enabled === true && canSample(this.cfg.provider); }

    setEnabled(on) {
        this.cfg.sample.enabled = !!on;
        const ok = this.outDir ? true : saveConfig(this.cfg, this.configPath);
        this.full = false;
        this.log('overlay sampler: ' + (on ? 'ON' : 'OFF') + ' (' + this.cfg.provider + ')' + (ok ? '' : ' — overlay.json save FAILED'));
        if (!on) this.flush();
        return ok;
    }

    // which map app the samples are for (folder name); resets the change detectors
    setProvider(id) {
        if (PROVIDER_ORDER.indexOf(id) < 0 || !getProvider(id)) return false;
        if (this.cfg.provider !== id) { this.flush(); this.cfg.provider = id; this.resetDetectors(); }
        const ok = this.outDir ? true : saveConfig(this.cfg, this.configPath);
        this.log('overlay sampler: map app ' + id + (ok ? '' : ' — overlay.json save FAILED'));
        return ok;
    }

    resetDetectors() {
        this.sign = { prev: null, saved: null, lastAt: 0, present: false, prevKey: null, savedKey: null };
        this.card = { prev: null, savedBox: null, savedGrid: null, lastAt: 0, present: false, nearLogAt: 0 };
    }

    status() {
        const p = getProvider(this.cfg.provider);
        return {
            provider: this.cfg.provider, providerName: p ? p.name : '?', providerStatus: p ? p.status : 'unknown',
            providers: PROVIDER_ORDER.map((id) => ({ id: id, name: getProvider(id).name, status: getProvider(id).status })),
            items: this.cfg.items,
            sample: { enabled: this.enabled, saved: this.saved, pending: this.queue.length, dropped: this.dropped, usb: this.usbState, full: this.full, max: this.cfg.sample.maxFiles }
        };
    }

    // one live capture (BGRA from winston-grabber, or RGB(A) PNG offline)
    onFrame(img, info) {
        if (!this.enabled || this.full) return;
        const prov = getProvider(this.cfg.provider), now = info && info.now || Date.now();
        if (!prov || !prov.regions || img.width < prov.mapArea.x + prov.mapArea.w || img.height < prov.mapArea.y + prov.mapArea.h) return;
        this.frames++;
        const guidance = info && info.guidance === true ? 1 : info && info.guidance === false ? 0 : -1;
        this.checkSigns(img, prov, now, guidance);
        this.checkCard(img, prov, now, guidance);
        if (!this.outDir && this.queue.length && (this.queue.length >= FLUSH_FILES || now - this.lastFlush >= FLUSH_MS)) this.flush();
    }

    checkSigns(img, prov, now, guidance) {
        if (!prov.regions.signs) return this.checkSignBlobs(img, prov, now, guidance);
        const r = prov.regions.signs, s = this.sign;
        const g = cellGrid(img, r, SIGN_CELL, SIGN_STEP, SIGN_FRAC);
        const signCells = countCells(g, RED | YELLOW);
        const stable = gridDiff(g, s.prev) < SIGN_MIN_DIFF;   // same as the last frame: not mid-animation
        s.prev = g;
        s.present = signCells > 0;
        // a column with no red/yellow sign is only a sliver of map: never written. Forget the last
        // saved state so the next sign that appears is kept even if it looks like the previous one.
        if (!s.present) { s.saved = null; return; }
        if (!stable || now - s.lastAt < this.cfg.sample.minIntervalMs) return;
        const changed = gridDiff(g, s.saved) >= SIGN_MIN_DIFF;
        const periodic = now - s.lastAt >= this.cfg.sample.periodicMs;   // digits of the speed box vary
        if (!changed && !periodic) return;
        s.saved = g; s.lastAt = now;
        this.enqueue('sign', img, r, now, { guidance: guidance, signCells: signCells, why: changed ? 'change' : 'periodic' });
    }

    // map app without a known sign column: find sign-like shapes anywhere in signSearch and cut
    // only a small box around each one (max 4 per frame)
    checkSignBlobs(img, prov, now, guidance) {
        const area = prov.regions.signSearch, s = this.sign;
        if (!area) return;
        const g = cellGrid(img, area, BLOB_CELL, BLOB_STEP, BLOB_FRAC);
        const boxes = allBlobs(g, RED | YELLOW, BLOB_MIN, BLOB_MAX).filter((b) => {
            const w = b.cx1 - b.cx0 + 1, h = b.cy1 - b.cy0 + 1;
            return w <= 2.5 * h && h <= 2.5 * w;          // roughly round or square, not a long route line
        }).map((b) => {
            const r = clampRect({
                x: g.x0 + b.cx0 * g.cell - BLOB_MARGIN, y: g.y0 + b.cy0 * g.cell - BLOB_MARGIN,
                w: (b.cx1 - b.cx0 + 1) * g.cell + 2 * BLOB_MARGIN, h: (b.cy1 - b.cy0 + 1) * g.cell + 2 * BLOB_MARGIN
            }, prov.mapArea);
            r.n = b.n; return r;
        });
        // pieces of one sign (ring split by its digits) overlap: merge them into one box
        for (let i = 0; i < boxes.length; i++) for (let j = i + 1; j < boxes.length; j++) {
            const a = boxes[i], b = boxes[j];
            if (a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h) {
                const x = Math.min(a.x, b.x), y = Math.min(a.y, b.y);
                boxes[i] = { x: x, y: y, w: Math.max(a.x + a.w, b.x + b.w) - x, h: Math.max(a.y + a.h, b.y + b.h) - y, n: a.n + b.n };
                boxes.splice(j, 1); j = i;
            }
        }
        boxes.sort((a, b) => b.n - a.n).splice(BLOB_MAX_PER_FRAME);
        // layout key: where the signs are, quantised to 32 px (small moves of the same sign don't count)
        const key = boxes.map((b) => [b.x >> 5, b.y >> 5, b.w >> 5, b.h >> 5].join(':')).sort().join('|');
        const stable = key === s.prevKey;
        s.prevKey = key;
        s.present = boxes.length > 0;
        if (!s.present) { s.savedKey = null; return; }
        if (!stable || now - s.lastAt < this.cfg.sample.minIntervalMs) return;
        const changed = key !== s.savedKey, periodic = now - s.lastAt >= this.cfg.sample.periodicMs;
        if (!changed && !periodic) return;
        s.savedKey = key; s.lastAt = now;
        const cells = boxes.reduce((t, b) => t + b.n, 0);
        boxes.forEach((b) => this.enqueue('sign', img, b, now, { guidance: guidance, signCells: cells, why: changed ? 'change' : 'periodic' }));
    }

    checkCard(img, prov, now, guidance) {
        const area = prov.regions.cardSearch, c = this.card;
        const g = cellGrid(img, area, CARD_CELL, CARD_STEP, CARD_FRAC);
        const blob = largestBlob(g, GREEN | BLUE);
        const n = blob ? blob.n : 0;
        if (n >= 3 && n < CARD_MIN_CELLS && now - c.nearLogAt > 60000) {
            c.nearLogAt = now;
            this.log('overlay sampler: card near-miss (' + n + ' cells), threshold ' + CARD_MIN_CELLS);
        }
        c.present = n >= CARD_MIN_CELLS;
        if (!c.present) { c.prev = null; return; }
        const box = clampRect({
            x: g.x0 + blob.cx0 * g.cell - CARD_MARGIN, y: g.y0 + blob.cy0 * g.cell - CARD_MARGIN,
            w: (blob.cx1 - blob.cx0 + 1) * g.cell + 2 * CARD_MARGIN, h: (blob.cy1 - blob.cy0 + 1) * g.cell + 2 * CARD_MARGIN
        }, prov.mapArea);
        const stable = gridDiff(g, c.prev) < 2;
        c.prev = g;
        if (!stable || now - c.lastAt < this.cfg.sample.minIntervalMs) return;
        const moved = !c.savedBox || Math.abs(box.x - c.savedBox.x) + Math.abs(box.y - c.savedBox.y) + Math.abs(box.w - c.savedBox.w) + Math.abs(box.h - c.savedBox.h) > 48;
        if (!moved && gridDiff(g, c.savedGrid) < 3) return;
        c.savedBox = box; c.savedGrid = g; c.lastAt = now;
        this.enqueue('card', img, box, now, { guidance: guidance, cardCells: n });
    }

    enqueue(kind, img, rect, now, meta) {
        if (this.saved + this.queue.length >= this.cfg.sample.maxFiles) {
            if (!this.full) { this.full = true; this.log('overlay sampler: ' + this.cfg.sample.maxFiles + ' files reached, stopped'); }
            return;
        }
        const png = this.encodePNG(cropRGBA(img, rect), rect.w, rect.h);
        if (this.queueBytes + png.length > QUEUE_MAX_BYTES) { this.dropped++; return; }
        const name = this.cfg.provider + '_' + kind + '_' + stamp(now) + '_' + String(++this.seq).padStart(4, '0') + '.png';
        const row = [name, kind, new Date(now).toISOString(), rect.x, rect.y, rect.w, rect.h, meta.guidance,
            meta.signCells !== undefined ? meta.signCells : '', meta.cardCells !== undefined ? meta.cardCells : '', meta.why || ''].join(',');
        this.queue.push({ name: name, png: png, row: row, provider: this.cfg.provider });
        this.queueBytes += png.length;
        if (this.outDir) this.flush();
    }

    // write the queue: offline to outDir, in the car to <usb>/ker-aa-overlay/ with one rw remount
    flush(cb) {
        cb = cb || (() => {});
        if (this.flushing || !this.queue.length) return cb();
        const batch = this.queue; this.queue = []; this.queueBytes = 0; this.lastFlush = Date.now();
        const writeTo = (base) => {
            const rows = {};
            for (const f of batch) {
                const dir = path.join(base, f.provider);
                if (!rows[dir]) {
                    rows[dir] = '';
                    try { fs.mkdirSync(dir, { recursive: true }); } catch (e) {}
                    const idx = path.join(dir, 'index.csv');
                    if (!fs.existsSync(idx)) fs.writeFileSync(idx, 'file,kind,time,x,y,w,h,guidance,signCells,cardCells,why\n');
                }
                const fd = fs.openSync(path.join(dir, f.name), 'w'); fs.writeSync(fd, f.png, 0, f.png.length, 0); fs.fsyncSync(fd); fs.closeSync(fd);
                rows[dir] += f.row + '\n';
            }
            Object.keys(rows).forEach((dir) => fs.appendFileSync(path.join(dir, 'index.csv'), rows[dir]));
            this.saved += batch.length;
        };
        if (this.outDir) { try { writeTo(this.outDir); } catch (e) { this.log('overlay sampler: write failed ' + e.message); } return cb(); }
        const st = usbStick();
        if (!st) { this.usbState = 'none'; this.dropped += batch.length; this.log('overlay sampler: no USB stick, ' + batch.length + ' samples dropped'); return cb(); }
        this.flushing = true;
        const done = (remounted) => {
            const fin = () => { this.flushing = false; try { this.onChange(); } catch (e) {} cb(); };
            if (!remounted) return fin();
            execFile('sync', [], () => execFile('mount', ['-o', 'remount,ro', st.mp], { timeout: 10000 }, (e) => {
                if (e) this.log('overlay sampler: back to ro failed: ' + (e.message || e));
                fin();
            }));
        };
        const write = (remounted) => {
            try { writeTo(path.join(st.mp, USB_DIR)); this.usbState = 'ok'; this.log('overlay sampler: wrote ' + batch.length + ' (total ' + this.saved + ')'); }
            catch (e) { this.usbState = 'error'; this.dropped += batch.length; this.log('overlay sampler: USB write failed: ' + (e.message || e)); }
            done(remounted);
        };
        if (!st.ro) return write(false);
        execFile('mount', ['-o', 'remount,rw', st.mp], { timeout: 10000 }, (e) => {
            if (e) { this.usbState = 'readonly'; this.dropped += batch.length; this.log('overlay sampler: remount rw failed: ' + (e.message || e)); this.flushing = false; return cb(); }
            write(true);
        });
    }
}

module.exports = { OverlaySampler, loadConfig, saveConfig, defaultConfig, classify, cellGrid, largestBlob, allBlobs, CONFIG_PATH, ITEM_KEYS, OUTPUTS };
