#!/usr/bin/env node
// SPDX-License-Identifier: MPL-2.0
// Copyright (C) 2026 — produtor "CarPlay no cluster" (idrive7 / BMW G20, high_4_1)
'use strict';

const fs = require('fs');
const zlib = require('zlib');
const { execFile } = require('child_process');
const path = require('path');

const SIZES = { panel: [1920, 720], map: [1088, 480], hud: [800, 480] };
const SOMEIP_NODE = '/usr/lib/someip.node';

const SNAP_CACHE_PNG = '/tmp/ker_aa_map_snap.png';
const SNAP_CACHE_META = '/tmp/ker_aa_map_snap.json';
const SNAP_CACHE_INTERVAL_MS = 5000;
const PREVIEW_TIMEOUT_MS = 60000;

/* ---------------------------------------------------------------- PNG decode (só p/ --infile .png) */
function decodePNG(buf) {
    const SIG = [137, 80, 78, 71, 13, 10, 26, 10];
    for (let i = 0; i < 8; i++) if (buf[i] !== SIG[i]) throw new Error('não é um PNG');
    let off = 8, width = 0, height = 0, bitDepth = 0, colorType = 0, interlace = 0;
    const idat = [];
    while (off + 8 <= buf.length) {
        const len = buf.readUInt32BE(off);
        const type = buf.toString('ascii', off + 4, off + 8);
        const data = buf.slice(off + 8, off + 8 + len);
        off += 12 + len;
        if (type === 'IHDR') { width = data.readUInt32BE(0); height = data.readUInt32BE(4); bitDepth = data[8]; colorType = data[9]; interlace = data[12]; }
        else if (type === 'IDAT') idat.push(data);
        else if (type === 'IEND') break;
    }
    if (bitDepth !== 8 || (colorType !== 2 && colorType !== 6) || interlace !== 0) throw new Error('PNG não suportado (só 8-bit RGB/RGBA não-interlaçado)');
    const ch = colorType === 6 ? 4 : 3;
    const raw = zlib.inflateSync(Buffer.concat(idat));
    const stride = width * ch;
    const out = Buffer.alloc(height * stride);
    let prev = Buffer.alloc(stride), p = 0;
    for (let y = 0; y < height; y++) {
        const ft = raw[p++], cur = Buffer.alloc(stride);
        for (let i = 0; i < stride; i++) {
            const x = raw[p + i], a = i >= ch ? cur[i - ch] : 0, b = prev[i], c = i >= ch ? prev[i - ch] : 0;
            let v;
            if (ft === 0) v = x; else if (ft === 1) v = x + a; else if (ft === 2) v = x + b;
            else if (ft === 3) v = x + ((a + b) >> 1);
            else if (ft === 4) { const pp = a + b - c, pa = Math.abs(pp - a), pb = Math.abs(pp - b), pc = Math.abs(pp - c); v = x + (pa <= pb && pa <= pc ? a : pb <= pc ? b : c); }
            else throw new Error('filtro PNG inválido');
            cur[i] = v & 0xff;
        }
        cur.copy(out, y * stride); prev = cur; p += stride;
    }
    return { width: width, height: height, channels: ch, data: out, bgr: false };
}

/* ---------------------------------------------------------------- RGBA cru (winston-grabber) */
function readRaw(buf, w, h, order) {
    if (buf.length < w * h * 4) throw new Error('raw curto: ' + buf.length + ' < ' + (w * h * 4) + ' (tamanho de captura errado?)');
    return { width: w, height: h, channels: 4, data: buf, bgr: order === 'bgra' };
}

/* ---------------------------------------------------------------- PNG encode (p/ preview/--save) */
const CRC_TABLE = (() => { const t = new Int32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = (c & 1) ? (0xEDB88320 ^ (c >>> 1)) : (c >>> 1); t[n] = c; } return t; })();
function crc32(b) { let c = ~0; for (let i = 0; i < b.length; i++) c = CRC_TABLE[(c ^ b[i]) & 0xff] ^ (c >>> 8); return (~c) >>> 0; }
function encodePNG(rgba, w, h) {
    const stride = w * 4, raw = Buffer.alloc(h * (stride + 1));
    for (let y = 0; y < h; y++) { raw[y * (stride + 1)] = 0; rgba.copy(raw, y * (stride + 1) + 1, y * stride, y * stride + stride); }
    const idat = zlib.deflateSync(raw);
    const chunk = (t, d) => { const c = Buffer.alloc(12 + d.length); c.writeUInt32BE(d.length, 0); c.write(t, 4, 'ascii'); d.copy(c, 8); c.writeUInt32BE(crc32(c.slice(4, 8 + d.length)), 8 + d.length); return c; };
    const ihdr = Buffer.alloc(13); ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4); ihdr[8] = 8; ihdr[9] = 6;
    return Buffer.concat([Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]), chunk('IHDR', ihdr), chunk('IDAT', idat), chunk('IEND', Buffer.alloc(0))]);
}

/* ---------------------------------------------------------------- crop + escala */
function clampCrop(c, w, h) {
    const x = Math.max(0, Math.min(w - 1, c.x | 0)), y = Math.max(0, Math.min(h - 1, c.y | 0));
    return { x: x, y: y, w: Math.max(1, Math.min(w - x, c.w | 0)), h: Math.max(1, Math.min(h - y, c.h | 0)) };
}
function sourceRect(crop, outW, outH, fit) {
    if (fit === 'fill') return { x: crop.x, y: crop.y, w: crop.w, h: crop.h };
    const outA = outW / outH, cropA = crop.w / crop.h;
    if (cropA > outA) { const nw = crop.h * outA; return { x: crop.x + (crop.w - nw) / 2, y: crop.y, w: nw, h: crop.h }; }
    const nh = crop.w / outA; return { x: crop.x, y: crop.y + (crop.h - nh) / 2, w: crop.w, h: nh };
}
function readRGB(img, x, y, px) {
    const i = (y * img.width + x) * img.channels;
    if (img.bgr) { px[0] = img.data[i + 2]; px[1] = img.data[i + 1]; px[2] = img.data[i]; }
    else { px[0] = img.data[i]; px[1] = img.data[i + 1]; px[2] = img.data[i + 2]; }
}
function processImage(img, opts) {
    const outW = opts.outW, outH = opts.outH, fit = opts.fit || 'cover', nearest = opts.scale !== 'bilinear';
    const crop = clampCrop(opts.crop, img.width, img.height);
    const out = Buffer.alloc(outW * outH * 4);
    for (let i = 3; i < out.length; i += 4) out[i] = 255;
    let dest, src;
    if (fit === 'contain') {
        const cropA = crop.w / crop.h, outA = outW / outH;
        if (cropA > outA) { const dh = Math.round(outW / cropA); dest = { x: 0, y: Math.round((outH - dh) / 2), w: outW, h: dh }; }
        else { const dw = Math.round(outH * cropA); dest = { x: Math.round((outW - dw) / 2), y: 0, w: dw, h: outH }; }
        src = crop;
    } else { dest = { x: 0, y: 0, w: outW, h: outH }; src = sourceRect(crop, outW, outH, fit); }
    const W = img.width, H = img.height, p00 = [0, 0, 0], p10 = [0, 0, 0], p01 = [0, 0, 0], p11 = [0, 0, 0];
    for (let oy = 0; oy < dest.h; oy++) {
        const fy = src.y + (oy + 0.5) / dest.h * src.h - 0.5;
        let di = ((dest.y + oy) * outW + dest.x) * 4;
        for (let ox = 0; ox < dest.w; ox++, di += 4) {
            const fx = src.x + (ox + 0.5) / dest.w * src.w - 0.5;
            if (nearest) {
                let sx = Math.round(fx), sy = Math.round(fy);
                sx = sx < 0 ? 0 : sx > W - 1 ? W - 1 : sx; sy = sy < 0 ? 0 : sy > H - 1 ? H - 1 : sy;
                readRGB(img, sx, sy, p00); out[di] = p00[0]; out[di + 1] = p00[1]; out[di + 2] = p00[2];
            } else {
                let cx = fx < 0 ? 0 : fx > W - 1 ? W - 1 : fx, cy = fy < 0 ? 0 : fy > H - 1 ? H - 1 : fy;
                const x0 = cx | 0, y0 = cy | 0, x1 = x0 + 1 < W ? x0 + 1 : x0, y1 = y0 + 1 < H ? y0 + 1 : y0, ax = cx - x0, ay = cy - y0;
                readRGB(img, x0, y0, p00); readRGB(img, x1, y0, p10); readRGB(img, x0, y1, p01); readRGB(img, x1, y1, p11);
                for (let k = 0; k < 3; k++) { const top = p00[k] + (p10[k] - p00[k]) * ax, bot = p01[k] + (p11[k] - p01[k]) * ax; out[di + k] = (top + (bot - top) * ay) | 0; }
            }
            out[di + 3] = 255;
        }
    }
    return { width: outW, height: outH, rgba: out };
}
function toRGBA(img) {
    const out = Buffer.alloc(img.width * img.height * 4), px = [0, 0, 0];
    for (let y = 0; y < img.height; y++) for (let x = 0; x < img.width; x++) {
        readRGB(img, x, y, px); const di = (y * img.width + x) * 4;
        out[di] = px[0]; out[di + 1] = px[1]; out[di + 2] = px[2]; out[di + 3] = 255;
    }
    return out;
}

