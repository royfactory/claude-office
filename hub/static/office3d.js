// 3D 사무실(쿼터뷰). 프로젝트 하나 = 층 하나, 세션·서브에이전트 = 사람.
// 상태는 /api/stream(SSE)으로 받고, 방·가구는 코드로 만든 단순한 도형이다.
import * as THREE from "/static/vendor/three.module.min.js";

const { roomForTool, assignCharacters, lookFor, esc, ago } = window.Office;
const $ = id => document.getElementById(id);
// 내용이 바뀐 때만 DOM 을 고쳐 쓴다(SSE·타이머가 같은 내용을 다시 그려도 화면은 건드리지 않게)
function setHTML(el, html) { if (el._html === html) return false; el._html = html; el.innerHTML = html; return true; }
function setText(el, text) { if (el.textContent !== text) el.textContent = text; }
function setStyle(el, prop, v) { if (el.style.getPropertyValue(prop) !== v) el.style.setProperty(prop, v); }
// 3D 화면을 잠깐(ms 동안) 매 프레임 그리게 깨운다. 그 밖에는 frame() 이 낮은 빈도로만 그린다
let wakeUntil = 0;
function kick(ms = 250) { const u = performance.now() + ms; if (u > wakeUntil) wakeUntil = u; }
// 'n초 전' 같은 시간 글자: HTML 에는 시각(data-ts)만 넣어 내용 비교에서 빼고, 글자는 tickTimes 가 그 칸만 채운다.
// ts 가 없으면 '지금'(0초)으로 본다
const agoSpan = (ts, sfx = "") => `<span data-ts="${ts == null ? "" : ts}"${sfx ? ` data-sfx="${sfx}"` : ""}></span>`;
function tickTimes(root, now) {
  let changed = false;
  for (const s of root.querySelectorAll("[data-ts]")) {
    const ts = s.dataset.ts === "" ? now : +s.dataset.ts;
    const txt = ago(now - ts) + (s.dataset.sfx || "");
    if (s.textContent !== txt) { s.textContent = txt; changed = true; }
  }
  return changed;
}

// ---------- 평면도 ----------
// 3열(A·B·C) × 3줄(뒤·가운데·앞). 줄 사이는 가로 복도(z=-3, z=6), 열 사이는 세로 복도(x≈-6.75, x≈3.9).
// 방은 안이 보이게 뒷벽·왼벽만 세운다. 문은 뒷줄 방은 앞쪽(벽 없음), 가운데·앞줄 방은 뒷벽에 문틀을 뚫는다.
const COL = { A: [-17, -7.75], B: [-5.75, 2.75], C: [5, 17] };
const ROW = { back: [-12, -4], mid: [-2, 5], front: [7, 12] };
const CORR = { back: -3, mid: -3, front: 6 };
// 방 아이콘(Font Awesome Free solid). 3D 간판은 캔버스에 그려서 글리프 코드를 직접 쓴다
const ROOM_ICON = { library: "book", dev: "laptop-code", server: "server", search: "globe", meeting: "people-group", mydesk: "user", lounge: "mug-hot" };
const ROOM_GLYPH = { library: "\uf02d", dev: "\uf5fc", server: "\uf233", search: "\uf0ac", meeting: "\ue533", mydesk: "\uf007", lounge: "\uf7b6" };
const FA_FONT = `"Font Awesome 7 Free"`;
const toolIcon = tool => (cfg && ROOM_ICON[roomForTool(cfg, tool)]) || "wrench";
const EN = { library: "LIBRARY", dev: "DEV", server: "SERVER", search: "SEARCH", meeting: "MEETING", mydesk: "MY DESK", lounge: "LOUNGE" };
const LAYOUT = {
  library: { col: "A", row: "back", floor: 0xeadfca },
  meeting: { col: "B", row: "back", floor: 0xe2e7ee },
  dev:     { col: "C", row: "back", floor: 0xe9ecf1 },
  lounge:  { col: "A", row: "mid",  floor: 0xf0e2d0 },
  mydesk:  { col: "B", row: "mid",  floor: 0xd3e3f6 },
  server:  { col: "C", row: "mid",  floor: 0xdfe3ea },
  search:  { col: "B", row: "front", floor: 0xd5eee3 },
};
// 엘리베이터: 문은 오른쪽(x1) 벽 가운데, 뒤·왼쪽은 벽, 앞·오른쪽은 유리(안에 탄 '나'가 보이게). door 는 문 바로 밖
const ELEV = { x0: -17, x1: -13, z0: 7, z1: 12, doorZ: 9.5, door: [-12.3, 9.5], inside: [-15, 9.5] };
const R = {};
for (const [id, l] of Object.entries(LAYOUT)) {
  const [x0, x1] = COL[l.col], [z0, z1] = ROW[l.row];
  const doorZ = l.row === "front" ? z0 : (l.row === "mid" ? z0 : z1);
  R[id] = { id, x0, x1, z0, z1, cx: (x0 + x1) / 2, cz: (z0 + z1) / 2, door: [(x0 + x1) / 2, doorZ], corr: CORR[l.row], seats: [], color: l.floor };
}

// ---------- 길찾기 ----------
// 벽과 큰 가구는 OBST(사각형 x0,z0,x1,z1)에 모으고, 사람은 0.25 칸 격자에서 A* 로 그 사이를 돌아 걷는다.
// 사람 몸 반지름만큼 넓혀 막고, 찾은 길은 시선이 닿는 데까지 이어 붙여 직선으로 편다(벽·책상을 뚫고 걷지 않게)
const OBST = [];
function solid(x0, z0, x1, z1) { OBST.push([Math.min(x0, x1), Math.min(z0, z1), Math.max(x0, x1), Math.max(z0, z1)]); }
const inSolid = ([x, z]) => OBST.some(o => x > o[0] && x < o[2] && z > o[1] && z < o[3]);
const NAV = { x0: -18.4, z0: -13.1, step: 0.25, w: 147, h: 106, block: null };
const BODY_R = 0.32;
function buildNav() {
  const { x0, z0, step, w, h } = NAV, b = new Uint8Array(w * h);
  for (const [a, c, d, e] of OBST) {
    const i0 = Math.max(0, Math.floor((a - BODY_R - x0) / step)), i1 = Math.min(w - 1, Math.ceil((d + BODY_R - x0) / step));
    const j0 = Math.max(0, Math.floor((c - BODY_R - z0) / step)), j1 = Math.min(h - 1, Math.ceil((e + BODY_R - z0) / step));
    for (let j = j0; j <= j1; j++) for (let i = i0; i <= i1; i++) {
      const px = x0 + (i + 0.5) * step, pz = z0 + (j + 0.5) * step;
      if (px > a - BODY_R && px < d + BODY_R && pz > c - BODY_R && pz < e + BODY_R) b[j * w + i] = 1;
    }
  }
  NAV.block = b;
}
const navCell = ([x, z]) => {
  const i = Math.min(NAV.w - 1, Math.max(0, Math.floor((x - NAV.x0) / NAV.step)));
  const j = Math.min(NAV.h - 1, Math.max(0, Math.floor((z - NAV.z0) / NAV.step)));
  return j * NAV.w + i;
};
const navPt = c => [NAV.x0 + (c % NAV.w + 0.5) * NAV.step, NAV.z0 + (Math.floor(c / NAV.w) + 0.5) * NAV.step];
function nearestFree(c) {
  if (!NAV.block[c]) return c;
  const ci = c % NAV.w, cj = Math.floor(c / NAV.w);
  for (let r = 1; r < 16; r++) {
    let best = -1, bd = Infinity;
    for (let j = cj - r; j <= cj + r; j++) for (let i = ci - r; i <= ci + r; i++) {
      if (i < 0 || j < 0 || i >= NAV.w || j >= NAV.h || NAV.block[j * NAV.w + i]) continue;
      const d = (i - ci) ** 2 + (j - cj) ** 2;
      if (d < bd) { bd = d; best = j * NAV.w + i; }
    }
    if (best >= 0) return best;
  }
  return -1;
}
function clearLine(p, q) {   // p→q 사이에 막힌 칸이 없는지(칸 반 크기 간격으로 훑는다)
  const n = Math.ceil(Math.hypot(q[0] - p[0], q[1] - p[1]) / (NAV.step / 2));
  for (let k = 1; k < n; k++) if (NAV.block[navCell([p[0] + (q[0] - p[0]) * k / n, p[1] + (q[1] - p[1]) * k / n])]) return false;
  return true;
}
// from 에서 to 까지 걸어갈 점들(from 은 빼고 to 로 끝난다). 길이 없으면 곧장 간다
function route(from, to) {
  const { w, h, block } = NAV;
  const s = nearestFree(navCell(from)), g = nearestFree(navCell(to));
  if (s < 0 || g < 0) return [to.slice()];
  const gs = new Float32Array(w * h).fill(Infinity), came = new Int32Array(w * h).fill(-1), done = new Uint8Array(w * h);
  const heap = [];   // [f, 칸] 최소 힙
  const push = (f, c) => { heap.push([f, c]); let i = heap.length - 1; while (i) { const p = (i - 1) >> 1; if (heap[p][0] <= heap[i][0]) break; [heap[p], heap[i]] = [heap[i], heap[p]]; i = p; } };
  const pop = () => { const top = heap[0], last = heap.pop(); if (heap.length) { heap[0] = last; let i = 0; for (;;) { const l = 2 * i + 1, r = l + 1; let m = i; if (l < heap.length && heap[l][0] < heap[m][0]) m = l; if (r < heap.length && heap[r][0] < heap[m][0]) m = r; if (m === i) break; [heap[m], heap[i]] = [heap[i], heap[m]]; i = m; } } return top; };
  const gi = g % w, gj = Math.floor(g / w);
  const hEst = c => { const dx = Math.abs(c % w - gi), dz = Math.abs(Math.floor(c / w) - gj); return Math.max(dx, dz) + 0.4142 * Math.min(dx, dz); };
  gs[s] = 0; push(hEst(s), s);
  while (heap.length) {
    const [, c] = pop();
    if (done[c]) continue;
    done[c] = 1;
    if (c === g) break;
    const ci = c % w, cj = Math.floor(c / w);
    for (let dj = -1; dj <= 1; dj++) for (let di = -1; di <= 1; di++) {
      if (!di && !dj) continue;
      const i = ci + di, j = cj + dj;
      if (i < 0 || j < 0 || i >= w || j >= h) continue;
      const n = j * w + i;
      if (block[n] || done[n]) continue;
      if (di && dj && (block[cj * w + i] || block[j * w + ci])) continue;   // 모서리를 비스듬히 자르지 않는다
      const ng = gs[c] + (di && dj ? 1.4142 : 1);
      if (ng < gs[n]) { gs[n] = ng; came[n] = c; push(ng + hEst(n), n); }
    }
  }
  if (!done[g]) return [to.slice()];
  const cells = [];
  for (let c = g; c !== -1; c = came[c]) cells.push(c);
  cells.reverse();
  const pts = cells.map(navPt);
  pts[pts.length - 1] = g === navCell(to) ? to.slice() : pts[pts.length - 1];
  if (g !== navCell(to)) pts.push(to.slice());   // 자리가 가구 옆 막힌 칸이면 마지막 한 걸음만 그리로
  const out = [];
  let anchor = from, k = 0;
  while (k < pts.length - 1) {
    let far = k;
    for (let m = pts.length - 1; m > k; m--) if (clearLine(anchor, pts[m])) { far = m; break; }
    if (far === k) far = k + 1;
    out.push(pts[far]); anchor = pts[far]; k = far;
  }
  if (!out.length) out.push(to.slice());
  return out;
}

// ---------- 장면 ----------
const stage = $("stage"), canvas = $("scene"), labels = $("labels");
let renderer;
try {
  renderer = new THREE.WebGLRenderer({ canvas, antialias: true, alpha: true });
} catch (e) {
  $("nogl").style.display = "grid";
  throw e;
}
renderer.setPixelRatio(Math.min(devicePixelRatio, 2));
renderer.outputColorSpace = THREE.SRGBColorSpace;
renderer.shadowMap.enabled = true;
renderer.localClippingEnabled = true;
// 바닥(y=0) 아래는 그리지 않는 면. 엘리베이터가 내려갈 때 '나'와 바닥판이 구멍 속으로 잘려 들어가게 한다
const FLOOR_CLIP = new THREE.Plane(new THREE.Vector3(0, 1, 0), 0);
renderer.shadowMap.type = THREE.PCFShadowMap;

const scene = new THREE.Scene();
// 층 하나(바닥·벽·가구·사람)는 officeRoot 에 담는다. 엘리베이터를 탈 때 카메라·탑승칸은 그대로 두고
// 이 묶음을 위아래로 흘려보내 '엘리베이터가 오르내리는' 것처럼 보이게 한다
const officeRoot = new THREE.Group();
scene.add(officeRoot);
const camera = new THREE.OrthographicCamera(-1, 1, 1, -1, 0.1, 400);
const CAM_OFFSET = new THREE.Vector3(34, 30, 34);
const ELEV_SIN = Math.sin(Math.atan2(30, Math.hypot(34, 34)));
const target = new THREE.Vector3(0, 0, 0.5);
let viewH = 30;

const hemi = new THREE.HemisphereLight(0xffffff, 0xaab4c4, 1.25);
scene.add(hemi);
const sun = new THREE.DirectionalLight(0xffffff, 1.7);
sun.position.set(16, 34, 12);
sun.castShadow = true;
sun.shadow.mapSize.set(2048, 2048);
Object.assign(sun.shadow.camera, { left: -26, right: 26, top: 26, bottom: -26, near: 1, far: 90 });
sun.shadow.bias = -0.0004;
scene.add(sun);

const BOX = new THREE.BoxGeometry(1, 1, 1);
const CYL = new THREE.CylinderGeometry(1, 1, 1, 20);
const SPH = new THREE.SphereGeometry(1, 20, 14);
const mats = new Map();
const mat = (c, extra) => {
  const k = c + (extra ? JSON.stringify(extra) : "");
  if (!mats.has(k)) mats.set(k, new THREE.MeshStandardMaterial({ color: c, roughness: 0.85, ...(extra || {}) }));
  return mats.get(k);
};
function box(w, h, d, c, x, y, z, o = {}) {
  const m = new THREE.Mesh(BOX, o.mat || mat(c));
  m.scale.set(w, h, d);
  m.position.set(x, y + h / 2, z);
  m.castShadow = o.cast !== false;
  m.receiveShadow = true;
  if (o.ry) m.rotation.y = o.ry;
  if (o.block) solid(x - w / 2, z - d / 2, x + w / 2, z + d / 2);   // 사람이 뚫고 지나가지 않을 것
  (o.parent || officeRoot).add(m);
  return m;
}
function cyl(r, h, c, x, y, z, o = {}) {
  const m = new THREE.Mesh(CYL, o.mat || mat(c));
  m.scale.set(r, h, r);
  m.position.set(x, y + h / 2, z);
  m.castShadow = true; m.receiveShadow = true;
  (o.parent || officeRoot).add(m);
  return m;
}
function ball(r, c, x, y, z) {
  const m = new THREE.Mesh(SPH, mat(c));
  m.scale.setScalar(r);
  m.position.set(x, y, z);
  m.castShadow = true;
  officeRoot.add(m);
  return m;
}
function plant(x, z, s = 1) {
  cyl(0.32 * s, 0.5 * s, 0xc9a27a, x, 0, z);
  ball(0.55 * s, 0x5fae6e, x, 0.95 * s, z);
  ball(0.38 * s, 0x6cc07a, x + 0.25 * s, 1.35 * s, z - 0.1 * s);
}
function chair(x, z, c = 0x3b5bdb, face = 0) { // face: 의자 등받이가 놓일 방향(라디안)
  const g = new THREE.Group();
  box(0.55, 0.08, 0.55, c, 0, 0.42, 0, { parent: g });
  box(0.55, 0.55, 0.08, c, 0, 0.5, -0.26, { parent: g });
  box(0.06, 0.42, 0.06, 0x64748b, 0, 0, 0, { parent: g });
  g.position.set(x, 0, z); g.rotation.y = face;
  officeRoot.add(g);
}
function desk(x, z) {
  box(1.7, 0.07, 0.85, 0xf8fafc, x, 0.72, z, { block: true });
  box(0.07, 0.72, 0.8, 0xcbd5e1, x - 0.8, 0, z);
  box(0.07, 0.72, 0.8, 0xcbd5e1, x + 0.8, 0, z);
  box(0.75, 0.45, 0.05, 0x1e293b, x, 0.95, z - 0.25);
  box(0.7, 0.38, 0.02, 0x60a5fa, x, 0.985, z - 0.22, { mat: mat(0x60a5fa, { emissive: 0x1d4ed8, emissiveIntensity: 0.35 }) });
  box(0.1, 0.18, 0.1, 0x334155, x, 0.79, z - 0.25);
}

// ---------- 글자 텍스처 ----------
const FONT = `-apple-system, BlinkMacSystemFont, "Apple SD Gothic Neo", "Noto Sans KR", sans-serif`;
const EMOJI_FONT = `"Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif`;
function signTexture(glyph, name, en) {
  // 글자 길이에 맞춰 캔버스 폭을 정한다(간판 판의 가로세로 비율도 이걸 따른다)
  const c = document.createElement("canvas"), g = c.getContext("2d");
  g.font = `700 54px ${FONT}`; const wn = g.measureText(name).width;
  g.font = `600 34px ${FONT}`; const we = en ? g.measureText("· " + en).width : -16;
  c.width = Math.ceil(112 + wn + 16 + we + 28); c.height = 104;
  g.fillStyle = "rgba(255,255,255,0.55)"; roundRect(g, 2, 2, c.width - 4, 100, 22); g.fill();  // 바탕만 반투명, 글자는 진하게
  g.textBaseline = "middle";
  g.fillStyle = "#334155"; g.font = `900 50px ${FA_FONT}`; g.textAlign = "center"; g.fillText(glyph || "", 58, 56); g.textAlign = "left";
  g.fillStyle = "#1f2937"; g.font = `700 54px ${FONT}`; g.fillText(name, 104, 55);
  if (en) { g.fillStyle = "#475569"; g.font = `600 34px ${FONT}`; g.fillText("· " + en, 104 + wn + 16, 57); }
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  t.userData.aspect = c.width / c.height;
  return t;
}
function roundRect(g, x, y, w, h, r) {
  g.beginPath(); g.moveTo(x + r, y); g.arcTo(x + w, y, x + w, y + h, r); g.arcTo(x + w, y + h, x, y + h, r);
  g.arcTo(x, y + h, x, y, r); g.arcTo(x, y, x + w, y, r); g.closePath();
}
const emojiTex = new Map();
function emojiTexture(e) {
  if (!emojiTex.has(e)) {
    const c = document.createElement("canvas"); c.width = c.height = 128;
    const g = c.getContext("2d");
    g.font = `104px ${EMOJI_FONT}`; g.textAlign = "center"; g.textBaseline = "middle";
    g.fillText(e, 64, 72);
    const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
    emojiTex.set(e, t);
  }
  return emojiTex.get(e);
}
const imgTex = new Map();
const loader = new THREE.TextureLoader();
// flip: 좌우를 뒤집은 텍스처. 스프라이트는 scale 의 부호를 무시해서(셰이더가 길이만 쓴다) 텍스처 쪽에서 뒤집는다
function imageTexture(name, pixel, flip) {
  const k = name + (pixel ? ":px" : "") + (flip ? ":flip" : "");
  if (!imgTex.has(k)) {
    const t = loader.load(`/assets/${encodeURIComponent(name)}`, () => { t.userData.ready = true; dirtyLooks = true; });
    t.colorSpace = THREE.SRGBColorSpace;
    if (pixel) { t.magFilter = THREE.NearestFilter; t.minFilter = THREE.NearestFilter; t.generateMipmaps = false; }
    if (flip) { t.repeat.x = -1; t.offset.x = 1; }
    imgTex.set(k, t);
  }
  const t = imgTex.get(k);
  t.userData.used = performance.now();   // 오래 안 쓴 그림은 sweepMemory 가 GPU 에서 내린다
  return t;
}

// ---------- 건물 ----------
const signs = {};
const themed = [];   // [mesh, 기본색, 층 색조를 섞는 비율]
function buildOffice() {
  themed.push([box(37, 0.3, 27, 0xf6f3ec, 0, -0.3, 0.25, { cast: false }), 0xf6f3ec, 0.16]);   // 바닥판
  box(37.6, 0.25, 27.6, 0xd6d0c4, 0, -0.55, 0.25, { cast: false });     // 바닥 테두리
  for (const r of Object.values(R)) {
    themed.push([box(r.x1 - r.x0, 0.05, r.z1 - r.z0, r.color, r.cx, 0, r.cz, { cast: false }), r.color, 0.22]);
    backWall(r);   // 뒷벽(층마다 벽 색이 다르다). 문이 뒷벽에 있으면 그 자리를 비우고 문틀을 세운다
    themed.push([box(0.16, 1.5, r.z1 - r.z0, 0xe2e8f0, r.x0, 0, r.cz, { block: true }), 0xe2e8f0, 0.42]);   // 왼벽
    // 간판은 늘 카메라를 보는 반투명 판(스프라이트)으로, 방 안쪽 뒤편 가운데에 띄운다
    const sign = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthTest: false, opacity: 0.92 }));
    sign.scale.set(4.8, 0.8, 1); sign.center.set(0.5, 0.5);
    sign.position.set(r.cx, 1.75, r.z0 + Math.min(2.2, (r.z1 - r.z0) * 0.32)); sign.renderOrder = 10;
    officeRoot.add(sign); signs[r.id] = sign;
  }
  buildLibrary(R.library); buildMeeting(R.meeting); buildDev(R.dev); buildLounge(R.lounge);
  buildMyDesk(R.mydesk); buildServer(R.server); buildSearch(R.search); buildElevator(); buildCafe(); buildCabin(); buildOutside(); buildClock();
  for (const r of Object.values(R)) r.seats = r.seats.filter(p => !inSolid(p));   // 가구 위에 놓인 자리는 뺀다
  buildNav();
  [[-18, -12.8], [18, -12.8], [-4.4, 6.2], [4, 13], [-11, 13], [18, 6]].forEach(([x, z]) => plant(x, z, 0.9));
  // 층 표시: 엘리베이터 앞 복도 바닥에 크게 칠한 층 번호와, 엘리베이터 위 전광판
  floorDecal = new THREE.Mesh(new THREE.PlaneGeometry(8, 2), new THREE.MeshBasicMaterial({ transparent: true, depthWrite: false }));
  floorDecal.rotation.x = -Math.PI / 2; floorDecal.position.set(-9.4, 0.07, 9.5); floorDecal.scale.set(0.82, 0.82, 1);   // 엘리베이터 문 앞
  officeRoot.add(floorDecal);
  elevSign = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthTest: false }));
  elevSign.position.set(-12.7, 3.9, ELEV.doorZ); elevSign.renderOrder = 11;
  officeRoot.add(elevSign);
}
let floorDecal, elevSign;

// ---------- 바깥: 뒤쪽 두 벽은 통유리, 그 너머로 보는 사람의 지금 시각에 맞춘 하늘과 도시 ----------
// 카메라가 (+x,+z) 쪽에서 내려다보므로 안쪽이 보이는 뒤쪽 두 변(x 최소·z 최소)에만 세운다. 풍경은 캔버스 한 장을
// 두 판이 나눠 쓰고(모서리에서 이어짐), 층을 바꿀 때와 10분마다만 다시 그린다. 빛 계산·그림자 없음
const OUTSIDE = { x: -18.45, z: -13.2, x1: 18.45, z1: 13.7, h: 5.2, gap: 0.9 };
let outside = null;
function buildOutside() {
  const { x, z, x1, z1, h, gap } = OUTSIDE, lenL = z1 - z, lenB = x1 - x, split = lenL / (lenL + lenB);
  const canvas = document.createElement("canvas"); canvas.width = 2048; canvas.height = 256;
  const texs = [];
  const plane = (len, u0, u1) => {
    const t = new THREE.CanvasTexture(canvas); t.colorSpace = THREE.SRGBColorSpace;
    t.repeat.set(u1 - u0, 1); t.offset.set(u0, 0); texs.push(t);
    return new THREE.Mesh(new THREE.PlaneGeometry(len, h), new THREE.MeshBasicMaterial({ map: t, toneMapped: false }));
  };
  const left = plane(lenL, 0, split);            // 왼쪽 판: 바깥을 보고 안쪽(+x)을 향한다. 앞(z1)→모서리(z) 순
  left.rotation.y = Math.PI / 2; left.position.set(x - gap, h / 2, (z + z1) / 2); officeRoot.add(left);
  const back = plane(lenB, split, 1);            // 뒤쪽 판: 모서리(x)→오른쪽 끝(x1)
  back.position.set((x + x1) / 2, h / 2, z - gap); officeRoot.add(back);
  // 유리(아주 옅게)와 창틀: 기둥 3.2 마다, 위·아래 틀, 모서리 기둥
  const glass = new THREE.MeshStandardMaterial({ color: 0xdbeeff, transparent: true, opacity: 0.1, roughness: 0.1, depthWrite: false });
  box(0.05, h, lenL, 0, x, 0, (z + z1) / 2, { mat: glass, cast: false });
  box(lenB, h, 0.05, 0, (x + x1) / 2, 0, z, { mat: glass, cast: false });
  const frame = 0x3b4556;
  for (const [a, b, along] of [[z, z1, "z"], [x, x1, "x"]]) {
    const n = Math.max(2, Math.round((b - a) / 3.2));
    for (let i = 0; i <= n; i++) {
      const p = a + (b - a) * i / n;
      if (along === "z") box(0.14, h, 0.14, frame, x, 0, p, { cast: false }); else box(0.14, h, 0.14, frame, p, 0, z, { cast: false });
    }
    if (along === "z") { box(0.16, 0.16, b - a, frame, x, h - 0.16, (a + b) / 2, { cast: false }); box(0.16, 0.12, b - a, frame, x, 0, (a + b) / 2, { cast: false }); }
    else { box(b - a, 0.16, 0.16, frame, (a + b) / 2, h - 0.16, z, { cast: false }); box(b - a, 0.12, 0.16, frame, (a + b) / 2, 0, z, { cast: false }); }
  }
  outside = { canvas, texs, key: "", n: 1, project: "" };
}
// 하루 하늘: [시각, 위, 가운데, 지평선, 밤 정도(별·불 켜진 창), 노을 정도]
const SKY = [
  [0, "#05081a", "#0b1430", "#1b2347", 1, 0], [4.8, "#070c22", "#121c40", "#2c2c56", 1, 0],
  [5.8, "#1d2a5c", "#5a4f86", "#e58f7a", 0.55, 0.8], [6.8, "#4e7fc4", "#a8b8dc", "#ffd2a6", 0.1, 0.45],
  [8.5, "#3f86d8", "#86bce9", "#d9eefb", 0, 0], [15.5, "#3a7fd2", "#8cc0ea", "#e2f1fb", 0, 0],
  [17.4, "#4f6fb8", "#c79bb0", "#ffc48a", 0, 0.6], [18.4, "#3a2f6e", "#b05f86", "#ff8f5e", 0.25, 1],
  [19.4, "#141a44", "#3d2f68", "#a65a6e", 0.7, 0.45], [20.6, "#070c22", "#121a3c", "#2a2650", 1, 0.05],
  [24, "#05081a", "#0b1430", "#1b2347", 1, 0]];
function skyAt(hour) {
  let i = 0;
  while (i < SKY.length - 2 && SKY[i + 1][0] <= hour) i++;
  const a = SKY[i], b = SKY[i + 1], f = (hour - a[0]) / (b[0] - a[0]);
  const mix = k => "#" + new THREE.Color(a[k]).lerp(new THREE.Color(b[k]), f).getHexString();
  return { top: mix(1), mid: mix(2), low: mix(3), night: a[4] + (b[4] - a[4]) * f, glow: a[5] + (b[5] - a[5]) * f };
}
// 주소에 ?hour=18.5 처럼 주면 그 시각으로 그린다(풍경 확인·스크린샷용). ?weather=rain|snow|cloudy|fog|storm|clear 로 날씨 흉내
const QS = new URLSearchParams(location.search);
const FORCED_HOUR = (h => (h !== null && h !== "" && isFinite(+h) ? ((+h % 24) + 24) % 24 : null))(QS.get("hour"));
const FORCED_WEATHER = QS.get("weather");
let replayAt = null;   // 하루 다시보기 중인 시각(ms). 바깥 하늘과 벽시계가 이 시각을 따른다
const nowHour = () => { const d = replayAt ? new Date(replayAt) : new Date(); return (replayAt ? null : FORCED_HOUR) ?? d.getHours() + d.getMinutes() / 60; };

// ---------- 날씨: 브라우저 위치 권한이 이미 있을 때만(설정 weather 가 켜져 있으면) ----------
// 위치는 소수 첫째 자리(약 10km)로 줄여 브라우저가 Open-Meteo 에 바로 묻는다(허브는 모름). 30분마다, 이 브라우저에 기억.
// 권한을 묻는 창은 여기서 띄우지 않는다 — 관리 화면에서 날씨를 켤 때만 묻는다. https·localhost 가 아니면 위치를 못 쓴다
let weather = null;   // { kind: clear|cloudy|fog|rain|snow|storm, cloud: 0~1, temp, ts }
const WMO = c => c === 0 ? "clear" : c <= 2 ? "partly" : c === 3 ? "cloudy" : c === 45 || c === 48 ? "fog"
  : (c >= 71 && c <= 77) || c === 85 || c === 86 ? "snow" : c >= 95 ? "storm" : c >= 51 ? "rain" : "cloudy";
async function refreshWeather() {
  if (FORCED_WEATHER) { weather = { kind: FORCED_WEATHER, cloud: { clear: 0.1, partly: 0.4 }[FORCED_WEATHER] ?? 0.85, temp: 14, ts: Date.now() }; return; }
  if (!cfg || cfg.weather === false || !window.isSecureContext || !navigator.geolocation || !navigator.permissions) { weather = null; return; }
  try {
    const cached = JSON.parse(localStorage.getItem("office.weather") || "null");
    if (cached && Date.now() - cached.ts < 30 * 60 * 1000) { weather = cached; return; }
  } catch (_) { /* 다시 받는다 */ }
  try {
    if ((await navigator.permissions.query({ name: "geolocation" })).state !== "granted") { weather = null; return; }
    const pos = await new Promise((ok, no) => navigator.geolocation.getCurrentPosition(ok, no, { maximumAge: 3600e3, timeout: 10e3 }));
    const lat = pos.coords.latitude.toFixed(1), lon = pos.coords.longitude.toFixed(1);
    const r = await fetch(`https://api.open-meteo.com/v1/forecast?latitude=${lat}&longitude=${lon}&current=temperature_2m,weather_code,cloud_cover`);
    const j = (await r.json()).current;
    weather = { kind: WMO(j.weather_code), cloud: (j.cloud_cover ?? 30) / 100, temp: Math.round(j.temperature_2m), ts: Date.now() };
    try { localStorage.setItem("office.weather", JSON.stringify(weather)); } catch (_) { /* 그대로 */ }
  } catch (_) { weather = null; }
}

