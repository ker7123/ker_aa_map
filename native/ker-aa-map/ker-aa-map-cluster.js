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

const PREVIEW_TIMEOUT_MS = 60000;
const PREVIEW_REPUSH_MS = 1000;
const MAX_OUT = { w: 1088, h: 480 };   // largest transfer buffer (the OEM map slot); bigger areas are scaled by the renderer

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
        else if (k === '--overlay-config') a.overlayConfig = argv[++i];
        else if (k === '--sample-files') a.sampleFiles = (argv[++i] || '').split(',').filter(Boolean);
        else if (k === '--sample-out') a.sampleOut = argv[++i];
        else if (k === '--sample-provider') a.sampleProvider = argv[++i];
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

/* 0.4.0: run the overlay sampler on PNG files (PC test / re-analysis), writing to --sample-out */
function runSampleOffline(a) {
    const { OverlaySampler } = require('./overlay-sampler');
    const out = a.sampleOut || 'overlay-samples';
    const sm = new OverlaySampler({ log: log, encodePNG: encodePNG, configPath: a.overlayConfig || '/nonexistent', outDir: out });
    sm.cfg.sample.enabled = true;
    if (a.sampleProvider) sm.setProvider(a.sampleProvider);
    let t = 0;
    for (const f of a.sampleFiles) {
        const img = decodePNG(fs.readFileSync(f));
        // each file counts as two identical frames 2 s apart (the sampler waits for a stable frame)
        sm.onFrame(img, { now: (t += 2000) }); sm.onFrame(img, { now: (t += 2000) });
    }
    log('sample offline: ' + a.sampleFiles.length + ' files -> ' + sm.saved + ' samples in ' + out);
}

/* ---------------------------------------------------------------- main
 * 0.3.0: back to carplay-map 0.4.1's loop, which was confirmed on the car without flicker:
 * one capture -> process -> send, then the next (setTimeout chain). Nothing else pushes frames.
 *   - no re-push of an older frame between captures, no hide after a slow capture
 *     (a capture error hides only when --hold-last is off, exactly as 0.4.1 did)
 *   - no periodic full-screen PNG encode: the preview uses the last capture kept in memory
 *   - one layer, created once; a new position/size is cr.set on it. The transfer buffer is only
 *     re-created (old one dropped first) when a saved size needs a different buffer.
 */
