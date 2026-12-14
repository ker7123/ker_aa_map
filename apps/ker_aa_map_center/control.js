// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const EventEmitter = require('events');
const net = require('net');

const DEFAULT_SOCK = '/dev/shm/ker-aa-map/ctl.sock';
const RECONNECT_MS = 2000;
const RESET_CONFIRM_MS = 3000;

// Positions are cluster (panel, 1920x720) coordinates. Only 'BMW 순정 슬롯' uses BMW's own map target
// (native, no rect). Moving or resizing always works on the panel target: a rect sent with target 'map'
// is measured inside BMW's map slot, which is why X/Y/W/H edits did not land where the app showed them.
const NATIVE_START = { x: 416, y: 120, w: 1088, h: 480 };   // first custom rect after the BMW slot
const PRESETS = [
    { name: 'BMW 순정 슬롯', target: 'map', native: true, rect: { x: 0, y: 0, w: 1088, h: 480 } },
    { name: 'KER 계기판 지도 칸', target: 'panel', rect: { x: 551, y: 214, w: 504, h: 304 } },
    { name: '커스텀 와이드', target: 'panel', rect: { x: 480, y: 150, w: 960, h: 420 } },
    { name: '커스텀 컴팩트', target: 'panel', rect: { x: 640, y: 200, w: 640, h: 320 } }
];

function clamp(v, lo, hi) {
    return v < lo ? lo : (v > hi ? hi : v);
}

function alignRect(r) {
    const w = (clamp(Math.floor(+r.w || 0), 120, 1920) >> 2) << 2;
    const h = (clamp(Math.floor(+r.h || 0), 80, 720) >> 1) << 1;
    const x = clamp(Math.floor(+r.x || 0), 0, Math.max(0, 1920 - w));
    const y = clamp(Math.floor(+r.y || 0), 0, Math.max(0, 720 - h));
    return { x: x, y: y, w: w, h: h };
}

function round2(n) {
    return Math.round(n * 100) / 100;
}

class AaMapControl extends EventEmitter {
    constructor(opts) {
        super();
        opts = opts || {};
        this._log = opts.log || console;
        this._sockPath = opts.sockPath || DEFAULT_SOCK;
        this._sock = null;
        this._buf = '';
        this._open = false;
        this._reconnectTimer = null;

        this._connected = false;
        this._state = 'unknown';
        this._enabled = true;
        this._source = '-';
        this._rect = { x: 0, y: 0, w: 1088, h: 480 };
        this._adjust = { zoom: 1.0, panX: 0, panY: 0 };
        this._dirty = false;
        this._target = 'map'; this._native = false; this._savePending = null; this._seq = 0;
        this._overlay = null;   // 0.1.8: overlay sampler status from the service (null = old service)

        this._tab = 'rect';     // 'rect' | 'adjust'
        this._coarse = false;   // false=미세, true=크게
        this._presetIdx = 0;    // 다음 프리셋: 와이드(960x420)
        this._resetArmAt = 0;
        this._note = '대기 중';
    }

    open() {
        if (this._open) return;
        this._open = true;
        this._connect();
        this.emit('change');
    }

    close() {
        this._open = false;
        if (this._reconnectTimer) {
            clearTimeout(this._reconnectTimer);
            this._reconnectTimer = null;
        }
        if (this._sock) {
            try { this._sock.destroy(); } catch (e) {}
            this._sock = null;
        }
        this._connected = false;
    }