function drawOutside(n, project) {
  if (!outside) return;
  outside.n = n; outside.project = project;
  const on = !cfg || cfg.outside !== false, hour = nowHour(), wk = weather ? weather.kind : "";
  const key = `${on}|${n}|${project}|${Math.floor(hour * 6)}|${wk}`;   // 10분 단위
  if (key === outside.key) return;
  outside.key = key;
  const c = outside.canvas, g = c.getContext("2d"), W = c.width, H = c.height;
  let seed = 2166136261;
  for (const ch of project) seed = Math.imul(seed ^ ch.charCodeAt(0), 16777619) >>> 0;
  const rnd = () => ((seed = Math.imul(seed ^ (seed >>> 15), 2246822507) ^ Math.imul(seed ^ (seed >>> 13), 3266489909)) >>> 0) / 4294967296;
  const col = (a, b, f) => "#" + new THREE.Color(a).lerp(new THREE.Color(b), f).getHexString();
  const rgba = (hex, a) => { const k = new THREE.Color(hex); return `rgba(${k.r * 255 | 0},${k.g * 255 | 0},${k.b * 255 | 0},${a})`; };
  g.clearRect(0, 0, W, H);
  if (!on || n < 0) {   // 풍경 끔: 젖빛 유리 / 지하: 콘크리트
    const gr = g.createLinearGradient(0, 0, 0, H);
    if (n < 0) { gr.addColorStop(0, "#3b4049"); gr.addColorStop(1, "#2c3038"); } else { gr.addColorStop(0, "#d9dee6"); gr.addColorStop(1, "#b9c2cf"); }
    g.fillStyle = gr; g.fillRect(0, 0, W, H);
    g.strokeStyle = n < 0 ? "rgba(0,0,0,.25)" : "rgba(255,255,255,.35)"; g.lineWidth = 2;
    for (let x = 0; x < W; x += 128) { g.beginPath(); g.moveTo(x, 0); g.lineTo(x, H); g.stroke(); }
    if (n < 0) { g.fillStyle = "#59606b"; g.fillRect(0, H * 0.18, W, 10); }
    for (const t of outside.texs) t.needsUpdate = true;
    kick(); return;
  }
  const sky = skyAt(hour), cloud = weather ? weather.cloud : 0.3, wet = wk === "rain" || wk === "storm" || wk === "snow" || wk === "fog";
  const dim = wk === "storm" ? 0.45 : wet ? 0.28 : wk === "cloudy" ? 0.18 : 0;   // 궂은 날은 하늘을 회색 쪽으로
  const grey = "#7d8796";
  const top = col(sky.top, grey, dim), mid = col(sky.mid, grey, dim), low = col(sky.low, grey, dim * 0.8);
  // 하늘: 위 → 가운데 → 지평선 빛
  const level = Math.min(Math.max(n, 1), 14), horizon = H * (0.72 + level * 0.014);   // 하늘을 넉넉히, 높은 층일수록 지평선이 내려간다
  const gr = g.createLinearGradient(0, 0, 0, horizon);
  gr.addColorStop(0, top); gr.addColorStop(0.55, mid); gr.addColorStop(1, low);
  g.fillStyle = gr; g.fillRect(0, 0, W, H);
  // 별: 크기·밝기를 섞고, 몇 개는 십자 반짝임
  if (sky.night > 0.2 && cloud < 0.85) {
    for (let i = 0; i < 260; i++) {
      const x = rnd() * W, y = rnd() * horizon * 0.85, r = rnd() < 0.08 ? 1.6 : 0.8, a = (0.25 + rnd() * 0.75) * sky.night * (1 - cloud);
      g.fillStyle = `rgba(255,250,235,${a})`; g.beginPath(); g.arc(x, y, r, 0, Math.PI * 2); g.fill();
      if (r > 1) { g.fillRect(x - 4, y - 0.4, 8, 0.8); g.fillRect(x - 0.4, y - 4, 0.8, 8); }
    }
  }
  // 해·달: 빛무리(큰 원형 그라데이션) 위에 원반. 달은 초승달
  const day = hour >= 5.8 && hour < 19.2, prog = day ? (hour - 5.8) / 13.4 : ((hour + 24 - 19.2) % 24) / 10.6;
  const sx = W * (0.06 + 0.88 * prog), sy = horizon - (horizon * 0.82) * Math.sin(Math.PI * prog);
  const veil = 1 - Math.min(0.8, cloud * (wet ? 1 : 0.6));
  if (day) {
    const warm = sky.glow, halo = g.createRadialGradient(sx, sy, 0, sx, sy, 150 + 120 * warm);
    halo.addColorStop(0, `rgba(255,${235 - 60 * warm | 0},${170 - 90 * warm | 0},${0.55 * veil})`); halo.addColorStop(1, "rgba(255,200,140,0)");
    g.fillStyle = halo; g.fillRect(0, 0, W, H);
    g.fillStyle = `rgba(255,${246 - 40 * warm | 0},${215 - 90 * warm | 0},${0.95 * veil})`; g.beginPath(); g.arc(sx, sy, 15, 0, Math.PI * 2); g.fill();
  } else {
    const halo = g.createRadialGradient(sx, sy, 0, sx, sy, 90);
    halo.addColorStop(0, `rgba(210,220,255,${0.35 * veil})`); halo.addColorStop(1, "rgba(210,220,255,0)");
    g.fillStyle = halo; g.fillRect(0, 0, W, H);
    g.fillStyle = `rgba(240,242,255,${0.95 * veil})`; g.beginPath(); g.arc(sx, sy, 11, 0, Math.PI * 2); g.fill();
    g.fillStyle = mid; g.beginPath(); g.arc(sx + 5, sy - 3, 10, 0, Math.PI * 2); g.fill();
  }
  // 노을·새벽: 지평선을 따라 번지는 띠
  if (sky.glow > 0.05) {
    const band = g.createLinearGradient(0, horizon - H * 0.35, 0, horizon);
    band.addColorStop(0, "rgba(255,150,110,0)"); band.addColorStop(1, `rgba(255,150,110,${0.45 * sky.glow * veil})`);
    g.fillStyle = band; g.fillRect(0, horizon - H * 0.35, W, H * 0.35);
  }
  // 구름: 둥근 덩어리 여럿을 옅게 겹친다. 윗면은 하늘빛을 받고 아랫면은 노을·밤 색
  const nClouds = Math.round(3 + cloud * 16);
  const cTop = sky.night > 0.6 ? "#3a4566" : col("#ffffff", "#ffe2d0", sky.glow), cLow = sky.night > 0.6 ? "#1d2442" : col("#c8d3e2", "#d27a86", sky.glow);
  for (let i = 0; i < nClouds; i++) {
    const cx = rnd() * W, cy = horizon * (0.15 + rnd() * 0.55), w = 60 + rnd() * 140 * (0.6 + cloud), a = (0.35 + 0.45 * cloud) * (wet ? 1 : 0.85);
    for (let k = 0; k < 6; k++) {
      const px = cx + (rnd() - 0.5) * w, py = cy + (rnd() - 0.5) * w * 0.12, r = w * (0.18 + rnd() * 0.18);
      const cg = g.createRadialGradient(px, py - r * 0.3, r * 0.1, px, py, r);
      cg.addColorStop(0, rgba(col(cTop, grey, dim), a)); cg.addColorStop(0.7, rgba(col(cLow, grey, dim), a * 0.7)); cg.addColorStop(1, rgba(cLow, 0));
      g.fillStyle = cg; g.beginPath(); g.ellipse(px, py, r * 1.5, r * 0.75, 0, 0, Math.PI * 2); g.fill();
    }
  }
  // 먼 산: 부드러운 능선, 지평선 빛에 잠긴다
  const ridge = (yBase, amp, colr, freq) => {
    g.fillStyle = colr; g.beginPath(); g.moveTo(0, H);
    const ph = rnd() * 10;
    for (let x = 0; x <= W; x += 8) g.lineTo(x, yBase - amp * (0.5 + 0.5 * Math.sin(x * freq + ph) * Math.sin(x * freq * 0.37 + ph * 2)));
    g.lineTo(W, H); g.fill();
  };
  ridge(horizon - 6, H * 0.12 * (1.1 - level * 0.04), col(low, top, 0.35), 0.006);
  // 도시: 먼 줄은 안개에 옅게, 가까운 줄은 진하게. 높은 층일수록 지평선이 내려가 내려다보인다
  const ink = new THREE.Color("#101828"), scale = 1.05 - level * 0.05;
  const tone = haze => "#" + new THREE.Color(low).lerp(ink, (0.5 + 0.4 * sky.night) * (1 - haze)).getHexString();
  for (const [layer, haze, wMin, wVar, hMax] of [[0, 0.62, 12, 24, 0.22], [1, 0.22, 18, 34, 0.36]]) {
    let x = -10 * rnd();
    while (x < W) {
      const w = wMin + rnd() * wVar, topY = horizon - (0.05 + rnd() * hMax) * H * 0.5 * scale;
      g.fillStyle = tone(haze); g.fillRect(x, topY, w - 2, H - topY);
      if (layer && rnd() < 0.22) { g.fillRect(x + w * 0.4, topY - 10, 2, 10); if (sky.night > 0.4) { g.fillStyle = "rgba(255,80,80,.9)"; g.fillRect(x + w * 0.4 - 1, topY - 12, 4, 3); } }
      if (layer) {
        const lit = sky.night > 0.3;
        for (let wy = topY + 5; wy < H - 4; wy += 7) for (let wx = x + 3; wx < x + w - 6; wx += 5) {
          if (rnd() < (lit ? 0.3 * sky.night : 0.45)) {
            g.fillStyle = lit ? (rnd() < 0.8 ? `rgba(255,206,120,${0.85 * sky.night})` : `rgba(170,210,255,${0.7 * sky.night})`) : "rgba(255,255,255,.16)";
            g.fillRect(wx, wy, 2, 3);
          }
        }
      }
      x += w;
    }
  }
  // 지평선 안개: 도시 아랫부분을 하늘빛으로 감싼다
  const haze = g.createLinearGradient(0, horizon - 20, 0, H);
  haze.addColorStop(0, rgba(low, 0)); haze.addColorStop(1, rgba(low, wk === "fog" ? 0.85 : 0.35));
  g.fillStyle = haze; g.fillRect(0, horizon - 20, W, H);
  // 날씨 덧칠
  if (wk === "rain" || wk === "storm") {
    g.strokeStyle = "rgba(210,225,245,.35)"; g.lineWidth = 1;
    for (let i = 0; i < 520; i++) { const x = rnd() * W, y = rnd() * H; g.beginPath(); g.moveTo(x, y); g.lineTo(x - 5, y + 16); g.stroke(); }
    if (wk === "storm" && rnd() < 0.6) {   // 번개 한 줄기
      let x = W * (0.2 + rnd() * 0.6), y = 0; g.strokeStyle = "rgba(255,255,230,.85)"; g.lineWidth = 2; g.beginPath(); g.moveTo(x, y);
      while (y < horizon * 0.8) { x += (rnd() - 0.5) * 30; y += 12 + rnd() * 14; g.lineTo(x, y); }
      g.stroke();
    }
  } else if (wk === "snow") {
    g.fillStyle = "rgba(255,255,255,.85)";
    for (let i = 0; i < 420; i++) { g.beginPath(); g.arc(rnd() * W, rnd() * H, 0.8 + rnd() * 1.6, 0, Math.PI * 2); g.fill(); }
  } else if (wk === "fog") {
    g.fillStyle = "rgba(225,230,236,.35)"; g.fillRect(0, 0, W, H);
  }
  for (const t of outside.texs) t.needsUpdate = true;
  kick();
}

// ---------- 벽 기둥 전자시계: 지금 시각·날짜, 날씨가 있으면 기온 ----------
let clock = null;
function buildClock() {
  // 오른쪽(뒤쪽) 유리벽에 붙인 기둥, 시계는 벽면을 따라 방 안(+z)을 본다. 회의실·개발실 사이 복도 위(x≈3.9)
  const { z } = OUTSIDE, px = 3.9, pz = z + 0.5;
  box(1.0, 4.9, 1.0, 0x2a3242, px, 0, pz);
  const c = document.createElement("canvas"); c.width = 512; c.height = 288;
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  const screen = new THREE.Mesh(new THREE.PlaneGeometry(2.7, 1.52), new THREE.MeshBasicMaterial({ map: t, toneMapped: false }));
  screen.position.set(px, 3.75, pz + 0.56);
  officeRoot.add(screen);
  box(2.86, 1.68, 0.08, 0x111827, px, 2.91, pz + 0.52, { cast: false });   // 테두리
  clock = { c, t, key: "" };
  drawClock();
}
function drawClock() {
  if (!clock) return;
  const d = replayAt ? new Date(replayAt) : new Date(), h = replayAt ? null : FORCED_HOUR ?? null;
  const hh = h != null ? Math.floor(h) : d.getHours(), mm = h != null ? Math.round((h % 1) * 60) % 60 : d.getMinutes();
  const time = `${String(hh).padStart(2, "0")}:${String(mm).padStart(2, "0")}`;
  const loc = (window.I18N && I18N.lang === "en") ? "en-US" : "ko-KR";
  const date = d.toLocaleDateString(loc, { month: "numeric", day: "numeric", weekday: "short" });
  const wx = weather ? `${{ clear: "☀", partly: "⛅", cloudy: "☁", fog: "🌫", rain: "☂", snow: "❄", storm: "⚡" }[weather.kind] || ""} ${weather.temp}°` : "";
  const key = `${time}|${date}|${wx}`;
  if (key === clock.key) return;
  clock.key = key;
  const g = clock.c.getContext("2d"), W = clock.c.width, H = clock.c.height;
  const bg = g.createLinearGradient(0, 0, 0, H); bg.addColorStop(0, "#0b1220"); bg.addColorStop(1, "#05080f");
  g.fillStyle = bg; g.fillRect(0, 0, W, H);
  g.textAlign = "center"; g.textBaseline = "middle";
  g.shadowColor = "rgba(94,234,212,.9)"; g.shadowBlur = 18;
  g.fillStyle = "#5eead4"; g.font = `700 168px ui-monospace, "SF Mono", Menlo, monospace`;
  g.fillText(time, W / 2, H * 0.4);
  g.shadowBlur = 8; g.shadowColor = "rgba(251,191,36,.7)";
  g.fillStyle = "#fbbf24"; g.font = `800 56px ${FONT}`;
  g.fillText(wx ? `${date}  ${wx}` : date, W / 2, H * 0.83);
  g.shadowBlur = 0;
  clock.t.needsUpdate = true;
  kick();
}
// 시계는 분이 바뀔 때, 풍경은 10분 단위가 바뀔 때만 다시 그린다(같으면 키가 같아 그냥 지나감). 날씨는 30분마다
setInterval(() => { drawClock(); if (outside && outside.project) drawOutside(outside.n, outside.project); }, 15 * 1000);
setInterval(() => { refreshWeather().then(() => { drawClock(); if (outside && outside.project) drawOutside(outside.n, outside.project); }); }, 30 * 60 * 1000);
const DOOR_W = 1.8;
function backWall(r) {
  const z = r.z0, gap = r.door[1] === r.z0 ? r.door[0] : null;
  const segs = gap === null ? [[r.x0, r.x1]] : [[r.x0, gap - DOOR_W / 2], [gap + DOOR_W / 2, r.x1]];
  for (const [a, b] of segs) themed.push([box(b - a, 1.5, 0.16, 0xf1f5f9, (a + b) / 2, 0, z, { block: true }), 0xf1f5f9, 0.42]);
  if (gap !== null) for (const sd of [-1, 1]) box(0.16, 1.62, 0.26, 0x94a3b8, gap + sd * DOOR_W / 2, 0, z);   // 문틀 기둥
}

// ---------- 층마다 다른 분위기 ----------
// 색조는 층 배지와 같은 색(층 번호 × 47°). 채광은 높이를 따른다: 아래층은 서늘하고 어둑하게,
// 위층으로 갈수록 해가 높고 따뜻하고 밝게. 해의 방향도 층마다 돌아서 그림자 방향이 달라진다.
// 지상은 1F·2F…, 지하(1시간 넘게 모두 쉰 층)는 B1·B2…(오래 쉴수록 깊이). n 은 지상 양수, 지하 음수
const BASEMENT_SEC = 3600;
const floorHue = n => n > 0 ? (n * 47) % 360 : 215;
const floorLabel = n => n > 0 ? `${n}F` : `B${-n}`;
const levelOf = n => n > 0 ? n : n + 1;      // 끊김 없는 번호(…B2=-1, B1=0, 1F=1…): 엘리베이터가 0층 없이 센다
const nOfLevel = l => l > 0 ? l : l - 1;
let themeKey = "";
function applyTheme(n, total, project) {
  const key = `${n}/${total}/${project}`;
  if (key === themeKey) return;
  themeKey = key;
  const under = n < 0;
  const hue = floorHue(n), f = under ? 0 : total > 1 ? (n - 1) / (total - 1) : 0.5;
  const tintC = new THREE.Color().setHSL(hue / 360, 0.6, 0.66);
  for (const [m, base, amt] of themed) m.material = mat(new THREE.Color(base).lerp(tintC, amt).getHex());
  // 아래층 = 이른 아침(낮고 푸른 빛, 긴 그림자) … 위층 = 한낮·노을(높고 따뜻한 빛). 전체 밝기는 처음 값 근처를 지킨다
  sun.intensity = 1.5 + 0.7 * f;
  sun.color.set(0xbfd6ff).lerp(new THREE.Color(0xffd9a0), f);
  const ang = (25 + n * 52) * Math.PI / 180, h = 14 + 24 * f;
  sun.position.set(Math.cos(ang) * 24, h, Math.sin(ang) * 24);
  hemi.intensity = 1.15 + 0.3 * f;
  if (under) { sun.intensity = 0.95; sun.color.set(0x9fb4d8); hemi.intensity = 0.95; }   // 지하: 창 없는 형광등 빛
  hemi.color.setHSL(hue / 360, 0.45, 0.96);
  hemi.groundColor.setHSL(hue / 360, 0.25, 0.7);
  stage.style.setProperty("--fh", hue);
  stage.style.setProperty("--fl", (14 + 10 * f).toFixed(0) + "%");
  // 바닥 층 번호
  const c = document.createElement("canvas"); c.width = 1024; c.height = 256;
  const g = c.getContext("2d");
  g.fillStyle = `hsla(${hue}, 70%, 40%, 0.95)`; g.font = `900 210px ${FONT}`; g.textBaseline = "middle";
  g.fillText(floorLabel(n), 10, 136);
  const w = g.measureText(floorLabel(n)).width;
  g.fillStyle = `hsla(${hue}, 50%, 32%, 0.85)`; g.font = `800 92px ${FONT}`; g.fillText(project.slice(0, 16), w + 40, 140);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace; t.anisotropy = 4;
  if (floorDecal.material.map) floorDecal.material.map.dispose();
  floorDecal.material.map = t; floorDecal.material.needsUpdate = true;
  setElevSign(floorLabel(n), hue);
  drawOutside(n, project);
}
function setElevSign(text, hue) {
  setSignOn(elevSign, text, hue);
  if (cabin) setSignOn(cabin.sign, text, hue);
}
function setSignOn(sprite, text, hue) {
  const c = document.createElement("canvas"); c.width = 256; c.height = 128;
  const g = c.getContext("2d");
  g.fillStyle = "#0b1220"; roundRect(g, 4, 4, 248, 120, 18); g.fill();
  g.strokeStyle = `hsl(${hue}, 70%, 55%)`; g.lineWidth = 6; roundRect(g, 4, 4, 248, 120, 18); g.stroke();
  g.fillStyle = "#fbbf24"; g.shadowColor = "#f59e0b"; g.shadowBlur = 18;
  g.font = `800 76px ${FONT}`; g.textAlign = "center"; g.textBaseline = "middle"; g.fillText(text, 128, 68);
  const t = new THREE.CanvasTexture(c); t.colorSpace = THREE.SRGBColorSpace;
  if (sprite.material.map) sprite.material.map.dispose();
  sprite.material.map = t; sprite.material.needsUpdate = true;
  sprite.scale.set(1.9, 0.95, 1);
}
function buildLibrary(r) {
  const books = [0xef4444, 0x3b82f6, 0x10b981, 0xf59e0b, 0x8b5cf6, 0x0ea5e9];
  for (let i = 0; i < 3; i++) {
    const x = r.x0 + 1.8 + i * 2.9, z = r.z0 + 0.45;
    box(2.0, 2.3, 0.55, 0x9a6b43, x, 0, z, { block: true });
    for (let s = 0; s < 3; s++) for (let b = 0; b < 7; b++)
      box(0.2, 0.42, 0.42, books[(i + s + b) % books.length], x - 0.75 + b * 0.25, 0.25 + s * 0.72, z + 0.08, { cast: false });
    r.seats.push([x, z + 1.35]);
  }
  box(3.2, 0.08, 1.3, 0xc8a27a, r.cx + 0.5, 0.74, r.cz + 1.4, { block: true });
  box(0.12, 0.74, 0.12, 0x8b6b4a, r.cx + 0.5, 0, r.cz + 1.4);
  for (const dx of [-1, 0, 1]) { chair(r.cx + 0.5 + dx * 1.0, r.cz + 2.4, 0xb7791f, Math.PI); r.seats.push([r.cx + 0.5 + dx * 1.0, r.cz + 2.35]); }
  plant(r.x1 - 0.8, r.z1 - 0.8, 0.8);
}
function buildMeeting(r) {
  box(4.2, 0.08, 1.9, 0xffffff, r.cx, 0.74, r.cz + 0.6, { block: true });
  box(3.8, 0.74, 0.12, 0xcbd5e1, r.cx, 0, r.cz + 0.6, { cast: false });
  for (let i = 0; i < 3; i++) {
    const x = r.cx - 1.35 + i * 1.35;
    chair(x, r.cz - 0.75, 0x334155, 0); r.seats.push([x, r.cz - 0.75]);
    chair(x, r.cz + 1.95, 0x334155, Math.PI); r.seats.push([x, r.cz + 1.95]);
  }
  box(3.0, 1.3, 0.06, 0xffffff, r.cx + 2.2, 0.5, r.z0 + 0.12);
  [0xef4444, 0x22c55e, 0x3b82f6].forEach((c, i) => box(0.5, 0.35, 0.02, c, r.cx + 1.3 + i * 0.7, 1.1, r.z0 + 0.17, { cast: false }));
}
function buildDev(r) {
  for (let row = 0; row < 2; row++) for (let col = 0; col < 3; col++) {
    const x = r.x0 + 2.2 + col * 3.9, z = r.z0 + 2.0 + row * 3.2;
    desk(x, z); chair(x, z + 0.75, 0x3b5bdb, Math.PI);
    r.seats.push([x, z + 0.8]);
  }
  plant(r.x1 - 0.7, r.z1 - 0.7, 0.8);
}
function buildLounge(r) {
  themed.push([box(6.5, 0.02, 4.5, 0xe9d5b9, r.cx, 0.05, r.cz + 0.5, { cast: false }), 0xe9d5b9, 0.45]);
  box(4.4, 0.45, 1.0, 0x7c4a2d, r.cx, 0, r.z0 + 1.2, { block: true });
  box(4.4, 0.75, 0.3, 0x6b3f26, r.cx, 0.2, r.z0 + 0.75);
  box(1.0, 0.45, 2.6, 0x7c4a2d, r.x0 + 1.4, 0, r.cz + 0.3, { block: true });
  box(1.6, 0.4, 0.9, 0xd6b894, r.cx + 0.3, 0, r.cz + 0.6, { block: true });
  box(1.4, 0.9, 0.08, 0x111827, r.x1 - 1.2, 0.7, r.z0 + 0.12);
  plant(r.x1 - 0.8, r.z1 - 0.8, 0.9);
  for (let row = 0; row < 3; row++) for (let i = 0; i < 4; i++)
    r.seats.push([r.x0 + 2.6 + i * 1.75 + (row % 2) * 0.85, r.z0 + 2.3 + row * 1.6]);
}
function buildMyDesk(r) {
  themed.push([box(9.0, 0.02, 6.0, 0xbcd4f2, r.cx, 0.05, r.cz, { cast: false }), 0xbcd4f2, 0.6]);
  box(4.4, 1.0, 0.9, 0xffffff, r.cx, 0, r.cz - 0.3, { block: true });
  box(4.4, 0.06, 1.1, 0xe2e8f0, r.cx, 1.0, r.cz - 0.3);
  box(2.0, 0.3, 0.02, 0xd97757, r.cx, 0.55, r.cz + 0.16, { cast: false });
  box(0.7, 0.45, 0.05, 0x1e293b, r.cx - 1.2, 1.06, r.cz - 0.55);
  me.pos = [r.cx, r.cz - 1.5];
  for (let i = 0; i < 4; i++) r.seats.push([r.cx - 2.0 + i * 1.33, r.cz + 1.4]);
  for (let i = 0; i < 3; i++) r.seats.push([r.cx - 1.4 + i * 1.4, r.cz + 2.6]);
}
const leds = [];
function buildServer(r) {
  for (let row = 0; row < 2; row++) for (let i = 0; i < 3; i++) {
    const x = r.x0 + 2.4 + i * 3.6, z = r.z0 + 1.0 + row * 3.4;
    box(1.0, 2.4, 0.9, 0x1f2937, x, 0, z, { block: true });
    for (let k = 0; k < 6; k++) {
      const led = box(0.08, 0.05, 0.02, 0x22c55e, x - 0.3 + (k % 3) * 0.12, 0.5 + Math.floor(k / 3) * 0.9, z + 0.46,
        { cast: false, mat: new THREE.MeshStandardMaterial({ color: 0x22c55e, emissive: k % 4 ? 0x22c55e : 0xf59e0b, emissiveIntensity: 1 }) });
      leds.push(led);
    }
    r.seats.push([x, z + 1.1]);
  }
}
let globe;
function buildSearch(r) {
  for (let i = 0; i < 2; i++) {
    const x = r.x0 + 1.8 + i * 1.9;
    box(0.5, 1.7, 0.4, 0x7c3aed, x, 0, r.z0 + 1.2, { block: true });
    box(0.42, 0.55, 0.03, 0xc4b5fd, x, 1.0, r.z0 + 1.42, { cast: false, mat: mat(0xc4b5fd, { emissive: 0x7c3aed, emissiveIntensity: 0.4 }) });
    r.seats.push([x, r.z0 + 2.2]);
  }
  cyl(0.08, 1.0, 0x64748b, r.x1 - 1.6, 0, r.cz); solid(r.x1 - 1.9, r.cz - 0.3, r.x1 - 1.3, r.cz + 0.3);
  globe = ball(0.55, 0x38bdf8, r.x1 - 1.6, 1.5, r.cz);
  box(1.6, 0.06, 0.9, 0xffffff, r.cx + 1.6, 0.72, r.z1 - 1.2, { block: true });
  r.seats.push([r.cx + 1.6, r.z1 - 0.5], [r.x1 - 1.6, r.cz + 1.1]);
}
const doors = [];
// 뒤(z0)·왼쪽(x0)은 막힌 벽, 앞(z1, 카메라 쪽)·오른쪽(x1)은 유리. 문은 오른쪽 가운데에서 앞뒤(z)로 열린다
const GLASS = new THREE.MeshStandardMaterial({ color: 0xcfe8ff, transparent: true, opacity: 0.26, roughness: 0.08, metalness: 0.2, depthWrite: false });
const GLASS_DOOR = new THREE.MeshStandardMaterial({ color: 0xd8e2ee, transparent: true, opacity: 0.55, roughness: 0.2, metalness: 0.5, depthWrite: false });
const EL_DOOR_W = 2.0;
function buildElevator() {
  const { x0, x1, z0, z1, doorZ } = ELEV, cx = (x0 + x1) / 2, cz = (z0 + z1) / 2, H = 3.0;
  box(x1 - x0, 0.05, z1 - z0, 0xcbd5e1, cx, 0, cz, { cast: false });
  box(x1 - x0, 3.2, 0.2, 0x94a3b8, cx, 0, z0 + 0.1, { block: true });          // 뒷벽(예전 문 자리)
  box(0.2, 3.2, z1 - z0, 0xa3b0c2, x0 + 0.1, 0, cz, { block: true });          // 왼벽
  box(x1 - x0, H, 0.08, 0, cx, 0, z1 - 0.04, { mat: GLASS, cast: false, block: true });   // 앞 유리
  const g0 = doorZ - EL_DOOR_W / 2, g1 = doorZ + EL_DOOR_W / 2;                // 오른쪽 유리(문 자리만 비움)
  box(0.08, H, g0 - z0, 0, x1 - 0.04, 0, (z0 + g0) / 2, { mat: GLASS, cast: false, block: true });
  box(0.08, H, z1 - g1, 0, x1 - 0.04, 0, (g1 + z1) / 2, { mat: GLASS, cast: false, block: true });
  // 유리 테두리와 문틀
  box(x1 - x0, 0.2, 0.2, 0x64748b, cx, H, z1 - 0.1);
  box(0.2, 0.2, z1 - z0, 0x64748b, x1 - 0.1, H, cz);
  box(0.2, H + 0.2, 0.2, 0x64748b, x1 - 0.1, 0, z1 - 0.1);
  for (const z of [g0, g1]) box(0.3, H, 0.22, 0x64748b, x1 - 0.1, 0, z);
  for (const sd of [-1, 1]) {
    const base = doorZ + sd * EL_DOOR_W / 4;
    doors.push({ m: box(0.08, H - 0.15, EL_DOOR_W / 2, 0, x1 - 0.02, 0, base, { mat: GLASS_DOOR, cast: false }), base, dir: sd, axis: "z", travel: EL_DOOR_W / 2 - 0.05 });
  }
  box(0.05, 0.3, 0.3, 0xfbbf24, x1 + 0.08, 1.5, g0 - 0.5, { mat: mat(0xfbbf24, { emissive: 0xf59e0b, emissiveIntensity: 0.6 }) });   // 호출 버튼
}
let doorOpenUntil = 0;

// 엘리베이터 바닥판: 평소엔 숨기고, 엘리베이터가 움직일 때만 '나'를 태우고 오르내린다(층 묶음 밖, 제자리)
let cabin = null;
function buildCabin() {
  const [x, z] = ELEV.inside, g = new THREE.Group();
  const plate = new THREE.Mesh(new THREE.BoxGeometry(3.4, 0.14, 3.6), new THREE.MeshStandardMaterial({ color: 0x94a3b8, metalness: 0.4, roughness: 0.4, transparent: true }));
  plate.position.y = 0.07; plate.castShadow = true; g.add(plate);
  const rim = new THREE.LineSegments(new THREE.EdgesGeometry(plate.geometry), new THREE.LineBasicMaterial({ color: 0xfbbf24, transparent: true }));
  rim.position.y = 0.07; g.add(rim);
  const sign = new THREE.Sprite(new THREE.SpriteMaterial({ transparent: true, depthTest: false })); sign.position.y = 3.4; sign.renderOrder = 12; g.add(sign);
  g.position.set(x, 0, z); g.visible = false;
  for (const mm of [plate.material, rim.material, sign.material]) mm.clippingPlanes = [FLOOR_CLIP];
  scene.add(g);
  // 내려갈 때 엘리베이터 바닥에 열리는 구멍(어두운 승강로 입구). 가운데서부터 벌어진다
  const hole = new THREE.Group();
  const pit = new THREE.Mesh(new THREE.PlaneGeometry(3.5, 3.7), new THREE.MeshBasicMaterial({ color: 0x05070c }));
  pit.rotation.x = -Math.PI / 2; hole.add(pit);
  const lip = new THREE.LineSegments(new THREE.EdgesGeometry(new THREE.BoxGeometry(3.5, 0.01, 3.7)), new THREE.LineBasicMaterial({ color: 0xfbbf24 }));
  hole.add(lip);
  hole.position.set(x, 0.065, z); hole.visible = false;
  scene.add(hole);
  cabin = { group: g, sign, hole, fadeMats: [plate.material, rim.material, sign.material] };
}
function buildCafe() {
  themed.push([box(11.5, 0.05, 4.8, 0xf3dfc6, 11, 0, 9.6, { cast: false }), 0xf3dfc6, 0.35]);
  for (let i = 0; i < 2; i++) for (let j = 0; j < 2; j++) {
    const x = 8.2 + i * 5.4, z = 8.4 + j * 2.4;
    cyl(0.55, 0.05, 0xffffff, x, 0.72, z); cyl(0.06, 0.72, 0x9ca3af, x, 0, z); solid(x - 0.5, z - 0.5, x + 0.5, z + 0.5);
    chair(x - 0.85, z, 0xf97316, Math.PI / 2); chair(x + 0.85, z, 0xf97316, -Math.PI / 2);
  }
}

// ---------- '나' ----------
const me = { pos: [0, 0], group: null, key: "" };

// ---------- 카메라 ----------
let zoom = 1;
function resize() {
  const w = stage.clientWidth, h = canvas.clientHeight;
  renderer.setSize(w, h, false);
  const aspect = w / h;
  viewH = Math.max(33, 49 / aspect);     // 바닥 전체가 들어오게
  camera.left = -viewH * aspect / 2; camera.right = viewH * aspect / 2;
  camera.top = viewH / 2; camera.bottom = -viewH / 2;
  camera.zoom = zoom;
  camera.updateProjectionMatrix();
  placeCamera();
}
function placeCamera() {
  camera.position.copy(target).add(CAM_OFFSET);
  camera.lookAt(target);
  camera.zoom = zoom; camera.updateProjectionMatrix();
  kick();
}
function resetCamera() { target.set(0, 0, 0.5); zoom = 1; placeCamera(); }
const RIGHT = new THREE.Vector3(1, 0, -1).normalize(), UPG = new THREE.Vector3(-1, 0, -1).normalize();
let drag = null;
canvas.addEventListener("pointerdown", e => { drag = { x: e.clientX, y: e.clientY, sx: e.clientX, sy: e.clientY, moved: false }; canvas.setPointerCapture(e.pointerId); });
let hovered = null;
canvas.addEventListener("pointermove", e => {
  if (!drag) { const k = hitKey(e); if (k !== hovered) { hovered = k; renderLabels(); } return; }
  const dx = e.clientX - drag.x, dy = e.clientY - drag.y;
  drag.x = e.clientX; drag.y = e.clientY;
  if (Math.hypot(e.clientX - drag.sx, e.clientY - drag.sy) > 4) drag.moved = true;
  const u = viewH / zoom / canvas.clientHeight;
  target.addScaledVector(RIGHT, -dx * u).addScaledVector(UPG, dy * u / ELEV_SIN);
  target.x = clamp(target.x, -20, 20); target.z = clamp(target.z, -15, 15);
  placeCamera();
});
canvas.addEventListener("pointerup", e => {
  if (drag && !drag.moved) pick(e);
  drag = null;
});
canvas.addEventListener("wheel", e => { e.preventDefault(); setZoom(zoom * Math.exp(-e.deltaY * 0.0015)); }, { passive: false });
canvas.addEventListener("dblclick", resetCamera);
$("zin").onclick = () => setZoom(zoom * 1.25);
$("zout").onclick = () => setZoom(zoom / 1.25);
$("zreset").onclick = resetCamera;
function setZoom(z) { const was = zoom >= 1.8; zoom = clamp(z, 0.6, 4); placeCamera(); if ((zoom >= 1.8) !== was) renderLabels(); }
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));