function main() {
    const { resolveRegion, applyAdjust, alignRect, saveUserRegion, USER_REGION_PATH } = require('./region-loader');
    const rawArgv = process.argv.slice(2);
    let a = resolveRegion(parseArgs(rawArgv), rawArgv);
    a.fps = Math.min(10, Math.max(0.2, a.fps));
    a.interval = Math.round(1000 / a.fps);
    a.fmtInterval = 350;

    function dstRect() {
        return a.rect ? { x: a.rect.x, y: a.rect.y, w: a.rect.w, h: a.rect.h }
            : { x: 0, y: 0, w: SIZES[a.target][0], h: SIZES[a.target][1] };
    }
    // transfer buffer: the destination size, at most the OEM slot, width a multiple of 4 (cluster-render rule)
    function outSize(d) {
        const k = Math.min(1, MAX_OUT.w / d.w, MAX_OUT.h / d.h);
        return { w: Math.max(4, ((d.w * k) >> 2) << 2), h: Math.max(2, ((d.h * k) >> 1) << 1) };
    }

    if (a.infile) { const o = outSize(dstRect()); runOffline(a, o.w, o.h); return; }
    if (a.sampleFiles) { runSampleOffline(a); return; }
    if (a.calibrate) {
        grab(a, (err, img) => {
            if (err) { console.error('captura falhou: ' + (err.message || err)); process.exit(1); }
            const d = detectDashboard(img, a.fmt);
            log('CALIBRAÇÃO ' + img.width + 'x' + img.height + ': satMeio=' + d.satMap.toFixed(1) + '% células=' + d.cells + '/' + d.ncells +
                ' -> ' + (d.dashboard ? 'MAP' : 'NOT-map'));
            if (a.save) { try { fs.writeFileSync(a.save, encodePNG(toRGBA(img), img.width, img.height)); } catch (e) { log('save falhou: ' + e.message); } }
            process.exit(0);
        });
        return;
    }

    let ClusterRender = null, lastErr = null;
    [path.join(__dirname, 'cluster_render_client.js'), '/var/opt/cluster-render/current/cluster_render_client.js'].some((c) => {
        try {
            if (!fs.existsSync(c)) return false;
            const mod = require(c);
            if (mod && typeof mod.ClusterRender === 'function') { ClusterRender = mod.ClusterRender; log('cluster_render_client: ' + c); return true; }
        } catch (e) { lastErr = e; }
        return false;
    });
    if (!ClusterRender) throw new Error('cluster_render_client.js not found (install cluster-render from MGU Store). ' + (lastErr ? lastErr.message : ''));
    try {
        if (fs.existsSync('/var/opt/waze-on-cluster/current')) {
            console.error('RECUSADO: waze-on-cluster esta instalado. Desinstale antes de usar ker-aa-map.');
            process.exit(1);
        }
    } catch (e) {}

    let hub = null, resizeWanted = false;
    const cr = new ClusterRender('ker_aa_map', a.socket);
    let ref = 0, layer = null, shownState = null, retryLayerAt = 0, atlasBuf = null, frames = 0;
    cr.on('ready', () => log('cluster-render ready: backend ' + cr.backend + ', targets ' + cr.targets));
    cr.on('disconnected', () => { shownState = null; log('desconectado do cluster-render'); });
    cr.on('layer', (r, st, why) => log('layer ' + st + (why ? ': ' + why : '')));
    cr.on('target', (t, st, h, why) => log('target ' + t + ' ' + st + (h && h !== 'none' ? ' (holder ' + h + ')' : '') + (why ? ': ' + why : '')));
    cr.on('budget', (c, m, why) => log('budget ' + c + '/' + m + ' KB/s' + (why ? ': ' + why : '')));
    cr.on('refused', (op, failedRef, why) => {
        log('RECUSADO ' + op + (why ? ': ' + why : ''));
        if (ref && failedRef === ref && (op === 'layer' || /no such layer/i.test(String(why)))) { releaseLayer(); retryLayerAt = Date.now() + 3000; }
    });

    function releaseLayer() {
        const old = ref;
        ref = 0; layer = null; shownState = null; atlasBuf = null; hold.has = false; hold.buf = null;
        if (preview.active) preview.dirty = true;   // 0.3.2: the new layer needs the preview picture again
        if (!old) return;
        // hiding does not free the renderer's pixel memory; drop does
        if (typeof cr.drop === 'function') cr.drop(old);
        else if (typeof cr.remove === 'function') cr.remove(old);
        else if (typeof cr.destroy === 'function') cr.destroy(old);
    }
    // The layer for the current target/rect. Same buffer size: move/scale it in place. Otherwise drop and create.
    function ensureLayer(allowResize) {
        const d = dstRect(), o = outSize(d);
        if (ref && layer.target !== a.target) releaseLayer();
        if (ref && allowResize && (layer.out.w !== o.w || layer.out.h !== o.h)) releaseLayer();
        if (!ref) {
            if (Date.now() < retryLayerAt || cr.ready === false) return false;
            ref = a.mode === 'video'
                ? cr.video({ target: a.target, x: d.x, y: d.y, w: d.w, h: d.h, vw: o.w, vh: o.h, fps: Math.max(1, Math.round(a.fps)), visible: false, contend: a.contend })
                : cr.image({ target: a.target, x: d.x, y: d.y, w: d.w, h: d.h, iw: o.w, ih: o.h, visible: false, contend: a.contend, sampling: 'bilinear' });
            if (!ref) { retryLayerAt = Date.now() + 3000; log('layer refused locally; retry in 3 s'); return false; }
            layer = { target: a.target, dst: d, out: o };
            shownState = false;
            log('>> layer ' + a.target + ' dst ' + [d.x, d.y, d.w, d.h].join(',') + ' out ' + o.w + 'x' + o.h + ' (' + a.mode + ')');
            return true;
        }
        const L = layer.dst;
        if (L.x !== d.x || L.y !== d.y || L.w !== d.w || L.h !== d.h) { cr.set(ref, { x: d.x, y: d.y, w: d.w, h: d.h }); layer.dst = d; }
        return true;
    }
    function apply(want) {
        if (!ref) return;
        if (want && shownState !== true) { cr.set(ref, { visible: true }); shownState = true; }
        else if (!want && shownState !== false) { cr.set(ref, { visible: false }); shownState = false; }
    }
    function activeCrop() { return applyAdjust(gate.guidance === true ? a.cropNav : a.crop, a.adjust); }
    // one picture into the layer (live capture or preview); returns false when nothing was sent
    let sendFail = '';
    function send(img) {
        sendFail = '';
        if (!ensureLayer(false) || !ref) { sendFail = cr.ready === false ? 'renderer not ready' : Date.now() < retryLayerAt ? 'layer retry wait' : 'no layer'; return false; }
        const o = layer.out, crop = activeCrop();
        const pre = a.scale === 'area' ? areaPrep(img, crop, o.w, o.h) : { img: img, crop: crop };
        const sc = a.scale === 'area' ? 'nearest' : a.scale;
        if (a.mode === 'video') {
            const atlas = processToYUV(pre.img, { outW: o.w, outH: o.h, crop: pre.crop, fit: a.fit, scale: sc, atlas: atlasBuf && atlasBuf.length ? atlasBuf : null });
            atlasBuf = atlas;
            if (cr.frame(ref, atlas, frames++) === false) { sendFail = 'frame refused'; return false; }
            saveHold('video', atlas);
        } else {
            const out = processImage(pre.img, { outW: o.w, outH: o.h, crop: pre.crop, fit: a.fit, scale: sc });
            if (cr.pixels(ref, null, out.rgba) === false) { sendFail = 'pixels refused'; return false; }
            frames++;
            saveHold('image', out.rgba);
        }
        apply(true);
        return true;
    }

    /* hold-last (off in the service unit, as in 0.4.1) */
    const hold = { has: false, kind: null, buf: null, holding: false };
    function saveHold(kind, buf) {
        if (!a.holdLast) return;
        hold.has = true; hold.kind = kind;
        if (!hold.buf || hold.buf.length !== buf.length) hold.buf = Buffer.alloc(buf.length);
        buf.copy(hold.buf);
    }
    function keepOrHide(why) {
        if (a.holdLast && hold.has && ctl.enabled && ref) {
            if (!hold.holding) { hold.holding = true; log('>> hold last map (' + why + ')'); if (hub) hub.status(); }
            return true;   // the layer keeps showing its last frame; nothing is re-sent
        }
        hold.holding = false;
        apply(false);
        return false;
    }

    /* preview: the last live capture (kept in memory, never encoded to a file) */
    let lastImg = null;
    // 0.3.2: the picture is re-sent until the renderer takes it (0.3.0/0.3.1 sent it once and gave up on
    // a refusal, so the cluster could stay empty). Without a map picture (AA map not shown since start)
    // nothing is captured: the screen then is the Center app itself, not the map.
    const preview = { active: false, until: 0, img: null, dirty: false, shown: false, failLogAt: 0, sentAt: 0 };
    // 0.3.3: preview shows a bundled test image (centre-screen size, AA map area framed, sign column marked),
    // so it works without having shown the AA map first. The last live capture is only a fallback.
    let testImg = null;
    try { testImg = decodePNG(fs.readFileSync(path.join(__dirname, 'preview-test.png'))); } catch (e) { log('preview-test.png not loaded: ' + e.message); }
    function previewStart() {
        preview.active = true; preview.until = Date.now() + PREVIEW_TIMEOUT_MS; preview.dirty = true; preview.shown = false;
        preview.img = testImg || lastImg;
        log('>> preview on: target ' + a.target + ' ' + JSON.stringify(dstRect()) + ', picture ' + (testImg ? 'test image' : preview.img ? 'last capture' : 'NONE'));
    }
    function previewStop(why) {
        if (!preview.active) return;
        preview.active = false; preview.img = null;
        log('>> preview off (' + why + ')');
        if (hub) hub.status();
    }

    // 0.4.0: overlay sample collection (off unless turned on in the Center app / overlay.json)
    let sampler = null;
    try {
        const { OverlaySampler } = require('./overlay-sampler');
        sampler = new OverlaySampler({ log: log, encodePNG: encodePNG, configPath: a.overlayConfig, onChange: () => { if (hub) hub.status(); } });
    } catch (e) { log('overlay sampler not loaded: ' + (e.message || e)); }

    const ctl = { enabled: true };
    let fmtState = null, regionResult = null, cropMode = null;
    const gate = a.gate ? (a.aaGate ? startAaGate : startGate)(a.gateInitial !== 'menu', log, (front, o) => {
        log('>> screenOwner=' + o + ' -> ' + (front ? 'AA front' : 'hide'));
        if (front) previewStop('Android Auto in front');
        if (hub) hub.status();
    }) : { front: true, guidance: null, ok: false };
    const aaObs = a.aaObserve ? startAaGate(true, log, (front, o) => log('>> AA observe: front=' + front + ' (' + o + ')')) : null;

    function ctlStatus() {
        const live = ctl.enabled && gate.front && (!a.requireFormat || fmtState === true);
        const d = dstRect();
        return {
            ev: 'status',
            state: !ctl.enabled ? 'off' : preview.active ? (preview.img ? 'preview' : 'preview_nosnap') : hold.holding ? 'holding' : live && shownState ? 'on' : 'standby',
            mode: preview.active ? 'preview' : 'mirror',
            note: 'Android Auto map only, while it is in front',
            enabled: ctl.enabled, carplay: !!gate.front, guidance: gate.guidance, format: fmtState, holding: hold.holding,
            preview: { active: preview.active, timeoutSec: 60, remainingSec: preview.active ? Math.max(0, Math.ceil((preview.until - Date.now()) / 1000)) : 0, hasSnapshot: !!lastImg },
            rect: d, out: layer ? layer.out : outSize(d),
            adjust: a.adjust || { zoom: 1.0, panX: 0, panY: 0 },
            source: a.regionSource, target: a.target, nativeSlot: a.rect === null, regionResult: regionResult,
            overlay: sampler ? sampler.status() : null
        };
    }
    function setRegion(rect, adjust, target) {
        if (target === 'map' || target === 'panel') a.target = target;
        if (rect === null && target) a.rect = null;
        else if (rect) { const r = alignRect(rect); if (r) a.rect = r; }
        if (adjust) a.adjust = { zoom: Math.max(0.5, Math.min(4.0, +adjust.zoom || 1.0)), panX: +adjust.panX || 0, panY: +adjust.panY || 0 };
        preview.dirty = true;
    }
    hub = a.control ? startControl(a.ctlSock, ctlStatus, (m, sock) => {
        const cmd = (m && m.cmd) || '';
        if (cmd === 'enable') { ctl.enabled = true; log('>> control: enable'); }
        else if (cmd === 'disable') { ctl.enabled = false; previewStop('disabled'); hold.has = false; hold.buf = null; hold.holding = false; log('>> control: disable'); }
        else if (cmd === 'preview_enter' || cmd === 'enter_preview' || cmd === 'preview_start') { if (!gate.front) previewStart(); setRegion(m.rect, m.adjust, m.target); }
        else if (cmd === 'preview_exit' || cmd === 'exit_preview' || cmd === 'preview_stop') previewStop('cmd');
        else if (cmd === 'preview_region') {
            setRegion(m.rect, m.adjust, m.target);
            if (!gate.front && !preview.active) previewStart();
            else if (preview.active) preview.until = Date.now() + PREVIEW_TIMEOUT_MS;
            else log('preview ignored: Android Auto counted as in front (screenOwner gate)');
        } else if (cmd === 'save_region') {
            if (m.rect !== undefined || m.adjust || m.target) setRegion(m.rect, m.adjust, m.target);
            const ok = saveUserRegion({ target: a.target, rect: a.rect, adjust: a.adjust }, a.userRegionPath);
            regionResult = { id: m.id || null, ok: ok };
            if (ok) a.regionSource = 'user:' + (a.userRegionPath || USER_REGION_PATH);
            log('>> control: save region ' + (ok ? 'ok' : 'FAILED') + ' ' + a.target + ' ' + JSON.stringify(a.rect));
            resizeWanted = true;
            previewStop('saved');
        } else if (cmd === 'reset_region') {
            try { fs.unlinkSync(a.userRegionPath || USER_REGION_PATH); } catch (e) {}
            const fresh = resolveRegion(parseArgs(rawArgv), rawArgv);
            a.target = fresh.target; a.rect = fresh.rect; a.crop = fresh.crop; a.cropNav = fresh.cropNav;
            a.fit = fresh.fit; a.scale = fresh.scale; a.adjust = fresh.adjust; a.regionSource = fresh.regionSource;
            resizeWanted = true; preview.dirty = true;
            log('>> control: reset region ' + a.target + ' ' + JSON.stringify(a.rect));
        } else if (cmd === 'sample_on' || cmd === 'sample_off') {
            if (sampler) sampler.setEnabled(cmd === 'sample_on');
        } else if (cmd === 'set_provider') {
            if (sampler) sampler.setProvider(String(m.provider || ''));
        } else if (cmd === 'sample_flush') {
            if (sampler) sampler.flush(() => { if (hub) hub.status(); });
        } else if (cmd === 'get_config' || cmd === 'get_snapshot') { try { sock.write(JSON.stringify(ctlStatus()) + '\n'); } catch (e) {} }
        if (hub) hub.status();
    }, log) : null;

    log('ker-aa-map: ' + a.target + ' ' + JSON.stringify(dstRect()) + ', crop ' + [a.crop.x, a.crop.y, a.crop.w, a.crop.h].join(',') +
        ', ' + a.fit + '/' + a.scale + ', ' + a.fps + ' fps, gate ' + (a.gate ? (a.aaGate ? 'AA' : 'CarPlay') : 'OFF') +
        ', format ' + (a.requireFormat ? 'on' : 'OFF') + ', hold-last ' + (a.holdLast ? 'on' : 'OFF') + ', region ' + a.regionSource);
    cr.connect();

    let stopped = false, t0 = Date.now(), sent = 0;
    const endOnce = () => { stopped = true; cr.close(); process.exit(0); };
    function next(ms) { if (!stopped) setTimeout(tick, Math.max(0, ms)); }
    function tick() {
        if (stopped) return;
        if (resizeWanted) { resizeWanted = false; ensureLayer(true); }
        if (!ctl.enabled) { hold.has = false; hold.buf = null; hold.holding = false; apply(false); return next(400); }

        if (preview.active) {
            if (Date.now() >= preview.until) { previewStop('timeout 60 s'); apply(false); return next(200); }
            // the layer is a video layer: one lone frame may not stay up, so the picture is re-sent once a second
            if (preview.img && !preview.dirty && Date.now() - preview.sentAt >= PREVIEW_REPUSH_MS) preview.dirty = true;
            if (preview.dirty && preview.img) {
                let ok = false;
                try { ok = send(preview.img); } catch (e) { sendFail = e.message; }
                if (ok) {
                    preview.dirty = false; preview.sentAt = Date.now();
                    if (!preview.shown) { preview.shown = true; log('>> preview shown ' + JSON.stringify(layer.dst) + ' out ' + layer.out.w + 'x' + layer.out.h); }
                } else if (Date.now() - preview.failLogAt >= 5000) {
                    preview.failLogAt = Date.now();
                    log('preview not sent: ' + (sendFail || '?') + ' (retrying)');
                }
            }
            return next(preview.dirty ? 300 : 150);
        }

        if (!(gate.front && (!a.requireGuidance || gate.guidance !== false))) {
            keepOrHide(gate.front ? 'guidance' : 'Android Auto not in front');
            if (a.snapUsb && Date.now() - snap.last >= a.snapUsb * 1000) {
                return grab(a, (e2, img2) => { if (!e2) snapUsb(a, img2, 'hidden'); next(400); });
            }
            return next(400);
        }

        const t = Date.now();
        grab(a, (err, img) => {
            if (stopped) return;
            if (err) {
                log('captura falhou: ' + (err.message || err));
                keepOrHide('capture failed');
                if (a.once) return endOnce();
                return next(500);
            }
            if (!ctl.enabled || !gate.front || preview.active) return next(0);
            lastImg = img;
            snapUsb(a, img, 'shown' + (aaObs ? '_aa' + (aaObs.front ? 1 : 0) : ''));
            if (sampler && sampler.enabled) {
                try { sampler.onFrame(img, { guidance: gate.guidance }); } catch (e) { log('overlay sampler failed: ' + (e.message || e)); }
            }
            if (a.requireFormat) {
                const d = detectDashboard(img, a.fmt);
                if (d.dashboard !== fmtState) { fmtState = d.dashboard; log('>> formato ' + (d.dashboard ? 'map' : 'other') + ' -> ' + (d.dashboard ? 'live' : 'hold/hide')); if (hub) hub.status(); }
                if (!d.dashboard) { keepOrHide('not the map'); if (a.once) return endOnce(); return next(a.fmtInterval); }
            }
            hold.holding = false;
            try {
                const mode = gate.guidance === true ? 'nav' : 'free';
                if (mode !== cropMode) { cropMode = mode; const c = activeCrop(); log('>> crop ' + mode + ' ' + [c.x, c.y, c.w, c.h].join(',')); }
                if (send(img)) sent++;
                if (a.verbose || (sent && sent % Math.max(1, Math.round(a.fps * 30)) === 0))
                    log('frame ' + sent + ' (' + (Date.now() - t) + ' ms, ' + (sent / ((Date.now() - t0) / 1000)).toFixed(1) + ' fps avg)');
            } catch (e) { log('processamento falhou: ' + e.message); }
            if (a.once) return endOnce();
            next(a.interval - (Date.now() - t));
        });
    }
    tick();

    const end = () => {
        stopped = true; try { if (ref) cr.set(ref, { visible: false }); } catch (e) {} cr.close();
        // write what is still queued for the USB stick (at most 3 s), then exit
        let exited = false; const quit = () => { if (!exited) { exited = true; process.exit(0); } };
        if (sampler && sampler.queue.length) { sampler.flush(quit); setTimeout(quit, 3000); }
        else setTimeout(quit, 150);
    };
    process.on('SIGINT', end);
    process.on('SIGTERM', end);
}

if (require.main === module) main();
module.exports = {
    decodePNG, encodePNG, readRaw, processImage, detectDashboard, satPct,
    isWeatherWidget, navBlueFrac, regionWarmMad, rightCells, snapUsb, snapSig
};