    _connect() {
        if (!this._open || this._sock) return;
        const sock = net.createConnection(this._sockPath);
        this._sock = sock;
        this._buf = '';

        sock.on('connect', () => {
            if (this._sock !== sock) return;
            this._connected = true;
            this._note = '소켓 연결됨';
            this._send({ cmd: 'get_config' });
            this.emit('change');
        });

        sock.on('data', (chunk) => {
            if (this._sock !== sock) return;
            this._buf += chunk;
            let idx;
            while ((idx = this._buf.indexOf('\n')) >= 0) {
                const line = this._buf.slice(0, idx).trim();
                this._buf = this._buf.slice(idx + 1);
                if (!line) continue;
                try { this._onMessage(JSON.parse(line)); } catch (e) {}
            }
        });

        sock.on('error', (err) => {
            if (this._log && this._log.warn) {
                this._log.warn('ctl.sock error: ' + (err && err.message));
            }
        });

        sock.setEncoding('utf8');
        sock.on('close', () => {
            if (this._sock !== sock) return;
            this._sock = null;
            this._connected = false; this._savePending = null;
            this._note = '본체 연결 끊김 (재연결 대기)';
            this.emit('change');
            if (this._open && !this._reconnectTimer) {
                this._reconnectTimer = setTimeout(() => {
                    this._reconnectTimer = null;
                    this._connect();
                }, RECONNECT_MS);
            }
        });
    }

    _send(obj) {
        if (!this._sock || !this._connected) {
            this._note = '본체 미연결 상태';
            this.emit('change');
            return false;
        }
        try {
            this._sock.write(JSON.stringify(obj) + '\n');
            return true;
        } catch (e) {
            this._note = '전송 실패: ' + (e && e.message);
            this.emit('change');
            return false;
        }
    }

    _onMessage(m) {
        if (!m || typeof m !== 'object') return;
        if (typeof m.state === 'string') this._state = m.state;
        if (typeof m.enabled === 'boolean') this._enabled = m.enabled;
        if (typeof m.source === 'string') this._source = m.source;
        if (m.overlay && typeof m.overlay === 'object') this._overlay = m.overlay;
        if (this._savePending && m.regionResult && m.regionResult.id === this._savePending) {
            this._savePending = null; this._dirty = !m.regionResult.ok;
            this._note = m.regionResult.ok ? '설정 저장 완료' : '설정 저장 실패 · 다시 시도';
        }
        if (!this._dirty) {
            if (m.target === 'map' || m.target === 'panel') this._target = m.target;
            if (typeof m.nativeSlot === 'boolean') this._native = m.nativeSlot;
            if (m.rect && typeof m.rect === 'object') this._rect = alignRect(m.rect);
            if (m.adjust && typeof m.adjust === 'object') {
                this._adjust = {
                    zoom: round2(clamp(+m.adjust.zoom || 1.0, 0.5, 4.0)),
                    panX: Math.round(+m.adjust.panX || 0),
                    panY: Math.round(+m.adjust.panY || 0)
                };
            }
        }
        this.emit('change');
    }

    _sendPreview(note) {
        this._dirty = true;
        this._note = note;
        this._send({ cmd: 'preview_region', target: this._target, rect: this._native ? null : this._rect, adjust: this._adjust });
        this.emit('change');
    }