const ray = new THREE.Raycaster(), ndc = new THREE.Vector2();
function hitKey(e) {
  const r = canvas.getBoundingClientRect();
  ndc.set((e.clientX - r.left) / r.width * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
  ray.setFromCamera(ndc, camera);
  const hits = ray.intersectObjects([...actors.values()].filter(a => !a.leaving).map(a => a.hit));
  return hits.length ? hits[0].object.userData.key : null;
}
function pick(e) { const k = hitKey(e); if (k) select(k); }

// ---------- 사람 ----------
const actors = new Map();   // key -> actor
const lastRoom = new Map();
const seatOf = new Map();   // key -> {room, i}
const HIT = new THREE.BoxGeometry(1, 2.2, 1);
const HITMAT = new THREE.MeshBasicMaterial({ visible: false });
const BLOB = new THREE.CircleGeometry(0.5, 24);
const BLOBMAT = new THREE.MeshBasicMaterial({ color: 0x000000, transparent: true, opacity: 0.16, depthWrite: false });
const RING = new THREE.RingGeometry(0.55, 0.72, 32);
const RINGMAT = new THREE.MeshBasicMaterial({ color: 0x38bdf8, transparent: true, opacity: 0.95, depthWrite: false });
const CAPSULE = new THREE.CapsuleGeometry(0.3, 0.5, 6, 16);

function newActor(key, sub) {
  const group = new THREE.Group();
  const s = sub ? 0.95 : 1.3;
  group.scale.setScalar(s);
  const blob = new THREE.Mesh(BLOB, BLOBMAT); blob.rotation.x = -Math.PI / 2; blob.position.y = 0.06; group.add(blob);
  const ring = new THREE.Mesh(RING, RINGMAT); ring.rotation.x = -Math.PI / 2; ring.position.y = 0.07; ring.visible = false; group.add(ring);
  const hit = new THREE.Mesh(HIT, HITMAT); hit.position.y = 1.1; hit.userData.key = key; group.add(hit);
  const look = new THREE.Group(); group.add(look);
  officeRoot.add(group);
  const lab = document.createElement("div");
  lab.className = "lab" + (sub ? " sub" : "");
  // 위에서부터: 말풍선(Claude가 한 말) · 상태 배지(지금 하는 일) · 명찰(누구인지)
  lab.innerHTML = `<div class="say"><span class="q"></span></div><div class="pill"></div><div class="tag"><span class="t"></span><span class="g"><i></i></span></div>`;
  labels.appendChild(lab);
  return { key, sub, group, look, ring, hit, lab, lookKey: "", head: null, path: [], pos: [0, 0], room: "", leaving: false, opacity: 1, scale: s };
}
function setLook(a, ch, st) {
  a.ch = ch;   // 걷기 이미지(ch.walk)는 매 프레임 이걸 본다 — 모습이 그대로여도 설정이 바뀌면 새 것으로
  // 걷기 이미지를 미리 받아 둔다(첫 걸음에 아직 안 받은 장이 서 있는 모습으로 깜박이지 않게)
  for (const fr of Object.values(ch.walk || {})) for (const n of fr) for (const f of [false, true]) if (n) imageTexture(n, ch.pixel, f);
  const l = lookFor(ch, st);
  const k = `${l.image}|${l.emoji}|${ch.color}|${ch.pixel}|${l.image && imageTexture(l.image, ch.pixel).userData.ready}`;
  if (a.lookKey === k) return;
  a.lookKey = k;
  a.look.traverse(disposeOwnMat);
  a.look.clear(); a.head = null;
  a.baseTex = null;
  if (l.image) {
    const tex = imageTexture(l.image, ch.pixel);
    const sp = new THREE.Sprite(perActor(new THREE.SpriteMaterial({ map: tex, transparent: true, alphaTest: 0.08 })));
    spriteSize(sp, tex);
    sp.center.set(0.5, 0); sp.position.y = 0.05;
    a.look.add(sp); a.head = sp; a.baseTex = tex;
  } else {
    const body = new THREE.Mesh(CAPSULE, mat(new THREE.Color(ch.color).getHex()));
    body.position.y = 0.6; body.castShadow = true;
    a.look.add(body);
    const sp = new THREE.Sprite(perActor(new THREE.SpriteMaterial({ map: emojiTexture(l.emoji || "🙂"), transparent: true })));
    sp.scale.set(0.95, 0.95, 1); sp.position.y = 1.5;
    a.look.add(sp); a.head = sp;
  }
  kick();
}
function spriteSize(sp, tex) {
  const img = tex.image, asp = img && img.width ? img.width / img.height : 1;
  sp.scale.set(2.0 * asp, 2.0, 1);
}
// 걷는 동안 보일 텍스처. 카메라가 (+x,+z) 쪽에서 내려다보므로 화면 아래 = +x+z, 화면 오른쪽 = +x−z.
// 아래(↙↘)로 가면 앞모습, 위(↗↖)로 가면 뒷모습. 앞모습 원본은 ↙, 뒷모습 원본은 ↗ 를 보고 있어서
// 앞모습이 오른쪽으로, 뒷모습이 왼쪽으로 갈 때 좌우를 뒤집는다. 걸음(통통 튀기 한 번)마다 다음 장으로 넘긴다
const STEP_MS = Math.PI * 90;   // |sin(t/90)| 의 주기
function walkTexture(ac, dir, t) {
  const ch = ac.ch;
  if (!dir || !ch || !ch.walk || !ac.baseTex) return null;
  const down = dir[0] + dir[1], right = dir[0] - dir[1];
  const view = down >= 0 ? "front" : "back";
  const frames = (ch.walk[view] || []).filter(Boolean);
  if (!frames.length) return null;
  const flip = view === "front" ? right > 0 : right < 0;
  const tex = imageTexture(frames[Math.floor(t / STEP_MS) % frames.length], ch.pixel, flip);
  return tex.userData.ready ? tex : null;
}
function applyWalk(ac, dir, t) {
  if (!ac.head || !ac.baseTex) return;
  const tex = walkTexture(ac, dir, t) || ac.baseTex;
  if (ac.head.material.map === tex) return;
  ac.head.material.map = tex; ac.head.material.needsUpdate = true;
  spriteSize(ac.head, tex);
}
// 사람마다 따로 만든 재질(얼굴 스프라이트, 흐리게 하려고 복제한 재질)은 그 사람이 없어질 때 함께 버린다.
// 공용 재질(mat() 캐시, 그림자·고리)과 텍스처 캐시(emoji·이미지)는 버리지 않는다
const perActor = m => { m.userData.perActor = true; return m; };
function disposeOwnMat(m) { if (m.material && (m.userData.own || m.material.userData.perActor)) m.material.dispose(); }
function setOpacity(a, o) {
  a.opacity = o;
  a.group.traverse(m => {
    if (!m.material || m === a.hit) return;
    if (!m.userData.own) {
      const orig = m.material;
      m.userData.base = orig.opacity; m.material = orig.clone(); m.userData.own = true;
      if (orig.userData.perActor) orig.dispose();   // 복제로 바꿔 끼운 원본 스프라이트 재질
    }
    m.material.transparent = true;
    m.material.opacity = m.userData.base * o;
  });
}
function setClip(a, on) {
  setOpacity(a, a.opacity ?? 1);   // 재질을 그 사람 전용으로 복제해 둔다
  a.group.traverse(m => {
    if (!m.material || m === a.hit) return;
    m.material.clippingPlanes = on ? [FLOOR_CLIP] : null;
    m.material.needsUpdate = true;
  });
}
function disposeActor(a) {
  a.group.removeFromParent();   // 사람은 층 묶음(officeRoot) 안에 있다
  a.group.traverse(disposeOwnMat);
  a.lab.remove();
}

function seatPos(roomId, i) {
  const r = R[roomId];
  if (i < r.seats.length) return r.seats[i];
  // 자리가 모자라면 방 앞쪽 빈 곳에 줄을 세운다
  const j = i - r.seats.length, cols = Math.max(1, Math.floor((r.x1 - r.x0 - 2) / 1.3));
  return [r.x0 + 1.2 + (j % cols) * 1.3, r.z1 - 0.9 - Math.floor(j / cols) * 1.3];
}
function takeSeat(key, roomId) {
  const used = new Set();
  for (const [k, s] of seatOf) if (k !== key && s.room === roomId) used.add(s.i);
  const prev = seatOf.get(key);
  let i = prev && prev.room === roomId && !used.has(prev.i) ? prev.i : 0;
  while (used.has(i)) i++;
  seatOf.set(key, { room: roomId, i });
  return seatPos(roomId, i);
}

// ---------- 상태 ----------
let state = null, cfg = null, floorKey = null, selected = null, skew = 0, dirtyLooks = false;
// 층에 들어오면 그 층에서 가장 최근에 일한 세션을 골라 둔다(일하는 중인 세션 먼저).
// pickPending = 이 층에서 아직 자동으로 고르지 않음, autoPicked = 지금 선택이 자동으로 고른 것
let pickPending = true, autoPicked = false, hashSel = null;   // hashSel: 주소의 s= 로 고를 세션(층을 바꾼 뒤에 고른다)
const logs = new Map();       // project -> [{ts, who, text}]
const prevTool = new Map();   // key -> "tool target"
// 순회 재생: ▶ 이면 근무 중인 층을 아래층부터 정해진 간격으로 돌아가며 보여 준다.
// 사람이 화면을 쓰는 동안(클릭·드래그·휠·키 입력, 메시지 칸에 커서나 쓰던 글이 있을 때)은 잠깐 멈추고,
// IDLE_RESUME_MS 동안 입력이 없으면 멈춘 자리에서 남은 시간만큼 이어서 돈다.
const IDLE_RESUME_MS = 20000;
let playing = false, rotateSec = 20, rotateAt = 0, lastInput = 0, lastTick = Date.now(), pausedNow = false;
const PLAYER_CONTROLS = "#play, #rotate";   // 재생 버튼·간격 고르기는 '사용 중'으로 치지 않는다
for (const ev of ["pointerdown", "keydown", "wheel", "input"]) {
  document.addEventListener(ev, e => {
    if (e.target instanceof Element && e.target.closest(PLAYER_CONTROLS)) return;
    lastInput = Date.now();
  }, { capture: true, passive: true });
}
function userBusy() {
  const ta = $("composeText");
  return Date.now() - lastInput < IDLE_RESUME_MS || document.activeElement === ta || (ta && ta.value.trim() !== "");
}
try { playing = localStorage.getItem("office.play") === "1"; rotateSec = +localStorage.getItem("office.rotate") || 20; } catch (_) {}
function savePlay() { try { localStorage.setItem("office.play", playing ? "1" : "0"); localStorage.setItem("office.rotate", String(rotateSec)); } catch (_) {} }
function setPlaying(on) {
  playing = on; rotateAt = Date.now(); lastInput = 0; pausedNow = false; savePlay();
  $("progress").parentElement.classList.remove("paused");
  $("play").innerHTML = on ? '<i class="fa-solid fa-stop"></i> ' + t("정지") : '<i class="fa-solid fa-play"></i> ' + t("재생");
  $("play").classList.toggle("on", on);
  setHTML($("playHint"), on ? t("근무 중인 층을 돌아가며 보는 중") : t("근무 중인 층 순회"));
  $("progress").style.width = "0%";
}
$("play").onclick = () => setPlaying(!playing);
$("rotate").value = String(rotateSec);
$("rotate").onchange = e => { rotateSec = +e.target.value; rotateAt = Date.now(); savePlay(); };
function rotateTick() {
  const nowMs = Date.now(), dt = nowMs - lastTick;
  lastTick = nowMs;
  if (document.hidden) { rotateAt += dt; return; }   // 탭이 숨겨진 동안은 순회도 멈춘다(남은 시간 그대로)
  if (!playing || !state) return;
  const busy = userBusy() && !transit;
  if (busy) {
    rotateAt += dt;   // 멈춘 동안 흐른 시간만큼 미뤄 남은 시간을 그대로 둔다
    const ta = $("composeText");
    const left = Math.ceil((IDLE_RESUME_MS - (nowMs - lastInput)) / 1000);
    setHTML($("playHint"), '<i class="fa-solid fa-circle-pause"></i>' + (document.activeElement === ta || (ta && ta.value.trim())
      ? t("메시지를 쓰는 중이라 멈춤") : t("사용 중이라 잠깐 멈춤 · {n}초 뒤 이어서", { n: Math.max(1, left) })));
  } else if (pausedNow) {
    setHTML($("playHint"), t("근무 중인 층을 돌아가며 보는 중"));
  }
  if (busy !== pausedNow) { pausedNow = busy; $("progress").parentElement.classList.toggle("paused", busy); }
  if (busy) return;
  const p = Math.min(1, (nowMs - rotateAt) / (rotateSec * 1000));
  $("progress").style.width = (p * 100).toFixed(1) + "%";
  if (p < 1) return;
  if (transit) return;
  rotateAt = Date.now();
  const active = floors().filter(f => f.busy).sort((a, b) => a.n - b.n);  // 아래층부터 올라간다
  if (!active.length) return;
  const cur = active.find(f => f.project === floorKey);
  // 지금 층보다 위의 첫 근무 층, 없으면 맨 아래 근무 층으로 돌아간다
  const curN = (floors().find(f => f.project === floorKey) || {}).n || 0;
  const next = active.find(f => f.n > curN) || active[0];
  if (next.project !== floorKey || !cur) travelTo(next.project);
}

// ---------- '나'의 엘리베이터 이동 ----------
// 걸어서 엘리베이터에 타고(walk) → 문 닫힘(close) → 빌딩 엘리베이터 칸이 그 층으로(ride)
// → 새 층에서 문 열림(arrive) → 내 자리로 걸어감(out)
let transit = null;
function travelTo(project) {
  const f = floors().find(x => x.project === project);
  if (!f) return;
  if (transit || !me.actor) { gotoFloor(project); return; }
  const from = (floors().find(x => x.project === floorKey) || {}).n;
  transit = { target: project, n: f.n, from, phase: "walk", t: performance.now() };
  me.actor.path = route(me.actor.pos, ELEV.inside);
  mePill(t("{f}로 가는 중", { f: floorLabel(f.n) }));
}
function mePill(text) {
  const p = me.actor.lab.querySelector(".pill");
  if (setHTML(p, text ? `<i class="fa-solid fa-elevator"></i>${esc(text)}` : "")) { p.dataset.st = text ? "trip" : ""; me.actor.lab._dirty = true; kick(); }
}
function stepTransit(t) {
  const m = me.actor, tr = transit;
  if (tr.phase === "walk") {
    if (Math.hypot(m.pos[0] - ELEV.door[0], m.pos[1] - ELEV.door[1]) < 3) doorOpenUntil = t + 800;   // 문 앞에 오면 연다
    if (!m.path.length) { tr.phase = "close"; tr.t = t; doorOpenUntil = 0; }
  } else if (tr.phase === "close" && t - tr.t > 800) {
    // 층은 그대로 두고 '나'와 엘리베이터 바닥판만 위로(또는 아래로) 사라졌다가, 새 층에서 반대쪽에서 나타난다
    tr.phase = "ride"; tr.t = t;
    const from = tr.from ?? tr.n;
    tr.dir = tr.n >= from ? 1 : -1;
    tr.floors = Math.max(1, Math.abs(levelOf(tr.n) - levelOf(from)));
    tr.vanish = 1100; tr.travel = 500 + tr.floors * 550; tr.appear = 1100;
    tr.dur = tr.vanish + tr.travel + tr.appear;
    tr.shown = null; tr.swapped = false;
    scene.attach(m.group);                       // '나'는 층 묶음에서 빠져 바닥판과 함께 움직인다
    setClip(m, true);
    cabin.group.visible = true; cabin.group.position.y = 0;
    $("stage").classList.add("riding");
    $("ride").classList.add("on");
    placeCar(tr.target, tr.dur);
  } else if (tr.phase === "ride") {
    // 위로 갈 때는 높이 올라가며 흐려진다. 아래로 갈 때는 바닥에 구멍이 열리고 그 속으로 내려가며,
    // 바닥 아래는 잘라 그리지 않는다(FLOOR_CLIP). 새 층에서 아래로부터 올라올 때도 구멍을 열고 닫는다
    const el = t - tr.t, from = tr.from ?? tr.n, UP = 7, DEPTH = 3.8;
    let y = 0, alpha = 1, cur = from, hole = 0, labA = 1;
    if (el < tr.vanish) {                        // 떠나기
      const p = el / tr.vanish;
      if (tr.dir > 0) { y = UP * p * p; alpha = 1 - p; labA = 1 - p; }
      else { hole = Math.min(1, p * 5); const q = Math.max(0, (p - 0.18) / 0.82); y = -DEPTH * q * q; labA = 1 - q; }
    } else if (el < tr.vanish + tr.travel) {      // 이동: 아무도 안 보이고 층 숫자만 올라간다(그사이 층을 바꾼다)
      if (!tr.swapped) {
        tr.swapped = true;
        $("stage").classList.add("swap"); setTimeout(() => $("stage").classList.remove("swap"), 450);
        gotoFloor(tr.target);
      }
      const p = (el - tr.vanish) / tr.travel;
      cur = nOfLevel(Math.round(levelOf(from) + (levelOf(tr.n) - levelOf(from)) * p));
      y = tr.dir > 0 ? UP : -DEPTH; alpha = tr.dir > 0 ? 0 : 1; labA = 0;
      hole = tr.dir > 0 ? 0 : Math.max(0, 1 - (el - tr.vanish) / 350);   // 내려간 뒤 구멍이 닫힌다
    } else {                                     // 도착
      const p = Math.min(1, (el - tr.vanish - tr.travel) / tr.appear);
      if (tr.dir > 0) {                          // 아래에서 구멍을 열고 올라온다
        hole = p < 0.82 ? Math.min(1, p * 5) : Math.max(0, (1 - p) / 0.18);
        const r = Math.min(1, Math.max(0, (p - 0.1) / 0.72)), e = 1 - (1 - r) * (1 - r);
        y = -DEPTH * (1 - e); labA = e;
      } else {                                   // 위에서 내려온다
        const q = 1 - (1 - p) * (1 - p);
        y = UP * (1 - q); alpha = q; labA = q;
      }
      cur = tr.n;
    }
    cabin.hole.visible = hole > 0.01;
    cabin.hole.scale.set(Math.max(0.01, hole), 1, Math.max(0.01, hole));
    cabin.group.position.y = y;
    m.rideY = y;
    setOpacity(m, alpha);
    m.lab.style.opacity = String(labA);
    cabin.fadeMats.forEach(mm => { mm.opacity = alpha; });
    if (cur !== tr.shown) {
      tr.shown = cur;
      const arrow = tr.n > from ? "▲" : tr.n < from ? "▼" : "■";
      const icon = tr.n > from ? "fa-arrow-up" : tr.n < from ? "fa-arrow-down" : "fa-elevator";
      $("ride").innerHTML = `<i class="fa-solid fa-elevator"></i> <i class="fa-solid ${icon}"></i> <b>${floorLabel(cur)}</b>` +
        (cur === tr.n ? ` <span>${esc(tr.target)}</span>` : ` <span><i class="fa-solid fa-arrow-right"></i> ${floorLabel(tr.n)}</span>`);
      setElevSign(`${arrow}${cur > 0 ? cur : floorLabel(cur)}`, floorHue(cur));
    }
    if (el >= tr.dur + 150) {
      if (!tr.swapped) { tr.swapped = true; gotoFloor(tr.target); }
      endRide();
      tr.phase = "arrive"; tr.t = t; doorOpenUntil = t + 2600;
      m.pos = ELEV.inside.slice();
      setTimeout(() => $("ride").classList.remove("on"), 900);
    }
  } else if (tr.phase === "arrive" && t - tr.t > 600) {
    tr.phase = "out"; m.path = route(m.pos, me.pos);
  } else if (tr.phase === "out" && !m.path.length) {
    transit = null; mePill(""); rotateAt = Date.now();
  }
}
// 탑승 연출을 정리하고 '나'를 다시 층 묶음에 넣는다(도착했을 때, 또는 손으로 층을 바꿔 끊었을 때)
function endRide() {
  officeRoot.position.y = 0;
  if (cabin) { cabin.group.visible = false; cabin.group.position.y = 0; cabin.hole.visible = false; cabin.fadeMats.forEach(mm => { mm.opacity = 1; }); }
  if (me.actor) {
    me.actor.rideY = 0;
    setOpacity(me.actor, 1);
    setClip(me.actor, false);
    me.actor.lab.style.opacity = "";
    if (me.actor.group.parent !== officeRoot) officeRoot.attach(me.actor.group);
  }
  $("stage").classList.remove("riding");
}
function placeCar(project, ms) {
  const story = [...$("floors").querySelectorAll(".story")].find(x => x.dataset.p === project);
  const car = $("car");
  if (ms) setStyle(car, "transition-duration", `${ms}ms, .3s`);
  else if (!(transit && transit.phase === "ride")) setStyle(car, "transition-duration", "");
  if (!story || !story.offsetWidth) { car.style.display = "none"; return; }
  car.style.display = "";
  setStyle(car, "transform", `translate(${story.offsetLeft + story.offsetWidth - 18}px, ${story.offsetTop + 3}px)`);
}
setInterval(rotateTick, 200);

function stateOf(a) {
  // 권한 창을 띄우고 사용자의 승인을 기다리는 중(선택 훅을 넣은 컴퓨터만 보낸다). 그 도구의 방에 서서 기다린다
  if (a.kind === "approval") return "approval";
  if (a.stalled) return "stalled";
  if (a.kind === "working" || a.kind === "shell") return "working";
  if (a.kind === "waiting") return "waiting";   // 턴은 끝났지만 백그라운드 작업을 기다리는 중(불은 켜 둔다)
  return a.kind === "thinking" ? "thinking" : "idle";
}
function roomFor(key, a, parentRoom) {
  let room;
  if (a.fixedRoom) room = a.fixedRoom;
  else if (a.kind === "idle") room = "lounge";
  else if (a.kind === "waiting") room = (a.bg && a.bg[0]) ? roomForTool(cfg, a.bg[0].tool) : (lastRoom.get(key) || "server");
  else if (a.kind === "shell") room = "server";
  else if (a.tool) room = roomForTool(cfg, a.tool);
  else room = lastRoom.get(key) || parentRoom || (a.recent && a.recent[0] ? roomForTool(cfg, a.recent[0].tool) : cfg.defaultRoom);
  if (!R[room] || (room === "lounge" && a.kind !== "idle")) room = cfg.defaultRoom || "dev";
  lastRoom.set(key, room);
  return room;
}
// ---------- 분류: 층 묶음과 작업 종류 ----------
// 허브가 state.atlas 로 보낸다: groups(묶음 순서 — 색이 순서에 묶여 있다), projects(프로젝트 → 묶음), work(세션 → 작업 종류), ai(정리 상태)
const GROUP_COLORS = ["#38bdf8", "#a78bfa", "#34d399", "#f59e0b", "#f472b6", "#60a5fa", "#facc15"], NO_GROUP_COLOR = "#64748b";
const WORK = { feature: [t("기능 개발"), "#34d399"], fix: [t("버그 수정"), "#f87171"], refactor: [t("구조 정리"), "#a78bfa"], research: [t("조사·설계"), "#38bdf8"],
  docs: [t("문서"), "#fbbf24"], test: [t("시험·검토"), "#f472b6"], ops: [t("배포·운영"), "#fb923c"], other: [t("기타"), "#64748b"] };
const NO_ATLAS = { groups: [], projects: {}, work: {}, ai: {} };
const atlasOf = () => (state && state.atlas) || NO_ATLAS;
const groupOf = p => atlasOf().projects[p] || "";
const groupColor = g => { const i = atlasOf().groups.indexOf(g); return i < 0 ? NO_GROUP_COLOR : GROUP_COLORS[i % GROUP_COLORS.length]; };
const groupName = g => g || t("미분류");
const workOf = a => (a && !a.virtual && !a.replay && a.host && !tgBoundTo(a).length && atlasOf().work[a.host + "/" + a.id]) || "";
// 세션의 작업 종류 태그. '기타'는 알려 주는 것이 없어 붙이지 않는다
function workTag(a) { const w = workOf(a); return w && w !== "other" ? `<span class="wk" style="--c:${WORK[w][1]}">${esc(WORK[w][0])}</span>` : ""; }
function floors() {
  const m = new Map(), tg = tgFloor();
  for (const a of state.agents) {
    if (tg && tg.bound.has(a.host + "/" + a.id)) { tg.floor.agents.push(a); continue; }   // 텔레그램에 붙인 세션은 그 층으로
    const f = m.get(a.project) || { project: a.project, agents: [], busy: 0, last: 0, first: Infinity, host: a.host };
    f.agents.push(a); f.busy += a.kind !== "idle" ? 1 : 0;
    f.last = Math.max(f.last, a.lastActivity || 0); f.first = Math.min(f.first, a.startedAt || 0);
    m.set(a.project, f);
  }
  // 지상: 처음 시작한 순서대로 1F, 2F…  지하: 모두 쉰 채 1시간이 넘은 층, 최근에 쉰 층이 B1 이고 오래될수록 깊다
  const now = Date.now() / 1000 - skew, all = [...m.values()];
  const under = f => !f.busy && now - f.last > BASEMENT_SEC;
  // 묶음이 있으면 같은 묶음의 층을 붙여 둔다: 첫 묶음이 빌딩 위쪽, 묶음이 없는 층은 맨 아래
  const gs = atlasOf().groups, rank = f => { const i = gs.indexOf(groupOf(f.project)); return i < 0 ? gs.length : i; };
  const up = all.filter(f => !under(f)).sort((x, y) => rank(y) - rank(x) || x.first - y.first).map((f, i) => ({ ...f, n: i + 1 }));
  const down = all.filter(under).sort((x, y) => y.last - x.last).map((f, i) => ({ ...f, n: -(i + 1), under: true }));
  if (tg) {   // 맨 위층. 비서·연결된 사람은 화면에만 있는 사람이라 근무 수에 세지 않는다
    const f = tg.floor;
    for (const a of f.agents) if (!a.virtual) { f.busy += a.kind !== "idle" ? 1 : 0; f.last = Math.max(f.last, a.lastActivity || 0); f.host = f.host || a.host; }
    up.push({ ...f, n: up.length + 1 });
  }
  return up.concat(down).map(f => ({ ...f, git: floorGit(f), group: f.tg ? "" : groupOf(f.project) }));
}
// ---------- 텔레그램 층 ----------
// 허브에 봇이 있고 연결된 채팅이 하나라도 있으면 맨 위에 「Telegram」 층이 생긴다. 붙인 세션이 이 층으로 오고,
// 회의실에 봇 비서(🤖), 라운지에 연결된 사람(📱)이 있다. 비서·사람은 화면에만 있는 사람(virtual) — 근무 수·순회·요약에 세지 않는다
const TG_FLOOR = "Telegram";
const TG_BOT_CH = { id: "_tgbot", name: "텔레그램 비서", emoji: "🤖", color: "#229ED9", image: "", states: {} };
const TG_USER_CH = { id: "_tguser", name: "텔레그램", emoji: "📱", color: "#38bdf8", image: "", states: {} };
function tgFloor() {
  const tg = state && state.telegram;
  if (!tg || !tg.enabled || !(tg.links || []).length) return null;
  const now = Date.now() / 1000 - skew, log = tg.log || [];
  const recent = x => x && now - x.ts < 600;
  const lastBot = [...log].reverse().find(x => x.dir === "out");
  const bot = { id: "_tg:bot", virtual: "bot", virtualCh: TG_BOT_CH, project: TG_FLOOR, host: "", name: tg.bot ? "@" + tg.bot : t("텔레그램 비서"),
    title: t("텔레그램 비서"), kind: "waiting", fixedRoom: "meeting", since: (lastBot || {}).ts || now, lastActivity: (lastBot || {}).ts || 0, startedAt: 0, tools: 0,
    say: recent(lastBot) ? `${tgKindIcon(lastBot.kind)} ${lastBot.text}` : "",
    pill: `<i class="fa-solid fa-paper-plane"></i>${esc(tg.bot ? "@" + tg.bot : t("텔레그램 비서"))}${tg.error ? ` · <span class="tg-err">${esc(t("연결 오류"))}</span>` : ""}` };
  const people = tg.links.map(l => {
    const last = [...log].reverse().find(x => x.dir === "in" && x.who === l.name);
    return { id: "_tg:" + l.id, virtual: "user", link: l, virtualCh: TG_USER_CH, project: TG_FLOOR, host: "", name: l.name, title: l.name,
      kind: "idle", since: (last || {}).ts || now, lastActivity: (last || {}).ts || 0, startedAt: 0, tools: 0,
      say: recent(last) && last.kind === "msg" ? last.text : "",
      pill: `<i class="fa-solid fa-mobile-screen"></i>${esc(l.name)}${l.muted ? ` · <i class="fa-solid fa-bell-slash"></i>` : ""}` };
  });
  const bound = new Set(tg.links.filter(l => l.bind).map(l => l.bind.host + "/" + l.bind.session));
  return { bound, floor: { project: TG_FLOOR, tg: true, agents: [bot, ...people], busy: 0, last: 0, first: 0, host: "" } };
}
const realN = f => f.agents.filter(a => !a.virtual).length;   // 층의 세션 수(텔레그램 층의 비서·사람은 빼고)
const tgKindIcon = k => ({ approval: "✋", done: "✅", stalled: "⏳", digest: "📋", reply: "💬", bind: "📎", link: "🔗", allow: "👍", deny: "🙅" }[k] || "✉️");
function tgLinks() { return (state && state.telegram && state.telegram.enabled && state.telegram.links) || []; }
function tgBoundTo(a) { return tgLinks().filter(l => l.bind && l.bind.host === a.host && l.bind.session === a.id); }
// 층의 git 상태: 작업 폴더(저장소 뿌리·worktree)마다 한 번씩 더한다. 수집기가 30초마다 잰 값
function floorGit(f) {
  const seen = new Map();
  for (const a of f.agents) if (a.git && !seen.has(a.worktree || "")) seen.set(a.worktree || "", a.git);
  if (!seen.size) return null;
  let dirty = 0, ahead = 0;
  for (const g of seen.values()) { dirty += g.dirty || 0; ahead += g.ahead || 0; }
  return { dirty, ahead };
}
function gitBadge(g) {
  if (!g || (!g.dirty && !g.ahead)) return "";
  return `<span class="gitb">${g.dirty ? `<span title="${esc(t("커밋 안 한 변경 {n}개", { n: g.dirty }))}"><i class="fa-solid fa-pen"></i>${g.dirty}</span>` : ""}` +
    `${g.ahead ? `<span title="${esc(t("푸시 안 한 커밋 {n}개", { n: g.ahead }))}"><i class="fa-solid fa-arrow-up"></i>${g.ahead}</span>` : ""}</span>`;
}
function chooseFloor(fl) {
  const hashP = decodeURIComponent((location.hash.match(/p=([^&]+)/) || [])[1] || "");
  if (!floorKey && hashP && fl.some(f => f.project === hashP)) floorKey = hashP;
  // 텔레그램 알림의 '웹에서 보기'(#p=층&s=세션): 그 세션을 고른 채로 연다. 한 번 쓰고 주소에서 뺀다
  const hashS = decodeURIComponent((location.hash.match(/s=([^&]+)/) || [])[1] || "");
  if (hashS) {
    const f = fl.find(x => x.agents.some(a => a.id === hashS));
    if (f) { floorKey = f.project; hashSel = hashS; }
    history.replaceState(null, "", "#p=" + encodeURIComponent(floorKey || hashP));
  }
  const cur = fl.find(f => f.project === floorKey);
  if (!cur) floorKey = (fl.slice().sort((a, b) => b.busy - a.busy || b.last - a.last)[0] || {}).project || null;
  return floorKey;
}
function gotoFloor(p) {
  if (p === floorKey) return;
  floorKey = p; selected = null; pickPending = true; autoPicked = false;
  history.replaceState(null, "", "#p=" + encodeURIComponent(p));
  for (const a of actors.values()) disposeActor(a);
  actors.clear(); seatOf.clear();
  apply(true);
}

function log(project, who, text, ts, icon) {
  const l = logs.get(project) || [];
  l.unshift({ ts: ts || Date.now() / 1000 - skew, who, text, icon });
  if (l.length > 60) l.length = 60;
  logs.set(project, l);
}
function trackLogs(first) {
  const seen = new Set();
  for (const a of state.agents) {
    const items = [{ key: a.id, who: a.name, x: a }].concat((a.subagents || []).map(s => ({ key: a.id + "/" + s.id, who: `${s.type}${s.description ? " · " + s.description : ""}`, x: s, sub: true })));
    for (const it of items) {
      seen.add(it.key);
      const tt = it.x.tool ? `${it.x.tool}${it.x.target ? " · " + it.x.target : ""}` : "";
      const was = prevTool.get(it.key);
      if (first) {
        if (!it.sub) (it.x.recent || []).slice().reverse().forEach(r => log(a.project, it.who, `${r.tool}${r.target ? " · " + r.target : ""}`, r.ts, toolIcon(r.tool)));
      } else if (was === undefined && it.sub) log(a.project, it.who, t("출근"), undefined, "elevator");
      else if (tt && tt !== was) log(a.project, it.who, tt, undefined, toolIcon(it.x.tool));
      prevTool.set(it.key, tt);
    }
  }
  for (const k of [...prevTool.keys()]) if (!seen.has(k)) {
    if (k.includes("/")) { const p = (state.agents.find(a => k.startsWith(a.id + "/")) || {}).project; if (p) log(p, t("서브에이전트"), t("퇴근"), undefined, "elevator"); }
    prevTool.delete(k);
  }
}

function apply(instant) {
  if (!state) return;
  cfg = state.config;
  if (cfg.language !== apply.lang) { apply.lang = cfg.language; if (I18N.sync(cfg.language)) return; }   // 다르면 새로 고친다
  const sk = `${cfg.outside !== false}|${cfg.weather !== false}`;   // 바깥 풍경·날씨 설정이 바뀌면 다시 받고 그린다
  if (sk !== apply.sky) {
    apply.sky = sk;
    refreshWeather().then(() => { drawClock(); if (outside && outside.project) { outside.key = ""; drawOutside(outside.n, outside.project); } });
  }
  const fl = floors();
  const before = floorKey;
  chooseFloor(fl);
  if (before !== floorKey) { for (const a of actors.values()) disposeActor(a); actors.clear(); seatOf.clear(); instant = true; selected = null; pickPending = true; autoPicked = false; }
  if (hashSel) {
    selected = hashSel; hashSel = null; pickPending = false; autoPicked = false; showTab("session");
    // 휴대폰(좁은 화면)은 세션 상세가 맨 아래에 있다 — 텔레그램에서 열었으면 그리로 내려 준다
    if (innerWidth < 900) setTimeout(() => { const d = $("detail"); if (d) d.scrollIntoView({ behavior: "smooth", block: "start" }); }, 700);
  }
  const floor = fl.find(f => f.project === floorKey);
  autoPick(floor);
  const agents = floor ? floor.agents : [];
  if (floor && !(transit && transit.phase === "ride" && !transit.swapped)) applyTheme(floor.n, fl.filter(f => f.n > 0).length, floor.project);
  const chars = assignCharacters(cfg, state.agents);
  updateSigns();
  updateMe();

  const items = [];
  for (const a of agents) {
    const room = roomFor(a.id, a);
    items.push({ key: a.id, a, st: stateOf(a), room, sub: false, ch: a.virtualCh || chars.get(a.id) });
    for (const s of a.subagents || []) {
      const key = a.id + "/" + s.id;
      const sa = { ...s, kind: s.tool ? "working" : "thinking", lastActivity: s.since, name: s.type };
      items.push({ key, a: sa, st: s.tool ? "working" : "thinking", room: s.tool ? roomFor(key, sa) : (lastRoom.get(key) || room), sub: true, ch: chars.get(key), parent: a });
      lastRoom.set(key, items[items.length - 1].room);
    }
  }
  const seen = new Set();
  let arrivals = false;
  for (const it of items) {
    seen.add(it.key);
    let ac = actors.get(it.key);
    if (!ac) {
      ac = newActor(it.key, it.sub);
      actors.set(it.key, ac);
      const seat = takeSeat(it.key, it.room);
      if (instant) { ac.pos = seat.slice(); ac.path = []; }
      else { ac.pos = ELEV.inside.slice(); ac.path = route(ac.pos, seat); arrivals = true; setOpacity(ac, 1); }
      ac.room = it.room;
    } else if (ac.room !== it.room) {
      const seat = takeSeat(it.key, it.room);
      ac.path = route(ac.pos, seat);
      ac.room = it.room;
    }
    ac.item = it;
    if (it.ch) setLook(ac, it.ch, it.st);
    // 그 컴퓨터의 수집기와 잠깐 끊겼다(허브가 몇 분 남겨 둔다) — 비우지 않고 흐리게
    const dim = (it.parent || it.a).hostStale ? 0.4 : 1;
    if (!ac.leaving && (ac.opacity ?? 1) !== dim) setOpacity(ac, dim);
  }
  for (const [key, ac] of actors) {
    if (seen.has(key) || ac.leaving) continue;
    ac.leaving = true; seatOf.delete(key);
    ac.path = route(ac.pos, ELEV.inside);
    ac.lab.classList.add("gone");
  }
  if (arrivals) doorOpenUntil = performance.now() + 3000;
  renderLabels();
  renderFloors(fl);
  renderPeople(floor, chars);
  renderLog(floor);
  renderLegend();
  renderRuleBox();
  setStyle($("empty"), "display", state.hosts.some(h => h.online) ? "none" : "grid");
  kick();
}

function updateSigns() {
  const sig = JSON.stringify(cfg.rooms);
  if (updateSigns.sig === sig) return;
  updateSigns.sig = sig;
  for (const r of cfg.rooms) if (signs[r.id]) {
    const old = signs[r.id].material.map;
    // 영어 화면에서는 방 이름이 이미 영어라 덧붙이는 영어 이름(· LIBRARY)을 뺀다
    const tex = signTexture(ROOM_GLYPH[r.id], Office.label(r.name), I18N.lang === "en" ? "" : (EN[r.id] || ""));
    signs[r.id].material.map = tex;
    signs[r.id].material.needsUpdate = true;
    signs[r.id].scale.set(1.2 * tex.userData.aspect, 1.2, 1);
    if (old) old.dispose();
  }
}
function updateMe() {
  const ch = (cfg.characters || []).find(c => c.id === cfg.meCharacter) || { id: "_me", name: cfg.meName, emoji: "🧑‍💻", color: "#d97757", states: {} };
  if (!me.actor) {
    me.actor = newActor("_me", false);
    me.actor.pos = me.pos.slice();
    me.actor.hit.userData.key = "_me";
    me.actor.lab.classList.add("me");
  }
  setLook(me.actor, ch, "idle");
  const nm = cfg.meName || "나";
  setText(me.actor.lab.querySelector(".t"), nm === "나" ? t("나") : t("{name} (나)", { name: nm }));
  setStyle(me.actor.lab, "--c", "#f97316");
  setStyle(me.actor.lab.querySelector(".say"), "display", "none");
}

// ---------- 화면 글자 ----------
function stateHTML(a, st, now) {
  if (a.virtual) return a.pill;
  if (a.hostStale) return `<i class="fa-solid fa-plug-circle-xmark"></i>${t("연결 끊김 · 다시 이어지길 기다리는 중")}`;
  if (st === "waiting") {
    const n = (a.bg || []).length, b = (a.bg || [])[0];
    return `<i class="fa-solid fa-hourglass-half"></i>${t("백그라운드 기다리는 중")}${n ? ` <small>${t("{n}개", { n })}${b ? " · " + esc(b.target || b.tool) : ""}</small>` : ""}`;
  }
  if (st === "approval") return `<i class="fa-solid fa-hand"></i>${t("승인 대기")}${a.tool ? ` · <code>${esc(a.tool)}</code>` : ""} · <small>${agoSpan(a.since || null, t("째"))}</small>`;
  if (st === "stalled") return `<i class="fa-solid fa-hourglass-end"></i>${t("턱 괴고 고민 중")} <small>${agoSpan(a.lastActivity)}</small>`;
  if (st === "working") {
    if (a.kind === "shell") return `<i class="fa-solid fa-terminal"></i>${t("셸 명령")}`;
    const long = a.since && now - a.since > 120 ? ` <small><i class="fa-solid fa-clock"></i> ${agoSpan(a.since)}</small>` : "";
    return `<i class="fa-solid fa-${toolIcon(a.tool)}"></i><code>${esc(a.tool)}</code>${a.target ? `<span class="tg">${esc(a.target)}</span>` : ""}${long}`;
  }
  if (st === "thinking") return `<i class="fa-solid fa-brain"></i>${t("고민 중")} <small>${agoSpan(a.since || null, t("째"))}</small>`;
  return now - (a.since || now) > 600 ? `<i class="fa-solid fa-bed"></i>${t("휴식")} <small>${agoSpan(a.since)}</small>` : `<i class="fa-solid fa-mug-hot"></i>${t("휴식")} <small>${agoSpan(a.since || null)}</small>`;
}
// 토큰 수를 짧게(1234 → 1k, 1500000 → 1.5M)
const fmtTok = n => !n ? "0" : n >= 1e6 ? (n / 1e6).toFixed(n >= 1e7 ? 0 : 1).replace(/\.0$/, "") + "M" : n >= 1e3 ? Math.round(n / 1e3) + "k" : String(n);
function ctxPct(a) { const c = a && a.ctx; return c && c.max ? Math.min(100, Math.round(c.used / c.max * 100)) : null; }
const ctxLevel = p => p >= 85 ? "hi" : p >= 65 ? "mid" : "lo";
const STATE_COLOR = { working: "#38bdf8", thinking: "#a78bfa", stalled: "#fbbf24", waiting: "#2dd4bf", approval: "#f97316", idle: "#94a3b8" };
const STATE_WORD = { working: t("근무"), thinking: t("고민"), stalled: t("막힘"), waiting: t("대기"), approval: t("승인"), idle: t("휴식") };
function renderLabels() {
  const now = Date.now() / 1000 - skew;
  let changed = false;
  for (const ac of actors.values()) {
    const it = ac.item; if (!it) continue;
    const lab = ac.lab;
    const say = cfg.speech !== false && it.a.say && (it.st !== "idle" || selected === it.key) ? it.a.say : "";
    const stale = !!(it.parent || it.a).hostStale;
    const pillHTML = stateHTML(stale ? { ...it.a, hostStale: true } : it.a, it.st, now), pillOff = it.st === "idle" && selected !== it.key && !stale;
    const title = it.sub ? `${it.a.type}${it.a.description ? " · " + it.a.description : ""}` : (it.a.title || it.a.name);
    const color = it.ch ? it.ch.color : "#64748b";
    // 쉬는 사람은 라운지에 몰려 이름표가 겹친다 — 올리거나 고르거나 크게 확대했을 때만 보인다
    const sel = selected === it.key, quiet = it.st === "idle" && !sel && hovered !== it.key && zoom < 1.8;
    const pct = it.sub ? null : ctxPct(it.a);
    const sig = [say, pillHTML, it.st, pillOff, title, color, sel, quiet, pct, stale].join("\u0001");
    if (lab._sig !== sig) {   // 내용이 같으면 손대지 않는다(크기를 다시 재는 일도 없다)
      lab._sig = sig;
      lab.querySelector(".q").textContent = say;
      lab.querySelector(".say").style.display = say ? "" : "none";
      const pill = lab.querySelector(".pill");
      pill.innerHTML = pillHTML;
      pill.dataset.st = it.st;
      pill.style.display = pillOff ? "none" : "";
      lab.querySelector(".t").textContent = title;
      // 명찰 아래 얇은 막대 = 컨텍스트 창을 얼마나 썼나(65%↑ 노랑, 85%↑ 빨강 — 곧 자동 압축)
      const g = lab.querySelector(".g");
      g.style.display = pct == null ? "none" : "";
      if (pct != null) { g.dataset.lv = ctxLevel(pct); g.firstChild.style.width = pct + "%"; g.title = t("컨텍스트 {p}%", { p: pct }); }
      lab.style.setProperty("--c", color);   // 명찰 띠 = 캐릭터 색
      lab.classList.toggle("sel", sel);
      lab.classList.toggle("idle", it.st === "idle");
      lab.classList.toggle("quiet", quiet);
      lab.classList.toggle("stale", stale);
      ac.ring.visible = sel;
      lab._dirty = changed = true;
    }
    if (tickTimes(lab, now)) lab._dirty = changed = true;
  }
  if (changed) kick();
}
function autoPick(floor) {
  if (!floor || !floor.agents.length) return;
  const alive = selected && floor.agents.some(a => a.id === selected || selected.startsWith(a.id + "/"));
  if (alive) return;
  if (selected && autoPicked) pickPending = true;     // 자동으로 고른 세션이 끝나 사라졌으면 다음 후보
  if (!pickPending) return;                           // 사람이 선택을 풀었으면 이 층에서는 다시 고르지 않는다
  const best = (floor.agents.some(a => !a.virtual) ? floor.agents.filter(a => !a.virtual) : floor.agents).slice().sort((a, b) =>
    (b.kind !== "idle") - (a.kind !== "idle") || (b.lastActivity || 0) - (a.lastActivity || 0))[0];
  selected = best.id; pickPending = false; autoPicked = true;
}
function select(key) {
  pickPending = false; autoPicked = false;   // 사람이 고르거나 풀면 자동 선택은 손을 뗀다
  selected = selected === key ? null : key;
  if (selected && doneAt.delete(selected.split("/")[0])) renderAttention();   // 끝난 세션을 열어 봤으면 '확인함'
  if (selected) showTab("session");   // 캐릭터를 고르면 그 세션 탭으로
  renderLabels();
  if (state) { const fl = floors(); renderPeople(fl.find(f => f.project === floorKey), assignCharacters(cfg, state.agents)); }
}

// ---------- 사용 한도 ----------
// 상태 표시줄 스크립트(hooks/claude_office_statusline.py)를 건 컴퓨터의 세션만 값이 있다. 같은 계정의 세션은 주간 창의
// 초기화 시각이 같으므로 (컴퓨터, 주간 초기화 시각)으로 묶고, 묶음마다 가장 최근에 받은 값을 보여 준다
function untilText(sec) {
  if (sec <= 0) return t("곧");
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  return t("{x} 뒤 초기화", { x: d ? t("{d}일 {h}시간", { d, h }) : h ? t("{h}시간 {m}분", { h, m }) : t("{m}분", { m: Math.max(1, m) }) });
}
function untilShort(sec) {   // 칸이 좁아 큰 단위 하나만(자세한 건 마우스를 올리면)
  if (sec <= 0) return t("곧");
  return sec >= 86400 ? t("{n}일 뒤", { n: Math.floor(sec / 86400) }) : sec >= 3600 ? t("{n}시간 뒤", { n: Math.floor(sec / 3600) }) : t("{n}분 뒤", { n: Math.max(1, Math.floor(sec / 60)) });
}
function shortDur(sec) {   // 4h 29m · 3d 9h · 12m (Orca·Claude Code 와 같은 짧은 꼴)
  if (sec <= 0) return t("곧");
  const d = Math.floor(sec / 86400), h = Math.floor(sec % 86400 / 3600), m = Math.floor(sec % 3600 / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : `${Math.max(1, m)}m`;
}
// 상태 표시줄 값은 세션마다 '그 세션의 마지막 응답 때' 값이라, 오래 쉰 세션은 예전(작은) 값을 들고 있다.
// 같은 한도 창(같은 초기화 시각) 안에서 사용률은 늘기만 하므로 묶음(컴퓨터 + 주간 초기화 시각 = 계정)마다 가장 큰 값을 쓴다
function limitGroups() {
  const now = Date.now() / 1000 - skew, groups = new Map();
  const pick = (cur, w) => !w ? cur : !cur || (w.resets || 0) > (cur.resets || 0) || ((w.resets || 0) === (cur.resets || 0) && w.pct > cur.pct) ? w : cur;
  for (const a of state.agents) {
    const l = a.limits; if (!l || (!l.five_hour && !l.seven_day)) continue;
    // 계정을 아는 수집기면 계정으로 묶는다(같은 계정은 여러 폴더·컴퓨터여도 한 칸, 지난주 값은 새 값에 밀린다).
    // 모르면(예전 수집기) 예전처럼 컴퓨터 + 주간 초기화 시각으로
    const key = a.account && a.account.id ? "acct:" + a.account.id : a.host + "|" + ((l.seven_day && l.seven_day.resets) || "");
    const g = groups.get(key) || { host: a.host, account: a.account || null, l: { ts: 0 }, projects: new Set(), profiles: new Set(), hosts: new Set(), n: 0 };
    g.hosts.add(a.host);
    if (a.profile) g.profiles.add(a.profile);
    g.l = { five_hour: pick(g.l.five_hour, l.five_hour), seven_day: pick(g.l.seven_day, l.seven_day), ts: Math.max(g.l.ts || 0, l.ts || 0) };
    g.projects.add(a.project); g.n++; groups.set(key, g);
  }
  // 초기화가 지나 값이 0 이 된 오래된 묶음(같은 계정의 예전 창)은 새 값이 있으면 뺀다
  let list = [...groups.values()];
  if (list.some(g => g.l.seven_day && g.l.seven_day.resets)) list = list.filter(g => (g.l.seven_day && g.l.seven_day.resets) || now - (g.l.ts || 0) < 3600);
  // 5시간 값이 있는(지금 쓰는) 계정, 그다음 최근에 받은 계정이 앞
  return list.sort((x, y) => (!!y.l.five_hour - !!x.l.five_hour) || (y.l.ts || 0) - (x.l.ts || 0));
}
const limLv = p => p >= 85 ? "hi" : p >= 65 ? "mid" : "lo";
const accountName = acc => !acc || !acc.id ? "" : ((cfg && cfg.accountNames && cfg.accountNames[acc.id]) || acc.label || acc.id.slice(0, 6));
const limName = g => g.account && g.account.id ? `${accountName(g.account)} · ${[...g.hosts].join("·")}`
  : `${g.host}${g.profiles.size ? " · " + [...g.profiles].join("·") : ""}`;
// 빌딩 아래 한 줄: 사용 ▬ 21% 4h 29m · 주 40% (+1). 칸이 좁아 주간 초기화는 상세에서. 누르면 계정별 상세
function renderLimits() {
  const now = Date.now() / 1000 - skew, list = limitGroups();
  $("limits").hidden = !list.length;
  if (!list.length) { setHTML($("limits"), ""); return; }
  const g = list[0], f = g.l.five_hour, w = g.l.seven_day, main = f || w;
  const seg = x => x ? `<b class="lv-${limLv(x.pct)}">${Math.round(x.pct)}%</b>${x.resets ? ` <span>${shortDur(x.resets - now)}</span>` : ""}` : "";
  setHTML($("limits"), `<button class="lim-line" id="limOpen" title="${esc(limName(g))} — ${t("눌러서 계정별 상세")}">
    <span class="lim-lab">${t("사용")}</span><span class="lt" data-lv="${limLv(main.pct)}"><i style="width:${Math.min(100, Math.round(main.pct))}%"></i></span>
    <span class="vals">${f ? seg(f) : ""}${f && w ? " · " : ""}${w ? (f ? `<span>${t("주")}</span> <b class="lv-${limLv(w.pct)}">${Math.round(w.pct)}%</b>` : `${t("주간")} ${seg(w)}`) : ""}</span>${list.length > 1 ? `<em>+${list.length - 1}</em>` : ""}</button>`);
  if (!$("limModal").hidden) renderLimitModal();
}
// 지금 보는 층의 컴퓨터(없으면 연결된 첫 컴퓨터)의 CPU·GPU·메모리·디스크. 수집기가 5초마다 잰다
function sysHost() {
  const f = floors().find(x => x.project === floorKey);
  const hs = (state.hosts || []).filter(h => h.online && h.sys);
  return hs.find(h => f && h.host === f.host) || hs[0] || null;
}
function renderSys() {
  const h = state && sysHost();
  $("sysbar").hidden = !h;
  if (!h) { setHTML($("sysbar"), ""); return; }
  const s = h.sys, gb = n => `${(n / 2 ** 30).toFixed(n >= 100 * 2 ** 30 ? 0 : 1)} GB`;
  // tag·tip: 메모리 칸만 누를 수 있는 버튼으로, 툴팁에 세션 합계를 더한다
  const item = (icon, name, v, total, tag = "span", tip = "") => v == null
    ? `<${tag} class="sg na" title="${esc(h.host)} · ${esc(name)} — ${esc(t("잴 수 없음"))}${esc(tip)}"><i class="fa-solid fa-${icon}"></i><b>–</b><span class="lt"><i style="width:0"></i></span></${tag}>`
    : `<${tag} class="sg" data-lv="${limLv(v)}" title="${esc(h.host)} · ${esc(name)} ${v}%${total ? " · " + esc(t("전체 {x}", { x: gb(total) })) : ""}${esc(tip)}"><i class="fa-solid fa-${icon}"></i><b class="lv-${limLv(v)}">${v}%</b><span class="lt"><i style="width:${v}%"></i></span></${tag}>`;
  // 메모리 칸은 누르면 세션별 메모리 표가 열린다(그 컴퓨터의 Claude 세션 합계를 툴팁에)
  const ms = memSessions(h.host), sum = ms.reduce((n, a) => n + a.mem, 0), old = ms.filter(oldIdle);
  const memTip = ms.length ? " · " + t("Claude 세션 {n}개 {x}", { n: ms.length, x: fmtMem(sum) }) + (old.length ? " · " + t("한 시간 넘게 쉰 세션 {n}개 {x}", { n: old.length, x: fmtMem(old.reduce((n, a) => n + a.mem, 0)) }) : "") : "";
  const mem = item("memory", t("메모리"), s.mem, s.memTotal, "button", memTip).replace("<button ", '<button id="memOpen" ');
  setHTML($("sysbar"), item("microchip", "CPU", s.cpu) + item("display", "GPU", s.gpu) + mem + item("hard-drive", t("디스크"), s.disk, s.diskTotal));
  if (!$("memModal").hidden) renderMemModal();
}
// ---------- 세션별 메모리(수집기가 프로세스 트리의 RSS 합을 보낸다) ----------
const OLD_IDLE_SEC = 3600;
const fmtMem = n => n >= 2 ** 30 ? `${(n / 2 ** 30).toFixed(1)} GB` : `${Math.round(n / 2 ** 20)} MB`;
const oldIdle = a => a.kind === "idle" && Date.now() / 1000 - skew - (a.since || a.lastActivity || 0) > OLD_IDLE_SEC;
function memSessions(host) {
  return (state ? state.agents : []).filter(a => a.mem > 0 && !a.hostStale && (!host || a.host === host)).sort((a, b) => b.mem - a.mem);
}
function renderMemModal() {
  const h = sysHost(), list = memSessions(h ? h.host : null), now = Date.now() / 1000 - skew;
  const sum = list.reduce((n, a) => n + a.mem, 0), old = list.filter(oldIdle);
  setHTML($("memSum"), list.length ? `${esc(h ? h.host : "")} · ${t("Claude 세션 {n}개", { n: list.length })} <b>${fmtMem(sum)}</b>`
    + (old.length ? ` · ${t("정리 후보 {n}개", { n: old.length })} <b>${fmtMem(old.reduce((n, a) => n + a.mem, 0))}</b>` : "") : "");
  setHTML($("memList"), list.map(a => {
    const o = oldIdle(a), st = stateOf(a);
    return `<li class="${o ? "old" : ""}" data-id="${esc(a.id)}" data-p="${esc(a.project)}"><span class="mn">${esc(a.title || a.name)}<small>${esc(a.name)}${a.worktree ? " · " + esc(a.worktree) : ""}</small></span>
      <span class="ms">${o ? `<i class="fa-solid fa-broom"></i> ${t("{x}째 쉬는 중", { x: shortDur(now - (a.since || a.lastActivity)) })}` : esc(STATE_WORD[st] || "")}</span><span class="mv">${fmtMem(a.mem)}</span></li>`;
  }).join("") || `<li class="muted">${t("메모리를 잰 세션이 없습니다(예전 수집기면 업데이트하세요).")}</li>`);
}
function setMemModal(on) { $("memModal").hidden = !on; if (on) renderMemModal(); }
document.addEventListener("click", e => {
  if (e.target.closest("#memOpen")) { setMemModal(true); return; }
  if (e.target === $("memModal") || e.target.closest("#memModal .x")) { setMemModal(false); return; }
  const li = e.target.closest("#memList li[data-id]");
  if (li) { setMemModal(false); jumpTo(li.dataset.id, li.dataset.p); }
});
function renderLimitModal() {
  const now = Date.now() / 1000 - skew, list = limitGroups();
  const bar = (label, x) => x ? `<div class="lm-row" data-lv="${limLv(x.pct)}"><b>${label}</b><span class="lt"><i style="width:${Math.min(100, Math.round(x.pct))}%"></i></span>
    <em>${Math.round(x.pct)}%</em><small>${x.resets ? t("{x} 뒤 초기화", { x: shortDur(x.resets - now) }) : t("초기화 시각 모름")}</small></div>` : `<div class="lm-row na"><b>${label}</b><small>${t("값 없음(이 계정 세션이 아직 응답을 못 받음)")}</small></div>`;
  setHTML($("limList"), list.map(g => `<li><div class="lm-h"><i class="fa-solid fa-gauge-high"></i><b>${esc(limName(g))}</b>
      <small>${g.l.five_hour && g.l.five_hour.resets ? t("5시간 창 {x} 뒤 초기화", { x: shortDur(g.l.five_hour.resets - now) }) : ""}</small></div>
      ${bar(t("5시간"), g.l.five_hour)}${bar(t("주간"), g.l.seven_day)}
      <p class="lm-f">${t("세션 {n}개", { n: g.n })} · ${esc([...g.projects].slice(0, 6).join(", "))}${g.projects.size > 6 ? t(" 외") : ""} · ${t("마지막 값")} ${agoSpan(g.l.ts, t(" 전"))}</p></li>`).join("")
    || `<li class="muted">${t("아직 받은 값이 없습니다.")}</li>`);
  tickTimes($("limList"), now);
}
function setLimitModal(on) {
  $("limModal").hidden = !on;
  if (on) renderLimitModal();
}
document.addEventListener("click", e => {
  if (e.target.closest("#limOpen")) { setLimitModal(true); return; }
  if (e.target === $("limModal") || e.target.closest("#limModal .x")) setLimitModal(false);
});

const MAX_WINDOWS = 8, ROW_WINDOWS = 3;   // 기본 밀도에서 창문 수, 한 줄 밀도에서 창문 수
// 실시간 갱신으로 버튼이 교체돼도 키보드 탐색 위치를 유지한다.
function updateNavigation(root, html) {
  const active = document.activeElement;
  const key = root.contains(active) && ["id", "p", "g", "t", "all"].find(k => active.hasAttribute("data-" + k));
  if (!setHTML(root, html)) return false;
  if (key) {
    const next = [...root.querySelectorAll("[data-" + key + "]")].find(el => el.dataset[key] === active.dataset[key]);
    next?.focus({ preventScroll: true });
  }
  return true;
}
function renderFloors(fl) {
  const now = Date.now() / 1000 - skew;
  const chars = assignCharacters(cfg, state.agents);
  const zoned = atlasOf().groups.length > 0;
  $("floors").classList.toggle("zoned", zoned);
  // 창문 하나 = 세션 하나. 근무 중이면 불이 켜지고 그 세션의 캐릭터가 창가에 선다
  const plans = new Map(planItems().map(x => [x.r.project, x]));
  const priority = f => f.project === floorKey || f.agents.some(a => a.kind === "approval" || a.stalled);
  const story = f => {
    const ws = f.agents.slice().sort((a, b) => (b.kind !== "idle") - (a.kind !== "idle") || (b.lastActivity || 0) - (a.lastActivity || 0));
    // 세션 창과 초과 인원 표시
    const wins = ws.slice(0, MAX_WINDOWS).map((a, i) => {
      const ch = a.virtualCh || chars.get(a.id), st = stateOf(a), l = ch ? lookFor(ch, st) : { emoji: "🙂" };
      const face = l.image ? `<img src="/assets/${encodeURIComponent(l.image)}" alt="">` : esc(l.emoji || "🙂");
      return `<span class="win ${a.kind !== "idle" ? "lit" : ""} w-${st}${i >= ROW_WINDOWS ? " x" : ""}" title="${esc(a.title || a.name)} · ${STATE_WORD[st]}">${face}</span>`;
    }).join("") + (ws.length > MAX_WINDOWS ? `<span class="win more m-full">+${ws.length - MAX_WINDOWS}</span>` : "")
      + (ws.length > ROW_WINDOWS ? `<span class="win more m-row">+${ws.length - ROW_WINDOWS}</span>` : "");
    const hide = zoned && !f.tg && !f.under && zoneOff.has(f.group) && !priority(f) && !plans.get(f.project)?.late;   // 접은 구역의 층(지금 보는 층은 남긴다)
    const plan = plans.get(f.project);
    const kinds = f.tg ? "" : [...new Set(ws.filter(a => a.kind !== "idle").map(workOf).filter(w => WORK[w] && w !== "other").map(w => WORK[w][0]))].join(" · ");
    const urgent = ws.some(a => a.kind === "approval") ? t("승인 대기") : ws.some(a => a.stalled) ? t("막힘") : "";
    // 둘째 줄: 급한 것 · 하는 일(없으면 세션 수와 마지막 활동) · 진척. 줄마다 같은 자리에 같은 순서로 둔다
    const brief = `${f.busy ? `<em>${t("{n}명 근무 중", { n: f.busy })}</em> · ` : ""}${t("세션 {n}개", { n: realN(f) })}${f.busy || !f.last ? "" : " · " + agoSpan(f.last, t(" 전"))}`;
    const detail = `<span class="floorDetail">
      ${urgent ? `<span class="urgent">${urgent}</span>` : ""}
      <span class="kinds" title="${esc(kinds)}">${esc(kinds)}</span><span class="brief">${brief}</span>
      ${plan ? `<span class="milestone${plan.late ? " late" : ""}" title="${esc(plan.cur?.t || plan.r.goal || "")}"><i style="--pct:${Number(plan.r.pct)}%"></i>${Number(plan.r.pct)}% ${plan.fin ? t("완료") : plan.left == null ? "" : ddayText(plan.left)}</span>` : ""}
    </span>`;
    return `<div role="button" tabindex="0" aria-current="${f.project === floorKey}" title="${esc([f.project, f.tg ? "" : groupName(f.group), kinds, urgent, plan?.cur?.t].filter(Boolean).join(" · "))}" class="story${priority(f) ? " pinned" : ""}${plan?.late ? " overdue" : ""}${f.project === floorKey ? " cur" : ""}${f.busy ? " busy" : ""}${f.under ? " under" : ""}${hide ? " zhide" : ""}" data-p="${esc(f.project)}"${zoned && !f.tg ? ` style="--g:${groupColor(f.group)}"` : ""}>
      <span class="no" style="--h:${floorHue(f.n)}">${floorLabel(f.n)}</span>
      <span class="info"><span class="nm"><b>${esc(f.project)}</b>${gitBadge(f.git)}</span><small>${brief}</small>
      <span class="wins">${wins}</span><span class="cnt" title="${t("근무 중 / 세션")}"><em>${f.busy}</em>/${realN(f)}</span></span>${detail}</div>`;
  };
  // 지상 층의 묶음 순서를 유지한다.
  const up = fl.filter(f => f.n > 0).reverse();
  // 구역: 묶음이 바뀌는 자리에 머리글(색 점 · 이름 · 층 수 · 근무 수). 누르면 그 구역의 층을 접는다
  let lastZone = null;
  const zone = f => {
    if (!zoned || f.tg || f.group === lastZone) return "";
    lastZone = f.group;
    const mine = up.filter(x => !x.tg && x.group === f.group), busy = mine.reduce((k, x) => k + x.busy, 0);
    return `<div role="button" tabindex="0" aria-expanded="${!zoneOff.has(f.group)}" class="zone${zoneOff.has(f.group) ? " off" : ""}" data-g="${esc(f.group)}" style="--c:${groupColor(f.group)}" title="${esc(t("눌러서 이 묶음의 층 접기·펴기"))}">
      <i class="fa-solid fa-chevron-down"></i><b>${esc(groupName(f.group))}</b><small>${t("층 {n}개", { n: mine.length })}${busy ? ` · ${t("{n}명 근무 중", { n: busy })}` : ""}</small></div>`;
  };
  const lobby = `<div class="lobby"><span class="doors"></span><small>LOBBY</small><span id="lobbyHosts">${state.hosts.map(h => `<span class="chip${h.conflict ? " conflict" : ""}"${h.conflict ? ` title="${esc(t("같은 이름의 다른 컴퓨터가 보내려 했습니다. 한쪽 .env 의 CLAUDE_OFFICE_HOST 를 바꾸세요"))}"` : ""}><span class="dot ${h.online ? "on" : "off"}"></span>${esc(h.host)}${h.conflict ? " ⚠" : ""}</span>`).join(" ")}</span></div><div class="street"></div>`;
  const rank = f => f.project === floorKey ? 0 : priority(f) ? 1 : plans.get(f.project)?.late ? 2 : f.tg ? 5 : f.under ? 4 : 3;
  const grid = $("floors");
  let html;
  if (COLUMN.matches) {
    // 왼쪽 세로 칸: 빌딩처럼 위층부터 지하까지 층 순서 그대로. 묶음 머리글과 지하 표지는 층 사이에 끼운다
    const under = fl.filter(f => f.n <= 0).sort((a, b) => b.n - a.n);
    html = up.map(f => zone(f) + story(f)).join("")
      + (under.length ? `<div class="under-sign"><i class="fa-solid fa-stairs"></i>${t("지하 · 1시간 넘게 쉬는 층")}</div>` : "") + under.map(story).join("");
    updateNavigation($("zones"), lobby);
  } else {
    html = fl.slice().sort((a, b) => rank(a) - rank(b) || b.n - a.n).map(story).join("");
    updateNavigation($("zones"), up.map(zone).join("") + lobby);
  }
  if (updateNavigation(grid, html || `<div class="muted">${t("보이는 세션이 없습니다.")}</div>`)) fitCards();
  tickTimes($("floors"), now);
  renderLimits();
  renderSys();

  // 엘리베이터 칸을 지금 보는 층으로 옮긴다(위치가 바뀌면 미끄러지듯 이동)
  if (!(transit && transit.phase === "ride")) placeCar(floorKey);
  const f = fl.find(x => x.project === floorKey);
  setHTML($("floorBadge"), f ? `<span class="badge" style="--h:${floorHue(f.n)}">${floorLabel(f.n)}</span><b>${esc(f.project)}</b>${gitBadge(f.git)}<small>${esc(f.host || "")} · ${t("세션 {n}개", { n: realN(f) })}</small>` : "");
}
// 넓은 화면에서는 층 목록이 왼쪽 세로 칸(엘리베이터), 좁은 화면(휴대폰)에서는 위쪽 카드 격자다
const COLUMN = matchMedia("(min-width: 861px)");
// 첫 행부터 현재 층과 승인을 기다리거나 막힌 층을 고정한다.
const tower = $("floors").closest(".tower");
function fitCards() {
  const grid = $("floors"), width = tower.clientWidth;
  if (!width) return;
  const count = grid.querySelectorAll(".story:not(.zhide)").length;
  const pinned = grid.querySelectorAll(".pinned");
  if (COLUMN.matches) {
    // 세로 칸: 한 줄에 한 층. 칸 높이에 다 들어가는 가장 넉넉한 높이를 고르고, 그래도 넘치면 가장 낮은 높이로 두고 스크롤한다
    const extra = [...grid.querySelectorAll(".zone, .under-sign")].reduce((h, el) => h + el.offsetHeight + 4, 0);
    const room = tower.clientHeight - extra - 6;
    const height = [96, 60].find(h => count * (h + 4) <= room) || 46;
    grid.style.setProperty("--cols", 1);
    grid.style.setProperty("--card", height + "px");
    grid.dataset.density = height > 70 ? "full" : height > 50 ? "mid" : "small";
    tower.classList.toggle("overflow", tower.scrollHeight > tower.clientHeight + 1);
    pinned.forEach(el => el.style.top = "");
    return;
  }
  const closed = width > 820 && document.querySelector(".app").classList.contains("left-closed");
  const normal = Math.max(1, Math.floor((width + 5) / (width < 600 ? 119 : count <= 8 ? 155 : 136)));
  const crowded = pinned.length > normal * (width < 600 ? 3 : 2);
  const cols = Math.max(1, Math.min(count, crowded ? Math.max(normal, Math.floor(width / 90)) : normal));
  const rows = Math.ceil(count / cols);
  const height = crowded ? 21 : closed ? 46 : width < 600 ? 44 : rows <= 1 ? 110 : rows === 2 ? 67 : 46;
  grid.style.setProperty("--cols", cols);
  grid.style.setProperty("--card", height + "px");
  grid.dataset.density = crowded ? "mini" : height > 70 ? "full" : height > 50 ? "mid" : "small";
  tower.classList.toggle("overflow", tower.scrollHeight > tower.clientHeight + 1);
  pinned.forEach((el, i) => el.style.top = Math.floor(i / cols) * (height + 5) + "px");
}
new ResizeObserver(() => {
  fitCards();
  if (floorKey && transit?.phase !== "ride") placeCar(floorKey);
}).observe(tower);
COLUMN.addEventListener("change", () => { if (state) renderFloors(floors()); setPanel("left", document.querySelector(".app").classList.contains("left-closed")); });
for (const [id, dir] of [["prevFloors", -1], ["nextFloors", 1]]) {
  $(id).onclick = () => tower.scrollBy({ top: dir * tower.clientHeight * .7, behavior: "smooth" });
}
const zoneOff = new Set();   // 접어 둔 구역(묶음 이름). 이 브라우저에 기억한다
try { for (const g of JSON.parse(localStorage.getItem("office.zoneOff") || "[]")) zoneOff.add(g); } catch (_) {}
$("floors").closest(".bldg").addEventListener("click", e => {
  const z = e.target.closest(".zone");
  if (z) {
    const g = z.dataset.g;
    if (zoneOff.has(g)) zoneOff.delete(g); else zoneOff.add(g);
    try { localStorage.setItem("office.zoneOff", JSON.stringify([...zoneOff])); } catch (_) {}
    renderFloors(floors());
    return;
  }
  const f = e.target.closest("[data-p]");
  if (!f) return;
  if (playing) rotateAt = Date.now();  // 손으로 고른 층은 한 간격 동안 머문다
  if (transit) { endRide(); transit = null; me.actor.path = []; me.actor.pos = me.pos.slice(); mePill(""); $("ride").classList.remove("on"); }
  gotoFloor(f.dataset.p);
});
setPlaying(playing);

function renderPeople(floor, chars) {
  const now = Date.now() / 1000 - skew;
  if (!floor) { setHTML($("people"), ""); setHTML($("detail"), ""); updateCompose(null); updateSessionTab(null); return; }
  const rows = [];
  for (const a of floor.agents) {
    if (a.virtual) { rows.push(tgPersonRow(a)); continue; }
    rows.push(personRow(a.id, a, chars.get(a.id), stateOf(a), a.title || a.name, a.worktree ? `${a.name} · worktree ${a.worktree}` : a.name, now, false));
    for (const s of a.subagents || []) rows.push(personRow(a.id + "/" + s.id, { ...s, kind: s.tool ? "working" : "thinking", lastActivity: s.since }, chars.get(a.id + "/" + s.id), s.tool ? "working" : "thinking", `${s.type}${s.description ? " · " + s.description : ""}`, t("서브에이전트"), now, true));
  }
  const real = floor.agents.filter(a => !a.virtual), busy = real.filter(a => a.kind !== "idle").length;
  setText($("peopleHead"), t("{n}명 · {b}명 근무 중", { n: real.length, b: busy }));
  setText($("tabPeopleN"), String(real.length || ""));
  setHTML($("people"), rows.join(""));
  tickTimes($("people"), now);
  fitPeople();
  const a = floor.agents.find(x => x.id === selected) || floor.agents.find(x => selected && selected.startsWith(x.id + "/"));
  setHTML($("detail"), a ? (a.virtual ? tgCard(a, now) : detailCard(a, chars.get(a.id), now)) : "");
  tickTimes($("detail"), now);
  updateCompose(a && !a.virtual ? a : null, now);
  updateSessionTab(a);
}
// 사람들 목록이 칸에 다 안 들어가면 단계적으로 줄인다: 셋째 줄(폴더·도구 수·ctx) → 한 줄(얼굴·제목·상태)
function fitPeople() {
  const pane = document.querySelector('.pane[data-pane="people"]'), list = $("people");
  if (!pane || !pane.classList.contains("on")) return;
  const over = () => pane.scrollHeight > pane.clientHeight + 2;
  list.classList.remove("dense", "tight");
  if (!over()) return;
  list.classList.add("dense");
  if (over()) list.classList.add("tight");
}
new ResizeObserver(() => fitPeople()).observe(document.querySelector('.pane[data-pane="people"]'));
// 텔레그램 층의 비서·연결된 사람: 목록 한 줄과 고르면 나오는 칸
function tgPersonRow(a) {
  const ch = a.virtualCh, sub = a.virtual === "bot" ? t("텔레그램 봇 · 알림과 붙인 세션의 답을 보냅니다") : (a.link.bind ? `📎 ${tgSessionName(a.link.bind)}` : t("붙인 세션 없음"));
  return `<li data-k="${esc(a.id)}" class="${selected === a.id ? "on" : ""}">
    <span class="av" style="--c:${ch.color}"><span class="emo">${esc(ch.emoji)}</span></span>
    <span class="body"><span class="r1"><b>${esc(a.title)}</b><span class="st st-waiting">${a.virtual === "bot" ? "BOT" : "TG"}</span></span>
    <span class="r2">${esc(a.say || "")}</span><span class="r3">${esc(sub)}</span></span></li>`;
}
function tgSessionName(b) {
  const a = state.agents.find(x => x.host === b.host && x.id === b.session);
  return a ? `${a.project} · ${a.title || a.name}` : `${b.host} · ${b.session.slice(0, 8)}`;
}
function tgCard(a, now) {
  const tg = state.telegram || {};
  const log = (tg.log || []).filter(x => a.virtual === "bot" || x.who === a.name || (x.dir === "out" && a.link.bind && x.session === a.link.bind.session)).slice(-12).reverse();
  const links = a.virtual === "bot" ? tg.links : [a.link];
  return `<div class="detail tg-card"><div class="dh"><span class="av big" style="--c:${a.virtualCh.color}"><span class="emo">${esc(a.virtualCh.emoji)}</span></span>
    <span><b>${esc(a.title)}</b><small>${a.virtual === "bot" ? esc(tg.bot ? "@" + tg.bot : "") + (tg.error ? ` · ${esc(tg.error)}` : "") : t("텔레그램 개인 채팅")}</small></span></div>
    <h4>${t("연결된 채팅")}</h4><ul class="tg-l">${links.map(l => `<li><i class="fa-solid fa-mobile-screen"></i><b>${esc(l.name)}</b>${l.muted ? ` <i class="fa-solid fa-bell-slash" title="${esc(t("알림 꺼짐"))}"></i>` : ""}
      <small>${l.bind ? `📎 ${esc(tgSessionName(l.bind))}` : t("붙인 세션 없음 — 텔레그램에서 /status → /use 번호, 또는 세션 상세의 「텔레그램에 붙이기」")}</small></li>`).join("")}</ul>
    <h4>${t("최근에 오간 것")}</h4>${log.length ? `<ol class="recent tg-log">${log.map(x => `<li><span class="t">${x.dir === "in" ? "⬅" : "➡"} ${tgKindIcon(x.kind)}</span><span class="g">${esc(x.text || x.who)}</span><span class="a">${agoSpan(x.ts)}</span></li>`).join("")}</ol>` : `<div class="muted">${t("기록 없음")}</div>`}
    <p class="muted tg-note">${t("글 내용·답은 텔레그램 서버를 거칩니다. 관리 화면 「텔레그램」에서 알림 종류와 내용 수준을 고릅니다.")}</p></div>`;
}
// 세션 상세: 텔레그램에 붙이기·떼기(연결된 채팅이 여럿이면 고른다)
function tgBindBox(a) {
  const links = tgLinks();
  if (!links.length) return "";
  const mine = tgBoundTo(a);
  return `<div class="tg-bind">${mine.length ? `<i class="fa-solid fa-paperclip"></i> ${t("텔레그램 {name} 에 붙음 — 거기서 보낸 글이 이 세션으로 오고, 턴마다 마지막 답이 거기로 갑니다.", { name: esc(mine.map(l => l.name).join(", ")) })}
      <button class="copy" data-tgbind="off"><i class="fa-solid fa-link-slash"></i> ${t("떼기")}</button>`
    : `<button class="copy" data-tgbind="on" title="${esc(t("텔레그램에서 이 세션과 대화합니다"))}"><i class="fa-solid fa-paper-plane"></i> ${t("텔레그램에 붙이기")}</button>`}
    ${a.mode === "bypassPermissions" && a.inbound !== "accept" ? `<small class="tg-warn"><i class="fa-solid fa-triangle-exclamation"></i> ${t("권한 건너뛰기 모드라 텔레그램에서 보낸 글이 이 터미널의 승인을 기다립니다(5분 안에 안 하면 버려짐). 밖에서 쓰려면 텔레그램 전용 세션(sh scripts/telegram-session.sh 폴더)을 띄웁니다.")}</small>` : ""}</div>`;
}
document.addEventListener("click", async e => {
  const b = e.target.closest("[data-tgbind]"); if (!b) return;
  const a = state.agents.find(x => x.id === selected || (selected && selected.startsWith(x.id + "/"))); if (!a) return;
  let links = b.dataset.tgbind === "off" ? tgBoundTo(a) : tgLinks();
  if (b.dataset.tgbind === "on" && links.length > 1) {
    const pick = prompt(t("어느 텔레그램에 붙일까요? 번호를 넣으세요") + "\n" + links.map((l, i) => `${i + 1}. ${l.name}`).join("\n"), "1");
    const l = links[(+pick || 0) - 1]; if (!l) return;
    links = [l];
  }
  b.disabled = true;
  for (const l of links) {
    const r = await tokenFetch("/api/telegram/bind", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify(b.dataset.tgbind === "off" ? { link: l.id } : { link: l.id, host: a.host, session: a.id }) }).catch(() => null);
    if (!r || !r.ok) { alert(t("붙이지 못했습니다") + (r ? ` (${r.status})` : "")); break; }
  }
  b.disabled = false;
});
function personRow(key, a, ch, st, title, sub, now, isSub) {
  const label = STATE_WORD[st];
  const line = st === "working" ? `${a.tool || t("셸")}${a.target ? " · " + a.target : ""}`
    : st === "approval" ? `${t("승인 대기")}${a.tool ? " · " + a.tool : ""}${a.target ? " · " + a.target : ""}` : (a.say || "");
  return `<li data-k="${esc(key)}" class="${isSub ? "sub" : ""}${selected === key ? " on" : ""}">
    <span class="av" style="--c:${ch ? ch.color : "#64748b"}">${ch ? avatarSmall(ch, st) : ""}</span>
    <span class="body"><span class="r1"><b>${esc(title)}</b><span class="st st-${st}">${label}</span></span>
    <span class="r2">${esc(line)}</span>
    <span class="r3">${isSub ? "" : workTag(a)}${esc(sub)} · ${t("도구 {n}회", { n: a.tools || 0 })} · ${agoSpan(a.since || null)}${todoCount(a.todos)}${!isSub && ctxPct(a) != null ? ` · <span class="ctxp lv-${ctxLevel(ctxPct(a))}">ctx ${ctxPct(a)}%</span>` : ""}</span></span></li>`;
}
function avatarSmall(ch, st) {
  const l = lookFor(ch, st);
  return l.image ? `<img src="/assets/${encodeURIComponent(l.image)}" alt=""${ch.pixel ? ' style="image-rendering:pixelated"' : ""}>` : `<span class="emo">${esc(l.emoji || "🙂")}</span>`;
}
// 할 일 체크리스트: 세션의 Claude 가 TaskCreate/TaskUpdate(또는 TodoWrite)로 만든 목록을 보여 주기만 한다
// 각 컴퓨터의 Claude 전역 지침(~/.claude/CLAUDE.md)에 넣을 문장. 이게 있어야 Claude 가 할 일 목록을 늘 만든다
const CHECKLIST_RULE = t("## 할 일 체크리스트\n\n- 단계가 2개 이상인 작업은 시작할 때 할 일 도구(`TaskCreate`, 없으면 `TodoWrite`)로 단계 목록을 만들고,\n  단계를 시작하고 끝낼 때마다 `TaskUpdate`로 상태(진행 중·완료)를 바꾼다. 한 번에 끝나는 질문·작은 수정에는 만들지 않는다.\n");
function ruleHint(host) {
  return `<div class="rule-hint"><p><i class="fa-solid fa-circle-info"></i> ${t("<b>{host}</b> 의 Claude 전역 지침에 할 일 체크리스트 규칙이 없어 목록이 잘 안 생깁니다.", { host: esc(host) })}
    ${t("「안내」 탭 설정 점검 2단계의 명령 한 줄로 넣을 수 있습니다(직접 고치지 않아도 됩니다).")}</p>
    <button class="copy" data-goto-tab="legend"><i class="fa-solid fa-list-check"></i> ${t("설정 점검 열기")}</button></div>`;
}
function hostInfo(host) { return (state && state.hosts.find(h => h.host === host)) || {}; }
// 세션 상세의 '다시 열기': claude --resume 명령(수집기가 작업 폴더·설정 폴더를 붙여 보낸다)을 복사
document.addEventListener("click", e => {
  const b = e.target.closest("[data-resume]"); if (!b) return;
  const html = b.innerHTML;
  copyText(b.dataset.resume).then(() => { b.innerHTML = '<i class="fa-solid fa-check"></i> ' + t("복사했습니다"); setTimeout(() => { b.innerHTML = html; }, 1800); }, () => prompt(t("복사하지 못했습니다. 직접 복사하세요"), b.dataset.resume));
});
function copyText(text) {
  if (navigator.clipboard && window.isSecureContext) return navigator.clipboard.writeText(text);
  const ta = document.createElement("textarea");   // http 주소(보안 컨텍스트 아님)에서는 예전 방식으로
  ta.value = text; ta.style.position = "fixed"; ta.style.opacity = "0"; document.body.appendChild(ta);
  ta.select(); try { document.execCommand("copy"); } finally { ta.remove(); }
  return Promise.resolve();
}
document.addEventListener("click", e => {
  const b = e.target.closest("[data-copy=rule]"); if (!b) return;
  copyText(CHECKLIST_RULE).then(() => { b.innerHTML = '<i class="fa-solid fa-check"></i> ' + t("복사했습니다"); setTimeout(() => { b.innerHTML = '<i class="fa-solid fa-copy"></i> ' + t("문장 복사"); }, 1800); });
});
// ---------- 「안내」 탭: 설정 점검표 ----------
// 컴퓨터마다 해야 할 설정을 점검할 순서대로 늘어놓고, 수집기가 알려 준 상태(meta.setup)와 허브·이 브라우저의 상태로
// 어디까지 했는지 표시한다. 맨 위 「다음」은 아직 안 된 첫 항목과 그 명령.
const SETUP_WORD = { done: t("완료"), part: t("일부"), todo: t("아직"), na: t("해당 없음") };
function setupSteps(h) {
  // 예전 수집기는 운영체제를 알려 주지 않는다 — 그때는 지금 이 화면을 보는 브라우저의 운영체제로 짐작한다
  const browserWin = /Win/i.test(navigator.userAgentData?.platform || navigator.platform || navigator.userAgent);
  const su = h.setup, m = state.messaging || {}, win = su ? su.os === "windows" : browserWin;
  // Windows 는 그 수집기를 돌리는 파이썬으로 실행한다(py 실행기가 없거나 Anaconda 일 수 있다. 모르면 py)
  const HV = win ? "$env:USERPROFILE" : "$HOME";
  const pyPath = su && su.python ? (su.python.startsWith("~") ? HV + su.python.slice(1) : su.python) : "";
  const py = win ? (pyPath ? `& "${pyPath.replace(/\//g, "\\")}" hooks\\install_hooks.py` : "py hooks\\install_hooks.py")
    : "/usr/bin/python3 hooks/install_hooks.py";   // macOS 수집기는 늘 /usr/bin/python3(launchd)
  // 설정 폴더마다 명령 한 줄. 다시 --apply 하면 빠진 옵션의 훅은 빠지므로 그 폴더에 이미 넣은 것은 같이 적는다.
  // 기본 폴더(~/.claude)가 아니면 --settings 로 그 폴더의 settings.json 을 준다(홈은 셸 변수로)
  const HOMEVAR = win ? "$env:USERPROFILE" : "$HOME";
  const rowCmd = (row, extra) => {
    const f = [...new Set([...(row.todoTools ? ["--todo-tools"] : []), ...(row.approveHook ? ["--approve"] : []), ...(row.statusline ? ["--statusline"] : []), ...extra])];
    const where = row.label === "~/.claude" ? "" : ` --settings "${row.label.startsWith("~") ? HOMEVAR + row.label.slice(1) : row.label}/settings.json"`;
    return `${py} ${f.join(" ")}${f.length ? " " : ""}--apply${where}`;
  };
  // 저장소 폴더로 옮겨 가서 실행해야 한다(hooks/ 가 그 안에 있다). 수집기 설치가 적어 둔 위치가 있으면 cd 를 붙인다
  const repo = su && su.repo ? (su.repo.startsWith("~") ? HOMEVAR + su.repo.slice(1) : su.repo) : "";
  const inRepo = c => repo ? `cd "${repo}"${win ? ";" : " &&"} ${c.split("\n").join(win ? "; " : " && ")}` : c;
  const rows = (su && su.rootsDetail) || [];
  const envCmd = kv => inRepo(win ? `powershell -ExecutionPolicy Bypass -File collector\\install.ps1 -Set ${kv}` : `sh collector/install.sh --set ${kv}`);
  const cmd = (key, ...extra) => inRepo(rows.length ? rows.filter(r => !r[key]).map(r => rowCmd(r, extra)).join("\n") : rowCmd({ label: "~/.claude" }, extra));
  const reinstall = su ? (win ? t("claude-office 폴더에서 git pull 후 start.bat 더블클릭") : t("claude-office 폴더에서 git pull 후 sh collector/install.sh"))
    : (win ? t("claude-office 폴더에서 git pull 후 start.bat 더블클릭 (macOS·리눅스면 sh collector/install.sh)")
           : t("claude-office 폴더에서 git pull 후 sh collector/install.sh (Windows 면 start.bat 더블클릭)"));
  const mine = state.agents.filter(a => a.host === h.host);
  const frac = (n, all) => !su ? false : n >= all && all > 0 ? true : n > 0 ? "part" : false;
  return [
    { t: t("수집기 연결·최신 버전"), must: true, items: [
      { ok: !!h.online, label: t("허브와 연결됨"), fix: win ? t("그 컴퓨터에서 start.bat") : t("그 컴퓨터에서 sh collector/install.sh") },
      { ok: !!su, label: t("설정 점검을 지원하는 수집기"), fix: reinstall },
      // 맥: launchd 로 뜬 수집기는 데스크톱·문서 폴더 안 저장소를 못 읽어 층의 git 숫자가 비어 있다
      ...(su && su.os === "mac" && su.gitDenied != null ? [{ ok: su.gitDenied === 0, label: t("git 상태 읽기(macOS 권한)") + (su.gitDenied ? ` · ${t("막힌 저장소 {n}곳", { n: su.gitDenied })}` : ""),
        fix: t("시스템 설정 → 개인정보 보호 및 보안 → 전체 디스크 접근 권한에서 + 를 누르고 ⌘⇧G 로 아래 경로를 열어 더한 뒤, sh collector/install.sh 로 수집기를 다시 띄운다(데스크톱·문서 폴더 안 저장소의 git 상태를 읽으려면 필요)"),
        copy: su.pythonApp || su.python }] : [])] },
    { t: t("할 일 체크리스트 규칙"), must: true, items: [
      // 설정 폴더마다 본다(예전 수집기는 rules 가 없어 전체 한 값으로). 빠진 폴더마다 명령 한 줄
      { ok: su && su.rules != null ? frac(su.rules, su.roots) : h.checklistRule === true,
        label: su && su.rules != null ? t("규칙이 있는 설정 폴더 {a}/{b}곳 (CLAUDE.md)", { a: su.rules, b: su.roots }) : t("Claude 전역 지침(CLAUDE.md)에 규칙"),
        fix: t("claude-office 폴더에서 실행 — CLAUDE.md 끝에 규칙을 덧붙인다(이미 있으면 그대로, 백업을 남김). 할 일 도구 켜기도 함께"),
        copy: su && su.rules != null && rows.some(r => "rule" in r) ? cmd("rule", "--rule", "--todo-tools")
          : inRepo(rowCmd(rows.find(r => r.label === "~/.claude") || { label: "~/.claude" }, ["--rule", "--todo-tools"])) },
      { ok: frac(su && su.todoTools, su && su.roots), label: t("할 일 도구를 켠 설정 폴더 {a}/{b}곳 (새 모델은 기본으로 꺼져 있음)", { a: su ? (su.todoTools ?? "?") : "?", b: su ? su.roots : "?" }), fix: t("claude-office 저장소 폴더에서 실행 — settings.json 의 env 에 CLAUDE_CODE_ENABLE_TODO_TOOLS=1 을 넣는다(승인 대기 감지 훅도 함께 들어감). 새 세션부터"), copy: cmd("todoTools", "--rule", "--todo-tools") }],
      note: t("지금 할 일 목록이 있는 세션 {a}/{b}개 · 둘 다 새로 시작한 세션부터 적용", { a: mine.filter(a => a.todos && a.todos.length).length, b: mine.length }) },
    { t: t("승인 대기 감지(훅)"), items: [
      { ok: frac(su && su.hooks, su && su.roots), label: t("훅을 넣은 설정 폴더 {a}/{b}곳", { a: su ? su.hooks : "?", b: su ? su.roots : "?" }), fix: t("claude-office 저장소 폴더에서 실행(설정 폴더마다 한 줄)"), copy: cmd("hooks") }] },
    { t: t("대시보드에서 메시지 보내기"), items: win ? [{ ok: null, label: t("Windows 는 아직 지원하지 않음") }] : [
      { ok: !!m.auth, label: t("허브 OFFICE_TOKEN"), fix: t("허브 .env 에 OFFICE_TOKEN 을 정하고 허브 다시 시작") },
      { ok: !!cfg.messaging, label: t("관리 화면 「대시보드에서 세션으로 메시지 보내기」"), fix: t("아래 버튼으로 켜거나 /admin → 화면 설정에서 체크 후 저장"), act: "messaging" },
      { ok: !!(su && su.messagesEnv), label: t("그 컴퓨터 .env 의 CLAUDE_OFFICE_MESSAGES=on"), fix: t("그 컴퓨터에서 붙여 넣기 — .env 값을 넣고 수집기를 다시 설치한다"), copy: envCmd("CLAUDE_OFFICE_MESSAGES=on") }] },
    { t: t("대시보드에서 권한 허용·거절"), items: [
      { ok: !!m.auth, label: t("허브 OFFICE_TOKEN"), fix: t("허브 .env 에 OFFICE_TOKEN 을 정하고 허브 다시 시작") },
      { ok: !!cfg.approvals, label: t("관리 화면 「대시보드에서 권한 요청 허용·거절」"), fix: t("아래 버튼으로 켜거나 /admin → 화면 설정에서 체크 후 저장"), act: "approvals" },
      { ok: !!(su && su.approveEnv), label: t("그 컴퓨터 .env 의 CLAUDE_OFFICE_APPROVE=on"), fix: t("그 컴퓨터에서 붙여 넣기 — .env 값을 넣고 수집기를 다시 설치한다"), copy: envCmd("CLAUDE_OFFICE_APPROVE=on") },
      { ok: frac(su && su.approveHook, su && su.roots), label: t("승인 훅을 넣은 설정 폴더 {a}/{b}곳", { a: su ? su.approveHook : "?", b: su ? su.roots : "?" }), fix: t("claude-office 저장소 폴더에서 실행"), copy: cmd("approveHook", "--approve") }] },
    { t: t("사용 한도 막대 (터미널 CLI 전용)"), note: t("터미널(CLI)에서 연 세션만 값을 보냅니다 — 상태 표시줄은 터미널 화면 기능이라 VS Code 등 IDE 확장 세션에서는 돌지 않습니다"), items: [
      { ok: frac(su && su.statusline, su && su.roots), label: t("상태 표시줄을 건 설정 폴더 {a}/{b}곳", { a: su ? su.statusline : "?", b: su ? su.roots : "?" }), fix: t("claude-office 저장소 폴더에서 실행 (원래 상태 표시줄은 이어서 보임)"), copy: cmd("statusline", "--statusline") },
      { ok: mine.some(a => a.limits), label: t("사용 한도 값을 받는 중"), fix: t("터미널(CLI)의 구독 계정 세션에서 답변이 한 번 오면 채워짐(IDE 확장 세션·API 키 계정은 값 없음)") }] },
    // 「일정」 탭: 프로젝트의 Claude 가 /progress 스킬로 일정 파일을 쓰고, 수집기가 그것을 읽어 보낸다
    { t: t("일정·진척 스킬 (/progress)"), note: t("「일정」 탭에 프로젝트마다 진척률·다음 마일스톤·기한이 나옵니다"), items: [
      su && su.progressSkill == null ? { ok: false, label: t("일정을 지원하는 수집기"), fix: reinstall }
        : { ok: frac(su && su.progressSkill, su && su.roots), label: t("스킬을 넣은 설정 폴더 {a}/{b}곳", { a: su ? su.progressSkill : "?", b: su ? su.roots : "?" }),
            fix: t("claude-office 저장소 폴더에서 실행 — 설정 폴더의 skills/progress 에 스킬 파일을 넣는다. 새로 시작한 세션부터 /progress 로 쓴다"), copy: cmd("progressSkill", "--progress") },
      { ok: (state.progress || []).length > 0, label: t("일정 파일이 있는 프로젝트 {n}개", { n: (state.progress || []).length }),
        fix: t("프로젝트의 Claude 세션에서 아래를 실행하면 그 프로젝트가 「일정」 탭에 나온다"), copy: "/progress" }] },
  ];
}
function stepState(st) {
  const xs = st.items.filter(i => i.ok !== null);
  if (!xs.length) return "na";
  if (xs.every(i => i.ok === true)) return "done";
  return xs.some(i => i.ok === true || i.ok === "part") ? "part" : "todo";
}
function browserStep() {
  const notif = canNotify() ? (Notification.permission === "granted" ? true : Notification.permission === "denied" ? false : "part") : null;
  return { t: t("이 브라우저의 소리·알림"), items: [
    { ok: alertMode !== "off", label: t("소리·알림: {m}", { m: ALERT_LABEL[alertMode] }), fix: t("오른쪽 위 종 버튼(단축키 M)") },
    { ok: notif, label: canNotify() ? t("데스크톱 알림 권한") : t("데스크톱 알림 창(https·localhost 에서만 — 여기서는 소리와 탭 제목 숫자)"), fix: t("종 버튼을 눌러 권한 허용(막았으면 주소창 자물쇠에서)") }] };
}
function stepHTML(st, i) {
  const ss = stepState(st);
  const items = st.items.map(it => {
    const ic = it.ok === true ? "circle-check" : it.ok === "part" ? "circle-half-stroke" : it.ok === null ? "circle-minus" : "circle-xmark";
    const cls = it.ok === true ? "ok" : it.ok === "part" ? "part" : it.ok === null ? "na" : "no";
    const fix = it.ok === true || it.ok === null ? "" : `<div class="fix">${esc(it.fix || "")}${it.act ? ` <button class="copy" data-enable="${it.act}"><i class="fa-solid fa-toggle-on"></i> ${t("지금 켜기")}</button>` : ""}${it.copy ? `<pre>${esc(it.copy)}</pre><button class="copy" data-copy-text="${esc(it.copy)}"><i class="fa-solid fa-copy"></i> ${it.copyLabel || t("명령 복사")}</button>` : ""}</div>`;
    return `<li class="${cls}"><i class="fa-solid fa-${ic}"></i><span>${esc(it.label)}${fix}</span></li>`;
  }).join("");
  return `<li class="step st-${ss}"><div class="sh"><span class="sn">${i}</span><b>${esc(st.t)}</b><em>${st.must ? t("필수") : t("선택")}</em><span class="ss">${SETUP_WORD[ss]}</span></div>
    <ul>${items}</ul>${st.note ? `<small>${esc(st.note)}</small>` : ""}</li>`;
}
function renderRuleBox() {
  if (!state || !cfg) return;
  const hosts = state.hosts.length ? state.hosts : [];
  const html = hosts.map(h => {
    const steps = setupSteps(h);
    let next = "";
    steps.some((st, i) => {
      const it = st.items.find(x => x.ok !== true && x.ok !== null);
      if (!it) return false;
      next = `<div class="next"><i class="fa-solid fa-arrow-right"></i> ${t("다음:")} <b>${i + 1}. ${esc(st.t)}</b> — ${esc(it.label)}</div>`;
      return true;
    });
    const su = h.setup;
    return `<div class="setup-host"><h4><span class="dot ${h.online ? "on" : "off"}"></span>${esc(h.host)}<small>${su ? `${{ mac: "macOS", windows: "Windows", linux: t("리눅스") }[su.os] || ""} · ${t("설정 폴더 {n}곳", { n: su.roots })}` : t("예전 수집기")}</small></h4>
      ${next || `<div class="next done"><i class="fa-solid fa-circle-check"></i> ${t("모두 마쳤습니다")}</div>`}
      <ol class="steps">${steps.map((st, i) => stepHTML(st, i + 1)).join("")}</ol></div>`;
  }).join("") || `<p class="muted">${t("아직 연결된 컴퓨터가 없습니다.")}</p>`;
  setHTML($("ruleBox"), `<div class="pane-head">${t("설정 점검")}<small>${t("위에서부터 순서대로")}</small></div>
    <p class="muted">${t("컴퓨터마다 무엇이 되어 있는지 수집기가 알려 줍니다(1분마다 다시 확인). 3번부터는 쓰고 싶은 것만 하면 됩니다.")}</p>
    ${html}<div class="setup-host"><h4><i class="fa-solid fa-display"></i> ${t("이 브라우저")}</h4><ol class="steps">${stepHTML(browserStep(), 8)}</ol></div>`);
}
// 점검표의 「지금 켜기」: 관리 화면과 같은 설정을 토큰으로 저장한다(허브 쓰기 토큰 필요)
async function enableConfig(key, b) {
  b.disabled = true;
  try {
    const cur = await (await fetch("/api/config", { cache: "no-store" })).json();
    cur[key] = true;
    const r = await tokenFetch("/api/config", { method: "PUT", headers: { "Content-Type": "application/json" }, body: JSON.stringify(cur) });
    if (!r || !r.ok) { const j = r ? await r.json().catch(() => ({})) : {}; alert(t("켜지 못했습니다: ") + (j.detail ? t(j.detail) : (r ? r.statusText : t("연결 실패")))); }
  } catch (err) { alert(t("켜지 못했습니다: ") + err); }
  b.disabled = false;
}
document.addEventListener("click", e => {
  const gt = e.target.closest("[data-goto-tab]"); if (gt) { showTab(gt.dataset.gotoTab); return; }
  const en = e.target.closest("[data-enable]"); if (en) { enableConfig(en.dataset.enable, en); return; }
  const b = e.target.closest("[data-copy-text]"); if (!b) return;
  const label = b.innerHTML;
  copyText(b.dataset.copyText).then(() => { b.innerHTML = '<i class="fa-solid fa-check"></i> ' + t("복사했습니다"); setTimeout(() => { b.innerHTML = label; }, 1800); });
});
function todoCount(todos) {
  if (!todos || !todos.length) return "";
  return ` · ${t("할 일")} ${todos.filter(x => x.st === "completed").length}/${todos.length}`;
}
function todoList(todos) {
  if (!todos || !todos.length) return "";
  const done = todos.filter(t => t.st === "completed").length;
  const icon = { completed: "circle-check", in_progress: "circle-play", pending: "circle" };
  return `<h4>${t("할 일")} <span class="todo-n">${done}/${todos.length}</span></h4><ol class="todos">` + todos.map(t =>
    `<li class="${t.st}"><i class="fa-solid fa-${icon[t.st] || "circle"}"></i><span>${esc(t.s)}</span></li>`).join("") + `</ol>`;
}
// 세션 상세의 작업 종류: 자동으로 붙은 것을 사람이 바꿀 수 있다(허브 쓰기 토큰 필요). '자동으로'는 고른 것을 지운다
function workBox(a) {
  const w = workOf(a);
  if (!w) return "";
  return `<div class="wk-row" style="--c:${WORK[w][1]}"><i class="fa-solid fa-tag"></i>${t("작업 종류")}
    <select data-work-host="${esc(a.host)}" data-work-id="${esc(a.id)}" title="${esc(t("세션 제목·할 일·쓴 도구로 자동 분류합니다. 직접 고르면 그 값으로 고정됩니다"))}">${Object.entries(WORK).map(([k, [n]]) => `<option value="${k}"${k === w ? " selected" : ""}>${esc(n)}</option>`).join("")}<option value="">${t("자동으로 되돌리기")}</option></select></div>`;
}
document.addEventListener("change", async e => {
  const s = e.target.closest("select[data-work-id]"); if (!s) return;
  const r = await tokenFetch("/api/atlas/work", { method: "PUT", headers: { "Content-Type": "application/json" },
    body: JSON.stringify({ host: s.dataset.workHost, session: s.dataset.workId, work: s.value }) }).catch(() => null);
  if (!r || !r.ok) { alert(t("바꾸지 못했습니다") + (r ? ` (${r.status})` : "")); rerenderPeople(); }
});
function detailCard(a, ch, now) {
  const recent = (a.recent || []).map(r => `<li><span class="t">${esc(r.tool)}</span><span class="g">${esc(r.target)}</span><span class="a">${r.ts ? agoSpan(r.ts) : ""}</span></li>`).join("");
  return `<div class="detail"><div class="dh"><span class="av big" style="--c:${ch ? ch.color : "#64748b"}">${ch ? avatarSmall(ch, stateOf(a)) : ""}</span>
    <span><b>${esc(a.title || a.name)}</b><small>${esc(a.name)} · ${esc(ch ? Office.label(ch.name) : "")} · PID ${esc(a.pid)}</small></span>
    ${a.resume ? `<button class="copy resume" data-resume="${esc(a.resume)}" title="${esc(t("이 세션을 다시 여는 명령을 복사합니다(터미널에 붙여 넣기)"))}\n${esc(a.resume)}"><i class="fa-solid fa-terminal"></i> ${t("다시 열기")}</button>` : ""}</div>
    ${sessionMeta(a)}
    ${workBox(a)}
    ${a.kind === "approval" ? `<div class="approval-note"><i class="fa-solid fa-hand"></i> ${t("권한 승인을 기다리는 중")}${a.tool ? ` · <code>${esc(a.tool)}</code>` : ""}${a.target ? ` · ${esc(a.target)}` : ""} · ${agoSpan(a.since || null, t("째"))}<small>${t("그 컴퓨터의 터미널에서 승인하거나 거절하면 풀립니다.")}</small>${approvalBox(a)}</div>` : ""}
    ${tgBindBox(a)}
    ${clashes().has(a.id) ? `<div class="clash-note"><i class="fa-solid fa-code-merge"></i>${t("다른 세션도 같은 파일을 방금 고쳤습니다 — 서로 덮어쓰지 않게 확인하세요.")}<small>${clashText(clashes().get(a.id))}</small></div>` : ""}
    ${oldIdle(a) ? `<div class="idle-note"><i class="fa-solid fa-broom"></i>${t("{x}째 쉬는 중입니다.", { x: shortDur(now - (a.since || a.lastActivity)) })}${a.mem > 0 ? " " + t("메모리 {x}를 쓰고 있어요.", { x: fmtMem(a.mem) }) : ""} ${t("안 쓰면 그 터미널에서 /exit 로 닫고, 나중에 이어서 열 수 있습니다.")}</div>` : ""}
    ${a.say && cfg.speech !== false ? `<p class="quote">“${esc(a.say)}”</p>` : ""}
    ${todoList(a.todos) || (hostInfo(a.host).checklistRule === false ? ruleHint(a.host) : "")}
    <h4>${t("최근 도구")}</h4>${recent ? `<ol class="recent">${recent}</ol>` : `<div class="muted">${t("기록 없음")}</div>`}</div>`;
}
// 모델·브랜치·바꾼 줄·출력 토큰 + 컨텍스트 막대(수집기가 기록의 usage 로 계산해 보낸다)
function sessionMeta(a) {
  const bits = [];
  if (a.account && a.account.id) bits.push(`<span title="${esc(t("Claude 계정"))}"><i class="fa-solid fa-user"></i>${esc(accountName(a.account))}</span>`);
  if (a.model) bits.push(`<span title="${t("모델")}"><i class="fa-solid fa-microchip"></i>${esc(a.model)}</span>`);
  if (a.worktree) bits.push(`<span title="${t("git worktree — 이 저장소(층)의 다른 작업 폴더")}"><i class="fa-solid fa-code-fork"></i>${esc(a.worktree)}</span>`);
  if (a.branch) bits.push(`<span title="${t("git 브랜치")}"><i class="fa-solid fa-code-branch"></i>${esc(a.branch)}</span>`);
  if (a.git && (a.git.dirty || a.git.ahead)) bits.push(gitBadge(a.git));
  const ln = a.lines || [0, 0];
  if (ln[0] || ln[1]) bits.push(`<span title="${t("이 세션이 Edit·Write 로 더하고 뺀 줄")}"><i class="fa-solid fa-pen-to-square"></i><em class="add">+${ln[0]}</em> <em class="del">−${ln[1]}</em></span>`);
  const lm = a.limits || {};
  if (lm.five_hour || lm.seven_day) bits.push(`<span title="${t("이 세션이 마지막으로 응답받을 때의 사용 한도(오래 쉰 세션은 예전 값 — 빌딩 아래 칸이 최신)")}"><i class="fa-solid fa-gauge-high"></i>${lm.five_hour ? `${t("5시간")} ${Math.round(lm.five_hour.pct)}%` : ""}${lm.five_hour && lm.seven_day ? " · " : ""}${lm.seven_day ? `${t("주간")} ${Math.round(lm.seven_day.pct)}%` : ""}</span>`);
  if (a.mem > 0) bits.push(`<span title="${t("이 세션 프로세스와 자식(MCP 서버·셸 등)이 쓰는 메모리")}"><i class="fa-solid fa-memory"></i>${fmtMem(a.mem)}</span>`);
  if (a.outTokens) bits.push(`<span title="${t("이 세션이 쓴 출력 토큰(기록이 아주 크면 끝부분만 센 값)")}"><i class="fa-solid fa-feather"></i>${t("출력")} ${fmtTok(a.outTokens)}</span>`);
  const p = ctxPct(a);
  const bar = p == null ? "" : `<div class="ctxbar" data-lv="${ctxLevel(p)}"><div class="row"><b>${t("컨텍스트")}</b><span>${fmtTok(a.ctx.used)} / ${fmtTok(a.ctx.max)} · ${p}%</span></div>
    <div class="track"><i style="width:${p}%"></i></div>${a.compacts ? `<small>${t("압축 {n}회 · 마지막", { n: a.compacts })} ${agoSpan(a.compactAt, t(" 전"))}</small>` : p >= 85 ? `<small>${t("곧 자동 압축될 수 있습니다")}</small>` : ""}</div>`;
  return bits.length || bar ? `<div class="smeta">${bits.join("")}</div>${bar}` : "";
}
// ---------- 대시보드에서 승인 ----------
// 그 컴퓨터에 승인 훅이 있으면 요청이 허브에 올라온다. 명령 미리보기는 토큰으로 따로 받는다(화면 읽기는 누구나라서).
// 결정은 이번 한 번만(규칙을 바꾸지 않는다). 터미널에서 먼저 답하면 그쪽이 이기고 요청은 사라진다
const apprPreview = new Map();   // 요청 id -> 미리보기(받는 중이면 null)
const apprBusy = new Set();
function pendingApproval(a) { return ((state && state.approvals) || []).find(x => x.host === a.host && x.session === a.id && x.status === "pending"); }
function approvalBox(a) {
  const x = pendingApproval(a);
  if (!x) return state && state.approvalsReady
    ? `<small class="appr-off">${t("이 컴퓨터에 승인 훅(--approve)이 없거나 CLAUDE_OFFICE_APPROVE 가 꺼져 있어 터미널에서만 답할 수 있습니다.")}</small>` : "";
  const pv = apprPreview.get(x.id);   // undefined = 아직, null = 받는 중, false = 못 받음(토큰 없음·틀림)
  if (pv === undefined && token) loadPreview(x.id, false);
  const busy = apprBusy.has(x.id) ? " disabled" : "";
  return `<span class="appr-act" data-aid="${esc(x.id)}">
    ${pv ? `<pre class="appr-pv">${esc(pv)}</pre>` : pv === null ? `<span class="muted">${t("명령을 불러오는 중…")}</span>` : `<button data-act="pv"><i class="fa-solid fa-eye"></i> ${t("명령 보기(토큰 필요)")}</button>`}
    <span class="appr-btns"><button class="primary" data-act="allow"${busy}><i class="fa-solid fa-check"></i> ${t("이번만 허용")}</button><button class="danger" data-act="deny"${busy}><i class="fa-solid fa-xmark"></i> ${t("거절")}</button></span></span>`;
}
function rerenderPeople() { if (state) { const fl = floors(); renderPeople(fl.find(f => f.project === floorKey), assignCharacters(cfg, state.agents)); } }
async function tokenFetch(url, opts = {}, ask = true) {
  for (let tries = 0; tries < 2; tries++) {
    const r = await fetch(url, { ...opts, headers: { ...(opts.headers || {}), ...(token ? { "X-Office-Token": token } : {}) } });
    if (r.status !== 401 || !ask) return r;
    const tok = prompt(t("허브의 OFFICE_TOKEN 이 필요합니다.\n허브를 띄운 컴퓨터의 claude-office 폴더 .env 파일에서 OFFICE_TOKEN= 뒤의 값입니다. 한 번 넣으면 이 브라우저가 기억합니다."));
    if (!tok) return r;
    token = tok.trim(); try { localStorage.setItem("office.token", token); } catch (_) {}
  }
  return null;
}
async function loadPreview(id, ask) {   // ask: 토큰이 틀리면 물어본다(사람이 버튼을 눌렀을 때만)
  apprPreview.set(id, null);
  const r = await tokenFetch("/api/approvals/" + encodeURIComponent(id), {}, ask).catch(() => null);
  const j = r && r.ok ? await r.json().catch(() => null) : null;
  apprPreview.set(id, j ? (j.preview || t("(미리보기 없음)")) : false);
  rerenderPeople();
}
async function decideApproval(id, decision) {
  if (decision === "allow") {
    const pv = apprPreview.get(id);
    if (!confirm(`${t("이번 한 번 허용할까요?")}${pv ? "\n\n" + pv.slice(0, 400) : ""}`)) return;
  }
  apprBusy.add(id); rerenderPeople();
  const r = await tokenFetch(`/api/approvals/${encodeURIComponent(id)}/decide`, { method: "POST",
    headers: { "Content-Type": "application/json" }, body: JSON.stringify({ decision }) }).catch(() => null);
  apprBusy.delete(id);
  if (!r || !r.ok) { const j = r ? await r.json().catch(() => ({})) : {}; alert(t("보내지 못했습니다: ") + (j.detail ? t(j.detail) : (r ? r.statusText : t("연결 실패")))); }
  rerenderPeople();
}
$("detail").addEventListener("click", e => {
  const b = e.target.closest(".appr-act [data-act]"); if (!b) return;
  const id = b.closest("[data-aid]").dataset.aid;
  if (b.dataset.act === "pv") loadPreview(id, true);
  else decideApproval(id, b.dataset.act);
});
$("people").addEventListener("click", e => { const s = e.target.closest("[data-k]"); if (s) select(s.dataset.k); });

// ---------- 오른쪽 패널 탭 ----------
// 탭 한 줄에 지금 층(사람들 · 세션 · 로그)과 모든 층 공통(남은 일 · 일정 · 소식 · 안내). 마지막에 본 탭은 이 브라우저에 기억한다
const TABS = ["people", "session", "log", "left", "plan", "news", "legend"];
function showTab(name) {
  if (!TABS.includes(name)) name = "people";
  const box = document.querySelector("aside.right .rp");
  box.querySelectorAll(".tabs [data-tab]").forEach(b => {
    const on = b.dataset.tab === name;
    b.classList.toggle("on", on); b.setAttribute("aria-selected", on ? "true" : "false");
  });
  box.querySelectorAll(".pane[data-pane]").forEach(p => p.classList.toggle("on", p.dataset.pane === name));
  if (name === "left") requestAnimationFrame(fitLeft);
  if (name === "news") renderFeed();
  if (name === "people") requestAnimationFrame(fitPeople);
  try { localStorage.setItem("office.tab", name); } catch (_) {}
}
document.addEventListener("click", e => { const b = e.target.closest(".rp .tabs [data-tab]"); if (b) showTab(b.dataset.tab); });
function updateSessionTab(a) {
  if ($("sessionEmpty").hidden !== !!a) $("sessionEmpty").hidden = !!a;
  if ($("tabSessionDot").className !== (a ? "dot" : "")) $("tabSessionDot").className = a ? "dot" : "";   // 고른 세션이 있으면 탭에 점
}
let savedTab = "people";
try { savedTab = localStorage.getItem("office.tab") || "people"; } catch (_) {}
showTab(savedTab);
updateSessionTab(null);

// ---------- 고른 세션에 메시지 보내기 ----------
// 허브 → 그 컴퓨터의 수집기 → 세션 수신함 소켓으로 간다. 받는 Claude 는 '다른 세션이 보낸 메시지'로 받고,
// 권한 확인을 건너뛰는 세션(bypass)은 터미널에서 사용자가 승인해야 전달된다(Claude Code 규칙).
let token = "";
try { token = localStorage.getItem("office.token") || ""; } catch (_) {}
let composeFor = null;
const MSG_LABEL = { queued: t("대기"), sending: t("전달 중"), sent: t("전달함"), failed: t("실패"), expired: t("만료") };
function updateCompose(a, now) {
  const box = $("compose");
  if (!a) { if (!box.hidden) box.hidden = true; composeFor = null; return; }
  if (box.hidden) box.hidden = false;
  if (composeFor !== a.id) { composeFor = a.id; $("composeText").value = ""; $("composeCount").textContent = "0 / 4000"; }
  setText($("composeTarget"), `${a.title || a.name} @${a.host}`);
  const m = state.messaging || {};
  let note = "", warn = false, can = false;
  if (!m.auth) note = t("허브에 OFFICE_TOKEN 이 없어 꺼져 있습니다(.env 에 정하고 허브를 다시 띄우세요).");
  else if (!m.ready) note = t("관리 화면 「화면 설정」에서 '대시보드에서 메시지 보내기'를 켜야 합니다.");
  else if (!a.canMessage) note = t("이 세션의 컴퓨터 수집기가 메시지를 받지 않습니다(그 컴퓨터 .env 의 CLAUDE_OFFICE_MESSAGES=on, Windows 는 아직 미지원).");
  else if (a.mode === "bypassPermissions") { can = true; warn = true; note = t("이 세션은 권한 확인을 건너뛰는 모드라, 메시지가 그 터미널에서 승인을 기다립니다(5분 안에 승인하지 않으면 버려짐)."); }
  else { can = true; note = t("받는 Claude 는 '다른 세션이 보낸 메시지'로 받습니다. 권한 승인이나 설정 변경은 메시지로 할 수 없습니다."); }
  const help = $("composeHelp");
  if (help.dataset.tip !== note) help.dataset.tip = note;
  help.classList.toggle("warn", can && warn);
  help.classList.toggle("off", !can);
  const ta = $("composeText"), ph = can ? t("Claude 에게 보낼 말 (⌘/Ctrl + Enter 로 보내기)") : t("보낼 수 없음 · [?] 참고");
  if (ta.disabled !== !can) { ta.disabled = !can; $("composeSend").disabled = !can; }
  if (ta.placeholder !== ph) ta.placeholder = ph;
  const mine = (state.messages || []).filter(x => x.session === a.id).slice(-4).reverse();
  setHTML($("composeLog"), mine.map(x => `<li title="${esc(x.error || "")}"><span class="s ${x.status}">${MSG_LABEL[x.status] || x.status}</span><span class="p">${esc(x.error && x.status !== "sent" ? x.error : x.preview)}</span><span class="muted">${agoSpan(x.createdAt, t(" 전"))}</span></li>`).join(""));
  tickTimes($("composeLog"), now || Date.now() / 1000 - skew);
}
$("composeHelp").addEventListener("pointerdown", e => {
  const h = e.currentTarget;
  if (document.activeElement === h) { e.preventDefault(); h.blur(); }   // 열려 있으면 닫기
});
$("composeText").addEventListener("input", e => { $("composeCount").textContent = `${e.target.value.length} / 4000`; });
$("composeText").addEventListener("keydown", e => { if (e.key === "Enter" && (e.metaKey || e.ctrlKey)) { e.preventDefault(); sendCompose(); } });
$("composeSend").onclick = () => sendCompose();
async function sendCompose() {
  const a = state && state.agents.find(x => x.id === composeFor);
  const text = $("composeText").value.trim();
  if (!a || !text) return;
  if (!confirm(`${t("'{name}' ({host}) 세션에 보낼까요?", { name: a.title || a.name, host: a.host })}\n\n${text.slice(0, 300)}${text.length > 300 ? "…" : ""}`)) return;
  for (let tries = 0; tries < 2; tries++) {
    const r = await fetch("/api/sessions/message", { method: "POST",
      headers: { "Content-Type": "application/json", ...(token ? { "X-Office-Token": token } : {}) },
      body: JSON.stringify({ host: a.host, session: a.id, text }) });
    if (r.status === 401) {
      const tok = prompt(t("메시지 보내기에는 허브의 OFFICE_TOKEN 이 필요합니다.\n허브를 띄운 컴퓨터의 claude-office 폴더 .env 파일에서 OFFICE_TOKEN= 뒤의 값입니다. 한 번 넣으면 이 브라우저가 기억합니다."));
      if (!tok) return;
      token = tok.trim(); try { localStorage.setItem("office.token", token); } catch (_) {}
      continue;
    }
    const j = await r.json().catch(() => ({}));
    if (!r.ok) { alert(t("보내지 못했습니다: ") + (j.detail ? t(j.detail) : r.statusText)); return; }
    $("composeText").value = ""; $("composeCount").textContent = "0 / 4000";
    log(a.project, `${t("나")} → ${a.title || a.name}`, text.slice(0, 60), undefined, "comment");
    return;
  }
}

function renderLog(floor) {
  const now = Date.now() / 1000 - skew;
  const l = floor && floor.tg ? ((state.telegram || {}).log || []).slice().reverse().map(x => ({ ts: x.ts, who: x.dir === "in" ? x.who : "🤖", text: `${tgKindIcon(x.kind)} ${x.text || ""}` }))
    : floor ? (logs.get(floor.project) || []) : [];
  setHTML($("log"), l.slice(0, 30).map(x => `<li><span class="a">${agoSpan(x.ts, t(" 전"))}</span><span class="w">${esc(x.who)}</span><span class="x">${x.icon ? `<i class="fa-solid fa-${x.icon}"></i> ` : ""}${esc(x.text)}</span></li>`).join("") || `<li class="muted">${t("아직 기록이 없습니다.")}</li>`);
  tickTimes($("log"), now);
}
function renderLegend() {
  const sig = JSON.stringify(cfg.rooms);
  if (renderLegend.sig === sig) return;
  renderLegend.sig = sig;
  $("legend").innerHTML = cfg.rooms.map(r => `<li><i class="fa-solid fa-${ROOM_ICON[r.id]}"></i><b>${esc(Office.label(r.name))}</b><span>${esc(Office.label(r.desc || ""))}</span></li>`).join("") +
    `<li><i class="fa-solid fa-elevator"></i><b>${t("엘리베이터")}</b><span>${t("서브에이전트 출퇴근")}</span></li>` +
    `<li class="appr"><i class="fa-solid fa-hand"></i><b>${t("승인 대기")}</b><span>${t("권한 창 앞에서 기다리는 세션(주황 배지). 선택 기능이라 그 컴퓨터에 훅을 넣어야 보입니다 — README 「선택: 승인 대기 감지(훅)」")}</span></li>`;
}

// 이름표·말풍선이 겹치면 뒤에 선 사람(화면 위쪽) 것을 위로 비켜 올린다. 크기는 글이 바뀔 때만 잰다.
function layoutLabels(list) {
  const width = canvas.clientWidth, height = canvas.clientHeight;
  list.sort((a, b) => b.y - a.y);   // 앞(화면 아래)에 선 사람부터 자리를 잡는다
  const boxes = [];
  for (const p of list) {
    const lab = p.ac.lab;
    if (lab._w === undefined || lab._dirty || lab._compact !== (width <= 600)) { lab._compact = width <= 600; lab._w = lab.offsetWidth; lab._h = lab.offsetHeight; lab._dirty = false; }
    let y = p.y;
    // '나'는 자리에 고정된 사람이라 비키지 않는다
    const visible = p.ac !== me.actor && !lab.classList.contains("quiet") && !lab.classList.contains("gone") && lab._h > 0;
    if (visible) {
      if (width <= 600 && p.x >= 0 && p.x <= width)
        p.x = clamp(p.x, lab._w / 2 + 4, width - lab._w / 2 - 4);
      for (let guard = 0; guard < 12; guard++) {
        const hit = boxes.find(b => p.x - lab._w / 2 < b.x1 && p.x + lab._w / 2 > b.x0 && y - lab._h < b.y1 && y > b.y0);
        if (!hit) break;
        y = hit.y0 - 2;
      }
      // 위쪽 공간이 부족하면 이미 놓인 말풍선 아래의 빈 곳을 찾는다.
      if (y < lab._h + 6 && p.y >= 0 && p.y <= height) {
        y = lab._h + 6;
        for (const b of [...boxes].sort((a, b) => a.y0 - b.y0)) {
          if (p.x - lab._w / 2 < b.x1 && p.x + lab._w / 2 > b.x0 && y - lab._h < b.y1 && y > b.y0)
            y = b.y1 + lab._h + 3;
        }
        if (y > height) y = Math.max(lab._h + 6, p.y);
      }
      boxes.push({ x0: p.x - lab._w / 2, x1: p.x + lab._w / 2, y0: y - lab._h, y1: y });
    }
    const tf = `translate(${p.x.toFixed(1)}px, ${y.toFixed(1)}px) translate(-50%, -100%)`;
    if (lab._tf !== tf) { lab._tf = tf; lab.style.transform = tf; }
    const z = p.ac.key === hovered || p.ac.key === selected ? "100000" : String(Math.round(p.y));
    if (lab._z !== z) { lab._z = z; lab.style.zIndex = z; }
  }
}

// ---------- 최근 소식(오른쪽 패널의 탭) + 넓게 보기 창(타임라인·요약·지도) ----------
// 모든 층의 세션이 일을 마친(근무 → 휴식) 때, 시작한(휴식 → 근무) 때, 새로 생기거나 끝난 때를 최신 순으로 모은다.
// 처음 열 때는 지금 상태로 채운다: 쉬는 세션 = 마지막으로 마친 시각, 일하는 세션 = 시작 시각(근사).
const FEED_MAX = 300;
const feed = [];                 // {ts, type: done|start|new|end|approval, id, project, title, say, tool}
const feedKind = new Map();      // 세션 id -> 지난번 근무 여부
const feedAppr = new Map();      // 세션 id -> 지난번 승인 대기 여부
let feedOpen = false, feedFilter = "all", feedSeenTs = 0, feedQuery = "", feedView = "tl", tlScope = "floor", tlWin = 600;   // feedOpen·feedView = 넓게 보기 창(타임라인·요약·지도)
try { const fv = localStorage.getItem("office.feedView"); feedView = fv === "sum" || fv === "map" ? fv : "tl"; tlScope = localStorage.getItem("office.tlScope") === "busy" ? "busy" : "floor"; tlWin = +localStorage.getItem("office.tlWin") === 1800 ? 1800 : 600; } catch (_) {}
try { feedOpen = localStorage.getItem("office.wide") === "1"; feedSeenTs = +localStorage.getItem("office.feedSeen") || 0; } catch (_) {}
const feedCompacts = new Map();  // 세션 id -> 지난번 압축 횟수
const FEED_ICON = { done: "circle-check", start: "circle-play", new: "plus", end: "power-off", approval: "hand", compact: "compress" };
const FEED_WORD = { done: t("작업 완료"), start: t("작업 시작"), new: t("새 세션"), end: t("세션 종료"), approval: t("승인 대기"), compact: t("컨텍스트 압축") };
function feedPush(e) { feed.push(e); if (feed.length > FEED_MAX) feed.splice(0, feed.length - FEED_MAX); }
function trackFeed(first) {
  const now = Date.now() / 1000 - skew, seen = new Set(), events = [];
  for (const a of state.agents) {
    seen.add(a.id);
    const busy = a.kind !== "idle", base = { id: a.id, project: a.project, title: a.title || a.name };
    if (first) {
      feedPush({ ...base, type: busy ? "start" : "done", ts: (busy ? a.since : a.since || a.lastActivity) || now, say: busy ? "" : a.say });
    } else if (!feedKind.has(a.id)) {
      feedPush({ ...base, type: "new", ts: a.startedAt || now });
      if (busy) feedPush({ ...base, type: "start", ts: now });
    } else if (feedKind.get(a.id) !== busy) {
      feedPush({ ...base, type: busy ? "start" : "done", ts: now, say: busy ? "" : a.say });
      if (busy) doneAt.delete(a.id);
      else { doneAt.set(a.id, now); events.push({ type: "done", a }); }
    }
    feedKind.set(a.id, busy);
    // 컨텍스트 압축: 횟수가 늘어난 순간 한 줄
    const nc = a.compacts || 0;
    if (!first && feedCompacts.has(a.id) && nc > feedCompacts.get(a.id)) feedPush({ ...base, type: "compact", ts: a.compactAt || now, n: nc });
    feedCompacts.set(a.id, nc);
    // 승인 대기에 들어간 순간 한 줄(풀릴 때는 따로 남기지 않는다)
    const appr = a.kind === "approval";
    // 같은 순간의 '작업 시작'보다 위에 오게 아주 조금 뒤 시각으로 둔다
    if (appr && !feedAppr.get(a.id)) {
      feedPush({ ...base, type: "approval", ts: ((first ? a.since : now) || now) + 0.001, tool: a.tool || "" });
      if (!first) events.push({ type: "approval", a });
    }
    feedAppr.set(a.id, appr);
  }
  for (const id of [...feedKind.keys()]) if (!seen.has(id)) {
    const last = [...feed].reverse().find(e => e.id === id);
    if (last) feedPush({ id, project: last.project, title: last.title, type: "end", ts: now });
    feedKind.delete(id); feedAppr.delete(id); feedCompacts.delete(id); doneAt.delete(id);
  }
  renderFeed();
  alertFor(events.splice(0));
  renderAttention();
}
function renderFeed() {
  const now = Date.now() / 1000 - skew;
  const fl = state ? floors() : [];
  const floorN = new Map(fl.map(f => [f.project, f.n]));
  const sorted = [...feed].sort((a, b) => b.ts - a.ts);
  // 탭의 숫자 = 소식 탭을 마지막으로 본 뒤에 생긴 소식. 탭을 보고 있는 동안은 바로 본 것으로 친다
  const shown = newsShown(), fresh = shown ? 0 : sorted.filter(e => e.ts > feedSeenTs).length;
  setHTML($("newsN"), fresh ? (fresh > 99 ? "99+" : String(fresh)) : "");
  if (feedOpen) { renderTimeline(); renderSummary(); renderMap(); }
  const q = feedQuery.trim().toLowerCase();
  const list = sorted.filter(e => (feedFilter === "all" || (feedFilter === "life" ? e.type === "new" || e.type === "end" : e.type === feedFilter)) &&
    (!q || [e.title, e.project, e.say, e.tool, FEED_WORD[e.type]].some(v => v && String(v).toLowerCase().includes(q))));
  setHTML($("feedList"), list.slice(0, 120).map(e => {
    const n = floorN.get(e.project);
    const what = e.type === "compact" ? `${FEED_WORD[e.type]} · ${t("{n}회째", { n: e.n })} · ${esc(e.project)}` : e.type === "done" && e.say ? `${FEED_WORD[e.type]} · <q>${esc(e.say)}</q>`
      : e.type === "approval" && e.tool ? `${FEED_WORD[e.type]} · <code>${esc(e.tool)}</code> · ${esc(e.project)}` : `${FEED_WORD[e.type]} · ${esc(e.project)}`;
    return `<li data-id="${esc(e.id)}" data-p="${esc(e.project)}" class="${e.ts > feedSeenTs ? "unseen" : ""}">
      <i class="fa-solid fa-${FEED_ICON[e.type]} ic ${e.type}"></i><span class="t">${agoSpan(e.ts, t(" 전"))}</span>
      <span class="who">${n ? `<span class="badge" style="--h:${floorHue(n)}">${floorLabel(n)}</span>` : ""}<b>${esc(e.title)}</b></span>
      <span class="what">${what}</span></li>`;
  }).join("") || `<li class="empty">${q || feedFilter !== "all" ? t("조건에 맞는 소식이 없습니다.") : t("아직 소식이 없습니다.")}</li>`);
  tickTimes($("feedList"), now);
  if (shown && sorted[0] && sorted[0].ts > feedSeenTs) markNewsSeen();   // 새 소식은 한 번 강조해 보여 준 뒤 본 것으로 친다
}
// 끌어서 정한 높이(px). 0 이면 CSS 기본 높이
let feedH = 0;
try { feedH = +localStorage.getItem("office.feedH") || 0; } catch (_) {}
const FEED_MIN = 40, FEED_CLOSE_BELOW = 84;
function applyFeedH() {
  const st = $("stage");
  if (feedOpen && feedH) st.style.setProperty("--feedH", Math.min(feedH, st.clientHeight - 90) + "px");
  else st.style.removeProperty("--feedH");
}
const newsShown = () => !!document.querySelector('.rp .pane.on[data-pane="news"]');
function markNewsSeen() {
  feedSeenTs = Date.now() / 1000 - skew;
  try { localStorage.setItem("office.feedSeen", String(feedSeenTs)); } catch (_) {}
}
function syncWideBtns() {
  $("wideBtns").querySelectorAll("[data-v]").forEach(x => { const on = feedOpen && x.dataset.v === feedView; x.classList.toggle("on", on); x.setAttribute("aria-pressed", on ? "true" : "false"); });
}
function setFeedOpen(on) {
  feedOpen = on;
  $("stage").classList.toggle("feed-open", on);
  applyFeedH();
  syncWideBtns();
  renderFeed();
  try { localStorage.setItem("office.wide", on ? "1" : "0"); } catch (_) {}
  kick();
}
// 위쪽 띠의 버튼: 누르면 그 보기를 띄우고, 떠 있는 보기를 다시 누르면 닫는다
$("wideBtns").addEventListener("click", e => {
  const b = e.target.closest("[data-v]"); if (!b) return;
  if (feedOpen && feedView === b.dataset.v) { setFeedOpen(false); return; }
  setFeedView(b.dataset.v); setFeedOpen(true);
});
$("feedClose").onclick = () => setFeedOpen(false);
// 위쪽 가장자리를 끌어 높이 조절. 아주 낮추면 접히고, 접힌 상태에서 끌어올리면 펼쳐진다
$("feedGrip").addEventListener("pointerdown", e => {
  e.preventDefault();
  const st = $("stage"), grip = e.currentTarget, startY = e.clientY, startH = $("feed").offsetHeight;
  grip.setPointerCapture(e.pointerId);
  st.classList.add("feed-dragging");
  let h = startH;
  const move = ev => {
    h = Math.max(FEED_MIN, Math.min(st.clientHeight - 90, startH + (startY - ev.clientY)));
    st.style.setProperty("--feedH", h + "px");
    kick();
  };
  const up = () => {
    grip.removeEventListener("pointermove", move); grip.removeEventListener("pointerup", up); grip.removeEventListener("pointercancel", up);
    st.classList.remove("feed-dragging");
    if (h <= FEED_CLOSE_BELOW) { setFeedOpen(false); return; }
    feedH = Math.round(h);
    try { localStorage.setItem("office.feedH", String(feedH)); } catch (_) {}
    setFeedOpen(true);
  };
  grip.addEventListener("pointermove", move); grip.addEventListener("pointerup", up); grip.addEventListener("pointercancel", up);
});
addEventListener("resize", applyFeedH);

// ---------- 왼쪽·오른쪽 패널 접기 ----------
function setPanel(side, closed) {
  const app = document.querySelector(".app"), btn = $(side === "left" ? "toggleLeft" : "toggleRight");
  app.classList.toggle(side + "-closed", closed);
  const toLeft = side === "left" ? !closed : closed;   // 화살표는 누르면 패널이 움직일 방향
  btn.innerHTML = `<i class="fa-solid fa-chevron-${side === "left" && !COLUMN.matches ? (closed ? "down" : "up") : toLeft ? "left" : "right"}"></i>`;
  btn.title = side === "left" ? (closed ? t("빌딩 패널 펼치기") : t("빌딩 패널 접기")) : (closed ? t("오른쪽 패널 펼치기") : t("오른쪽 패널 접기"));
  try { localStorage.setItem("office.panel." + side, closed ? "1" : "0"); } catch (_) {}
  if (side === "left" && floorKey) { fitCards(); placeCar(floorKey); }   // 다시 보이면 엘리베이터 칸 위치를 맞춘다
}
for (const side of ["left", "right"]) {
  let closed = false;
  try { closed = localStorage.getItem("office.panel." + side) === "1"; } catch (_) {}
  setPanel(side, closed);
  $(side === "left" ? "toggleLeft" : "toggleRight").onclick = () =>
    setPanel(side, !document.querySelector(".app").classList.contains(side + "-closed"));
}
$("newsFilter").addEventListener("click", e => {
  const b = e.target.closest("[data-f]"); if (!b) return;
  feedFilter = b.dataset.f;
  $("newsFilter").querySelectorAll("[data-f]").forEach(x => x.classList.toggle("on", x === b));
  renderFeed();
});
$("feedSearch").addEventListener("input", e => { feedQuery = e.target.value; renderFeed(); });
$("feedSearch").addEventListener("keydown", e => { if (e.key === "Escape") { e.target.value = ""; feedQuery = ""; renderFeed(); e.target.blur(); } });

// ---------- 타임라인 ----------
// 세션마다 한 줄. 수집기가 보낸 최근 30분의 도구 구간([도구, 시작, 끝, 대상, 실패])을 그 도구의 방 색으로 놓고,
// 사람이 말을 건 시각은 흰 세로선으로. 끝이 없는 구간(지금 쓰는 중)은 빗금
const TL_ROOMS = ["library", "dev", "server", "search", "meeting", "mydesk"];
function durText(sec) {
  if (sec < 10) return t("{n}초", { n: sec.toFixed(1) });
  if (sec < 60) return t("{n}초", { n: Math.round(sec) });
  const m = Math.floor(sec / 60), r = Math.round(sec % 60);
  return t("{m}분", { m }) + (r ? " " + t("{n}초", { n: r }) : "");
}
function setFeedView(v) {
  feedView = v;
  for (const k of ["tl", "sum", "map"]) $("stage").classList.toggle("view-" + k, v === k);
  $("feedView").querySelectorAll("[data-v]").forEach(x => x.classList.toggle("on", x.dataset.v === v));
  syncWideBtns();
  try { localStorage.setItem("office.feedView", v); } catch (_) {}
  renderFeed();
}
// ---------- 요약: 허브가 날짜·프로젝트별로 쌓은 활동(/api/stats) ----------
let sumScope = "today", sumData = null, sumAt = 0, sumLoading = false;
try { sumScope = localStorage.getItem("office.sumScope") === "week" ? "week" : "today"; } catch (_) {}
function fmtActive(sec) {
  const m = Math.round((sec || 0) / 60);
  if (m < 1) return sec > 0 ? t("1분 미만") : "0";
  const h = Math.floor(m / 60);
  return h ? t("{h}시간 {m}분", { h, m: m % 60 }) : t("{m}분", { m });
}
function sumRows(days) {   // 여러 날을 프로젝트별로 더한다
  const by = new Map();
  for (const d of days) for (const [p, v] of Object.entries(d.projects)) {
    const r = by.get(p) || { project: p, active: 0, tools: 0, add: 0, del: 0, out: 0, sessions: 0, work: {} };
    for (const k of ["active", "tools", "add", "del", "out", "sessions"]) r[k] += v[k] || 0;
    for (const [k, s] of Object.entries(v.work || {})) r.work[k] = (r.work[k] || 0) + s;
    by.set(p, r);
  }
  return [...by.values()].sort((a, b) => b.active - a.active || b.tools - a.tools);
}
function renderSummary() {
  if (!feedOpen || feedView !== "sum") return;
  if (!sumLoading && Date.now() - sumAt > 60000) {
    sumLoading = true;
    sumAt = Date.now();   // 실패해도 1분 동안은 다시 묻지 않는다(끝없이 다시 부르지 않게)
    fetch("/api/stats?days=7", { cache: "no-store" }).then(r => r.ok ? r.json() : Promise.reject(r.status)).then(j => { sumData = j; })
      .catch(() => { if (!sumData) sumData = { today: "", days: [], error: true }; })
      .finally(() => { sumLoading = false; renderSummary(); });
  }
  $("sumScope").querySelectorAll("[data-s]").forEach(b => b.classList.toggle("on", b.dataset.s === sumScope));
  if (!sumData) { setHTML($("summary"), `<div class="empty">${t("불러오는 중…")}</div>`); return; }
  if (sumData.error) { setHTML($("summary"), `<div class="empty">${t("요약을 불러오지 못했습니다(허브가 예전 버전이면 다시 띄우세요).")}</div>`); return; }
  const days = sumData.days, scoped = sumScope === "week" ? days : days.slice(-1);
  const rows = sumRows(scoped);
  const all = rows.reduce((a, r) => { for (const k of ["active", "tools", "add", "del", "out", "sessions"]) a[k] += r[k]; return a; },
    { active: 0, tools: 0, add: 0, del: 0, out: 0, sessions: 0 });
  const tiles = [[t("활동 시간"), fmtActive(all.active)], [t("도구 호출"), all.tools.toLocaleString()],
    [t("바꾼 줄"), `<span class="add">+${all.add.toLocaleString()}</span> <span class="del">−${all.del.toLocaleString()}</span>`],
    [t("출력 토큰"), fmtTok(all.out)], [t("세션"), String(all.sessions)]]
    .map(([k, v]) => `<div class="tile"><small>${esc(k)}</small><b>${v}</b></div>`).join("");
  const maxDay = Math.max(1, ...days.map(d => Object.values(d.projects).reduce((a, v) => a + (v.active || 0), 0)));
  const loc = I18N.lang === "en" ? "en-US" : "ko-KR";
  const wd = d => new Date(d + "T12:00:00").toLocaleDateString(loc, { weekday: "short" });
  const bars = days.map(d => {
    const a = Object.values(d.projects).reduce((s, v) => s + (v.active || 0), 0), today = d.date === sumData.today;
    return `<div class="b${today ? " today" : ""}" title="${esc(d.date)} · ${esc(fmtActive(a))}"><i style="height:${a ? Math.max(2, Math.round(a / maxDay * 100)) : 0}%"></i></div>`;
  }).join("");
  const labels = days.map(d => `<span class="${d.date === sumData.today ? "today" : ""}">${esc(wd(d.date))}</span>`).join("");
  const maxP = Math.max(1, ...rows.map(r => r.active));
  const known = new Set(state ? floors().map(f => f.project) : []);
  const table = rows.length ? `<table><thead><tr><th>${t("프로젝트")}</th><th>${t("활동 시간")}</th><th>${t("도구")}</th><th>${t("바꾼 줄")}</th><th>${t("출력")}</th><th>${t("세션")}</th></tr></thead><tbody>` +
    rows.map(r => `<tr${known.has(r.project) ? ` data-p="${esc(r.project)}"` : ""}><td title="${esc(r.project)}">${esc(r.project)}</td>
      <td><span class="share" style="width:${Math.round(r.active / maxP * 48)}px"></span>${esc(fmtActive(r.active))}</td><td>${r.tools ? r.tools.toLocaleString() : "–"}</td>
      <td>${r.add || r.del ? `<span class="add">+${r.add.toLocaleString()}</span> <span class="del">−${r.del.toLocaleString()}</span>` : "–"}</td><td>${r.out ? fmtTok(r.out) : "–"}</td><td>${r.sessions}</td></tr>`).join("") +
    `</tbody></table>` : `<div class="empty">${t("아직 기록이 없습니다. 허브가 세션을 본 때부터 셉니다.")}</div>`;
  // 분류별 집계: 묶음(프로젝트의 활동 시간을 묶음으로 더함)과 작업 종류(그 종류의 세션이 일하던 시간)
  const cut = (title, items) => {
    const xs = items.filter(x => x[2] > 0).sort((a, b) => b[2] - a[2]), mx = Math.max(1, ...xs.map(x => x[2]));
    return xs.length ? `<div class="cut"><h5>${esc(title)}</h5>${xs.map(([name, color, sec]) =>
      `<div class="cr" style="--c:${color}"><span class="cn" title="${esc(name)}">${esc(name)}</span><span class="cb"><i style="width:${Math.max(2, Math.round(sec / mx * 100))}%"></i></span><em>${esc(fmtActive(sec))}</em></div>`).join("")}</div>` : "";
  };
  const byGroup = new Map(), byWork = {};
  for (const r of rows) {
    const g = groupOf(r.project);
    byGroup.set(g, (byGroup.get(g) || 0) + r.active);
    for (const [k, s] of Object.entries(r.work)) if (WORK[k]) byWork[k] = (byWork[k] || 0) + s;
  }
  const cuts = (atlasOf().groups.length ? cut(t("묶음별 활동 시간"), [...byGroup].map(([g, s]) => [groupName(g), groupColor(g), s])) : "") +
    cut(t("작업 종류별 활동 시간"), Object.entries(byWork).map(([k, s]) => [WORK[k][0], WORK[k][1], s]));
  setHTML($("summary"), `<div class="tiles">${tiles}</div><div class="proj">${table}</div>
    <div class="side"><div class="week"><h5>${t("하루 활동 시간 · 최근 7일")}</h5><div class="bars">${bars}</div><div class="days">${labels}</div></div>${cuts}</div>`);
}
$("sumScope").addEventListener("click", e => {
  const b = e.target.closest("[data-s]"); if (!b) return;
  sumScope = b.dataset.s; try { localStorage.setItem("office.sumScope", sumScope); } catch (_) {}
  renderSummary();
});
$("summary").addEventListener("click", e => { const r = e.target.closest("tr[data-p]"); if (r) gotoFloor(r.dataset.p); });
// ---------- 지도: 묶음 > 층 > 세션을 타일 한 화면에 ----------
// 넓이는 세션 수. 「묶음별」은 묶음 안에 층을, 「작업 종류별」은 작업 종류 안에 그 일을 하는 층을 놓는다. 타일을 누르면 그 층으로 간다
let mapMode = "group";
try { mapMode = localStorage.getItem("office.mapMode") === "work" ? "work" : "group"; } catch (_) {}
// 값에 비례한 넓이로, 되도록 정사각형에 가깝게 나눈다(큰 것부터 넣는다)
function treemap(items, x, y, w, h) {
  const out = [], sum = items.reduce((s, i) => s + i.v, 0);
  if (!sum || w <= 0 || h <= 0) return out;
  const scale = w * h / sum;
  let rest = items.map(i => ({ ...i, area: i.v * scale }));
  const worst = (row, side) => {
    const s = row.reduce((a, r) => a + r.area, 0), big = Math.max(...row.map(r => r.area)), small = Math.min(...row.map(r => r.area));
    return Math.max(side * side * big / (s * s), s * s / (side * side * small));
  };
  while (rest.length) {
    const side = Math.min(w, h);
    let n = 1;
    while (n < rest.length && worst(rest.slice(0, n + 1), side) <= worst(rest.slice(0, n), side)) n++;
    const row = rest.slice(0, n), thick = row.reduce((a, r) => a + r.area, 0) / side;
    let off = 0;
    for (const r of row) {
      const len = r.area / thick;
      out.push(w >= h ? { ...r, x, y: y + off, w: thick, h: len } : { ...r, x: x + off, y, w: len, h: thick });
      off += len;
    }
    if (w >= h) { x += thick; w -= thick; } else { y += thick; h -= thick; }
    rest = rest.slice(n);
  }
  return out;
}
function renderMapAi() {
  const ai = atlasOf().ai || {}, now = Date.now() / 1000 - skew;
  const note = ai.running ? t("정리하는 중 {d}/{n}", { d: ai.done || 0, n: ai.total || 0 })
    : ai.error ? `<span class="err" title="${esc(t(ai.error))}">${esc(t(ai.error))}</span>`
    : ai.at ? t("{x} 전에 정리함", { x: shortDur(Math.max(0, now - ai.at)) }) : "";
  const tip = !ai.ready ? t("허브 컴퓨터에서 Claude CLI 를 찾지 못했습니다. 관리 화면에서 묶음을 직접 정할 수 있습니다")
    : t("허브 컴퓨터의 Claude CLI 로 층을 묶음으로 나누고 세션의 작업 종류를 다시 붙입니다. 직접 고친 것은 그대로 둡니다");
  setHTML($("mapAi"), `<button id="mapAiBtn" title="${esc(tip)}"${ai.running || !ai.ready ? " disabled" : ""}><i class="fa-solid fa-wand-magic-sparkles"></i> ${t("AI로 정리")}</button><small>${note}</small>`);
}
function renderMap() {
  if (!feedOpen || feedView !== "map" || !state) return;
  $("mapMode").querySelectorAll("[data-m]").forEach(b => b.classList.toggle("on", b.dataset.m === mapMode));
  renderMapAi();
  const box = $("atlasMap"), W = box.clientWidth, H = box.clientHeight;
  if (W < 40 || H < 40) return;
  const fl = floors().filter(f => !f.tg), GAP = 6, HEAD = 20;
  const sessions = fl.flatMap(f => f.agents.filter(a => !a.virtual).map(a => ({ a, f })));
  if (!sessions.length) { setHTML(box, `<div class="empty">${t("보이는 세션이 없습니다.")}</div>`); return; }
  // 바깥 상자(묶음 또는 작업 종류) → 안쪽 타일(층)
  const outer = new Map();
  for (const s of sessions) {
    const key = mapMode === "work" ? (workOf(s.a) || "other") : s.f.group;
    const o = outer.get(key) || { key, tiles: new Map(), n: 0 };
    const tl = o.tiles.get(s.f.project) || { f: s.f, list: [] };
    tl.list.push(s.a); o.tiles.set(s.f.project, tl); o.n++;
    outer.set(key, o);
  }
  const total = sessions.length;
  const boxes = [...outer.values()].map(o => ({ ...o, v: Math.max(o.n, total * .08),
    name: mapMode === "work" ? WORK[o.key][0] : groupName(o.key), color: mapMode === "work" ? WORK[o.key][1] : groupColor(o.key) })).sort((a, b) => b.v - a.v);
  const html = treemap(boxes, 0, 0, W + GAP, H + GAP).map(b => {
    const bw = b.w - GAP, bh = b.h - GAP;
    const tiles = [...b.tiles.values()].map(x => ({ ...x, v: Math.max(x.list.length, b.n * .12) })).sort((p, q) => q.v - p.v);
    const inner = treemap(tiles, 0, HEAD, bw + 2, bh - HEAD + 2).map(x => {
      const w = x.w - 2, h = x.h - 2, busy = x.list.filter(a => a.kind !== "idle").length;
      const lines = h > 44 && w > 90 ? `<ul>${x.list.slice().sort((p, q) => (q.kind !== "idle") - (p.kind !== "idle")).slice(0, Math.max(1, Math.floor((h - 24) / 16))).map(a => {
        const st = stateOf(a);
        return `<li><i style="--sc:${STATE_COLOR[st]}"></i>${esc(a.title || a.name)}</li>`;
      }).join("")}</ul>` : "";
      return `<button class="mt${busy ? " busy" : ""}${x.f.project === floorKey ? " cur" : ""}" data-p="${esc(x.f.project)}" style="left:${x.x.toFixed(1)}px;top:${x.y.toFixed(1)}px;width:${w.toFixed(1)}px;height:${h.toFixed(1)}px"
        title="${esc(x.f.project)} · ${esc(t("세션 {n}개", { n: x.list.length }))}${busy ? " · " + esc(t("{n}명 근무 중", { n: busy })) : ""}">
        ${w > 40 && h > 18 ? `<span class="mn"><b>${esc(x.f.project)}</b>${w > 80 ? `<em>${busy ? busy + "/" : ""}${x.list.length}</em>` : ""}</span>` : ""}${lines}</button>`;
    }).join("");
    return `<section class="mg" style="left:${b.x.toFixed(1)}px;top:${b.y.toFixed(1)}px;width:${bw.toFixed(1)}px;height:${bh.toFixed(1)}px;--c:${b.color}">
      <h5><i></i><b title="${esc(b.name)}">${esc(b.name)}</b><em>${b.n}</em></h5>${inner}</section>`;
  }).join("");
  const hint = mapMode === "group" && !atlasOf().groups.length
    ? `<p class="map-hint">${t("아직 묶음이 없습니다. 「AI로 정리」를 누르거나 관리 화면에서 묶음을 만들면 층이 묶음별로 나뉩니다.")}</p>` : "";
  setHTML(box, html + hint);
}
$("mapMode").addEventListener("click", e => {
  const b = e.target.closest("[data-m]"); if (!b) return;
  mapMode = b.dataset.m; try { localStorage.setItem("office.mapMode", mapMode); } catch (_) {}
  renderMap();
});
$("atlasMap").addEventListener("click", e => { const b = e.target.closest("[data-p]"); if (b) gotoFloor(b.dataset.p); });
$("mapAi").addEventListener("click", async e => {
  const b = e.target.closest("#mapAiBtn"); if (!b || b.disabled) return;
  if (!confirm(t("프로젝트 이름과 세션 제목·할 일 제목이 Anthropic 으로 전송되고, 허브 컴퓨터에 로그인된 Claude 구독 사용량이 조금 듭니다. 정리할까요?"))) return;
  b.disabled = true;
  const r = await tokenFetch("/api/atlas/ai", { method: "POST" }).catch(() => null);
  if (!r || !r.ok) { const j = r ? await r.json().catch(() => ({})) : {}; alert(t("시작하지 못했습니다: ") + (j.detail ? t(j.detail) : (r ? r.statusText : t("연결 실패")))); b.disabled = false; }
});
new ResizeObserver(() => renderMap()).observe($("atlasMap"));
function renderTimeline() {
  if (!feedOpen || feedView !== "tl" || !state || !cfg) return;
  const now = Date.now() / 1000 - skew, from = now - tlWin;
  const fl = floors(), floorN = new Map(fl.map(f => [f.project, f.n]));
  const touched = a => a.timeline && (a.timeline.spans.some(s => (s[2] == null ? now : s[2]) >= from) || a.timeline.prompts.some(p => p >= from));
  const agents = (tlScope === "floor" ? ((fl.find(f => f.project === floorKey) || {}).agents || [])
    : state.agents.filter(a => a.kind !== "idle" || touched(a))).slice()
    .sort((x, y) => (floorN.get(x.project) || 0) - (floorN.get(y.project) || 0) || (x.startedAt || 0) - (y.startedAt || 0));
  const pct = t => ((Math.max(t, from) - from) / tlWin * 100).toFixed(2);
  const lanes = agents.map(a => {
    const tl = a.timeline || { spans: [], prompts: [] };
    const spans = tl.spans.filter(s => (s[2] == null ? now : s[2]) >= from).map(([tool, st, en, tg, err]) => {
      const end = en == null ? now : Math.min(en, now), w = Math.max(0, (end - Math.max(st, from)) / tlWin * 100);
      const room = roomForTool(cfg, tool);
      const tip = `${tool}${tg ? " · " + tg : ""} · ${en == null ? t("쓰는 중") + " " : ""}${durText(Math.max(0, end - st))}${err ? " · " + t("실패") : ""}`;
      return `<i class="sp${en == null ? " open" : ""}${err ? " err" : ""}" style="left:${pct(st)}%;width:${w.toFixed(2)}%;background-color:var(--rc-${room}, var(--rc-dev));color:var(--rc-${room}, var(--rc-dev))" title="${esc(tip)}"></i>`;
    }).join("");
    const pms = tl.prompts.filter(p => p >= from).map(p => `<i class="pm" style="left:${pct(p)}%" title="${t("내가 말을 건 때")}"></i>`).join("");
    const n = floorN.get(a.project), st = stateOf(a);
    return `<div class="lane${selected === a.id ? " sel" : ""}" data-id="${esc(a.id)}" data-p="${esc(a.project)}">
      <span class="ln"><span class="sd" style="--sc:${STATE_COLOR[st]}" title="${STATE_WORD[st]}"></span>${tlScope === "busy" && n ? `<span class="badge" style="--h:${floorHue(n)}">${floorLabel(n)}</span>` : ""}<b title="${esc(a.title || a.name)}">${esc(a.title || a.name)}</b></span>
      <span class="tr">${spans}${pms}</span></div>`;
  }).join("");
  const ticks = [0, 1, 2, 3, 4, 5].map(i => {
    const left = (i / 5 * 100).toFixed(0), back = Math.round(tlWin * (1 - i / 5) / 60);
    return `<span style="left:${left}%">${back ? `-${t("{m}분", { m: back })}` : t("지금")}</span>`;
  }).join("");
  setHTML($("timeline"), lanes ? lanes + `<div class="axis"><span></span><span class="tk">${ticks}</span></div>`
    : `<div class="empty">${tlScope === "floor" ? t("이 층에 세션이 없습니다.") : t("최근 {m}분 동안 일한 세션이 없습니다.", { m: tlWin / 60 })} ${t("도구 기록은 수집기를 새로 깐 뒤부터 쌓입니다.")}</div>`);
  const leg = TL_ROOMS.map(id => { const r = (cfg.rooms || []).find(x => x.id === id); return r ? `<span><i style="background:var(--rc-${id})"></i>${esc(Office.label(r.name))}</span>` : ""; }).join("") +
    `<span><i class="pmk"></i>${t("내가 말함")}</span><span><i style="outline:2px solid #ef4444;outline-offset:-1px;background:transparent"></i>${t("실패")}</span>`;
  setHTML($("tlLegend"), leg);
}
$("feedView").addEventListener("click", e => { const b = e.target.closest("[data-v]"); if (b) setFeedView(b.dataset.v); });
$("tlScope").addEventListener("click", e => {
  const b = e.target.closest("[data-s]"); if (!b) return;
  tlScope = b.dataset.s;
  $("tlScope").querySelectorAll("[data-s]").forEach(x => x.classList.toggle("on", x === b));
  try { localStorage.setItem("office.tlScope", tlScope); } catch (_) {}
  renderFeed();
});
$("tlScope").querySelectorAll("[data-s]").forEach(x => x.classList.toggle("on", x.dataset.s === tlScope));
$("tlWin").value = String(tlWin);
$("tlWin").onchange = e => { tlWin = +e.target.value; try { localStorage.setItem("office.tlWin", String(tlWin)); } catch (_) {} renderFeed(); };
$("timeline").addEventListener("click", e => { const l = e.target.closest(".lane"); if (l) jumpTo(l.dataset.id, l.dataset.p); });
$("feedList").addEventListener("click", e => {
  const li = e.target.closest("li[data-id]"); if (!li) return;
  if (!state.agents.some(a => a.id === li.dataset.id)) return;   // 끝난 세션은 갈 곳이 없다
  if (li.dataset.p !== floorKey) gotoFloor(li.dataset.p);
  if (selected !== li.dataset.id) select(li.dataset.id);
});
setFeedOpen(feedOpen);
setFeedView(feedView);

// ---------- 나를 기다리는 세션(모든 층) ----------
// 층을 돌아다니는 동안 다른 층에서 승인을 기다리거나 일을 끝낸 세션을 놓치지 않게, 화면 위 가운데에 칩으로 모은다.
// 승인 대기·막힘은 지금 상태 그대로, '완료'는 이 화면이 지켜보는 동안 일을 마쳤고 아직 열어 보지 않은 세션.
const doneAt = new Map();   // 세션 id -> 일을 마친 시각(열어 보거나 다시 일을 시작하면 지운다)
const ATTN = {
  approval: { icon: "hand", word: t("승인 대기"), short: t("승인") },
  clash: { icon: "code-merge", word: t("같은 파일을 여러 세션이 고치는 중"), short: t("동시 편집") },
  ask: { icon: "circle-question", word: t("물어보고 멈춘 세션 — 내 답을 기다림"), short: t("질문") },
  stalled: { icon: "hourglass-end", word: t("막힘"), short: t("막힘") },
  done: { icon: "circle-check", word: t("작업 완료"), short: t("완료") },
};
const ATTN_ORDER = ["approval", "ask", "clash", "stalled", "done"];
// ---------- 같은 파일 동시 편집 ----------
// 수집기가 세션마다 최근 15분 안에 고친 파일을 경로 해시(k)로 보낸다. 같은 컴퓨터에서 두 세션 이상이 CLASH_SEC 안에 같은 파일을
// 고쳤으면 경고한다(서로 덮어쓰거나 충돌하기 쉽다). 다른 worktree 는 경로가 달라 겹치지 않는다
const CLASH_SEC = 600;
function clashes() {
  const now = Date.now() / 1000 - skew, by = new Map(), out = new Map();
  for (const a of (state ? state.agents : [])) {
    for (const e of a.edits || []) {
      if (now - e.ts > CLASH_SEC) continue;
      const key = a.host + "|" + e.k;
      if (!by.has(key)) by.set(key, []);
      by.get(key).push({ a, f: e.f, ts: e.ts });
    }
  }
  for (const list of by.values()) {
    if (new Set(list.map(x => x.a.id)).size < 2) continue;
    for (const x of list) {
      if (!out.has(x.a.id)) out.set(x.a.id, []);
      out.get(x.a.id).push({ f: x.f || list.find(y => y.f)?.f || "", ts: x.ts, others: list.filter(y => y.a.id !== x.a.id).map(y => y.a) });
    }
  }
  return out;
}
const clashText = cs => cs.map(c => `${c.f ? `<code>${esc(c.f)}</code>` : t("같은 파일")} ↔ ${c.others.map(o => esc(o.title || o.name)).join(", ")}`).join(" · ");
let attnOpen = "";
function attention() {
  if (!state) return [];
  const out = [], cl = clashes();
  for (const a of state.agents) if (cl.has(a.id)) out.push({ a, type: "clash", ts: Math.max(...cl.get(a.id).map(c => c.ts)), cs: cl.get(a.id) });
  for (const a of state.agents) {
    if (a.kind === "approval") out.push({ a, type: "approval", ts: a.since });
    else if (a.stalled) out.push({ a, type: "stalled", ts: a.lastActivity });
    else if (a.asks && a.kind === "idle") out.push({ a, type: "ask", ts: a.since || a.lastActivity });
    else if (a.kind === "idle" && doneAt.has(a.id)) out.push({ a, type: "done", ts: doneAt.get(a.id) });
  }
  return out.sort((x, y) => ATTN_ORDER.indexOf(x.type) - ATTN_ORDER.indexOf(y.type) || (y.ts || 0) - (x.ts || 0));
}
function renderAttention() {
  if (!state) return;
  if (replay) { updateNavigation($("attn"), ""); $("attnList").hidden = true; return; }   // 다시보기 중에는 지난 일이라 모으지 않는다
  const now = Date.now() / 1000 - skew, list = attention();
  const by = k => list.filter(x => x.type === k);
  updateNavigation($("attn"), ATTN_ORDER.filter(k => by(k).length || k === "approval" || k === "stalled").map(k =>
    `<button ${by(k).length ? "" : "disabled"} aria-expanded="${attnOpen === k}" class="ac ac-${k}${attnOpen === k ? " on" : ""}" data-t="${k}" title="${ATTN[k].word} — ${t("눌러서 목록")}"><i class="fa-solid fa-${ATTN[k].icon}"></i>${k === "approval" ? ATTN[k].word : ATTN[k].short} <b>${by(k).length}</b></button>`).join(""));
  if (attnOpen && !by(attnOpen).length) attnOpen = "";
  const floorN = new Map(floors().map(f => [f.project, f.n]));
  const items = attnOpen ? by(attnOpen) : [];
  updateNavigation($("attnList"), items.length ? items.map(x => {
    const n = floorN.get(x.a.project);
    const what = x.type === "approval" ? `${x.a.tool ? esc(x.a.tool) + " · " : ""}${agoSpan(x.ts || null, t("째"))}`
      : x.type === "clash" ? clashText(x.cs)
      : x.type === "ask" ? `${agoSpan(x.ts, t(" 전"))}${x.a.say ? ` · ${esc(x.a.say)}` : ""}`
      : x.type === "stalled" ? `${t("조용한 지")} ${agoSpan(x.a.lastActivity)}` : `${agoSpan(x.ts, t(" 전"))}${x.a.say ? ` · ${esc(x.a.say)}` : ""}`;
    return `<li role="button" tabindex="0" data-id="${esc(x.a.id)}" data-p="${esc(x.a.project)}">${n ? `<span class="badge" style="--h:${floorHue(n)}">${floorLabel(n)}</span>` : ""}
      <span class="w"><b>${esc(x.a.title || x.a.name)}</b><small>${what}</small></span></li>`;
  }).join("") + (attnOpen === "done" ? `<li role="button" tabindex="0" class="all" data-all="1"><i class="fa-solid fa-check-double"></i> ${t("모두 확인")}</li>` : "") : "");
  $("attnList").hidden = !items.length;
  tickTimes($("attn"), now); tickTimes($("attnList"), now);
  renderLeft();
  renderPlan();
  // 브라우저 탭 제목에도 '나를 기다리는 수'(승인 + 확인 안 한 완료)
  const n = by("approval").length + by("done").length;
  const ttl = (n ? `(${n}) ` : "") + t("Claude 사무실");
  if (document.title !== ttl) document.title = ttl;
}
function jumpTo(id, project) {
  if (!state.agents.some(a => a.id === id)) return;
  if (transit) { endRide(); transit = null; me.actor.path = []; me.actor.pos = me.pos.slice(); mePill(""); $("ride").classList.remove("on"); }
  if (playing) rotateAt = Date.now();
  if (project !== floorKey) gotoFloor(project);
  if (selected !== id) select(id); else if (doneAt.delete(id)) renderAttention();
}
$("attn").addEventListener("click", e => {
  const b = e.target.closest("[data-t]"); if (!b) return;
  attnOpen = attnOpen === b.dataset.t ? "" : b.dataset.t;
  renderAttention();
});
$("attnList").addEventListener("click", e => {
  const li = e.target.closest("li"); if (!li) return;
  if (li.dataset.all) { doneAt.clear(); attnOpen = ""; renderAttention(); return; }
  attnOpen = ""; jumpTo(li.dataset.id, li.dataset.p); renderAttention();
});
document.addEventListener("pointerdown", e => {
  if (attnOpen && !e.target.closest("#attn, #attnList")) { attnOpen = ""; renderAttention(); }
});

// ---------- 소리·데스크톱 알림 ----------
// 끔 → 승인만 → 승인·완료 순서로 바꾼다. 소리는 이 브라우저에서 한 번이라도 누른 뒤에야 난다(자동 재생 규칙).
// 데스크톱 알림 창은 https 나 localhost 로 열었을 때만 쓸 수 있다(그 밖에는 소리와 탭 제목만).
const ALERT_MODES = ["off", "approval", "all"];
const ALERT_LABEL = { off: t("알림 끔"), approval: t("승인만"), all: t("승인·완료") };
const ALERT_ICON = { off: "bell-slash", approval: "bell", all: "bell" };
let alertMode = "off", audio = null, lastBeep = 0;
try { alertMode = ALERT_MODES.includes(localStorage.getItem("office.alert")) ? localStorage.getItem("office.alert") : "off"; } catch (_) {}
const canNotify = () => "Notification" in window && window.isSecureContext;
function renderAlertBtn() {
  const b = $("alertBtn");
  b.innerHTML = `<i class="fa-solid fa-${ALERT_ICON[alertMode]}"></i><span class="lbl"> ${ALERT_LABEL[alertMode]}</span>`;
  b.classList.toggle("on", alertMode !== "off");
  b.title = t("소리·알림: {m} (누르면 바뀜, 단축키 M)", { m: ALERT_LABEL[alertMode] }) +
    (canNotify() ? (Notification.permission === "denied" ? "\n" + t("데스크톱 알림이 브라우저에서 막혀 있어 소리만 냅니다.") : "")
      : "\n" + t("데스크톱 알림 창은 https·localhost 에서만 됩니다. 여기서는 소리와 탭 제목 숫자로 알립니다."));
}
function unlockAudio() {
  try {
    audio = audio || new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === "suspended") audio.resume();
  } catch (_) {}
}
function beep(kind) {
  if (!audio || audio.state !== "running" || performance.now() - lastBeep < 1500) return;
  lastBeep = performance.now();
  const notes = kind === "approval" ? [880, 660, 880] : [523, 784];   // 승인 = 세 번 두드림, 완료 = 올라가는 두 음
  let t = audio.currentTime;
  for (const f of notes) {
    const o = audio.createOscillator(), g = audio.createGain();
    o.type = "sine"; o.frequency.value = f;
    g.gain.setValueAtTime(0.0001, t);
    g.gain.exponentialRampToValueAtTime(0.16, t + 0.02);
    g.gain.exponentialRampToValueAtTime(0.0001, t + 0.2);
    o.connect(g); g.connect(audio.destination);
    o.start(t); o.stop(t + 0.22); t += 0.17;
  }
}
function notify(ev) {
  if (!canNotify() || Notification.permission !== "granted" || (!document.hidden && document.hasFocus())) return;
  const a = ev.a, n = (floors().find(f => f.project === a.project) || {}).n;
  try {
    const note = new Notification(ev.type === "approval" ? `${t("승인 대기")} · ${a.title || a.name}` : `${t("작업 완료")} · ${a.title || a.name}`, {
      body: `${n ? floorLabel(n) + " " : ""}${a.project}${ev.type === "approval" && a.tool ? " · " + a.tool : a.say ? " · " + a.say : ""}`,
      tag: "office-" + a.id, silent: true,
    });
    note.onclick = () => { window.focus(); jumpTo(a.id, a.project); note.close(); };
  } catch (_) {}
}
function alertFor(events) {
  if (alertMode === "off" || !events.length) return;
  const mine = events.filter(e => e.type === "approval" || alertMode === "all");
  if (!mine.length) return;
  beep(mine.some(e => e.type === "approval") ? "approval" : "done");
  mine.slice(0, 3).forEach(notify);
}
function setAlertMode(m) {
  alertMode = m;
  try { localStorage.setItem("office.alert", m); } catch (_) {}
  renderAlertBtn();
  if (m !== "off") {
    unlockAudio(); beep(m === "approval" ? "approval" : "done");   // 고른 소리를 한 번 들려준다
    if (canNotify() && Notification.permission === "default") Notification.requestPermission().then(renderAlertBtn).catch(() => {});
  }
}
$("alertBtn").onclick = () => setAlertMode(ALERT_MODES[(ALERT_MODES.indexOf(alertMode) + 1) % ALERT_MODES.length]);
document.addEventListener("pointerdown", () => { if (alertMode !== "off") unlockAudio(); }, { capture: true, passive: true });
renderAlertBtn();