/* ---------------------------------------------------------------- /tmp 스냅샷 캐시 (Atomic Write) */
const snapCache = { lastWriteMs: 0, writing: false, lastSig: null };
function quickImgSig(img) {
    const d = img.data, step = Math.max(4, 4 * 1021);
    let a = 0, b = 0;
    for (let i = 0; i < d.length; i += step) {
        a = (a + d[i] + d[i + 1] + d[i + 2]) | 0;
        b = (b * 33 + d[i + 2]) | 0;
    }
    return img.width + 'x' + img.height + ':' + a + ':' + b;
}
function cacheSnapshotAtomic(img, log) {
    if (!img || !img.data || !img.width || !img.height) return;
    const now = Date.now();
    if (snapCache.writing || (now - snapCache.lastWriteMs) < SNAP_CACHE_INTERVAL_MS) return;
    const sig = quickImgSig(img);
    if (sig === snapCache.lastSig && fs.existsSync(SNAP_CACHE_PNG)) {
        snapCache.lastWriteMs = now;
        return;
    }
    snapCache.writing = true;
    snapCache.lastWriteMs = now;
    try {
        const png = encodePNG(toRGBA(img), img.width, img.height);
        const tmpPng = SNAP_CACHE_PNG + '.tmp.' + process.pid;
        const tmpMeta = SNAP_CACHE_META + '.tmp.' + process.pid;
        const meta = JSON.stringify({
            width: img.width,
            height: img.height,
            cachedAt: new Date(now).toISOString(),
            pngPath: SNAP_CACHE_PNG
        });
        fs.writeFileSync(tmpPng, png);
        fs.renameSync(tmpPng, SNAP_CACHE_PNG);
        fs.writeFileSync(tmpMeta, meta, 'utf8');
        fs.renameSync(tmpMeta, SNAP_CACHE_META);
        snapCache.lastSig = sig;
    } catch (e) {
        try { fs.unlinkSync(SNAP_CACHE_PNG + '.tmp.' + process.pid); } catch (_) {}
        try { fs.unlinkSync(SNAP_CACHE_META + '.tmp.' + process.pid); } catch (_) {}
        if (log) log('snap-cache write failed: ' + (e && e.message || e));
    } finally {
        snapCache.writing = false;
    }
}
function loadCachedSnapshot() {
    try {
        if (!fs.existsSync(SNAP_CACHE_PNG)) return null;
        const buf = fs.readFileSync(SNAP_CACHE_PNG);
        const img = decodePNG(buf);
        let meta = null;
        try {
            if (fs.existsSync(SNAP_CACHE_META)) {
                meta = JSON.parse(fs.readFileSync(SNAP_CACHE_META, 'utf8'));
            }
        } catch (_) {}
        return {
            img: img,
            pngPath: SNAP_CACHE_PNG,
            width: img.width,
            height: img.height,
            cachedAt: (meta && meta.cachedAt) || null
        };
    } catch (_) {
        return null;
    }
}

/* ---------------------------------------------------------------- detector de formato */
function satPct(img, x0, y0, x1, y1, satTh, step) {
    const X0 = (x0 * img.width) | 0, Y0 = (y0 * img.height) | 0, X1 = (x1 * img.width) | 0, Y1 = (y1 * img.height) | 0;
    const sx = Math.max(1, ((X1 - X0) / step) | 0), sy = Math.max(1, ((Y1 - Y0) / step) | 0);
    const px = [0, 0, 0]; let sat = 0, n = 0;
    for (let y = Y0; y < Y1; y += sy) for (let x = X0; x < X1; x += sx) {
        readRGB(img, x, y, px);
        const mx = px[0] > px[1] ? (px[0] > px[2] ? px[0] : px[2]) : (px[1] > px[2] ? px[1] : px[2]);
        const mn = px[0] < px[1] ? (px[0] < px[2] ? px[0] : px[2]) : (px[1] < px[2] ? px[1] : px[2]);
        if (mx - mn > satTh) sat++;
        n++;
    }
    return n ? 100 * sat / n : 0;
}
function rightCells(img, f) {
    let nc = 0;
    for (let cx = 0; cx < f.cols; cx++) for (let cy = 0; cy < f.rows; cy++) {
        const ax = f.rX0 + (f.rX1 - f.rX0) * cx / f.cols, bx = f.rX0 + (f.rX1 - f.rX0) * (cx + 1) / f.cols;
        const ay = f.rY0 + (f.rY1 - f.rY0) * cy / f.rows, by = f.rY0 + (f.rY1 - f.rY0) * (cy + 1) / f.rows;
        if (satPct(img, ax, ay, bx, by, f.satTh, f.step) > f.cellTh) nc++;
    }
    return nc;
}
function regionWarmMad(img, x0, y0, x1, y1, step) {
    const X0 = (x0 * img.width) | 0, Y0 = (y0 * img.height) | 0, X1 = (x1 * img.width) | 0, Y1 = (y1 * img.height) | 0;
    const sx = Math.max(1, ((X1 - X0) / Math.max(1, step)) | 0), sy = Math.max(1, ((Y1 - Y0) / Math.max(1, step)) | 0);
    const px = [0, 0, 0]; let n = 0, warm = 0, sumY = 0;
    const ys = [];
    for (let y = Y0; y < Y1; y += sy) for (let x = X0; x < X1; x += sx) {
        readRGB(img, x, y, px);
        const r = px[0], g = px[1], b = px[2];
        const Y = 0.299 * r + 0.587 * g + 0.114 * b;
        sumY += Y; ys.push(Y); n++;
        if (r > g + 12 && r > b + 12 && r > 70) warm++;
    }
    if (!n) return { warm: 0, mad: 0 };
    const mean = sumY / n;
    let mad = 0;
    for (let i = 0; i < ys.length; i++) mad += Math.abs(ys[i] - mean);
    return { warm: warm / n, mad: mad / n };
}
function navBlueFrac(img, f) {
    const X0 = (f.mapX0 * img.width) | 0, Y0 = (f.mapY0 * img.height) | 0;
    const X1 = (f.mapX1 * img.width) | 0, Y1 = (f.mapY1 * img.height) | 0;
    const step = Math.max(40, (f.step || 70) - 10);
    const sx = Math.max(1, ((X1 - X0) / step) | 0), sy = Math.max(1, ((Y1 - Y0) / step) | 0);
    const px = [0, 0, 0]; let n = 0, blue = 0;
    for (let y = Y0; y < Y1; y += sy) for (let x = X0; x < X1; x += sx) {
        readRGB(img, x, y, px);
        const r = px[0], g = px[1], b = px[2];
        n++;
        if (b > r + 18 && b > g - 5 && b > 90 && b - Math.min(r, g) > 25) blue++;
        else if (b > 140 && g > 100 && r < 100 && b >= g) blue++;
    }
    return n ? blue / n : 0;
}
function isWeatherWidget(img, f) {
    const mid = regionWarmMad(img, f.mapX0, f.mapY0, f.mapX1, f.mapY1, f.step || 70);
    const right = regionWarmMad(img, f.rX0, f.rY0, f.rX1, f.rY1, f.step || 70);
    if (mid.warm >= 0.32 && mid.mad < 45 && right.warm >= 0.22 && right.mad < 48) return true;
    if (mid.warm >= 0.40 && right.warm >= 0.30) return true;
    if (mid.warm >= 0.45 && mid.mad < 38) return true;
    return false;
}
function detectDashboard(img, f) {
    const satMap = satPct(img, f.mapX0, f.mapY0, f.mapX1, f.mapY1, f.satTh, f.step);
    const cells = rightCells(img, f);
    const navBlue = navBlueFrac(img, f);
    const widget = isWeatherWidget(img, f) && navBlue < 0.006;
    const classic = satMap >= f.tMap && cells <= f.tCells && !widget;
    const blueMap = navBlue >= 0.008 && cells <= Math.max(f.tCells, 9) && !widget;
    const dashboard = !widget && (classic || blueMap);
    return {
        dashboard: dashboard, satMap: satMap, cells: cells, ncells: f.cols * f.rows,
        navBlue: navBlue, widget: widget, classic: classic, blueMap: blueMap
    };
}

