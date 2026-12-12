'use strict';
const fs = require('fs');
const path = require('path');

const DEFAULT_CROP = { x: 127, y: 17, w: 1145, h: 686 };
const DEFAULT_ADJUST = { zoom: 1.0, panX: 0, panY: 0 };
const USER_REGION_PATH = '/var/opt/ker-aa-map/user-region.json';

function alignRect(r) {
    if (!r || typeof r !== 'object') return null;
    const w = (Math.max(4, Math.floor(+r.w || 0)) >> 2) << 2;
    const h = (Math.max(2, Math.floor(+r.h || 0)) >> 1) << 1;
    return { x: Math.floor(+r.x || 0), y: Math.floor(+r.y || 0), w: w, h: h };
}

function align4(n) {
    return (Math.max(4, Math.floor(+n || 0)) >> 2) << 2;
}

function calcTransferSize(crop, dst) {
    const cw = crop && crop.w > 0 ? crop.w : dst.w;
    const ch = crop && crop.h > 0 ? crop.h : dst.h;
    return {
        w: align4(Math.min(cw, dst.w)),
        h: align4(Math.min(ch, dst.h))
    };
}

function readJsonSafe(p) {
    if (!p) return null;
    try {
        if (!fs.existsSync(p)) return null;
        const text = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
        return JSON.parse(text);
    } catch (e) {
        return null;
    }
}

function saveUserRegion(cfg, userPath) {
    userPath = userPath || USER_REGION_PATH;
    try {
        const dir = path.dirname(userPath);
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir);
        }
        const data = {
            target: cfg.target === 'panel' ? 'panel' : cfg.target === 'hud' ? 'hud' : 'map',
            rect: cfg.rect ? alignRect(cfg.rect) : null,
            adjust: cfg.adjust ? {
                zoom: Math.max(0.5, Math.min(4.0, +(+cfg.adjust.zoom).toFixed(2) || 1.0)),
                panX: Math.round(+cfg.adjust.panX || 0),
                panY: Math.round(+cfg.adjust.panY || 0)
            } : Object.assign({}, DEFAULT_ADJUST)
        };
        const tmpPath = userPath + '.tmp';
        fs.writeFileSync(tmpPath, JSON.stringify(data, null, 2), 'utf8');
        fs.renameSync(tmpPath, userPath);
        return true;
    } catch (e) {
        return false;
    }
}

function applyLayer(dst, cfg) {
    if (!cfg || typeof cfg !== 'object') return;
    if (cfg.target === 'map' || cfg.target === 'panel' || cfg.target === 'hud') dst.target = cfg.target;
    if (cfg.rect === null) dst.rect = null;
    else if (cfg.rect && typeof cfg.rect === 'object') dst.rect = alignRect(cfg.rect);
    if (cfg.crop && typeof cfg.crop === 'object') {
        dst.crop = { x: +cfg.crop.x | 0, y: +cfg.crop.y | 0, w: +cfg.crop.w | 0, h: +cfg.crop.h | 0 };
        dst.cropNav = { x: dst.crop.x, y: dst.crop.y, w: dst.crop.w, h: dst.crop.h };
    }
    if (cfg.cropNav && typeof cfg.cropNav === 'object') {
        dst.cropNav = { x: +cfg.cropNav.x | 0, y: +cfg.cropNav.y | 0, w: +cfg.cropNav.w | 0, h: +cfg.cropNav.h | 0 };
    }
    if (cfg.fit) dst.fit = String(cfg.fit);
    if (cfg.scale) dst.scale = String(cfg.scale);
    if (cfg.adjust && typeof cfg.adjust === 'object') {
        dst.adjust = {
            zoom: Math.max(0.5, Math.min(4.0, +cfg.adjust.zoom || 1.0)),
            panX: +cfg.adjust.panX || 0,
            panY: +cfg.adjust.panY || 0
        };
    }
}

function resolveRegion(a, argv) {
    const has = (flag) => argv.indexOf(flag) !== -1;
    const base = {
        target: 'map',
        rect: null,
        crop: Object.assign({}, DEFAULT_CROP),
        cropNav: Object.assign({}, DEFAULT_CROP),
        fit: 'fill',
        scale: 'bilinear',
        adjust: Object.assign({}, DEFAULT_ADJUST)
    };
    const themePaths = [
        a.regionPath,
        '/dev/shm/ker-aa-map/region.json',
        '/var/opt/ker-aa-map/region.json',
        path.join(__dirname, 'region.json')
    ].filter(Boolean);
    let themeUsed = null;
    for (let i = 0; i < themePaths.length; i++) {
        const cfg = readJsonSafe(themePaths[i]);
        if (cfg) { applyLayer(base, cfg); themeUsed = themePaths[i]; break; }
    }
    const userPath = a.userRegionPath || USER_REGION_PATH;
    const userCfg = readJsonSafe(userPath);
    if (userCfg) applyLayer(base, userCfg);

    if (!has('--target')) a.target = base.target;
    if (!has('--rect')) a.rect = base.rect;
    else if (a.rect) a.rect = alignRect(a.rect);
    if (!has('--crop')) a.crop = base.crop;
    if (!has('--crop-nav')) a.cropNav = has('--crop') ? a.crop : base.cropNav;
    if (!has('--fit')) a.fit = base.fit;
    if (!has('--scale')) a.scale = base.scale;
    a.adjust = base.adjust;
    a.regionSource = userCfg ? ('user:' + userPath) : (themeUsed ? ('theme:' + themeUsed) : 'default:oem_map');
    return a;
}

function applyAdjust(crop, adjust) {
    if (!adjust) return crop;
    const z = Math.max(0.5, Math.min(4.0, +adjust.zoom || 1.0));
    const px = +adjust.panX || 0, py = +adjust.panY || 0;
    if (z === 1.0 && px === 0 && py === 0) return crop;
    const nw = Math.max(16, Math.round(crop.w / z));
    const nh = Math.max(16, Math.round(crop.h / z));
    const nx = Math.round(crop.x + (crop.w - nw) / 2 + px);
    const ny = Math.round(crop.y + (crop.h - nh) / 2 + py);
    return { x: nx, y: ny, w: nw, h: nh };
}

module.exports = { resolveRegion, applyAdjust, alignRect, calcTransferSize, saveUserRegion, USER_REGION_PATH };