// ---------- 단축키 ----------
// 글을 쓰는 칸에서는 동작하지 않는다. ? 로 목록
const KEYS = [
  ["↑ ↓", t("위층·아래층")], ["1 – 9", t("그 층으로")], ["Space", t("층 순회 재생·정지")], ["A", t("나를 기다리는 다음 세션으로")],
  ["F", t("소식 탭 보기")], ["T", t("타임라인 띄우기·닫기")], ["/", t("소식 검색")], ["[  ]", t("왼쪽·오른쪽 패널 접기")], ["M", t("소리·알림 바꾸기")], ["L", t("남은 일 한눈에")], ["Esc", t("선택 풀기·창 닫기")], ["?", t("이 목록")],
];
function renderKeys() {
  setHTML($("keysList"), KEYS.map(([k, d]) => `<li><kbd>${k}</kbd><span>${d}</span></li>`).join(""));
}
function toggleKeys(on) { $("keys").hidden = !(on ?? $("keys").hidden); }
function stepFloor(d) {
  const fl = floors(), cur = (fl.find(f => f.project === floorKey) || {}).n;
  if (cur == null) return;
  const next = fl.find(f => f.n === nOfLevel(levelOf(cur) + d));   // 1F 아래는 B1
  if (next) jumpFloor(next.project);
}
function jumpFloor(project) {
  if (transit) { endRide(); transit = null; me.actor.path = []; me.actor.pos = me.pos.slice(); mePill(""); $("ride").classList.remove("on"); }
  if (playing) rotateAt = Date.now();
  gotoFloor(project);
}
document.addEventListener("keydown", e => {
  if (e.metaKey || e.ctrlKey || e.altKey || e.isComposing) return;
  const t = e.target;
  if (t instanceof Element && t.closest("input, textarea, select, [contenteditable]")) return;
  if (!state) return;
  const k = e.key;
  if ((k === "Enter" || k === " ") && t.matches(".bldg [role=button], #attnList li")) {
    e.preventDefault();
    t.click();
    return;
  }
  if (k === "?") { toggleKeys(); }
  else if (k === "Escape") { if (!$("memModal").hidden) setMemModal(false); else if (!$("limModal").hidden) setLimitModal(false); else if (!$("keys").hidden) toggleKeys(false); else if (attnOpen) { attnOpen = ""; renderAttention(); } else if (selected) select(selected); }
  else if (k === "ArrowUp") stepFloor(1);
  else if (k === "ArrowDown") stepFloor(-1);
  else if (/^[1-9]$/.test(k)) { const f = floors().find(x => x.n === +k); if (f) jumpFloor(f.project); }
  else if (k === " ") { if (t instanceof Element && t.closest("button")) return; setPlaying(!playing); }
  else if (k === "a" || k === "A") {
    const list = attention(); if (!list.length) return;
    const i = list.findIndex(x => x.a.id === selected);
    const x = list[(i + 1) % list.length]; jumpTo(x.a.id, x.a.project);
  }
  else if (k === "f" || k === "F") showTab("news");
  else if (k === "t" || k === "T") { if (feedOpen && feedView === "tl") setFeedOpen(false); else { setFeedView("tl"); setFeedOpen(true); } }
  else if (k === "/") { showTab("news"); $("feedSearch").focus(); }
  else if (k === "[") setPanel("left", !document.querySelector(".app").classList.contains("left-closed"));
  else if (k === "]") setPanel("right", !document.querySelector(".app").classList.contains("right-closed"));
  else if (k === "m" || k === "M") $("alertBtn").click();
  else if (k === "l" || k === "L") showTab("left");
  else return;
  e.preventDefault();
});
$("keys").addEventListener("click", e => { if (e.target === $("keys") || e.target.closest(".x")) toggleKeys(false); });
$("keysBtn").onclick = () => toggleKeys();
renderKeys();