/* ---------------------------------------------------------------- AA test: snapshots to a USB stick */
const snap = { last: 0, sig: null, n: 0, warned: '' };
function snapSig(img) {
    const d = img.data, step = 4 * 997; let a = 0, b = 0;
    for (let i = 0; i < d.length; i += step) { a = (a + d[i] + d[i + 1] + d[i + 2]) | 0; b = (b * 31 + d[i + 1]) | 0; }
    return a + ':' + b;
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
function snapUsb(a, img, tag) {
    if (!a.snapUsb) return;
    const now = Date.now();
    if (now - snap.last < a.snapUsb * 1000) return;
    snap.last = now;
    const sig = snapSig(img);
    if (sig === snap.sig) return;
    const st = usbStick();
    if (!st) { if (snap.warned !== 'nostick') { log('snap: no USB stick'); snap.warned = 'nostick'; } return; }
    const cp = require('child_process'), dir = path.join(st.mp, 'aa-snaps');
    let remounted = false;
    try {
        if (st.ro) { cp.execFileSync('mount', ['-o', 'remount,rw', st.mp], { stdio: 'pipe', timeout: 10000 }); remounted = true; }
        try { fs.mkdirSync(dir); } catch (e) { if (e.code !== 'EEXIST') throw e; }
        const have = fs.readdirSync(dir).filter((n) => /^snap_.*\.png$/.test(n)).length;
        if (have >= a.snapMax) { if (snap.warned !== 'full') { log('snap: ' + have + ' files on the stick, limit reached'); snap.warned = 'full'; } }
        else {
            const ts = new Date(now).toISOString().replace(/[-:]/g, '').replace(/\..*/, '');
            const file = path.join(dir, 'snap_' + ts + '_' + (tag || 'x') + '_' + img.width + 'x' + img.height + '.png');
            const png = encodePNG(toRGBA(img), img.width, img.height);
            const fd = fs.openSync(file, 'w'); fs.writeSync(fd, png, 0, png.length, 0); fs.fsyncSync(fd); fs.closeSync(fd);
            snap.sig = sig; snap.n++; snap.warned = '';
            log('snap: saved ' + file + ' (' + Math.round(png.length / 1024) + ' KB)');
        }
    } catch (e) { log('snap: failed: ' + (e.message || e)); }
    if (remounted) { try { cp.execFileSync('sync'); cp.execFileSync('mount', ['-o', 'remount,ro', st.mp], { stdio: 'pipe', timeout: 10000 }); } catch (e) { log('snap: back to ro failed: ' + (e.message || e)); } }
}

/* ---------------------------------------------------------------- area downscale */
function areaPrep(img, crop, ow, oh) {
    const c = clampCrop(crop, img.width, img.height), ch = img.channels, sw = img.width, d = img.data;
    const out = Buffer.alloc(ow * oh * 4), fx = c.w / ow, fy = c.h / oh;
    for (let oy = 0; oy < oh; oy++) {
        const y0 = c.y + Math.floor(oy * fy), y1 = Math.max(y0 + 1, c.y + Math.floor((oy + 1) * fy));
        for (let ox = 0; ox < ow; ox++) {
            const x0 = c.x + Math.floor(ox * fx), x1 = Math.max(x0 + 1, c.x + Math.floor((ox + 1) * fx));
            let r = 0, g = 0, b = 0, n = 0;
            for (let y = y0; y < y1; y++) { let i = (y * sw + x0) * ch; for (let x = x0; x < x1; x++, i += ch) { r += d[i]; g += d[i + 1]; b += d[i + 2]; n++; } }
            const o = (oy * ow + ox) * 4; out[o] = r / n; out[o + 1] = g / n; out[o + 2] = b / n; out[o + 3] = 255;
        }
    }
    return { img: { width: ow, height: oh, channels: 4, data: out, bgr: img.bgr }, crop: { x: 0, y: 0, w: ow, h: oh } };
}

/* ---------------------------------------------------------------- vídeo YUV 4:2:0 */
function clamp8(v) { return v < 0 ? 0 : v > 255 ? 255 : v | 0; }
function sampleRGB(img, fx, fy, nearest, px) {
    const W = img.width, H = img.height;
    if (nearest) {
        let sx = Math.round(fx), sy = Math.round(fy);
        sx = sx < 0 ? 0 : sx > W - 1 ? W - 1 : sx; sy = sy < 0 ? 0 : sy > H - 1 ? H - 1 : sy;
        readRGB(img, sx, sy, px);
    } else {
        const cx = fx < 0 ? 0 : fx > W - 1 ? W - 1 : fx, cy = fy < 0 ? 0 : fy > H - 1 ? H - 1 : fy;
        const x0 = cx | 0, y0 = cy | 0, x1 = x0 + 1 < W ? x0 + 1 : x0, y1 = y0 + 1 < H ? y0 + 1 : y0, ax = cx - x0, ay = cy - y0;
        const a = [0, 0, 0], b = [0, 0, 0], c = [0, 0, 0], d = [0, 0, 0];
        readRGB(img, x0, y0, a); readRGB(img, x1, y0, b); readRGB(img, x0, y1, c); readRGB(img, x1, y1, d);
        for (let k = 0; k < 3; k++) { const top = a[k] + (b[k] - a[k]) * ax, bot = c[k] + (d[k] - c[k]) * ax; px[k] = (top + (bot - top) * ay) | 0; }
    }
}
function processToYUV(img, opts) {
    const vw = opts.outW, vh = opts.outH, nearest = opts.scale !== 'bilinear';
    const crop = clampCrop(opts.crop, img.width, img.height);
    const src = sourceRect(crop, vw, vh, opts.fit === 'fill' ? 'fill' : 'cover');
    const need = vw * vh + vw * (vh >> 1);
    const atlas = (opts.atlas && opts.atlas.length === need) ? opts.atlas : Buffer.alloc(need);
    const px = [0, 0, 0], p1 = [0, 0, 0], p2 = [0, 0, 0], p3 = [0, 0, 0];
    const oneToOne = (src.w | 0) === vw && (src.h | 0) === vh &&
        Math.abs(src.x - (src.x | 0)) < 1e-6 && Math.abs(src.y - (src.y | 0)) < 1e-6;
    const sx0 = src.x | 0, sy0 = src.y | 0;
    if (oneToOne) {
        for (let oy = 0; oy < vh; oy++) {
            let yi = oy * vw;
            for (let ox = 0; ox < vw; ox++, yi++) {
                readRGB(img, sx0 + ox, sy0 + oy, px);
                atlas[yi] = clamp8(0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2]);
            }
        }
    } else {
        for (let oy = 0; oy < vh; oy++) {
            const fy = src.y + (oy + 0.5) / vh * src.h - 0.5;
            let yi = oy * vw;
            for (let ox = 0; ox < vw; ox++, yi++) {
                sampleRGB(img, src.x + (ox + 0.5) / vw * src.w - 0.5, fy, nearest, px);
                atlas[yi] = clamp8(0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2]);
            }
        }
    }
    const base = vw * vh, half = vw >> 1, W = img.width, H = img.height;
    for (let cy = 0; cy < (vh >> 1); cy++) {
        const row = base + cy * vw;
        for (let cx = 0; cx < half; cx++) {
            let r = 0, g = 0, b = 0;
            if (oneToOne) {
                const x = sx0 + (cx << 1), y = sy0 + (cy << 1);
                const x1 = x + 1 < W ? x + 1 : x, y1 = y + 1 < H ? y + 1 : y;
                readRGB(img, x, y, px); readRGB(img, x1, y, p1); readRGB(img, x, y1, p2); readRGB(img, x1, y1, p3);
                r = (px[0] + p1[0] + p2[0] + p3[0]) * 0.25;
                g = (px[1] + p1[1] + p2[1] + p3[1]) * 0.25;
                b = (px[2] + p1[2] + p2[2] + p3[2]) * 0.25;
            } else {
                sampleRGB(img, src.x + (2 * cx + 0.5) / vw * src.w - 0.5, src.y + (2 * cy + 0.5) / vh * src.h - 0.5, nearest, px);
                sampleRGB(img, src.x + (2 * cx + 1.5) / vw * src.w - 0.5, src.y + (2 * cy + 0.5) / vh * src.h - 0.5, nearest, p1);
                sampleRGB(img, src.x + (2 * cx + 0.5) / vw * src.w - 0.5, src.y + (2 * cy + 1.5) / vh * src.h - 0.5, nearest, p2);
                sampleRGB(img, src.x + (2 * cx + 1.5) / vw * src.w - 0.5, src.y + (2 * cy + 1.5) / vh * src.h - 0.5, nearest, p3);
                r = (px[0] + p1[0] + p2[0] + p3[0]) * 0.25;
                g = (px[1] + p1[1] + p2[1] + p3[1]) * 0.25;
                b = (px[2] + p1[2] + p2[2] + p3[2]) * 0.25;
            }
            atlas[row + cx] = clamp8(-0.168736 * r - 0.331264 * g + 0.5 * b + 128);
            atlas[row + half + cx] = clamp8(0.5 * r - 0.418688 * g - 0.081312 * b + 128);
        }
    }
    return atlas;
}
function yuvAtlasToRGBA(atlas, vw, vh) {
    const out = Buffer.alloc(vw * vh * 4), base = vw * vh, half = vw >> 1;
    for (let y = 0; y < vh; y++) for (let x = 0; x < vw; x++) {
        const Y = atlas[y * vw + x], row = base + (y >> 1) * vw, cx = x >> 1;
        const U = atlas[row + cx] - 128, V = atlas[row + half + cx] - 128, di = (y * vw + x) * 4;
        out[di] = clamp8(Y + 1.402 * V); out[di + 1] = clamp8(Y - 0.344136 * U - 0.714136 * V); out[di + 2] = clamp8(Y + 1.772 * U); out[di + 3] = 255;
    }
    return out;
}

