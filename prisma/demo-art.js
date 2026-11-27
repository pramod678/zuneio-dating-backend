/**
 * DEV ONLY: illustrated placeholder photos for synthetic demo members (seed-demo.js).
 * Flat drawings, never photographs of real people, each tagged "DEMO". Output is an
 * 800×1000 SVG (the app's 4:5 photo shape) that sharp turns into a JPEG.
 */

/** Small deterministic PRNG, so a demo member gets the same pictures on every run. */
export function seededRandom(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export const pick = (rng, list) => list[Math.floor(rng() * list.length)];

const BACKDROPS = [
  { top: '#EFE7FF', bottom: '#B7A0F2', ink: '#4B2E9E', accent: '#D944B8' },
  { top: '#FFE6EF', bottom: '#F3A1C4', ink: '#8E2A68', accent: '#6A2FD0' },
  { top: '#FFEBDD', bottom: '#F6AE86', ink: '#9A4A26', accent: '#D944B8' },
  { top: '#E0F7EF', bottom: '#8DD5BF', ink: '#1E6B5A', accent: '#6A2FD0' },
  { top: '#E2EEFF', bottom: '#8CB5EE', ink: '#2A4F95', accent: '#D944B8' },
  { top: '#FFF4DA', bottom: '#F1C46A', ink: '#8A5A12', accent: '#6A2FD0' },
];
const SKIN = ['#FCE0CC', '#F3C9A8', '#E8B48C', '#D69C6E', '#BF8350', '#A66B3D', '#8A552E', '#6B3F22'];
const HAIR = ['#1E1B26', '#2E2119', '#4A2F1F', '#6B4226', '#8C5A3C', '#B5835A', '#3B2A4F', '#6E6A78'];
const CLOTHES = ['#6A2FD0', '#D944B8', '#2F6FDB', '#1F9D8B', '#F2994A', '#EB5757', '#2D2A3E', '#F2C94C', '#FAFAFA'];
const MOUTH = '#8E3B5E';

const heart = (cx, cy, s, fill, extra = '') =>
  `<path d="M ${cx} ${cy + 0.35 * s} C ${cx - 0.9 * s} ${cy - 0.25 * s}, ${cx - 0.45 * s} ${cy - 0.95 * s}, ${cx} ${cy - 0.45 * s} C ${cx + 0.45 * s} ${cy - 0.95 * s}, ${cx + 0.9 * s} ${cy - 0.25 * s}, ${cx} ${cy + 0.35 * s} Z" fill="${fill}" ${extra}/>`;

function frame(rng, b, body) {
  const bubbles = Array.from({ length: 3 }, () => {
    const r = 60 + Math.floor(rng() * 120);
    return `<circle cx="${Math.floor(rng() * 800)}" cy="${Math.floor(rng() * 600)}" r="${r}" fill="#FFFFFF" opacity="${(0.12 + rng() * 0.14).toFixed(2)}"/>`;
  }).join('');
  return `<svg xmlns="http://www.w3.org/2000/svg" width="800" height="1000" viewBox="0 0 800 1000">
  <defs><linearGradient id="bg" x1="0" y1="0" x2="0.35" y2="1"><stop offset="0" stop-color="${b.top}"/><stop offset="1" stop-color="${b.bottom}"/></linearGradient></defs>
  <rect width="800" height="1000" fill="url(#bg)"/>
  ${bubbles}
  ${body}
  <g opacity="0.85"><rect x="32" y="928" width="124" height="42" rx="21" fill="#1A1230" opacity="0.45"/>
  <text x="94" y="956" font-family="Helvetica, Arial, sans-serif" font-size="20" font-weight="700" letter-spacing="4" fill="#FFFFFF" text-anchor="middle">DEMO</text></g>
</svg>`;
}

// ── Portraits ────────────────────────────────────────────────────────────────

const HAIR_BACK = {
  long: 'M 248 470 C 236 320 318 272 400 272 C 482 272 564 320 552 470 L 566 730 C 548 772 474 780 444 760 L 356 760 C 326 780 252 772 234 730 Z',
  bob: 'M 252 470 C 240 320 318 274 400 274 C 482 274 560 320 548 470 L 556 612 C 540 650 480 652 452 636 L 348 636 C 320 652 260 650 244 612 Z',
};
const HAIR_FRONT = {
  short: 'M 270 458 C 254 326 330 282 400 282 C 470 282 546 326 530 458 C 522 410 505 384 480 372 C 440 392 368 396 320 372 C 296 386 280 412 270 458 Z',
  swept: 'M 268 476 C 258 336 330 286 400 286 C 470 286 544 336 532 476 C 520 404 476 360 424 350 C 384 382 322 404 268 476 Z',
  buzz: 'M 276 432 C 270 334 335 298 400 298 C 465 298 530 334 524 432 C 500 394 455 376 400 376 C 345 376 300 394 276 432 Z',
};

function curlyTop(color) {
  const parts = [];
  for (let i = 0; i <= 12; i += 1) {
    const a = Math.PI * (1.02 + (i / 12) * 0.96);
    const x = 400 + Math.cos(a) * 138;
    const y = 450 + Math.sin(a) * 168;
    parts.push(`<circle cx="${x.toFixed(1)}" cy="${y.toFixed(1)}" r="${i % 2 ? 40 : 46}" fill="${color}"/>`);
  }
  return `${parts.join('')}<path d="M 280 430 C 280 330 340 300 400 300 C 460 300 520 330 520 430 C 490 392 450 380 400 380 C 350 380 310 392 280 430 Z" fill="${color}"/>`;
}

export function portraitSvg(rng, { gender }) {
  const b = pick(rng, BACKDROPS);
  const skin = pick(rng, SKIN);
  const hair = pick(rng, HAIR);
  const clothes = pick(rng, CLOTHES.filter((c) => c !== b.bottom));
  const styles = gender === 'man' ? ['short', 'buzz', 'curly', 'swept'] : gender === 'woman' ? ['long', 'bob', 'bun', 'curly', 'long'] : ['bob', 'curly', 'swept', 'long', 'short'];
  const style = pick(rng, styles);
  const glasses = rng() < 0.3;
  const earrings = gender !== 'man' ? rng() < 0.5 : rng() < 0.1;
  const beard = gender === 'man' && rng() < 0.4;

  const back = style === 'long' || style === 'bob' ? `<path d="${HAIR_BACK[style]}" fill="${hair}"/>` : '';
  let front;
  if (style === 'curly') front = curlyTop(hair);
  else if (style === 'bun') front = `<circle cx="400" cy="262" r="58" fill="${hair}"/><path d="${HAIR_FRONT.swept}" fill="${hair}"/>`;
  else if (style === 'long' || style === 'bob') front = `<path d="${HAIR_FRONT.swept}" fill="${hair}"/>`;
  else front = `<path d="${HAIR_FRONT[style]}" fill="${hair}" ${style === 'buzz' ? 'opacity="0.9"' : ''}/>`;

  const body = `
  ${back}
  <rect x="352" y="590" width="96" height="200" rx="40" fill="${skin}"/>
  <rect x="352" y="590" width="96" height="60" fill="#000000" opacity="0.08"/>
  <path d="M 112 1000 C 122 850 226 772 330 758 L 470 758 C 574 772 678 850 688 1000 Z" fill="${clothes}"/>
  <path d="M 342 758 Q 400 836 458 758 Z" fill="${skin}"/>
  <ellipse cx="274" cy="488" rx="22" ry="32" fill="${skin}"/>
  <ellipse cx="526" cy="488" rx="22" ry="32" fill="${skin}"/>
  <ellipse cx="400" cy="470" rx="128" ry="152" fill="${skin}"/>
  ${earrings ? `<circle cx="272" cy="526" r="8" fill="#F2C94C"/><circle cx="528" cy="526" r="8" fill="#F2C94C"/>` : ''}
  ${beard ? `<path d="M 284 506 C 288 606 340 640 400 642 C 460 640 512 606 516 506 C 500 580 462 598 400 598 C 338 598 300 580 284 506 Z" fill="${hair}"/>` : ''}
  <circle cx="330" cy="540" r="22" fill="#F28CA8" opacity="0.3"/>
  <circle cx="470" cy="540" r="22" fill="#F28CA8" opacity="0.3"/>
  <path d="M 326 446 Q 352 434 378 444" stroke="${hair}" stroke-width="8" stroke-linecap="round" fill="none"/>
  <path d="M 422 444 Q 448 434 474 446" stroke="${hair}" stroke-width="8" stroke-linecap="round" fill="none"/>
  <ellipse cx="352" cy="482" rx="9" ry="11" fill="#2A1F2D"/><circle cx="355" cy="478" r="3" fill="#FFFFFF"/>
  <ellipse cx="448" cy="482" rx="9" ry="11" fill="#2A1F2D"/><circle cx="451" cy="478" r="3" fill="#FFFFFF"/>
  <path d="M 401 492 Q 390 522 404 530" stroke="#000000" stroke-opacity="0.18" stroke-width="5" stroke-linecap="round" fill="none"/>
  <path d="M 362 562 Q 400 594 438 562" stroke="${beard ? '#F4E3E8' : MOUTH}" stroke-width="7" stroke-linecap="round" fill="none"/>
  ${glasses ? `<g fill="#FFFFFF" fill-opacity="0.15" stroke="#2A1F2D" stroke-width="6"><circle cx="352" cy="482" r="34"/><circle cx="448" cy="482" r="34"/></g><path d="M 386 480 Q 400 470 414 480" stroke="#2A1F2D" stroke-width="6" fill="none"/>` : ''}
  ${front}
  ${heart(680, 150, 46, '#FFFFFF', 'opacity="0.55"')}
  ${heart(626, 214, 22, b.accent, 'opacity="0.6"')}`;
  return frame(rng, b, body);
}

// ── Interest scenes ──────────────────────────────────────────────────────────

const SCENES = {
  mountains: (b) => `
  <circle cx="570" cy="330" r="74" fill="#FFF4C2"/>
  <path d="M 40 800 L 300 430 L 420 600 L 530 470 L 780 800 Z" fill="${b.ink}" opacity="0.75"/>
  <path d="M 300 430 L 258 490 L 286 480 L 310 504 L 338 472 Z" fill="#FFFFFF"/>
  <path d="M 530 470 L 500 512 L 522 506 L 540 522 L 556 500 Z" fill="#FFFFFF"/>
  <path d="M 0 860 L 210 600 L 420 860 Z" fill="${b.ink}"/>
  <path d="M 320 860 L 580 560 L 800 860 Z" fill="${b.ink}" opacity="0.9"/>
  <rect y="840" width="800" height="160" fill="${b.ink}"/>
  <path d="M 120 840 L 150 770 L 180 840 Z M 640 840 L 668 778 L 696 840 Z" fill="#FFFFFF" opacity="0.35"/>`,
  beach: (b) => `
  <circle cx="400" cy="420" r="120" fill="#FFF1B8"/>
  <rect y="560" width="800" height="200" fill="${b.ink}" opacity="0.55"/>
  <path d="M 0 600 Q 100 580 200 600 T 400 600 T 600 600 T 800 600" stroke="#FFFFFF" stroke-width="8" fill="none" opacity="0.7"/>
  <path d="M 0 670 Q 100 650 200 670 T 400 670 T 600 670 T 800 670" stroke="#FFFFFF" stroke-width="8" fill="none" opacity="0.5"/>
  <path d="M 0 760 Q 400 700 800 760 L 800 1000 L 0 1000 Z" fill="#F7DFB0"/>
  <path d="M 520 840 L 560 640" stroke="#6B4226" stroke-width="10" stroke-linecap="round"/>
  <path d="M 420 660 Q 560 520 700 660 Z" fill="${b.accent}"/>
  <path d="M 467 660 Q 560 560 653 660" stroke="#FFFFFF" stroke-width="6" fill="none" opacity="0.6"/>`,
  coffee: (b) => `
  <rect y="760" width="800" height="240" fill="${b.ink}" opacity="0.85"/>
  <ellipse cx="400" cy="770" rx="230" ry="38" fill="#FFFFFF" opacity="0.95"/>
  <path d="M 250 520 L 550 520 L 520 740 Q 516 768 488 768 L 312 768 Q 284 768 280 740 Z" fill="#FFFFFF"/>
  <path d="M 548 560 C 640 560 640 690 530 690" stroke="#FFFFFF" stroke-width="26" fill="none"/>
  <ellipse cx="400" cy="522" rx="150" ry="30" fill="#8C5A3C"/>
  ${heart(400, 526, 30, '#F4E1CF')}
  <path d="M 340 470 C 320 430 360 410 340 370 M 400 470 C 380 420 420 400 400 350 M 460 470 C 440 430 480 410 460 370" stroke="#FFFFFF" stroke-width="10" stroke-linecap="round" fill="none" opacity="0.8"/>`,
  books: (b) => `
  <rect y="820" width="800" height="180" fill="${b.ink}" opacity="0.8"/>
  <rect x="200" y="730" width="400" height="90" rx="12" fill="${b.accent}"/>
  <rect x="230" y="642" width="360" height="88" rx="12" fill="#FFFFFF"/>
  <rect x="190" y="560" width="390" height="82" rx="12" fill="${b.ink}"/>
  <rect x="240" y="484" width="320" height="76" rx="12" fill="#F2C94C"/>
  <path d="M 230 752 L 570 752 M 262 664 L 560 664 M 222 582 L 548 582 M 270 504 L 530 504" stroke="#FFFFFF" stroke-width="6" opacity="0.5"/>
  <path d="M 262 686 L 560 686" stroke="${b.ink}" stroke-width="6" opacity="0.25"/>
  <path d="M 452 484 L 452 420 C 452 380 520 380 520 420 L 520 484 Z" fill="#1F9D8B"/>
  <ellipse cx="486" cy="400" rx="30" ry="16" fill="#3DBE8B"/>`,
  music: (b) => `
  <circle cx="420" cy="520" r="230" fill="${b.ink}" opacity="0.9"/>
  <circle cx="420" cy="520" r="170" fill="none" stroke="#FFFFFF" stroke-width="3" opacity="0.15"/>
  <circle cx="420" cy="520" r="120" fill="none" stroke="#FFFFFF" stroke-width="3" opacity="0.15"/>
  <circle cx="420" cy="520" r="64" fill="${b.accent}"/><circle cx="420" cy="520" r="12" fill="#FFFFFF"/>
  <g fill="#FFFFFF"><ellipse cx="190" cy="820" rx="44" ry="34"/><ellipse cx="350" cy="790" rx="44" ry="34"/>
  <rect x="226" y="610" width="14" height="214"/><rect x="386" y="580" width="14" height="214"/>
  <path d="M 226 610 L 400 580 L 400 630 L 226 660 Z"/></g>`,
  camera: (b) => `
  <rect x="160" y="420" width="480" height="330" rx="48" fill="${b.ink}"/>
  <rect x="250" y="370" width="150" height="70" rx="20" fill="${b.ink}"/>
  <rect x="520" y="460" width="70" height="36" rx="10" fill="#FFFFFF" opacity="0.8"/>
  <circle cx="400" cy="590" r="122" fill="#FFFFFF"/>
  <circle cx="400" cy="590" r="92" fill="${b.accent}"/>
  <circle cx="400" cy="590" r="50" fill="#1A1230"/>
  <circle cx="378" cy="566" r="16" fill="#FFFFFF" opacity="0.8"/>`,
  palette: (b) => `
  <path d="M 400 360 C 610 360 700 480 680 600 C 662 700 560 690 520 660 C 480 630 440 660 460 720 C 480 790 420 820 360 810 C 200 790 120 680 130 560 C 140 440 260 360 400 360 Z" fill="#FFFFFF"/>
  <circle cx="250" cy="520" r="40" fill="${b.accent}"/><circle cx="350" cy="450" r="40" fill="#F2C94C"/>
  <circle cx="480" cy="450" r="40" fill="#2F6FDB"/><circle cx="580" cy="530" r="40" fill="#1F9D8B"/>
  <circle cx="250" cy="650" r="40" fill="${b.ink}"/>
  <path d="M 700 260 L 470 640" stroke="#8C5A3C" stroke-width="26" stroke-linecap="round"/>
  <path d="M 478 628 L 438 700 L 500 660 Z" fill="${b.ink}"/>`,
  food: (b) => `
  <rect y="800" width="800" height="200" fill="${b.ink}" opacity="0.8"/>
  <path d="M 170 560 L 630 560 C 630 700 530 790 400 790 C 270 790 170 700 170 560 Z" fill="#FFFFFF"/>
  <path d="M 200 590 L 600 590" stroke="${b.accent}" stroke-width="14" stroke-linecap="round"/>
  <ellipse cx="400" cy="560" rx="230" ry="44" fill="#F2C94C"/>
  <circle cx="330" cy="548" r="26" fill="#EB5757"/><circle cx="440" cy="540" r="22" fill="#3DBE8B"/><circle cx="500" cy="562" r="18" fill="#EB5757"/>
  <path d="M 560 300 L 450 548 M 620 310 L 490 548" stroke="#8C5A3C" stroke-width="12" stroke-linecap="round"/>
  <path d="M 300 480 C 280 440 320 420 300 380 M 380 470 C 360 430 400 410 380 370" stroke="#FFFFFF" stroke-width="10" stroke-linecap="round" fill="none" opacity="0.8"/>`,
  popcorn: (b) => `
  <g fill="#FFF6DC"><circle cx="300" cy="430" r="58"/><circle cx="380" cy="390" r="64"/><circle cx="470" cy="410" r="60"/><circle cx="530" cy="460" r="50"/><circle cx="250" cy="480" r="46"/><circle cx="420" cy="460" r="56"/></g>
  <path d="M 230 480 L 570 480 L 530 860 L 270 860 Z" fill="#FFFFFF"/>
  <path d="M 284 480 L 310 860 L 350 860 L 334 480 Z M 384 480 L 390 860 L 430 860 L 434 480 Z M 484 480 L 470 860 L 510 860 L 534 480 Z" fill="${b.accent}"/>
  <rect y="860" width="800" height="140" fill="${b.ink}" opacity="0.8"/>`,
  ball: (b) => `
  <ellipse cx="400" cy="840" rx="200" ry="30" fill="${b.ink}" opacity="0.3"/>
  <circle cx="400" cy="560" r="230" fill="${b.accent}"/>
  <path d="M 230 410 C 330 500 330 640 230 720 M 570 410 C 470 500 470 640 570 720" stroke="#FFFFFF" stroke-width="12" fill="none" stroke-dasharray="22 16"/>
  <circle cx="330" cy="470" r="44" fill="#FFFFFF" opacity="0.25"/>`,
  yoga: (b) => `
  <circle cx="400" cy="420" r="110" fill="#FFF1B8"/>
  <g stroke="#FFF1B8" stroke-width="12" stroke-linecap="round"><path d="M 400 250 L 400 210"/><path d="M 520 300 L 548 272"/><path d="M 280 300 L 252 272"/><path d="M 570 420 L 610 420"/><path d="M 230 420 L 190 420"/></g>
  <rect x="140" y="760" width="520" height="40" rx="20" fill="${b.ink}"/>
  <path d="M 400 740 C 340 690 340 610 400 560 C 460 610 460 690 400 740 Z" fill="${b.accent}"/>
  <path d="M 400 740 C 320 730 270 670 280 610 C 340 620 390 670 400 740 Z" fill="${b.accent}" opacity="0.8"/>
  <path d="M 400 740 C 480 730 530 670 520 610 C 460 620 410 670 400 740 Z" fill="${b.accent}" opacity="0.8"/>`,
  dumbbell: (b) => `
  <rect x="250" y="540" width="300" height="40" rx="14" fill="#6E6A78"/>
  <rect x="170" y="440" width="70" height="240" rx="22" fill="${b.ink}"/><rect x="560" y="440" width="70" height="240" rx="22" fill="${b.ink}"/>
  <rect x="110" y="480" width="56" height="160" rx="18" fill="${b.accent}"/><rect x="634" y="480" width="56" height="160" rx="18" fill="${b.accent}"/>
  <rect y="800" width="800" height="200" fill="${b.ink}" opacity="0.35"/>`,
  plane: (b) => `
  <g fill="#FFFFFF" opacity="0.9"><ellipse cx="200" cy="700" rx="110" ry="46"/><ellipse cx="270" cy="680" rx="80" ry="56"/><ellipse cx="610" cy="760" rx="120" ry="44"/><ellipse cx="560" cy="740" rx="70" ry="50"/></g>
  <path d="M 120 560 Q 260 520 360 470" stroke="#FFFFFF" stroke-width="8" stroke-dasharray="18 18" fill="none"/>
  <g transform="rotate(-24 480 430)">
    <rect x="320" y="400" width="340" height="64" rx="32" fill="#FFFFFF"/>
    <path d="M 450 420 L 520 260 L 560 260 L 540 420 Z M 450 448 L 520 600 L 560 600 L 540 448 Z" fill="${b.ink}"/>
    <path d="M 340 410 L 310 340 L 345 340 L 380 410 Z" fill="${b.accent}"/>
    <circle cx="600" cy="424" r="10" fill="${b.ink}"/><circle cx="570" cy="424" r="10" fill="${b.ink}"/><circle cx="540" cy="424" r="10" fill="${b.ink}"/>
  </g>`,
  controller: (b) => `
  <path d="M 230 470 L 570 470 C 660 470 700 560 700 640 C 700 730 640 780 590 740 L 520 680 L 280 680 L 210 740 C 160 780 100 730 100 640 C 100 560 140 470 230 470 Z" fill="${b.ink}"/>
  <path d="M 240 560 L 240 640 M 200 600 L 280 600" stroke="#FFFFFF" stroke-width="22" stroke-linecap="round"/>
  <circle cx="540" cy="570" r="20" fill="${b.accent}"/><circle cx="590" cy="620" r="20" fill="#F2C94C"/><circle cx="490" cy="620" r="20" fill="#3DBE8B"/><circle cx="540" cy="670" r="20" fill="#2F6FDB"/>`,
  paw: (b) => `
  <g fill="${b.ink}">
    <ellipse cx="400" cy="640" rx="130" ry="110"/>
    <ellipse cx="250" cy="500" rx="52" ry="68" transform="rotate(-20 250 500)"/>
    <ellipse cx="340" cy="420" rx="52" ry="70" transform="rotate(-6 340 420)"/>
    <ellipse cx="460" cy="420" rx="52" ry="70" transform="rotate(6 460 420)"/>
    <ellipse cx="550" cy="500" rx="52" ry="68" transform="rotate(20 550 500)"/>
  </g>
  ${heart(400, 660, 50, b.accent)}`,
  plant: (b) => `
  <g fill="#3DBE8B">
    <ellipse cx="330" cy="460" rx="54" ry="130" transform="rotate(-30 330 460)"/>
    <ellipse cx="470" cy="460" rx="54" ry="130" transform="rotate(30 470 460)"/>
    <ellipse cx="400" cy="400" rx="50" ry="150"/>
  </g>
  <path d="M 400 600 L 400 330" stroke="#1F7A5C" stroke-width="10"/>
  <path d="M 260 600 L 540 600 L 500 840 L 300 840 Z" fill="${b.accent}"/>
  <rect x="240" y="580" width="320" height="50" rx="14" fill="${b.ink}"/>`,
  bicycle: (b) => `
  <g fill="none" stroke="${b.ink}" stroke-width="18" stroke-linecap="round" stroke-linejoin="round">
    <circle cx="230" cy="640" r="130"/><circle cx="570" cy="640" r="130"/>
    <path d="M 230 640 L 340 470 L 520 470 L 570 640 M 340 470 L 420 640 L 520 470 M 420 640 L 230 640 M 520 470 L 500 410 L 560 400"/>
  </g>
  <path d="M 300 455 L 380 455" stroke="${b.accent}" stroke-width="22" stroke-linecap="round"/>
  <circle cx="420" cy="640" r="20" fill="${b.accent}"/>`,
  heart: (b) => `${heart(400, 600, 260, b.accent)}${heart(400, 590, 150, '#FFFFFF', 'opacity="0.3"')}${heart(200, 340, 60, b.ink, 'opacity="0.5"')}${heart(620, 300, 40, '#FFFFFF', 'opacity="0.7"')}`,
};

const SCENE_FOR = [
  [/hiking|trekking|camping|running/i, 'mountains'],
  [/beach|swimming/i, 'beach'],
  [/coffee/i, 'coffee'],
  [/books|writing/i, 'books'],
  [/music|dancing|podcast/i, 'music'],
  [/photo/i, 'camera'],
  [/painting|design|museum/i, 'palette'],
  [/cooking|baking|food|restaurant/i, 'food'],
  [/movie|theatre|comedy/i, 'popcorn'],
  [/cricket|football|badminton/i, 'ball'],
  [/yoga|meditation/i, 'yoga'],
  [/gym/i, 'dumbbell'],
  [/travel/i, 'plane'],
  [/gaming/i, 'controller'],
  [/pets/i, 'paw'],
  [/garden/i, 'plant'],
  [/cycling/i, 'bicycle'],
];

export const sceneFor = (interestName) => SCENE_FOR.find(([re]) => re.test(interestName))?.[1] ?? 'heart';

export function sceneSvg(rng, interestName) {
  const b = pick(rng, BACKDROPS);
  return frame(rng, b, SCENES[sceneFor(interestName)](b));
}

export const SCENE_NAMES = Object.keys(SCENES);
export const sceneByName = (rng, name) => {
  const b = pick(rng, BACKDROPS);
  return frame(rng, b, SCENES[name](b));
};