// ---------- 매 프레임 ----------
// 움직이는 것(걷는 사람, 엘리베이터 연출·문, 카메라 이동·확대, 서랍 끌기, 화면 내용 변경)이 있으면 매 프레임,
// 없으면 초당 8번만 그린다(LED 깜빡임·지구본·고민 중 고개 정도). 탭이 숨겨지면 브라우저가 프레임을 멈춘다
const tmp = new THREE.Vector3();
const IDLE_FRAME_MS = 125;
let lastT = performance.now();
function busyScene(t) {
  if (transit || t < wakeUntil) return true;
  for (const ac of actors.values()) if (ac.path.length || ac.fade !== undefined) return true;
  if (me.actor && me.actor.path.length) return true;
  const open = t < doorOpenUntil;
  return doors.some(d => Math.abs(d.base + (open ? d.dir * d.travel : 0) - d.m.position[d.axis]) > 0.003);
}
document.addEventListener("visibilitychange", () => { if (!document.hidden) { lastT = performance.now(); kick(); } });
function frame(t) {
  if (!busyScene(t) && t - lastT < IDLE_FRAME_MS) { requestAnimationFrame(frame); return; }
  const dt = Math.min(0.12, (t - lastT) / 1000); lastT = t;  // 느린 기기에서도 걸음이 늦어지지 않게
  const w = stage.clientWidth, h = canvas.clientHeight;
  const all = me.actor ? [...actors.values(), me.actor] : [...actors.values()];
  const placed = [];
  for (const ac of all) {
    let moving = false, dir = null;
    if (ac.path.length) {
      const [tx, tz] = ac.path[0];
      const dx = tx - ac.pos[0], dz = tz - ac.pos[1], d = Math.hypot(dx, dz), step = (ac === me.actor && transit ? 9 : 5.5) * dt;
      if (d <= step) { ac.pos = [tx, tz]; ac.path.shift(); } else { ac.pos[0] += dx / d * step; ac.pos[1] += dz / d * step; moving = true; dir = [dx, dz]; }
      if (ac.leaving && Math.hypot(ac.pos[0] - ELEV.door[0], ac.pos[1] - ELEV.door[1]) < 3) doorOpenUntil = Math.max(doorOpenUntil, t + 800);
      if (ac.leaving && !ac.path.length) { ac.fade = 1; doorOpenUntil = t + 1500; }
    }
    if (ac.fade !== undefined) {
      ac.fade -= dt * 1.6; setOpacity(ac, Math.max(0, ac.fade));
      if (ac.fade <= 0) { disposeActor(ac); actors.delete(ac.key); continue; }
    }
    ac.group.position.set(ac.pos[0], (moving ? Math.abs(Math.sin(t / 90)) * 0.14 : 0) + (ac.rideY || 0), ac.pos[1]);
    applyWalk(ac, dir, t);
    if (ac.head) ac.head.material.rotation = ac.item && ac.item.st === "stalled" ? Math.sin(t / 500) * 0.28 : 0;
    const lift = (ac.group.parent === officeRoot ? officeRoot.position.y : 0) + (ac.rideY || 0);
    tmp.set(ac.pos[0], (ac.head && ac.head.center.y === 0 ? 2.2 : 2.05) * ac.scale + lift, ac.pos[1]).project(camera);
    placed.push({ ac, x: (tmp.x + 1) / 2 * w, y: (1 - tmp.y) / 2 * h });
  }
  layoutLabels(placed);
  placed.length = 0;
  const open = t < doorOpenUntil;
  for (const d of doors) {
    const goal = d.base + (open ? d.dir * d.travel : 0);
    d.m.position[d.axis] += (goal - d.m.position[d.axis]) * Math.min(1, dt * 5);
  }
  leds.forEach((l, i) => { l.material.emissiveIntensity = 0.4 + 0.6 * (Math.sin(t / 180 + i * 1.7) > 0.2 ? 1 : 0); });
  if (globe) globe.rotation.y += dt * 0.6;
  if (transit && me.actor) stepTransit(t);

  if (dirtyLooks && state) { dirtyLooks = false; for (const ac of actors.values()) ac.lookKey = ""; apply(false); }
  renderer.render(scene, camera);
  requestAnimationFrame(frame);
}