/* ---------------------------------------------------------------- gate CarPlay */
function openGateWithoutScreenOwner(state, log, onChange, why) {
    state.ok = false;
    if (!state.front) {
        state.front = true;
        log('gate unavailable (' + why + ') — allowing capture; Dashboard format gate still applies');
        try { onChange(true, 'gate-fallback'); } catch (e) {}
    } else {
        log('gate unavailable (' + why + ') — continuing with front=true');
    }
}
function startGate(initialFront, log, onChange) {
    const state = { front: initialFront, guidance: null, ok: false };
    let someip;
    try { someip = require(SOMEIP_NODE); } catch (e) {
        openGateWithoutScreenOwner(state, log, onChange, 'no someip.node: ' + e.message);
        return state;
    }
    const CPM = {
        name: 'CarPlayManager', serviceId: 64353, version: { major: 0, minor: 5 },
        instances: { CarPlayManagerInst1: 128 }, methods: {},
        fields: { projectedGuidanceActive: { schema: { t: 'Bool' }, getter: { id: 2 }, event: { id: 32770, groups: [2] } } },
        events: { onScreenChange: { id: 32773, groups: [5], schema: { t: 'Enum', e: { PROJECTED: 0, NATIVE: 1 } } } },
        eventGroups: { fields: { '32770': [2] }, events: { '32773': [5] } }
    };
    const setGuidance = (v) => {
        const g = (v === true || v === 1 || v === 'true');
        if (g !== state.guidance) { state.guidance = g; onChange(state.front, 'guidance=' + g); }
    };
    someip.buildProxy(CPM, 'CarPlayManagerInst1').then((p) => p.init().then(() => {
        state.ok = true; log('gate ON: CarPlayManager (onScreenChange + projectedGuidanceActive)');
        p.subscribe({ name: 'onScreenChange', onReceive: (v) => {
            const o = (v && typeof v === 'object') ? v.screenOwner : v;
            const front = (o === 'PROJECTED' || o === 0);
            if (front !== state.front) { state.front = front; onChange(front, o); }
        }});
        p.subscribe({ name: 'projectedGuidanceActive', onReceive: (v) => setGuidance((v && typeof v === 'object') ? v.projectedGuidanceActive : v) });
        if (p.getValue) { p.getValue('projectedGuidanceActive').then((v) => setGuidance(v)).catch(() => {}); }
    })).catch((e) => openGateWithoutScreenOwner(state, log, onChange, e && e.message || e));
    return state;
}

/* ---------------------------------------------------------------- AA gate */
function startAaGate(initialFront, log, onChange) {
    const state = { front: initialFront, guidance: null, ok: false };
    let someip;
    try { someip = require(SOMEIP_NODE); } catch (e) {
        openGateWithoutScreenOwner(state, log, onChange, 'no someip.node: ' + e.message);
        return state;
    }
    const AAPM = {
        name: 'AndroidAutoProjectedManager', serviceId: 64371, version: { major: 1, minor: 0 },
        instances: { AndroidAutoProjectedManagerInst1: 128 }, methods: {},
        fields: {
            isVideoStreaming: { schema: { t: 'Bool' }, getter: { id: 1 }, event: { id: 32769, groups: [1] } },
            projectedGuidanceActive: { schema: { t: 'Bool' }, getter: { id: 2 }, event: { id: 32770, groups: [2] } }
        },
        events: { videoFocusRequest: { id: 32776, groups: [8], schema: { t: 'Enum', e: { VIDEO_FOCUS_PROJECTED: 0, VIDEO_FOCUS_NATIVE: 1, VIDEO_FOCUS_NATIVE_TRANSIENT: 2, VIDEO_FOCUS_PROJECTED_NO_INPUT_FOCUS: 3 } } } },
        eventGroups: { fields: { '32769': [1], '32770': [2] }, events: { '32776': [8] } }
    };
    const val = (v, k) => (v && typeof v === 'object' && k in v) ? v[k] : v;
    const setFront = (v, why) => {
        const f = (v === true || v === 1 || v === 'true');
        log('AA gate: isVideoStreaming=' + JSON.stringify(v) + ' (' + why + ')');
        if (f !== state.front) { state.front = f; onChange(f, 'aa ' + why); }
    };
    const setGuidance = (v) => {
        const g = (v === true || v === 1 || v === 'true');
        if (g !== state.guidance) { state.guidance = g; log('AA gate: projectedGuidanceActive=' + g); onChange(state.front, 'guidance=' + g); }
    };
    someip.buildProxy(AAPM, 'AndroidAutoProjectedManagerInst1').then((p) => p.init().then(() => {
        state.ok = true; log('gate ON: AndroidAutoProjectedManager (isVideoStreaming + projectedGuidanceActive)');
        p.subscribe({ name: 'isVideoStreaming', onReceive: (v) => setFront(val(v, 'isVideoStreaming'), 'event') });
        p.subscribe({ name: 'projectedGuidanceActive', onReceive: (v) => setGuidance(val(v, 'projectedGuidanceActive')) });
        p.subscribe({ name: 'videoFocusRequest', onReceive: (v) => log('AA gate: videoFocusRequest ' + JSON.stringify(v)) });
        if (p.getValue) {
            p.getValue('isVideoStreaming').then((v) => setFront(val(v, 'isVideoStreaming'), 'getter')).catch((e) => log('AA gate: getter failed ' + (e && e.message || e)));
            p.getValue('projectedGuidanceActive').then((v) => setGuidance(val(v, 'projectedGuidanceActive'))).catch(() => {});
        }
    })).catch((e) => openGateWithoutScreenOwner(state, log, onChange, e && e.message || e));
    return state;
}

/* ---------------------------------------------------------------- socket de controle (0.2.0 확장) */
function groupGid(name) {
    try { const l = fs.readFileSync('/etc/group', 'utf8').split('\n').find((x) => x.indexOf(name + ':') === 0); if (l) return parseInt(l.split(':')[2], 10) || -1; } catch (e) {}
    return -1;
}
function startControl(sockPath, status, onCmd, log) {
    const net = require('net');
    const clients = new Set();
    try { fs.mkdirSync(path.dirname(sockPath)); } catch (e) {}
    try { fs.unlinkSync(sockPath); } catch (e) {}
    const send = (sock, obj) => { try { sock.write(JSON.stringify(obj) + '\n'); } catch (e) {} };
    const srv = net.createServer((sock) => {
        clients.add(sock);
        sock.on('error', () => {}); sock.on('close', () => clients.delete(sock));
        let buf = '';
        sock.on('data', (d) => {
            buf += d.toString('utf8'); let i;
            while ((i = buf.indexOf('\n')) >= 0) {
                const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
                if (!line) continue;
                let m; try { m = JSON.parse(line); } catch (e) { continue; }
                onCmd(m, sock);
                clients.forEach((c) => send(c, status()));
            }
        });
        send(sock, status());
    });
    srv.on('error', (e) => log('control: ' + (e && e.message || e)));
    srv.listen(sockPath, () => {
        try { const g = groupGid('tm_oap_app'); if (g >= 0) fs.chownSync(sockPath, 0, g); fs.chmodSync(sockPath, parseInt('660', 8)); } catch (e) { log('control perm: ' + (e && e.message || e)); }
        log('socket de controle em ' + sockPath + ' (enable/disable/status/preview/save/reset)');
    });
    return { status: () => clients.forEach((c) => send(c, status())) };
}

/* ---------------------------------------------------------------- captura */
function grab(a, cb) {
    const env = Object.assign({}, process.env, { WAYLAND_DISPLAY: a.wayland, XDG_RUNTIME_DIR: a.xdg });
    try { fs.unlinkSync(a.tmp); } catch (e) { if (e.code !== 'ENOENT') return cb(e); }
    if (a.capture === 'png') {
        execFile(a.capTool || 'ivi-screenshot-control', ['--screenshot', a.screen, '-f', a.tmp], { env: env, timeout: 6000 }, (err) => {
            if (err) return cb(err);
            try { cb(null, decodePNG(fs.readFileSync(a.tmp))); } catch (e) { cb(e); }
        });
    } else {
        execFile(a.capTool || 'winston-grabber', ['-s', a.screen, '-n', '1', a.tmp], { env: env, timeout: 6000 }, (err) => {
            if (err) return cb(err);
            try { cb(null, readRaw(fs.readFileSync(a.tmp), a.capW, a.capH, a.order)); } catch (e) { cb(e); }
        });
    }
}

