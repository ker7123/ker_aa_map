// SPDX-License-Identifier: MPL-2.0
// Map-app profiles for overlay extraction (ker7123).
//
// Each profile says where one navigation app draws its overlays on the centre screen
// (Android Auto, split layout: AA icon rail + map + media card, 1920x720 capture).
// Mirroring itself does not depend on this file: it copies whatever app is on screen.
// Only overlay extraction (speed / camera / warning signs / highway card) needs a profile,
// so an app without a profile still mirrors, it just cannot be extracted yet.
//
// status: 'sampling'  -> regions are first guesses, sample collection allowed, no extraction yet
//         'ready'     -> regions and masks checked on driving samples (stage 2)
//         'planned'   -> listed so the user can see it is coming; nothing is enabled
// A profile has either regions.signs (fixed sign column, cut as a whole) or regions.signSearch
// (area searched for sign-like shapes; only the boxes around them are cut).
'use strict';

const PROVIDERS = {
    naver: {
        name: '네이버 지도',
        status: 'sampling',
        // AA map area of Naver Map (docs/AA-MAP-NOTES.md, originals from 2026-12-08)
        mapArea: { x: 127, y: 17, w: 1145, h: 686 },
        regions: {
            // current speed, speed limit, camera and warning signs, progress bar (right column)
            signs: { x: 1062, y: 17, w: 184, h: 686 },
            // where the large highway junction / lane card is searched (right part of the map).
            // Position not measured yet: driving samples decide the real box.
            cardSearch: { x: 600, y: 17, w: 672, h: 686 }
        }
    },
    // Kakao / TMAP: where their signs sit is not known yet, so the whole AA map area is searched
    // for sign-like shapes (signSearch) instead of cutting a fixed column. The AA map area is the
    // frame Android Auto gives every navigation app, so it is the same box as Naver's.
    kakao: {
        name: '카카오내비',
        status: 'sampling',
        mapArea: { x: 127, y: 17, w: 1145, h: 686 },
        regions: { signSearch: { x: 127, y: 17, w: 1145, h: 686 }, cardSearch: { x: 127, y: 17, w: 1145, h: 686 } }
    },
    tmap: {
        name: '티맵',
        status: 'sampling',
        mapArea: { x: 127, y: 17, w: 1145, h: 686 },
        regions: { signSearch: { x: 127, y: 17, w: 1145, h: 686 }, cardSearch: { x: 127, y: 17, w: 1145, h: 686 } }
    }
};
const PROVIDER_ORDER = ['naver', 'kakao', 'tmap'];

const DEFAULT_PROVIDER = 'naver';

function getProvider(id) {
    return PROVIDERS[id] || null;
}

function canSample(id) {
    const p = getProvider(id);
    return !!(p && (p.status === 'sampling' || p.status === 'ready') && p.regions);
}

module.exports = { PROVIDERS, PROVIDER_ORDER, DEFAULT_PROVIDER, getProvider, canSample };