// ---------- 시작 ----------
// 웹폰트가 늦게 오면 간판을 다시 그린다(캔버스는 폰트가 준비된 뒤에만 아이콘 글리프를 그린다)
document.fonts.load(`900 50px ${FA_FONT}`).then(() => { updateSigns.sig = null; if (cfg) updateSigns(); }).catch(() => {});
buildOffice();
new ResizeObserver(resize).observe(canvas);
resize();
requestAnimationFrame(frame);
// ---------- 오래 띄워 둔 화면의 메모리 정리 ----------
// 화면을 며칠씩 켜 두면 층을 돌 때마다 캐릭터 그림(장당 GPU 약 0.5MB, 좌우 반전 포함 수백 장)이 쌓이고, 끝난 서브에이전트의
// 자리 기록·지나간 승인 미리보기가 남는다. 5분마다 지금 아무도 안 쓰고 10분 넘게 안 본 그림은 GPU 에서 내리고, 없어진 세션의 기록은 지운다
const TEX_IDLE_MS = 10 * 60 * 1000;
function sweepMemory() {
  const now = performance.now(), live = new Set();
  const keep = a => {
    if (!a || !a.group) return;
    if (a.baseTex) live.add(a.baseTex);   // 걷는 동안 머리에는 걷기 그림이 걸려 있어도 서 있는 모습은 곧 다시 쓴다
    a.group.traverse(m => { if (m.material && m.material.map) live.add(m.material.map); });
  };
  for (const a of actors.values()) keep(a);
  keep(me.actor);
  let freed = 0;
  for (const [k, tex] of imgTex) {
    if (live.has(tex) || now - (tex.userData.used || 0) < TEX_IDLE_MS) continue;
    tex.dispose(); imgTex.delete(k); freed++;
  }
  if (state) {
    const ids = new Set(state.agents.map(a => a.id));
    for (const k of lastRoom.keys()) if (!ids.has(k.split("/")[0])) lastRoom.delete(k);
    const pend = new Set((state.approvals || []).map(x => x.id));
    for (const k of apprPreview.keys()) if (!pend.has(k)) apprPreview.delete(k);
  }
  return freed;
}
setInterval(sweepMemory, 5 * 60 * 1000);
// 하루 넘게 열려 있던 탭은 아무도 안 볼 때(숨겨졌거나 10분 넘게 입력이 없고 쓰던 메시지가 없을 때) 조용히 새로 연다.
// 브라우저 쪽 조각난 메모리를 돌려받고, 허브를 업데이트한 뒤에도 옛 화면 코드로 계속 도는 일을 막는다. 보던 층은 주소(#)에 남는다
const OPENED_AT = Date.now(), REFRESH_AFTER_MS = 24 * 3600 * 1000;
setInterval(() => {
  if (Date.now() - OPENED_AT < REFRESH_AFTER_MS || lostAt) return;   // 허브가 끊겨 있으면 새로 열어도 빈 화면이라 기다린다
  const ta = $("composeText");
  const quiet = document.hidden || (Date.now() - lastInput > 10 * 60 * 1000 && document.activeElement !== ta && !(ta && ta.value.trim()));
  if (quiet) location.reload();
}, 60 * 1000);
// 5초마다 시간에 따라 바뀌는 글자('n초 전', 오래 걸림 표시, 최근 1시간 수)를 맞춘다. 내용이 같으면 DOM 은 그대로
setInterval(() => {
  if (!state || document.hidden) return;
  renderLabels(); const fl = floors(); renderFloors(fl); const f = fl.find(x => x.project === floorKey);
  renderPeople(f, assignCharacters(cfg, state.agents)); renderLog(f); renderFeed(); renderAttention();
}, 5000);