/* ---------------------------------------------------------------- args */
function parseArgs(argv) {
    const a = { socket: '/dev/shm/cluster-render/render.sock', target: 'map', fps: 3,
        crop: { x: 140, y: 220, w: 1088, h: 480 },
        cropNav: { x: 140, y: 50, w: 1088, h: 480 },
        fit: 'fill', scale: 'bilinear', order: 'bgra',
        capture: 'raw', mode: 'video', gate: true, gateInitial: 'front', wayland: 'wayland-0', xdg: '/run/wayland',
        capTool: '', screen: 'center', tmp: '', capW: 1920, capH: 720,
        control: true, ctlSock: '/dev/shm/ker-aa-map/ctl.sock', requireGuidance: false,
        requireFormat: true, holdLast: true, calibrate: false,
        fmt: { mapX0: 0.10, mapY0: 0.12, mapX1: 0.58, mapY1: 0.88, rX0: 0.645, rY0: 0.06, rX1: 0.985, rY1: 0.95, satTh: 40, tMap: 5, tCells: 7, cellTh: 15, cols: 4, rows: 4, step: 70 },
        contend: true, once: false, infile: '', save: '', verbose: false, rect: null };
    for (let i = 0; i < argv.length; i++) {
        const k = argv[i];
        if (k === '--socket') a.socket = argv[++i];
        else if (k === '--target') a.target = argv[++i];
        else if (k === '--rect') { const m = (argv[++i] || '').split(','); a.rect = { x: +m[0] | 0, y: +m[1] | 0, w: (+m[2] >> 2) << 2, h: (+m[3] >> 1) << 1 }; }
        else if (k === '--region') a.regionPath = argv[++i];
        else if (k === '--user-region') a.userRegionPath = argv[++i];
        else if (k === '--fps') a.fps = Math.max(0.2, parseFloat(argv[++i]) || 3);
        else if (k === '--crop') { const m = (argv[++i] || '').split(','); a.crop = { x: +m[0], y: +m[1], w: +m[2], h: +m[3] }; }
        else if (k === '--crop-nav') { const m = (argv[++i] || '').split(','); a.cropNav = { x: +m[0], y: +m[1], w: +m[2], h: +m[3] }; }
        else if (k === '--fit') a.fit = argv[++i];
        else if (k === '--scale') a.scale = argv[++i];
        else if (k === '--order') a.order = argv[++i];
        else if (k === '--capture') a.capture = argv[++i];
        else if (k === '--mode') a.mode = argv[++i];
        else if (k === '--no-gate') a.gate = false;
        else if (k === '--aa-gate') a.aaGate = true;
        else if (k === '--aa-observe') a.aaObserve = true;
        else if (k === '--gate-initial') a.gateInitial = argv[++i];
        else if (k === '--wayland') a.wayland = argv[++i];
        else if (k === '--xdg') a.xdg = argv[++i];
        else if (k === '--cap-tool') a.capTool = argv[++i];
        else if (k === '--screen') a.screen = argv[++i];
        else if (k === '--tmp') a.tmp = argv[++i];
        else if (k === '--cap-size') { const m = (argv[++i] || '').split('x'); a.capW = +m[0]; a.capH = +m[1]; }
        else if (k === '--no-contend') a.contend = false;
        else if (k === '--no-control') a.control = false;
        else if (k === '--ctl-sock') a.ctlSock = argv[++i];
        else if (k === '--require-guidance') a.requireGuidance = true;
        else if (k === '--no-require-guidance') a.requireGuidance = false;
        else if (k === '--require-format') a.requireFormat = true;
        else if (k === '--no-require-format') a.requireFormat = false;
        else if (k === '--hold-last') a.holdLast = true;
        else if (k === '--no-hold-last') a.holdLast = false;
        else if (k === '--fmt-map') { const m = (argv[++i] || '').split(','); a.fmt.mapX0 = +m[0]; a.fmt.mapY0 = +m[1]; a.fmt.mapX1 = +m[2]; a.fmt.mapY1 = +m[3]; }
        else if (k === '--fmt-right') { const m = (argv[++i] || '').split(','); a.fmt.rX0 = +m[0]; a.fmt.rY0 = +m[1]; a.fmt.rX1 = +m[2]; a.fmt.rY1 = +m[3]; }
        else if (k === '--fmt-th') { const m = (argv[++i] || '').split(','); a.fmt.satTh = +m[0]; a.fmt.tMap = +m[1]; a.fmt.tCells = +m[2]; }
        else if (k === '--fmt-cells') { const m = (argv[++i] || '').split(','); a.fmt.cols = +m[0]; a.fmt.rows = +m[1]; a.fmt.cellTh = +m[2]; }
        else if (k === '--calibrate') a.calibrate = true;
        else if (k === '--once') a.once = true;
        else if (k === '--infile') a.infile = argv[++i];
        else if (k === '--save') a.save = argv[++i];
        else if (k === '--snap-usb') a.snapUsb = +argv[++i];
        else if (k === '--snap-max') a.snapMax = +argv[++i];
        else if (k === '--verbose') a.verbose = true;
        else if (k === '-h' || k === '--help') { console.log('ver cabeçalho do arquivo'); process.exit(0); }
        else { console.error('opção desconhecida: ' + k); process.exit(2); }
    }
    if (!SIZES[a.target]) { console.error('target inválido'); process.exit(2); }
    if (!a.snapMax) a.snapMax = 60;
    if (!a.tmp) a.tmp = a.capture === 'png' ? '/dev/shm/ker_aa_map_cap.png' : '/dev/shm/ker_aa_map_cap.rgb';
    return a;
}

const LOG_FILE = '/var/opt/ker-aa-map/mirror.log';
function log(s) {
    const line = new Date().toISOString() + ' ' + s;
    console.log(line);
    try { if (fs.statSync(LOG_FILE).size > 262144) fs.renameSync(LOG_FILE, LOG_FILE + '.1'); } catch (e) {}
    try { fs.appendFileSync(LOG_FILE, line + '\n'); } catch (e) {}
}

function runOffline(a, outW, outH) {
    const buf = fs.readFileSync(a.infile);
    const img = /\.png$/i.test(a.infile) ? decodePNG(buf) : readRaw(buf, a.capW, a.capH, a.order);
    log('offline: ' + img.width + 'x' + img.height + ' (' + (img.bgr ? 'bgra' : 'rgb/rgba') + ', modo ' + a.mode + ') de ' + a.infile);
    const df = detectDashboard(img, a.fmt);
    log('offline formato: satMeio=' + df.satMap.toFixed(1) + '% navBlue=' + (100 * df.navBlue).toFixed(1) +
        '% células=' + df.cells + '/' + df.ncells + (df.widget ? ' WIDGET' : '') +
        ' -> ' + (df.dashboard ? 'DASHBOARD (espelha)' : 'NÃO-dashboard (hold/esconde)'));
    let rgba; const pre = a.scale === 'area' ? areaPrep(img, a.crop, outW, outH) : { img: img, crop: a.crop }, sc = a.scale === 'area' ? 'nearest' : a.scale;
    if (a.mode === 'video') rgba = yuvAtlasToRGBA(processToYUV(pre.img, { outW: outW, outH: outH, crop: pre.crop, fit: a.fit, scale: sc }), outW, outH);
    else rgba = processImage(pre.img, { outW: outW, outH: outH, crop: pre.crop, fit: a.fit, scale: sc }).rgba;
    fs.writeFileSync(a.save || 'preview.png', encodePNG(rgba, outW, outH));
    log('offline: gravado ' + outW + 'x' + outH + ' -> ' + (a.save || 'preview.png'));
}