    pressButton(idx) {
        if (!this._connected && idx !== 1 && idx !== 2) return;
        const now = Date.now();
        if (idx !== 11) this._resetArmAt = 0;
        if (this._savePending && idx >= 3) return;

        if (idx === 0) {
            const cmd = this._enabled ? 'disable' : 'enable';
            this._note = this._enabled ? '미러링 끄기 요청' : '미러링 켜기 요청';
            this._send({ cmd: cmd });
            this.emit('change');
            return;
        }
        if (idx === 1) {
            this._tab = (this._tab === 'rect') ? 'adjust' : 'rect';
            this._note = (this._tab === 'rect') ? '영역 조절 모드' : '확대 · 프리셋 모드';
            this.emit('change');
            return;
        }
        if (idx === 2) {
            this._coarse = !this._coarse;
            this._note = this._coarse ? '조절 단위: 크게' : '조절 단위: 미세';
            this.emit('change');
            return;
        }
        if (idx === 12) {
            const on = !!(this._overlay && this._overlay.sample && this._overlay.sample.enabled);
            this._note = on ? '샘플 수집 끄기 요청' : '샘플 수집 켜기 요청 (USB 메모리 필요)';
            this._send({ cmd: on ? 'sample_off' : 'sample_on' });
            this.emit('change');
            return;
        }
        if (idx === 13) {
            const ov = this._overlay, list = (ov && ov.providers) || [];
            if (!list.length) return;
            const cur = list.findIndex((p) => p.id === ov.provider);
            const next = list[(cur + 1) % list.length];
            this._overlay = Object.assign({}, ov, { provider: next.id, providerName: next.name, providerStatus: next.status });
            this._note = '샘플 대상 지도 앱: ' + next.name;
            this._send({ cmd: 'set_provider', provider: next.id });
            this.emit('change');
            return;
        }
        if (idx === 3) {
            const id = String(Date.now()) + '-' + (++this._seq);
            this._savePending = id;
            if (this._send({ cmd: 'save_region', id: id, target: this._target, rect: this._native ? null : this._rect, adjust: this._adjust })) {
                this._note = '설정 저장 요청';
            } else this._savePending = null;
            this.emit('change');
            return;
        }

        if (this._tab === 'rect') {
            if (this._native || this._target !== 'panel') {
                this._rect = alignRect(this._native ? NATIVE_START : this._rect);
                this._target = 'panel';
                this._native = false;
            }
            const xyStep = this._coarse ? 20 : 2;
            const wStep = this._coarse ? 20 : 4;
            const hStep = this._coarse ? 20 : 2;
            const r = Object.assign({}, this._rect);

            if (idx === 4) r.x -= xyStep;
            else if (idx === 5) r.x += xyStep;
            else if (idx === 6) r.y -= xyStep;
            else if (idx === 7) r.y += xyStep;
            else if (idx === 8) r.w -= wStep;
            else if (idx === 9) r.w += wStep;
            else if (idx === 10) r.h -= hStep;
            else if (idx === 11) r.h += hStep;

            this._rect = alignRect(r);
            this._sendPreview('영역 미리보기 반영');
            return;
        }

        const zStep = this._coarse ? 0.20 : 0.05;
        const pStep = this._coarse ? 30 : 5;
        const adj = Object.assign({}, this._adjust);

        if (idx === 4) {
            adj.zoom = round2(clamp(adj.zoom - zStep, 0.5, 4.0));
            this._adjust = adj;
            this._sendPreview('Zoom ' + adj.zoom.toFixed(2) + 'x');
        } else if (idx === 5) {
            adj.zoom = round2(clamp(adj.zoom + zStep, 0.5, 4.0));
            this._adjust = adj;
            this._sendPreview('Zoom ' + adj.zoom.toFixed(2) + 'x');
        } else if (idx === 6) {
            adj.panX = clamp(adj.panX - pStep, -600, 600);
            this._adjust = adj;
            this._sendPreview('PanX ' + adj.panX + 'px');
        } else if (idx === 7) {
            adj.panX = clamp(adj.panX + pStep, -600, 600);
            this._adjust = adj;
            this._sendPreview('PanX ' + adj.panX + 'px');
        } else if (idx === 8) {
            adj.panY = clamp(adj.panY - pStep, -400, 400);
            this._adjust = adj;
            this._sendPreview('PanY ' + adj.panY + 'px');
        } else if (idx === 9) {
            adj.panY = clamp(adj.panY + pStep, -400, 400);
            this._adjust = adj;
            this._sendPreview('PanY ' + adj.panY + 'px');
        } else if (idx === 10) {
            const p = PRESETS[this._presetIdx % PRESETS.length];
            this._presetIdx = (this._presetIdx + 1) % PRESETS.length;
            this._target = p.target; this._native = !!p.native;
            this._rect = alignRect(p.rect);
            this._adjust = { zoom: 1.0, panX: 0, panY: 0 };
            this._sendPreview('프리셋 적용: ' + p.name);
        } else if (idx === 11) {
            if (!this._resetArmAt || (now - this._resetArmAt) > RESET_CONFIRM_MS) {
                this._resetArmAt = now;
                this._note = '초기화하려면 3초 내 다시 누르세요';
                this.emit('change');
            } else {
                this._resetArmAt = 0;
                this._dirty = false;
                this._note = '기본값/테마로 초기화됨';
                this._send({ cmd: 'reset_region' });
                this.emit('change');
            }
        }
    }