// ---------- 허브 연결 ----------
// 짧은 끊김은 EventSource 의 기본 재연결에 맡긴다. 그동안 화면 위에 '연결 끊김 · n초 전 데이터'를 띄우고,
// 다시 받은 상태를 반영하면 지운다. 오래 못 붙거나(브라우저가 포기했거나 계속 실패) 허브가 오래 조용한데
// /health 도 답이 없으면 EventSource 를 닫고 지수 백오프(1→2→4…30초)로 직접 다시 연다.
// 활동 로그·최근 소식은 처음 한 번만 채우고(seeded), 다시 붙은 뒤에는 바뀐 것만 더한다. 허브가 막 다시 떠서
// 수집기 보고가 아직 없는 빈 상태는 잠깐 미뤄, 세션이 다 끝났다가 다시 생긴 것처럼 소식이 쌓이지 않게 한다.
const PROBE_AFTER_MS = 25000, GIVEUP_MS = 12000, RESYNC_MS = 8000, BACKOFF_MAX = 30000;
let seeded = false, es = null, aliveAt = Date.now(), lostAt = 0, retryMs = 1000, retryTimer = 0;
let connectingSince = 0, resyncUntil = 0, knownHosts = [], held = null, probing = false, hiddenDirty = false;
function setLive(on) {
  const el = $("live"), cls = on ? "live on" : "live off";
  if (el.className !== cls) el.className = cls;
  setText($("liveText"), on ? "LIVE" : t("다시 연결 중"));
}
function showStale() {
  const el = $("stale");
  if (!lostAt) { el.classList.remove("on"); return; }
  setText($("staleText"), t("연결 끊김 · {x} 전 데이터", { x: ago(Math.max(0, (Date.now() - aliveAt) / 1000)) }));
  el.classList.add("on");
}
function markLost() {
  if (!lostAt) lostAt = Date.now();
  setLive(false); showStale();
}
function scheduleReconnect() {
  if (es) { es.close(); es = null; }
  // 허브가 보기를 잠갔거나 토큰을 바꿨으면(401) 다시 붙어도 소용없다 — 새로 열어 로그인 화면으로
  fetch("/api/state", { cache: "no-store" }).then(r => { if (r.status === 401) location.reload(); }).catch(() => {});
  clearTimeout(retryTimer);
  const wait = retryMs * (0.8 + Math.random() * 0.4);
  retryMs = Math.min(BACKOFF_MAX, retryMs * 2);
  markLost();
  retryTimer = setTimeout(connect, wait);
}
const agentKey = a => a.host + "/" + a.id;
function applyPatch(base, p) {
  const s = { ...base, version: p.version, now: p.now, hosts: p.hosts };
  for (const k of ["config", "messaging", "messages", "progress", "atlas"]) if (k in p) s[k] = p[k];
  const by = new Map(base.agents.map(a => [agentKey(a), a]));
  for (const k of p.del || []) by.delete(k);
  const fresh = [];
  for (const a of p.set || []) { const k = agentKey(a); if (!by.has(k)) fresh.push(k); by.set(k, a); }
  const order = p.order || base.agents.map(agentKey).filter(k => by.has(k)).concat(fresh);
  s.agents = order.map(k => by.get(k)).filter(Boolean);
  return s;
}
function connect() {
  clearTimeout(retryTimer);
  if (es) es.close();
  const src = es = new EventSource("/api/stream");
  let first = true;   // 이 연결의 첫 상태: 새로 보이는 사람은 걸어 들어오지 않고 제자리에 둔다
  connectingSince = Date.now();
  src.onopen = () => {
    if (es !== src) return;
    connectingSince = 0; retryMs = 1000; setLive(true);
    if (seeded && lostAt) resyncUntil = Date.now() + RESYNC_MS;
  };
  src.onmessage = e => {
    if (es !== src) return;
    if (onState(JSON.parse(e.data), first)) first = false;
  };
  // 첫 소식 뒤로는 바뀐 것만 온다(event: patch). 지금 상태(붙잡아 둔 상태가 있으면 그것)에 덧대어 같은 길로 넘긴다
  src.addEventListener("patch", e => {
    if (es !== src) return;
    const base = held ? held.s : replay ? liveState : state;
    if (!base) { scheduleReconnect(); return; }   // 덧댈 상태가 없으면 새로 붙어 전체를 받는다
    if (onState(applyPatch(base, JSON.parse(e.data)), first)) first = false;
  });
  src.onerror = () => {
    if (es !== src) return;
    if (!lostAt && !connectingSince) aliveAt = Date.now();   // 열려 있다 방금 끊김: 그때까지 받은 상태는 최신이었다
    markLost();
    if (!connectingSince) connectingSince = Date.now();
    // 브라우저가 포기했거나(허브가 오류 응답) 한동안 계속 실패하면 직접 백오프로
    if (src.readyState === EventSource.CLOSED || Date.now() - lostAt > GIVEUP_MS) scheduleReconnect();
  };
}
function onState(s, first, force) {
  // 다시 붙은 직후, 전에 보던 컴퓨터가 아직 다 보고하지 않았으면(허브 재시작 직후) 잠깐 기다린다
  if (!force && seeded && Date.now() < resyncUntil &&
      !knownHosts.every(h => s.hosts.some(x => x.host === h && x.online))) { held = { s, first }; return false; }
  held = null; resyncUntil = 0;
  if (replay) {   // 다시보기 중: 실시간 상태는 받아 두기만 하고 화면은 그대로(실시간으로 돌아오면 이어 붙인다)
    liveState = s; aliveAt = Date.now(); lostAt = 0; retryMs = 1000; showStale();
    return true;
  }
  state = s;
  skew = Date.now() / 1000 - state.now;
  cfg = state.config;
  knownHosts = state.hosts.filter(h => h.online).map(h => h.host);
  trackLogs(!seeded); trackFeed(!seeded); seeded = true;
  if (document.hidden) hiddenDirty = true;   // 숨겨진 동안은 상태만 받아 두고, 다시 보일 때 한 번에 그린다
  else apply(first);
  aliveAt = Date.now(); lostAt = 0; retryMs = 1000; setLive(true); showStale();
  return true;
}
// 1초마다: 끊김 표시의 초를 올리고, 막힌 연결을 정리하고, 오래 조용하면 허브가 살아 있는지 묻는다
setInterval(() => {
  const now = Date.now();
  if (held && now >= resyncUntil) onState(held.s, held.first, true);
  if (lostAt && !document.hidden) showStale();
  if (es && connectingSince && lostAt && now - connectingSince > GIVEUP_MS) { scheduleReconnect(); return; }
  if (es && es.readyState === EventSource.OPEN && !lostAt && now - aliveAt > PROBE_AFTER_MS && !probing && !document.hidden) {
    probing = true;
    const ac = new AbortController(), to = setTimeout(() => ac.abort(), 5000);
    fetch("/health", { cache: "no-store", signal: ac.signal })
      .then(r => { if (!r.ok) throw new Error(r.status); aliveAt = Date.now(); })
      .catch(() => scheduleReconnect())
      .finally(() => { clearTimeout(to); probing = false; });
  }
}, 1000);
document.addEventListener("visibilitychange", () => {
  if (document.hidden || !state) return;
  if (hiddenDirty) { hiddenDirty = false; apply(true); }
  renderFeed();
});
addEventListener("online", () => { if (lostAt) { retryMs = 1000; connect(); } });
connect();
// ---------- 남은 일: 모든 세션을 한 화면에 ----------
// 세션마다 나를 기다리는 것(승인·질문·막힘)과 남은 할 일(Claude 체크리스트), 층마다 커밋·푸시 안 한 변경을 모은다.
// 나를 기다리는 세션이 있는 프로젝트부터, 그다음 남은 할 일이 많은 순. 줄을 누르면 그 세션으로 간다
function leftItems() {
  if (!state) return { groups: [], wait: 0, todo: 0 };
  const fl = floors(), floorOf = new Map(fl.map(f => [f.project, f]));
  const rows = new Map();
  let wait = 0, todo = 0;
  for (const a of state.agents) {
    if (a.virtual) continue;
    const left = (a.todos || []).filter(x => x.st !== "completed");
    const tags = [];
    if (a.kind === "approval") tags.push(["approval", t("승인 대기") + (a.tool ? " · " + a.tool : "")]);
    if (a.asks && a.kind === "idle") tags.push(["ask", t("물어보고 멈춤")]);
    if (a.stalled) tags.push(["stalled", t("막힘")]);
    const needs = tags.length > 0;
    if (!needs && !left.length) continue;
    if (needs) wait++;
    if (left.length) todo++;
    if (a.kind !== "idle" && a.kind !== "approval") tags.push(["work", STATE_WORD[stateOf(a)] || ""]);
    else if (!needs) tags.push(["idle", t("쉬는 중") + " · " + shortDur(Date.now() / 1000 - skew - (a.since || a.lastActivity || 0))]);
    if (left.length) tags.push(["todo", t("할 일 {d}/{n}", { d: (a.todos || []).length - left.length, n: (a.todos || []).length })]);
    const wk = workOf(a);
    if (wk && wk !== "other") tags.push(["wk", WORK[wk][0], WORK[wk][1]]);
    const g = rows.get(a.project) || { project: a.project, f: floorOf.get(a.project), list: [], score: 0 };
    g.list.push({ a, tags, left, needs });
    g.score += (needs ? 100 : 0) + left.length;
    rows.set(a.project, g);
  }
  for (const f of fl) if (!f.tg && f.git && (f.git.dirty || f.git.ahead) && !rows.has(f.project)) rows.set(f.project, { project: f.project, f, list: [], score: 0 });
  const groups = [...rows.values()].sort((x, y) => y.score - x.score || (y.f && y.f.git ? (y.f.git.dirty || 0) : 0) - (x.f && x.f.git ? (x.f.git.dirty || 0) : 0));
  for (const g of groups) g.list.sort((x, y) => y.needs - x.needs || y.left.length - x.left.length);
  return { groups, wait, todo };
}
// 아래 칸이 좁아 다 펼치면 넘치면 '약식'(세션마다 한 줄, 누르면 그 줄만 펼침). 넉넉하면 다 펼친다(층 목록의 밀도와 같은 생각)
const leftOpen = new Set();   // 약식일 때 사람이 펼친 세션
function fitLeft() {
  const pane = document.querySelector('.pane[data-pane="left"]'), list = $("leftList");
  if (!pane || !pane.classList.contains("on")) return;
  list.classList.remove("compact");
  const over = pane.scrollHeight > pane.clientHeight + 2;
  list.classList.toggle("compact", over);
}
function renderLeft() {
  const { groups, wait, todo } = leftItems();
  const n = groups.reduce((k, g) => k + g.list.length, 0), badge = $("leftN");   // 목록의 세션 수(나를 기다림 + 할 일 남음)
  setText(badge, n ? (n > 9 ? "9+" : String(n)) : "");
  badge.classList.toggle("wait", wait > 0);
  const tip = t("남은 일 {n}건 · 나를 기다림 {w}", { n, w: wait });
  if (badge.title !== tip) badge.title = tip;
  setHTML($("leftSum"), groups.length ? `${t("나를 기다림")} <b>${wait}</b> · ${t("할 일이 남은 세션")} <b>${todo}</b> · ${t("커밋 안 한 변경이 있는 층")} <b>${groups.filter(g => g.f && g.f.git && (g.f.git.dirty || g.f.git.ahead)).length}</b>` : "");
  const icon = { in_progress: "circle-play", pending: "circle" };
  const projHead = g => `<div class="lf-proj">${g.f ? `<span class="badge" style="--h:${floorHue(g.f.n)}">${floorLabel(g.f.n)}</span>` : ""}<span class="nm">${esc(g.project)}</span>${g.f ? gitBadge(g.f.git) : ""}</div>`;
  const withS = groups.filter(g => g.list.length), gitOnly = groups.filter(g => !g.list.length);
  // 세션 없이 커밋·푸시 안 한 변경만 남은 층은 한 묶음으로(약식이면 접힌 채 한 줄)
  const gitBlock = gitOnly.length ? `<div class="lf-s lf-gitonly has${leftOpen.has("_git") ? " open" : ""}" data-id="_git">
      <div class="lf-h"><i class="fa-solid fa-chevron-right lf-chev"></i><span class="lf-tag idle">${esc(t("커밋 안 한 변경만 남은 층 {n}곳", { n: gitOnly.length }))}</span></div>
      <div class="lf-d">${gitOnly.map(projHead).join("")}</div></div>` : "";
  setHTML($("leftList"), withS.map(g => projHead(g) +
    g.list.map(x => {
      const detail = (x.a.asks && x.a.say ? `<div class="lf-q">“${esc(x.a.say)}”</div>` : "") +
        (x.left.length ? `<ul class="lf-t">${x.left.slice().sort((p, q) => (q.st === "in_progress") - (p.st === "in_progress")).slice(0, 5).map(it => `<li class="${it.st}"><i class="fa-solid fa-${icon[it.st] || "circle"}"></i>${esc(it.s)}</li>`).join("")}${x.left.length > 5 ? `<li>${t("외 {n}개", { n: x.left.length - 5 })}</li>` : ""}</ul>` : "");
      return `<div class="lf-s${detail ? " has" : ""}${leftOpen.has(x.a.id) ? " open" : ""}" data-id="${esc(x.a.id)}" data-p="${esc(x.a.project)}">
      <div class="lf-h">${detail ? `<i class="fa-solid fa-chevron-right lf-chev"></i>` : ""}${x.tags.map(([k, w, c]) => `<span class="lf-tag ${k}"${c ? ` style="--c:${c}"` : ""}>${esc(w)}</span>`).join("")}<b>${esc(x.a.title || x.a.name)}</b>
        <button class="lf-go" title="${esc(t("이 세션으로"))}"><i class="fa-solid fa-arrow-right"></i></button></div>
      ${detail ? `<div class="lf-d">${detail}</div>` : ""}
    </div>`;
    }).join("")).join("") + gitBlock || `<p class="muted">${t("남은 일이 없습니다. 모든 세션이 할 일을 마쳤고 나를 기다리는 세션도 없어요.")}</p>`);
  fitLeft();
}
document.addEventListener("click", e => {
  const row = e.target.closest("#leftList .lf-s"); if (!row) return;
  // 화살표 단추나 세부 내용이 없는 줄은 그 세션으로, 약식에서 세부 내용이 있는 줄은 펼치기·접기
  if (row.dataset.id === "_git") { /* 층 묶음은 늘 펼치기·접기 */ }
  else if (e.target.closest(".lf-go") || !row.classList.contains("has") || !$("leftList").classList.contains("compact")) { jumpTo(row.dataset.id, row.dataset.p); return; }
  const id = row.dataset.id;
  if (leftOpen.has(id)) leftOpen.delete(id); else leftOpen.add(id);
  row.classList.toggle("open", leftOpen.has(id));
});
new ResizeObserver(() => fitLeft()).observe(document.querySelector('.pane[data-pane="left"]'));
// ---------- 일정: 프로젝트마다 진척률·다음 마일스톤·기한 ----------
// 프로젝트의 Claude 가 progress 스킬로 쓴 일정 파일을 수집기가 읽어 보낸다(state.progress). 진척률 = 완료한 마일스톤 / 전체.
// 기한이 지난 프로젝트부터, 그다음 기한이 가까운 순. 다 끝난 프로젝트는 맨 아래. 줄을 누르면 마일스톤이 펼쳐진다
const planOpen = new Set();
const PLAN_STALE_SEC = 7 * 86400;   // 이보다 오래 안 고친 일정은 '갱신 필요'
function daysLeft(due, now) {       // 오늘부터 그 날까지(음수 = 지남). 기한이 없으면 null
  if (!due) return null;
  const [y, m, d] = due.split("-").map(Number), n = new Date(now * 1000);
  return Math.round((new Date(y, m - 1, d) - new Date(n.getFullYear(), n.getMonth(), n.getDate())) / 86400000);
}
const ddayText = n => n < 0 ? `D+${-n}` : n === 0 ? "D-DAY" : `D-${n}`;
function planItems() {
  const now = Date.now() / 1000 - skew, floorOf = new Map((state ? floors() : []).map(f => [f.project, f]));
  return ((state && state.progress) || []).map(r => {
    const open = r.ms.filter(m => m.st !== "completed"), fin = !open.length;
    const cur = open.find(m => m.st === "in_progress") || open[0] || null;
    const left = fin ? null : daysLeft((cur && cur.due) || r.due, now);   // 다음 마일스톤의 기한, 없으면 전체 기한
    const late = !fin && (open.some(m => daysLeft(m.due, now) < 0 && m.due) || (r.due && daysLeft(r.due, now) < 0));
    return { r, f: floorOf.get(r.project), cur, left, fin, late: !!late, stale: !fin && now - r.ts > PLAN_STALE_SEC, now };
  }).sort((x, y) => y.late - x.late || x.fin - y.fin || (x.left ?? 99999) - (y.left ?? 99999) || x.r.project.localeCompare(y.r.project));
}
// 그 프로젝트의 일정을 고쳐 달라고 부탁할 세션: 메시지를 받을 수 있는 세션 가운데 쉬는 것부터
function planSession(project) {
  if (!state || !(state.messaging || {}).ready) return null;
  const xs = state.agents.filter(a => a.project === project && !a.virtual && !a.hostStale && a.canMessage);
  return xs.find(a => a.kind === "idle") || xs[0] || null;
}
function renderPlan() {
  const items = planItems(), late = items.filter(x => x.late).length, badge = $("planN");
  setText(badge, late ? (late > 9 ? "9+" : String(late)) : "");
  const tip = late ? t("기한이 지난 프로젝트 {n}개", { n: late }) : "";
  if (badge.title !== tip) badge.title = tip;
  setHTML($("planSum"), items.length ? `${t("프로젝트")} <b>${items.length}</b> · ${t("기한 지남")} <b>${late}</b> · ${t("평균 진척")} <b>${Math.round(items.reduce((k, x) => k + x.r.pct, 0) / items.length)}%</b>` : "");
  const icon = { completed: "circle-check", in_progress: "circle-play", pending: "circle" };
  const noSkill = state && state.hosts.some(h => h.online && h.setup && !(h.setup.progressSkill >= h.setup.roots));
  setHTML($("planList"), items.map(x => {
    const r = x.r, tag = x.fin ? `<span class="lf-tag fin">${t("완료")}</span>`
      : x.left == null ? "" : `<span class="lf-tag ${x.left < 0 ? "late" : x.left <= 7 ? "soon" : "idle"}" title="${esc((x.cur && x.cur.due) || r.due)}">${ddayText(x.left)}</span>`;
    const can = planSession(r.project);
    return `<div class="pl-s${planOpen.has(r.project) ? " open" : ""}${x.late ? " late" : ""}${x.fin ? " fin" : ""}" data-p="${esc(r.project)}">
      <div class="pl-h"><i class="fa-solid fa-chevron-right pl-chev"></i>${x.f ? `<span class="badge" style="--h:${floorHue(x.f.n)}">${floorLabel(x.f.n)}</span>` : ""}<b class="nm">${esc(r.project)}</b>${tag}<span class="pl-pct">${r.pct}%</span></div>
      <div class="pl-bar" title="${esc(t("마일스톤 {d}/{n}", { d: r.done, n: r.total }))}"><i style="width:${r.pct}%"></i></div>
      <div class="pl-n">${x.cur ? `${t("다음")} <b>${esc(x.cur.t)}</b> · ` : ""}${t("마일스톤 {d}/{n}", { d: r.done, n: r.total })}${x.stale ? ` · <span class="warn">${t("갱신 필요")}</span>` : ""}</div>
      <div class="pl-d">
        ${r.goal ? `<p><i class="fa-solid fa-flag"></i> ${esc(r.goal)}${r.due ? ` · ${esc(r.due)}` : ""}</p>` : ""}
        <ul class="pl-ms">${r.ms.map(m => `<li class="${m.st}${m.st !== "completed" && m.due && daysLeft(m.due, x.now) < 0 ? " late" : ""}"><i class="fa-solid fa-${icon[m.st]}"></i><span>${esc(m.t)}</span>${m.due ? `<small>${esc(m.due.slice(5))}</small>` : ""}</li>`).join("")}</ul>
        ${r.next ? `<p><i class="fa-solid fa-arrow-right"></i> ${esc(r.next)}</p>` : ""}
        ${r.risk ? `<p class="risk"><i class="fa-solid fa-triangle-exclamation"></i> ${esc(r.risk)}</p>` : ""}
        <div class="pl-f"><span>${t("{x} 전 갱신", { x: shortDur(Math.max(0, x.now - r.ts)) })} · ${esc(r.host)}</span>
          ${x.f ? `<button class="copy" data-plan-go><i class="fa-solid fa-arrow-right"></i> ${t("이 층으로")}</button>` : ""}
          <button class="copy" data-plan-ask title="${esc(can ? t("이 프로젝트의 세션에 일정을 다시 정리해 달라고 보냅니다") : t("그 프로젝트의 Claude 세션에 붙여 넣으세요"))}"><i class="fa-solid fa-${can ? "rotate" : "copy"}"></i> ${can ? t("갱신 요청") : t("/progress 복사")}</button></div>
      </div></div>`;
  }).join("") || `<p class="muted">${t("아직 일정이 없습니다. 프로젝트의 Claude 세션에서 /progress 를 실행하면 그 프로젝트의 진척률·다음 마일스톤·기한이 여기에 나옵니다.")}</p>` +
    (noSkill ? `<div class="rule-hint"><p><i class="fa-solid fa-circle-info"></i> ${t("일정·진척 스킬(/progress)을 아직 넣지 않은 설정 폴더가 있습니다. 「안내」 탭 설정 점검의 명령 한 줄로 넣을 수 있습니다.")}</p>
      <button class="copy" data-goto-tab="legend"><i class="fa-solid fa-list-check"></i> ${t("설정 점검 열기")}</button></div>` : ""));
}
document.addEventListener("click", async e => {
  const row = e.target.closest("#planList .pl-s"); if (!row) return;
  const p = row.dataset.p, ask = e.target.closest("[data-plan-ask]");
  if (e.target.closest("[data-plan-go]")) { gotoFloor(p); return; }
  if (ask) {
    const a = planSession(p), flash = (ic, msg) => { ask.innerHTML = `<i class="fa-solid fa-${ic}"></i> ${msg}`; };
    if (!a) { copyText("/progress").then(() => flash("check", t("복사했습니다"))); return; }
    if (!confirm(t("'{name}' ({host}) 세션에 일정을 다시 정리해 달라고 보낼까요?", { name: a.title || a.name, host: a.host }))) return;
    const r = await tokenFetch("/api/sessions/message", { method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ host: a.host, session: a.id, text: t("progress 스킬로 이 프로젝트의 일정·진척 파일을 지금 상태에 맞게 갱신해 줘.") }) }).catch(() => null);
    if (r && r.ok) { flash("check", t("보냈습니다")); log(a.project, `${t("나")} → ${a.title || a.name}`, t("일정 갱신 요청"), undefined, "comment"); }
    else { const j = r ? await r.json().catch(() => ({})) : {}; alert(t("보내지 못했습니다: ") + (j.detail ? t(j.detail) : (r ? r.statusText : t("연결 실패")))); }
    return;
  }
  if (e.target.closest(".pl-d")) return;   // 펼친 내용 안을 눌러도 접지 않는다(글자 고르기)
  if (planOpen.has(p)) planOpen.delete(p); else planOpen.add(p);
  row.classList.toggle("open", planOpen.has(p));
});
// ---------- 하루 다시보기 ----------
// 허브가 15초마다 남긴 세션 상태(/api/timeline)로 그 날 사무실을 빨리감기로 다시 그린다. 그동안 실시간 소식은 liveState 에
// 받아 두기만 하고, '실시간으로'를 누르면 그것으로 바로 돌아간다. 바깥 하늘·벽시계도 다시보기 시각을 따른다
let replay = null, liveState = null;
const RP_TICK_MS = 200;
async function openReplay(day) {
  const days = (await fetch("/api/timeline/days").then(r => r.json()).catch(() => ({ days: [] }))).days || [];
  if (!days.length) { alert(t("아직 다시볼 기록이 없습니다. 허브가 켜져 있는 동안 15초마다 쌓입니다.")); return; }
  day = day && days.includes(day) ? day : days[0];
  const j = await fetch(`/api/timeline?date=${day}`).then(r => r.json()).catch(() => null);
  if (!j || !j.frames.length) { alert(t("그 날 기록을 읽지 못했습니다.")); return; }
  if (!replay) liveState = state;
  const fr = j.frames, t0 = fr[0].t, t1 = fr[fr.length - 1].t;
  replay = { day, days, frames: fr, t0, t1, at: replay && replay.day === day ? replay.at : t0, playing: true, speed: replay ? replay.speed : 300, i: 0, rows: new Map(), changedAt: new Map(), first: new Map() };
  $("replayBar").hidden = false; $("stage").classList.add("replaying");
  setHTML($("rpDay"), days.map(d => `<option value="${d}"${d === day ? " selected" : ""}>${d}</option>`).join(""));
  $("rpSpeed").value = String(replay.speed);
  const seek = $("rpSeek"); seek.min = t0; seek.max = t1; seek.value = replay.at;
  setText($("liveText"), t("다시보기")); $("live").className = "live replay";
  showReplay(true);
}
// 그 시각까지의 상태: 앞으로 가면 이어서, 뒤로 가면 처음부터 다시 쌓는다
function replayRows(at) {
  const r = replay;
  if (at < r.lastAt) { r.i = 0; r.rows = new Map(); r.changedAt = new Map(); r.first = new Map(); }
  r.lastAt = at;
  while (r.i < r.frames.length && r.frames[r.i].t <= at) {
    const f = r.frames[r.i++];
    for (const [k, row] of Object.entries(f.s || {})) {
      const old = r.rows.get(k);
      if (!old || old[2] !== row[2] || old[3] !== row[3]) r.changedAt.set(k, f.t);
      if (!r.first.has(k)) r.first.set(k, f.t);
      r.rows.set(k, row);
    }
    for (const k of f.d || []) r.rows.delete(k);
  }
  return r.rows;
}
function showReplay(instant) {
  const r = replay, at = r.at, rows = replayRows(at);
  const agents = [...rows].map(([k, row]) => {
    const i = k.indexOf("/"), [project, title, kind, tool, stalled, nsub] = row;
    return { id: k.slice(i + 1), host: k.slice(0, i), project, title, name: title, kind, tool, target: "", stalled: !!stalled, replay: true,
      since: r.changedAt.get(k) || at, lastActivity: kind === "idle" ? (r.changedAt.get(k) || at) : at, startedAt: r.first.get(k) || at, tools: 0,
      subagents: Array.from({ length: nsub }, (_, n) => ({ id: "r" + n, type: t("서브에이전트"), tool: kind === "working" ? tool : "", since: at })) };
  });
  const base = liveState || state;
  state = { ...base, now: at, agents, approvals: [], messages: [], telegram: { enabled: false } };
  skew = Date.now() / 1000 - at;   // 화면의 '지금' = 다시보기 시각(지하층·n분 전 계산이 그 시각 기준)
  replayAt = at * 1000;
  drawClock();
  apply(instant);
  $("rpSeek").value = at;
  setText($("rpTime"), new Date(at * 1000).toLocaleTimeString(I18N && I18N.lang === "en" ? "en-US" : "ko-KR", { hour: "2-digit", minute: "2-digit" }));
  setHTML($("rpPlay"), `<i class="fa-solid fa-${r.playing ? "pause" : "play"}"></i>`);
}
function closeReplay() {
  if (!replay) return;
  replay = null; replayAt = null;
  $("replayBar").hidden = true; $("stage").classList.remove("replaying");
  const s = liveState; liveState = null;
  if (s) onState(s, true, true);
  drawClock();
}
setInterval(() => {
  if (!replay || !replay.playing || document.hidden) return;
  replay.at = Math.min(replay.t1, replay.at + replay.speed * RP_TICK_MS / 1000);
  if (replay.at >= replay.t1) replay.playing = false;
  showReplay(false);
}, RP_TICK_MS);
$("replayBtn").addEventListener("click", () => replay ? closeReplay() : openReplay());
$("rpExit").addEventListener("click", closeReplay);
$("rpPlay").addEventListener("click", () => { if (!replay) return; if (replay.at >= replay.t1) replay.at = replay.t0; replay.playing = !replay.playing; showReplay(false); });
$("rpSpeed").addEventListener("change", e => { if (replay) replay.speed = +e.target.value; });
$("rpSeek").addEventListener("input", e => { if (!replay) return; replay.at = +e.target.value; showReplay(true); });
$("rpDay").addEventListener("change", e => openReplay(e.target.value));
// 점검용: 주소에 ?debug 가 있으면 길찾기를 밖에서 부를 수 있게 둔다(벽·가구 통과 시험)
if (new URLSearchParams(location.search).has("debug")) window.officeDebug = { route, R, ELEV, OBST, me, actors, imgTex, sweepMemory, get renderer() { return renderer; } };