function main() {
    const { resolveRegion, applyAdjust, alignRect, calcTransferSize, saveUserRegion, USER_REGION_PATH } = require('./region-loader');
    const rawArgv = process.argv.slice(2);
    let a = resolveRegion(parseArgs(rawArgv), rawArgv);

    a.fps = Math.min(10, Math.max(0.2, a.fps));
    const MIN_FRAME_INTERVAL_MS = Math.max(100, Math.round(1000 / a.fps));
    const JITTER_TOLERANCE_MS = 5;
    a.interval = MIN_FRAME_INTERVAL_MS;
    a.fmtInterval = 350;

    let dstW = a.rect ? a.rect.w : SIZES[a.target][0];
    let dstH = a.rect ? a.rect.h : SIZES[a.target][1];
    let posX = a.rect ? a.rect.x : 0;
    let posY = a.rect ? a.rect.y : 0;

    if (a.infile) {
        const offOut = calcTransferSize(applyAdjust(a.crop, a.adjust), { w: dstW, h: dstH });
        runOffline(a, offOut.w, offOut.h);
        return;
    }

    if (a.calibrate) {
        grab(a, (err, img) => {
            if (err) { console.error('captura falhou: ' + (err.message || err)); process.exit(1); }
            const d = detectDashboard(img, a.fmt);
            log('CALIBRAÇÃO ' + img.width + 'x' + img.height + ': satMeio=' + d.satMap.toFixed(1) +
                '% navBlue=' + (100 * d.navBlue).toFixed(1) + '% células=' + d.cells + '/' + d.ncells +
                (d.widget ? ' WIDGET' : '') + (d.blueMap ? ' blueMap' : ''));
            log('limiares: map Dashboard only (reject weather/widgets)  ->  ' +
                (d.dashboard ? 'MAP (would mirror)' : 'NOT-map (hold/hide)'));
            if (a.save) { try { fs.writeFileSync(a.save, encodePNG(toRGBA(img), img.width, img.height)); log('frame salvo em ' + a.save); } catch (e) { log('save falhou: ' + e.message); } }
            process.exit(0);
        });
        return;
    }

    var ClusterRender;
    (function loadClusterRenderClient() {
        var candidates = [
            path.join(__dirname, 'cluster_render_client.js'),
            '/var/opt/cluster-render/current/cluster_render_client.js'
        ];
        var lastErr = null;
        for (var i = 0; i < candidates.length; i++) {
            try {
                if (!fs.existsSync(candidates[i])) continue;
                var mod = require(candidates[i]);
                if (!mod || typeof mod.ClusterRender !== 'function') {
                    lastErr = new Error(candidates[i] + ' has no ClusterRender export');
                    continue;
                }
                ClusterRender = mod.ClusterRender;
                log('cluster_render_client: ' + candidates[i]);
                return;
            } catch (e) { lastErr = e; }
        }
        throw new Error('cluster_render_client.js not found (install cluster-render from MGU Store). Last: ' +
            (lastErr && lastErr.message || lastErr));
    })();
    try {
        if (fs.existsSync('/var/opt/waze-on-cluster/current')) {
            console.error('RECUSADO: waze-on-cluster esta instalado. Este espelho e outro app e disputa o mesmo slot do mapa.');
            console.error('Desinstale waze-on-cluster (Store) antes de usar ker-aa-map.');
            process.exit(1);
        }
    } catch (e) {}

    const cr = new ClusterRender('ker_aa_map', a.socket);
    cr.on('ready', () => log('cluster-render ready: backend ' + cr.backend + ', targets ' + cr.targets));
    cr.on('disconnected', () => { shownState = null; log('desconectado do cluster-render'); });
    cr.on('layer', (ref, st, why) => log('layer ' + st + (why ? ': ' + why : '')));
    cr.on('target', (t, st, h, why) => log('target ' + t + ' ' + st + (h && h !== 'none' ? ' (holder ' + h + ')' : '') + (why ? ': ' + why : '')));
    cr.on('budget', (c, m, why) => log('budget ' + c + '/' + m + ' KB/s' + (why ? ': ' + why : '')));
    cr.on('refused', (op, failedRef, why) => {
        log('RECUSADO ' + op + (why ? ': ' + why : ''));
        if (failedRef !== ref || !(op === 'layer' || /no such layer/i.test(String(why)))) return;
        releaseLayer(); retryLayerAt = Date.now() + 2000;
    });

    function createLayer(x, y, w, h, srcW, srcH) {
        return a.mode === 'video'
            ? cr.video({ target: a.target, x: x, y: y, w: w, h: h, vw: srcW, vh: srcH, fps: Math.max(1, Math.round(a.fps)), visible: false, contend: a.contend })
            : cr.image({ target: a.target, x: x, y: y, w: w, h: h, iw: srcW, ih: srcH, visible: false, contend: a.contend, sampling: 'bilinear' });
    }

    const initCrop = applyAdjust(a.crop, a.adjust);
    // Stable, bounded video buffer: change crop/destination without reallocating pixel memory.
    const initOut = { w: 504, h: 304 };
    let srcW = initOut.w, srcH = initOut.h;
    let layerDstW = dstW, layerDstH = dstH;
    let layerSrcW = srcW, layerSrcH = srcH;

    let ref = createLayer(posX, posY, dstW, dstH, srcW, srcH), retryLayerAt = 0;
    if (!ref) { log(a.mode + ' layer refused locally; will retry'); retryLayerAt = Date.now() + 2000; }
    log('alvo ' + a.target + ' dst=' + dstW + 'x' + dstH + ' out=' + srcW + 'x' + srcH + ' (' + a.mode + '), crop-free ' + [a.crop.x, a.crop.y, a.crop.w, a.crop.h].join(',') +
        ', crop-nav ' + [a.cropNav.x, a.cropNav.y, a.cropNav.w, a.cropNav.h].join(',') +
        ', fit ' + a.fit + '/' + a.scale + ', captura ' + a.capture + '(' + a.order + '), ' + a.fps + ' fps, gate ' + (a.gate ? 'on' : 'OFF') + (a.requireGuidance ? ' (só navegando)' : '') +
        ', formato ' + (a.requireFormat ? 'Dashboard (meio>=' + a.fmt.tMap + '% células<=' + a.fmt.tCells + ')' : 'OFF') +
        ', hold-last ' + (a.holdLast ? 'on' : 'OFF'));
    // Connect after local state has been initialized.

    const ctlState = { masterEnabled: true };
    const previewState = {
        active: false,
        expiresAt: 0,
        timer: null,
        snapshot: null,
        overlay: {
            bgSnapshotPath: SNAP_CACHE_PNG,
            cropBox: null,
            dstRect: null,
            adjust: null
        }
    };

    let hub = null;
    let hold = { has: false, kind: null, buf: null, holding: false, fromMap: false };
    let cropMode = null;
    let shownState = null;
    let atlasBuf = null, holdSavedAt = 0, lastFrameAt = 0;
    const CAPTURE_GRACE_MS = 1500;
    let regionResult = null, regionGeneration = 0, layerTarget = a.target;
    let layerX = posX, layerY = posY, lastKeepAt = 0, previewBuffer = null, previewKind = null;
    function releaseLayer() {
        const old = ref; ref = 0; shownState = null; lastFrameAt = 0; hold.has = false; hold.buf = null; previewBuffer = null;
        if (!old) return;
        // cluster-render client exposes drop(ref); hiding is not freeing pixel memory.
        if (typeof cr.drop === 'function') cr.drop(old);
        else if (typeof cr.remove === 'function') cr.remove(old);
        else if (typeof cr.destroy === 'function') cr.destroy(old);
        else { log('No layer drop API; reconnect required'); cr.close(); throw new Error('unsupported renderer layer release'); }
    }

    function activeCrop() {
        return applyAdjust((gate.guidance === true) ? a.cropNav : a.crop, a.adjust);
    }

    function computeOverlaySpec(cropOverride, adjustOverride) {
        const adj = adjustOverride || a.adjust || { zoom: 1.0, panX: 0, panY: 0 };
        const baseCrop = (gate.guidance === true) ? a.cropNav : a.crop;
        const crop = cropOverride || applyAdjust(baseCrop, adj);
        const dst = a.rect || { x: posX, y: posY, w: dstW, h: dstH };
        const snapW = (previewState.snapshot && previewState.snapshot.width) || a.capW || 1920;
        const snapH = (previewState.snapshot && previewState.snapshot.height) || a.capH || 720;
        return {
            bgSnapshotPath: SNAP_CACHE_PNG,
            snapshotSize: { w: snapW, h: snapH },
            cropBox: {
                x: crop.x,
                y: crop.y,
                w: crop.w,
                h: crop.h,
                normX: +(crop.x / Math.max(1, snapW)).toFixed(4),
                normY: +(crop.y / Math.max(1, snapH)).toFixed(4),
                normW: +(crop.w / Math.max(1, snapW)).toFixed(4),
                normH: +(crop.h / Math.max(1, snapH)).toFixed(4)
            },
            dstRect: { x: dst.x, y: dst.y, w: dst.w, h: dst.h },
            adjust: { zoom: adj.zoom, panX: adj.panX, panY: adj.panY }
        };
    }

    function apply(want) {
        if (!ref) return;
        if (want && shownState !== true) { cr.set(ref, { visible: true }); shownState = true; }
        else if (!want && shownState !== false) { cr.set(ref, { visible: false }); shownState = false; }
    }

    function renderSnapshotToCluster(snapImg, crop) {
        if (!snapImg) return;
        syncLayerSize(crop);
        if (!ref || cr.ready === false) return;
        const sc = a.scale === 'area' ? 'nearest' : a.scale;
        if (a.mode === 'video') {
            const atlas = processToYUV(snapImg, { outW: srcW, outH: srcH, crop: crop, fit: a.fit, scale: sc, atlas: atlasBuf });
            atlasBuf = atlas;
            if (cr.frame(ref, atlas, ++frames) === false) return;
            previewBuffer = Buffer.from(atlas); previewKind = 'video';
            apply(true);
        } else {
            const o = processImage(snapImg, { outW: srcW, outH: srcH, crop: crop, fit: a.fit, scale: sc });
            if (cr.pixels(ref, null, o.rgba) === false) return;
            previewBuffer = Buffer.from(o.rgba); previewKind = 'image';
            frames++; apply(true);
        }
    }

    function exitPreviewMode(reason) {
        if (!previewState.active) return;
        previewState.active = false;
        previewState.expiresAt = 0;
        if (previewState.timer) {
            clearTimeout(previewState.timer);
            previewState.timer = null;
        }
        previewState.snapshot = null; previewBuffer = null;
        previewState.overlay = {
            bgSnapshotPath: SNAP_CACHE_PNG,
            cropBox: null,
            dstRect: null,
            adjust: null
        };
        log('>> preview mode exited (' + (reason || 'manual') + ')');
        if (hub) hub.status();
    }

    function enterPreviewMode(reqOverlay) {
        const cached = loadCachedSnapshot();
        if (!cached || !cached.img) {
            log('>> preview requested, but no cached snapshot in ' + SNAP_CACHE_PNG);
            previewState.active = false;
            return { ok: false, error: 'no_snapshot_cache' };
        }
        previewState.active = true;
        previewState.snapshot = cached;
        previewState.expiresAt = Date.now() + PREVIEW_TIMEOUT_MS;
        if (previewState.timer) clearTimeout(previewState.timer);
        previewState.timer = setTimeout(() => {
            exitPreviewMode('timeout_60s');
        }, PREVIEW_TIMEOUT_MS);

        if (reqOverlay && (reqOverlay.rect || reqOverlay.adjust)) {
            updateRegionLive(reqOverlay.rect, reqOverlay.adjust, true);
        } else {
            previewState.overlay = computeOverlaySpec();
        }
        renderSnapshotToCluster(cached.img, activeCrop());
        log('>> preview mode ON (60s timeout, snapshot=' + cached.width + 'x' + cached.height + ')');
        return { ok: true, snapshot: { width: cached.width, height: cached.height, cachedAt: cached.cachedAt } };
    }

    function onFrontScreenChange(front, o) {
        log('>> screenOwner=' + o + ' -> ' + (front ? 'AA/CarPlay front' : (a.holdLast && hold.has ? 'hold last map' : 'hide')));
        if (front && previewState.active) {
            exitPreviewMode('returned_to_projected_screen');
        }
        if (hub) hub.status();
    }

    const gate = a.gate ? (a.aaGate ? startAaGate : startGate)(a.gateInitial !== 'menu', log, onFrontScreenChange) : { front: true, guidance: null, ok: false };
    const aaObs = a.aaObserve ? startAaGate(true, log, (front, o) => {
        log('>> AA observe: front=' + front + ' (' + o + ')');
        if (front && previewState.active) {
            exitPreviewMode('aa_active');
        }
    }) : null;
    let fmtState = null;

    function ctlStatus() {
        const fmtOk = !a.requireFormat || fmtState === true;
        const live = ctlState.masterEnabled && gate.front && (!a.requireGuidance || gate.guidance !== false) && fmtOk;
        const holding = !!(a.holdLast && hold.has && hold.fromMap && ctlState.masterEnabled && !live && !previewState.active);
        const remainingSec = previewState.active ? Math.max(0, Math.ceil((previewState.expiresAt - Date.now()) / 1000)) : 0;
        return {
            ev: 'status',
            state: !ctlState.masterEnabled ? 'off' : (previewState.active ? 'preview' : (hold.holding && shownState ? 'holding' : (live && streamingActive && shownState ? 'on' : 'standby'))),
            mode: previewState.active ? 'preview' : 'mirror',
            note: 'Dashboard map only; weather/widgets hold last map',
            enabled: ctlState.masterEnabled,
            carplay: !!gate.front,
            guidance: gate.guidance,
            format: fmtState,
            holding: holding,
            preview: {
                active: previewState.active,
                timeoutSec: 60,
                remainingSec: remainingSec,
                hasSnapshot: fs.existsSync(SNAP_CACHE_PNG),
                overlay: previewState.active ? previewState.overlay : computeOverlaySpec()
            },
            rect: a.rect || { x: posX, y: posY, w: dstW, h: dstH },
            out: { w: srcW, h: srcH },
            adjust: a.adjust || { zoom: 1.0, panX: 0, panY: 0 },
            source: a.regionSource, target: a.target, nativeSlot: a.rect === null, regionResult: regionResult
        };
    }

    let debounceTimer = null;

    function syncLayerSize(crop) {
        if (ref && a.target !== layerTarget) { releaseLayer(); retryLayerAt = Date.now() + 250; }
        if (!ref) {
            if (Date.now() < retryLayerAt || cr.ready === false) return false;
            ref = createLayer(posX, posY, dstW, dstH, srcW, srcH);
            if (!ref) { retryLayerAt = Date.now() + 2000; return false; }
            layerTarget = a.target; layerDstW = dstW; layerDstH = dstH; layerX = posX; layerY = posY;
            shownState = null; atlasBuf = null; holdSavedAt = 0;
            log('>> layer created: ' + a.target + ' dst=' + dstW + 'x' + dstH + ' out=' + srcW + 'x' + srcH);
            return true;
        }
        if (layerDstW !== dstW || layerDstH !== dstH || layerX !== posX || layerY !== posY) {
            cr.set(ref, { x: posX, y: posY, w: dstW, h: dstH });
            layerDstW=dstW; layerDstH=dstH; layerX=posX; layerY=posY;
            return true;
        }
        return false;
    }

    function updateRegionLive(newRect, newAdjust, immediate, target) {
        regionGeneration++;
        if (target === 'map' || target === 'panel') a.target = target;
        if (newRect === null && target) { a.rect = null; posX = 0; posY = 0; dstW = SIZES[a.target][0]; dstH = SIZES[a.target][1]; }
        if (newRect) {
            const aligned = alignRect(newRect);
            if (aligned) {
                a.rect = aligned;
                posX = aligned.x; posY = aligned.y;
                dstW = aligned.w; dstH = aligned.h;
            }
        }
        if (newAdjust) {
            a.adjust = {
                zoom: Math.max(0.5, Math.min(4.0, +newAdjust.zoom || 1.0)),
                panX: +newAdjust.panX || 0,
                panY: +newAdjust.panY || 0
            };
        }
        if (previewState.active) {
            previewState.overlay = computeOverlaySpec(activeCrop(), a.adjust);
        }
        const applyNow = () => {
            log('>> live preview: rect=' + JSON.stringify(a.rect) + ' adjust=' + JSON.stringify(a.adjust));
            try {
                const crop = activeCrop();
                if (previewState.active && previewState.snapshot && previewState.snapshot.img) {
                    renderSnapshotToCluster(previewState.snapshot.img, crop);
                } else {
                    syncLayerSize(crop);
                }
            } catch (e) {
                log('live preview set failed: ' + e.message);
            }
        };
        if (debounceTimer) clearTimeout(debounceTimer);
        if (immediate) applyNow();
        else debounceTimer = setTimeout(applyNow, 180);
    }

    hub = a.control ? startControl(a.ctlSock, ctlStatus, (m, sock) => {
        const cmd = (m && m.cmd) || '';
        if (cmd === 'enable') {
            ctlState.masterEnabled = true;
            log('>> control: enable');
        } else if (cmd === 'disable') {
            ctlState.masterEnabled = false;
            exitPreviewMode('disabled');
            hold.has = false; hold.buf = null; hold.holding = false; hold.fromMap = false;
            log('>> control: disable');
        } else if (cmd === 'preview_enter' || cmd === 'enter_preview' || cmd === 'preview_start') {
            enterPreviewMode(m);
        } else if (cmd === 'preview_exit' || cmd === 'exit_preview' || cmd === 'preview_stop') {
            exitPreviewMode('cmd_exit');
        } else if (cmd === 'preview_region') {
            if (!gate.front && !previewState.active && fs.existsSync(SNAP_CACHE_PNG)) {
                const cached = loadCachedSnapshot();
                if (cached && cached.img) {
                    previewState.active = true;
                    previewState.snapshot = cached;
                    previewState.expiresAt = Date.now() + PREVIEW_TIMEOUT_MS;
                    if (previewState.timer) clearTimeout(previewState.timer);
                    previewState.timer = setTimeout(() => exitPreviewMode('timeout_60s'), PREVIEW_TIMEOUT_MS);
                }
            }
            updateRegionLive(m.rect, m.adjust, false, m.target);
        } else if (cmd === 'save_region') {
            if (m.rect !== undefined || m.adjust || m.target) updateRegionLive(m.rect, m.adjust, true, m.target);
            exitPreviewMode('saved');
            const saveCfg = { target: a.target, rect: a.rect, adjust: a.adjust };
            const ok = saveUserRegion(saveCfg, a.userRegionPath);
            regionResult = { id: m.id || null, ok: ok };
            if (ok) {
                a.regionSource = 'user:' + USER_REGION_PATH;
                log('>> control: saved user region to ' + USER_REGION_PATH);
            } else {
                log('>> control: failed to save user region');
            }
        } else if (cmd === 'reset_region') {
            try {
                const userPath = a.userRegionPath || USER_REGION_PATH;
                if (fs.existsSync(userPath)) fs.unlinkSync(userPath);
            } catch (e) {}
            exitPreviewMode('reset');
            a = resolveRegion(parseArgs(rawArgv), rawArgv);
            a.fps = Math.min(10, Math.max(0.2, a.fps));
            dstW = a.rect ? a.rect.w : SIZES[a.target][0];
            dstH = a.rect ? a.rect.h : SIZES[a.target][1];
            posX = a.rect ? a.rect.x : 0;
            posY = a.rect ? a.rect.y : 0;
            updateRegionLive(a.rect, a.adjust, true);
            log('>> control: reset region to defaults/theme');
        } else if (cmd === 'get_config' || cmd === 'get_snapshot') {
            try { sock.write(JSON.stringify(ctlStatus()) + '\n'); } catch (e) {}
        }
    }, log) : null;

    /* ---- 10fps 상한 + Drop-Frame + 5초 [perf] 로거 ---- */
    function nowMs() {
        const hr = process.hrtime();
        return hr[0] * 1000 + hr[1] / 1e6;
    }

    const PERF_LOG_INTERVAL_MS = 5000;
    const perf = { windowStartMs: nowMs(), sent: 0, dropped: 0, totalSendMs: 0 };
    function resetPerf(now) {
        perf.windowStartMs = now || nowMs();
        perf.sent = 0;
        perf.dropped = 0;
        perf.totalSendMs = 0;
    }

    let stopped = false, frames = 0;
    let inFlight = false;
    let lastAttemptMs = 0;
    let streamingActive = false;
    let loopTimer = null;

    const perfTimer = setInterval(() => {
        if (!streamingActive) {
            resetPerf();
            return;
        }
        const now = nowMs();
        const elapsedSec = Math.max(0.001, (now - perf.windowStartMs) / 1000);
        const fps = (perf.sent / elapsedSec).toFixed(1);
        const avgSend = perf.sent > 0 ? (perf.totalSendMs / perf.sent).toFixed(1) : '0.0';
        log('[perf] fps=' + fps + ' avgSend=' + avgSend + 'ms dropped=' + perf.dropped + ' out=' + srcW + 'x' + srcH + ' dst=' + dstW + 'x' + dstH);
        resetPerf(now);
    }, PERF_LOG_INTERVAL_MS);

    function pushHeld() {
        if (!ref || cr.ready === false || !hold.has || !hold.buf || !hold.fromMap) return;
        if (Date.now() - lastKeepAt < 200) return;
        lastKeepAt = Date.now();
        try {
            if (hold.kind === 'video') { if (cr.frame(ref, hold.buf, ++frames) === false) return; }
            else { if (cr.pixels(ref, null, hold.buf) === false) return; }
            apply(true);
        } catch (e) { log('hold re-push failed: ' + e.message); }
    }
    function saveHold(kind, buf) {
        hold.has = true; hold.kind = kind; hold.fromMap = true;
        const now = Date.now();
        lastFrameAt = now;
        if (!hold.buf || hold.buf.length !== buf.length) { hold.buf = Buffer.alloc(buf.length); holdSavedAt = 0; }
        if (!holdSavedAt || now - holdSavedAt >= 250) { buf.copy(hold.buf); holdSavedAt = now; }
    }
    function keepOrHide(why) {
        if (a.holdLast && hold.has && hold.fromMap && ctlState.masterEnabled) {
            if (!hold.holding) {
                hold.holding = true;
                log('>> hold last map (' + why + ')');
                if (hub) hub.status();
            }
            pushHeld();
            return true;
        }
        hold.holding = false;
        apply(false);
        return false;
    }

    const endOnce = () => {
        stopped = true;
        if (previewState.timer) clearTimeout(previewState.timer);
        clearInterval(perfTimer);
        if (loopTimer) clearInterval(loopTimer);
        cr.close();
        process.exit(0);
    };

    function step() {
        if (stopped) return;
        if (!ctlState.masterEnabled) {
            streamingActive = false; lastFrameAt = 0;
            hold.has = false; hold.buf = null; hold.holding = false; hold.fromMap = false;
            apply(false);
            return;
        }

        // 프리뷰 모드 활성 중에는 스냅샷 프리뷰를 유지하고 라이브 캡처는 대기
        if (previewState.active) {
            streamingActive = false;
            if (Date.now() >= previewState.expiresAt) {
                exitPreviewMode('timeout_60s'); apply(false); return;
            }
            if (!ref || !previewBuffer) renderSnapshotToCluster(previewState.snapshot && previewState.snapshot.img, activeCrop());
            if (ref && previewBuffer && Date.now()-lastKeepAt >= 200 && cr.ready !== false) {
                lastKeepAt = Date.now();
                if (previewKind === 'video') { if (cr.frame(ref, previewBuffer, ++frames) !== false) apply(true); }
                else { if (cr.pixels(ref, null, previewBuffer) !== false) apply(true); }
            }
            return;
        }

        const base = gate.front && (!a.requireGuidance || gate.guidance !== false);
        if (!base) {
            streamingActive = false; lastFrameAt = 0;
            keepOrHide(gate.front ? 'guidance' : 'CarPlay not front');
            if (!inFlight && a.snapUsb && Date.now() - snap.last >= a.snapUsb * 1000) {
                inFlight = true;
                grab(a, (e2, img2) => {
                    inFlight = false;
                    if (!e2) snapUsb(a, img2, 'hidden');
                });
            }
            return;
        }

        if (lastFrameAt && Date.now() - lastFrameAt > CAPTURE_GRACE_MS && shownState) { apply(false); hold.holding = false; streamingActive = false; }
        else if (lastFrameAt && shownState && Date.now()-lastFrameAt > 200) pushHeld();
        syncLayerSize(activeCrop());
        if (!ref || cr.ready === false) return;
        const startMs = nowMs();
        if (inFlight || (lastAttemptMs > 0 && (startMs - lastAttemptMs) < (MIN_FRAME_INTERVAL_MS - JITTER_TOLERANCE_MS))) {
            if (streamingActive) perf.dropped += 1;
            return;
        }

        inFlight = true;
        lastAttemptMs = startMs;

        const captureGeneration = regionGeneration;
        grab(a, (err, img) => {
            try {
                if (stopped || !ctlState.masterEnabled || !gate.front || previewState.active || captureGeneration !== regionGeneration) return;
                if (err) {
                    streamingActive = false;
                    log('captura falhou: ' + (err.message || err));
                    hold.holding = !!(shownState && lastFrameAt && Date.now() - lastFrameAt <= CAPTURE_GRACE_MS);
                    if (!hold.holding) apply(false); else pushHeld();
                    if (a.once) return endOnce();
                    return;
                }

                // AA 활성 중 주기적 /tmp 스냅샷 캐싱 (Atomic Write)
                const aaActive = !!(aaObs && aaObs.front) || (a.aaGate && !!gate.front);
                if (aaActive) {
                    cacheSnapshotAtomic(img, log);
                }

                snapUsb(a, img, 'shown' + (aaObs ? '_aa' + (aaObs.front ? 1 : 0) + (aaObs.ok ? '' : 'x') : ''));
                if (a.requireFormat) {
                    const d = detectDashboard(img, a.fmt);
                    if (d.dashboard !== fmtState) {
                        fmtState = d.dashboard;
                        const label = d.dashboard
                            ? (d.blueMap && !d.classic ? 'map-blue' : 'Dashboard')
                            : (d.widget ? 'widget/weather' : 'outro');
                        log('>> formato ' + label + ' (meio ' + d.satMap.toFixed(1) + '% navBlue ' +
                            (100 * d.navBlue).toFixed(1) + '% / células ' + d.cells + '/' + d.ncells + ') -> ' +
                            (d.dashboard ? 'live map' : (a.holdLast && hold.has && hold.fromMap ? 'hold last map' : 'hide')));
                        if (hub) hub.status();
                    }
                    if (!d.dashboard) {
                        streamingActive = false;
                        if (d.widget) {
                            if (!(a.holdLast && hold.has && hold.fromMap)) {
                                hold.has = false; hold.buf = null; hold.holding = false; hold.fromMap = false;
                                apply(false);
                                log('>> hide cluster (weather/widget)');
                            } else {
                                keepOrHide('widget/weather');
                            }
                        } else {
                            keepOrHide('not Dashboard');
                        }
                        if (a.once) return endOnce();
                        return;
                    }
                }

                streamingActive = true;
                hold.holding = false;
                const crop = activeCrop();
                syncLayerSize(crop);
                if (!ref || cr.ready === false) return;

                const mode = gate.guidance === true ? 'nav' : 'free';
                if (mode !== cropMode) {
                    cropMode = mode;
                    log('>> crop ' + mode + ' ' + [crop.x, crop.y, crop.w, crop.h].join(',') +
                        (mode === 'nav' ? ' (clip ETA / show far-ahead)' : ' (keep me-arrow)'));
                }

                const pre = a.scale === 'area' ? areaPrep(img, crop, srcW, srcH) : { img: img, crop: crop };
                const sc = a.scale === 'area' ? 'nearest' : a.scale;
                if (a.mode === 'video') {
                    const atlas = processToYUV(pre.img, { outW: srcW, outH: srcH, crop: pre.crop, fit: a.fit, scale: sc, atlas: atlasBuf });
                    atlasBuf = atlas;
                    if (cr.frame(ref, atlas, ++frames) === false) { streamingActive=false; return; }
                    saveHold('video', atlas);
                    if (a.save && frames === 1) fs.writeFileSync(a.save, encodePNG(yuvAtlasToRGBA(atlas, srcW, srcH), srcW, srcH));
                } else {
                    const o = processImage(pre.img, { outW: srcW, outH: srcH, crop: pre.crop, fit: a.fit, scale: sc });
                    if (cr.pixels(ref, null, o.rgba) === false) { streamingActive=false; return; }
                    frames++;
                    saveHold('image', o.rgba);
                    if (a.save && frames === 1) fs.writeFileSync(a.save, encodePNG(o.rgba, srcW, srcH));
                }

                apply(true);
                perf.sent += 1;
                perf.totalSendMs += (nowMs() - startMs);
                if (a.once) return endOnce();
            } catch (e) {
                streamingActive = false;
                log('processamento falhou: ' + e.message);
                if (!lastFrameAt || Date.now() - lastFrameAt > CAPTURE_GRACE_MS) apply(false);
            } finally {
                inFlight = false;
            }
        });
    }

    cr.connect();
    loopTimer = setInterval(step, MIN_FRAME_INTERVAL_MS);
    step();

    const end = () => {
        stopped = true;
        if (previewState.timer) clearTimeout(previewState.timer);
        clearInterval(perfTimer);
        if (loopTimer) clearInterval(loopTimer);
        try { cr.set(ref, { visible: false }); } catch (e) {}
        cr.close();
        setTimeout(() => process.exit(0), 150);
    };
    process.on('SIGINT', end);
    process.on('SIGTERM', end);
}

if (require.main === module) main();
module.exports = {
    decodePNG, encodePNG, readRaw, processImage, detectDashboard, satPct,
    isWeatherWidget, navBlueFrac, regionWarmMad, rightCells, snapUsb, snapSig
};