    _shortSource() {
        if (!this._source) return '-';
        if (this._source.indexOf('user:') === 0) return '사용자';
        if (this._source.indexOf('theme:') === 0) return '테마';
        if (this._source.indexOf('default:') === 0) return '순정기본';
        return this._source;
    }

    viewModel() {
        const ok = this._connected;
        const r = this._rect;
        const a = this._adjust;
        const dirtyMark = this._dirty ? ' *' : '';
        const stepLabel = this._coarse ? '크게' : '미세';

        const lines = [
            'AA Map: ' + (ok ? (this._enabled ? 'ON (' + this._state + ')' : 'OFF') : '연결 안 됨') +
                ' | 출처: ' + this._shortSource(),
            '영역: X ' + r.x + '  Y ' + r.y + '  W ' + r.w + '  H ' + r.h + dirtyMark,
            '화면: Zoom ' + a.zoom.toFixed(2) + 'x  PanX ' + a.panX + '  PanY ' + a.panY,
            '모드: ' + (this._tab === 'rect' ? '[영역 조절]' : '[확대 · 프리셋]') + '  단위: ' + stepLabel,
            this._note
        ];

        const fixed = [
            { text: this._enabled ? '미러링 끄기 (ON)' : '미러링 켜기 (OFF)', enabled: ok },
            { text: this._tab === 'rect' ? '모드: 확대·프리셋 >' : '모드: 영역 조절 >', enabled: true },
            { text: '단위: ' + stepLabel, enabled: true },
            { text: this._dirty ? '* 설정 저장' : '설정 저장', enabled: ok }
        ];

        let dynamic;
        if (this._tab === 'rect') {
            const xy = this._coarse ? 20 : 2;
            const ws = this._coarse ? 20 : 4;
            const hs = this._coarse ? 20 : 2;
            dynamic = [
                { text: 'X -' + xy, enabled: ok },
                { text: 'X +' + xy, enabled: ok },
                { text: 'Y -' + xy, enabled: ok },
                { text: 'Y +' + xy, enabled: ok },
                { text: 'W -' + ws, enabled: ok },
                { text: 'W +' + ws, enabled: ok },
                { text: 'H -' + hs, enabled: ok },
                { text: 'H +' + hs, enabled: ok }
            ];
        } else {
            const zs = this._coarse ? '0.20' : '0.05';
            const ps = this._coarse ? 30 : 5;
            const nextPreset = PRESETS[this._presetIdx % PRESETS.length].name;
            const resetArmed = this._resetArmAt && (Date.now() - this._resetArmAt) <= RESET_CONFIRM_MS;
            dynamic = [
                { text: 'Zoom -' + zs, enabled: ok },
                { text: 'Zoom +' + zs, enabled: ok },
                { text: 'PanX -' + ps, enabled: ok },
                { text: 'PanX +' + ps, enabled: ok },
                { text: 'PanY -' + ps, enabled: ok },
                { text: 'PanY +' + ps, enabled: ok },
                { text: '프리셋: ' + nextPreset, enabled: ok },
                { text: resetArmed ? '초기화 확인!' : '기본값 초기화', enabled: ok }
            ];
        }

        const ov = this._overlay, sm = ov && ov.sample;
        const sampleText = !ov ? '샘플 (본체 구버전)'
            : sm.enabled ? (sm.full ? '샘플 가득 참' : '수집 중 ' + (sm.saved + sm.pending) + '장')
            : '샘플 수집';
        const sample = { text: sampleText, enabled: ok && !!ov && ov.providerStatus !== 'planned' };
        const mapApp = { text: '지도 앱: ' + (ov ? ov.providerName : '—'), enabled: ok && !!(ov && ov.providers && ov.providers.length) };

        return {
            lines: lines, buttons: fixed.concat(dynamic, [sample, mapApp]),
            sampling: !!(sm && sm.enabled), sampleUsb: sm ? sm.usb : null,
            connected: ok, state: this._state, enabled: this._enabled,
            source: this._shortSource(), note: this._note, dirty: this._dirty,
            native: this._native, target: this._target,
            rect: { ...r }, adjust: { ...a }, tab: this._tab, coarse: this._coarse
        };
    }
}

module.exports = { AaMapControl };
