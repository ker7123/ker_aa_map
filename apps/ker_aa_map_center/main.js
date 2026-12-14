// SPDX-License-Identifier: GPL-3.0-or-later
'use strict';

const mgu = require('./kit/mgu');
const { AaMapControl } = require('./control');

const WIDTH = 1600;
const HEIGHT = 520;
const UI = {
    bg: '#211d1b', panel: '#2d2724', editor: '#302925', border: '#59504a',
    neutral: '#3b3938', text: '#fff5e9', dim: '#c7b7ab', accent: '#e08003',
    accentText: '#21170e', accentFill: '#493220', muted: '#9e9086'
};
const STATES = {
    off: '꺼짐', on: '미러링 중', standby: '지도 연결 대기',
    holding: '마지막 화면 유지', preview: '미리보기 중',
    preview_nosnap: '미리보기: 지도 사진 없음'
};

function label(cv, text, x, y, size, tint = UI.text, align = 'left') {
    cv.text(String(text), x, y, size, tint, { font: 'label', align });
}

function button(cv, key, x, y, w, h, text, action, active) {
    cv.roundRect(x, y, w, h, 8, active ? UI.accent : UI.neutral);
    cv.strokeRoundRect(x, y, w, h, 8, 2, active ? UI.accent : UI.border);
    label(cv, text, x + w / 2, y + h / 2 + 8, 24,
        active ? UI.accentText : action ? UI.text : UI.muted, 'center');
    if (action) cv.target(x, y, w, h, action, key, 8);
}

function drawStatus(cv, model, action) {
    cv.roundRect(32, 94, 516, 406, 14, UI.panel);
    cv.circle(61, 128, 5, model.connected && model.enabled ? UI.accent : UI.muted);
    label(cv, model.connected ? STATES[model.state] || '상태 확인 중' : '서비스 연결 대기',
        76, 136, 25);
    label(cv, model.connected ? model.source : '—', 520, 135, 20, UI.dim, 'right');
    cv.line(56, 154, 524, 154, 1, UI.border);
    label(cv, '계기판 출력 영역', 56, 186, 22);
    label(cv, '1920 × 720', 520, 186, 20, UI.dim, 'right');

    const x = 90, y = 203;
    const w = 400, h = 150;
    const scale = w / 1920;
    cv.roundRect(x, y, w, h, 6, UI.bg);
    for (let col = 1; col < 4; col++) cv.line(x + col * 100, y, x + col * 100, y + h, 1, UI.border);
    cv.line(x, y + h / 2, x + w, y + h / 2, 1, UI.border);
    cv.strokeRoundRect(x, y, w, h, 6, 1, UI.border);
    if (model.connected && model.native) {
        label(cv, 'BMW 순정 지도 칸', x + w / 2, y + h / 2 + 8, 22, UI.dim, 'center');
    } else if (model.connected) {
        const rect = model.rect;
        const rx = x + Math.round(rect.x * scale);
        const ry = y + Math.round(rect.y * scale);
        const rw = Math.round((rect.x + rect.w) * scale) + x - rx;
        const rh = Math.round((rect.y + rect.h) * scale) + y - ry;
        cv.roundRect(rx, ry, rw, rh, 4, UI.accentFill);
        cv.strokeRoundRect(rx, ry, rw, rh, 4, 2, UI.accent);
    }

    const r = model.rect;
    label(cv, !model.connected ? '—' : model.native ? '순정 칸 (BMW)' : r.w + ' × ' + r.h + ' px', 56, 385, 23);
    label(cv, model.connected && !model.native ? 'X ' + r.x + '   Y ' + r.y : '—', 520, 385, 20, UI.dim, 'right');
    button(cv, 'power', 56, 416, 226, 60,
        model.connected && model.enabled ? '미러링 끄기' : '미러링 켜기',
        action(0), model.connected && !model.enabled);
    // 0.1.8: overlay sample collection (crops of the sign column / highway card to the USB stick)
    button(cv, 'sample', 298, 416, 226, 60, model.buttons[12].text, action(12), model.sampling);
}

function drawEditor(cv, model, action) {
    cv.roundRect(564, 94, 1004, 406, 14, UI.editor);
    const region = model.tab === 'rect';
    button(cv, 'region', 588, 111, 198, 53, '위치 · 크기', region ? null : action(1), region);
    button(cv, 'adjust', 798, 111, 222, 53, '확대 · 프리셋', region ? action(1) : null, !region);
    button(cv, 'step', 1317, 111, 227, 53, model.coarse ? '단위 · 크게' : '단위 · 미세', action(2));
    cv.line(588, 180, 1544, 180, 1, UI.border);

    const r = model.rect, a = model.adjust;
    const fields = region ? [
        ['가로 위치 · X', r.x + ' px'], ['세로 위치 · Y', r.y + ' px'],
        ['너비 · W', r.w + ' px'], ['높이 · H', r.h + ' px']
    ] : [
        ['확대 배율', a.zoom.toFixed(2) + '×'], ['가로 이동', a.panX + ' px'], ['세로 이동', a.panY + ' px']
    ];
    fields.forEach(([name, value], i) => {
        const x = 588 + (i % 2) * 486;
        const y = 195 + Math.floor(i / 2) * 108;
        cv.roundRect(x, y, 470, 92, 9, UI.panel);
        label(cv, name, x + 16, y + 29, 19, UI.dim);
        label(cv, model.connected ? value : '—', x + 16, y + 67, 29);
        const minus = 4 + i * 2;
        [minus, minus + 1].forEach((index, offset) => {
            const step = model.buttons[index].text.split(' ').pop();
            button(cv, 'edit-' + index, x + 252 + offset * 103, y + 18, 94, 56, step, action(index));
        });
    });
    if (!region) {
        const reset = model.buttons[11].text === '초기화 확인!';
        button(cv, 'preset', 1074, 303, 470, 42, model.buttons[10].text, action(10));
        button(cv, 'reset', 1074, 353, 470, 42, model.buttons[11].text, action(11), reset);
    }
    cv.line(588, 416, 1544, 416, 1, UI.border);
    label(cv, model.connected ? model.note : '서비스에 자동으로 다시 연결합니다',
        588, 462, 21, UI.dim);
    // 0.1.8: which map app the samples are for (Naver / Kakao / TMAP)
    button(cv, 'mapapp', 1074, 431, 227, 53, model.buttons[13].text, action(13));
    button(cv, 'save', 1317, 431, 227, 53, model.dirty ? '변경 사항 저장' : '설정 저장',
        action(3), model.connected && model.dirty);
}

mgu.run({
    start(ctx) {
        const control = new AaMapControl();
        control.open();
        ctx.loop('MAIN', 4, () => {
            const cv = ctx.canvas(WIDTH, HEIGHT).clear(UI.bg);
            if (!cv.own) {
                label(cv, '터치 입력을 지원하는 MGU 렌더러가 필요합니다', WIDTH / 2, 258, 32, UI.text, 'center');
                return ctx.ui.image('MAIN_GFX', cv);
            }
            const model = control.viewModel();
            const action = index => model.buttons[index].enabled ? () => control.pressButton(index) : null;
            label(cv, 'KER AA Map', 32, 55, 38);
            cv.line(32, 76, 1568, 76, 1, UI.border);
            cv.fillRect(32, 75, 124, 3, UI.accent);
            drawStatus(cv, model, action);
            drawEditor(cv, model, action);
            return ctx.ui.image('MAIN_GFX', cv);
        });
    }
});
