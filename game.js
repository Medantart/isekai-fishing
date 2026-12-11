'use strict';
// Isekai Fishing — mini skeletal runtime in the spirit of Spine:
// bones + mesh attachments with bend deform, keyframed timelines with easing,
// AnimationState-style mixing, attachment swaps and a spring "physics constraint"
// on the rod tip. Fishing line is a verlet rope.

const W = 3344, H = 1882;
const DEG = Math.PI / 180;

// ---------- assets (positions = PSD layer offsets) ----------
const A = {
  bg_lake:    { src: 'assets/bg_lake.jpg',   x: -19, y: -12 },
  bg_ruins:   { src: 'assets/bg_ruins.jpg',  x: 0,   y: 0 },
  boat:       { src: 'assets/boat.png',      x: 28,  y: 1318 },
  rod_idle:   { src: 'assets/rod_idle.png',  x: 511, y: 308 },
  rod_prep:   { src: 'assets/rod_prep.png',  x: 304, y: 287 },
  arm_left:   { src: 'assets/arm_left.png',  x: 513, y: 1344 },
  crank_knob: { src: 'assets/crank_knob.png', x: 1804, y: 1441 },
  crank_arm:  { src: 'assets/crank_arm.png', x: 1897, y: 1478 },
  fish_bass:  { src: 'assets/fish_bass.png', x: 0, y: 0 },
  fish_pike:  { src: 'assets/fish_pike.png', x: 0, y: 0 },
  fish_koi:   { src: 'assets/fish_koi.png',  x: 0, y: 0 },
};

// ---------- rig setup (local sprite pixels unless noted) ----------
const RIG = {
  pivot: { x: 2950, y: 1820 },                 // doc: forearm, the root bone rotates around it
  idle: { grip: { x: 1850, y: 903 }, tip: { x: 1121, y: 16 } },
  prep: { grip: { x: 2148, y: 868 }, tip: { x: 1650, y: 18 }, lure: { x: 760, y: 610 },
          mask: (cx, cy) => cx < 1600 && cy < 760 },  // hide painted line loop while reeling
  prepRot: 38,                                  // deg: idle -> prep rest rotation
  axle: { x: 2016, y: 1503 },                   // doc (prep space)
  armAxleLocal: { x: 120, y: 26 }, armKnobLocal: { x: 12, y: 52 },
  knob0: { x: 1909, y: 1528 },                  // doc, where knob meets crank arm
  elbow: { x: 640, y: 2010 },                   // doc: left forearm pivot (off-screen)
  crankQ: { x: 26, y: -78 },                    // fake-3D ellipse second axis
};
const WATER = { lake: 770, ruins: 885 };

// ---------- math ----------
const M = {
  mul(m, n) { return [m[0]*n[0]+m[2]*n[1], m[1]*n[0]+m[3]*n[1], m[0]*n[2]+m[2]*n[3], m[1]*n[2]+m[3]*n[3], m[0]*n[4]+m[2]*n[5]+m[4], m[1]*n[4]+m[3]*n[5]+m[5]]; },
  T(x, y) { return [1, 0, 0, 1, x, y]; },
  R(a) { const c = Math.cos(a), s = Math.sin(a); return [c, s, -s, c, 0, 0]; },
  inv(m) { const d = m[0]*m[3]-m[1]*m[2]; return [m[3]/d, -m[1]/d, -m[2]/d, m[0]/d, (m[2]*m[5]-m[3]*m[4])/d, (m[1]*m[4]-m[0]*m[5])/d]; },
  ap(m, x, y) { return [m[0]*x+m[2]*y+m[4], m[1]*x+m[3]*y+m[5]]; },
};
const lerp = (a, b, t) => a + (b - a) * t;
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const rand = (a, b) => a + Math.random() * (b - a);

function rootMatrix(rot, x, y) {
  const P = RIG.pivot;
  return M.mul(M.mul(M.T(P.x + x, P.y + y), M.R(rot * DEG)), M.T(-P.x, -P.y));
}
// prep rest: idle rotated by prepRot about pivot, translated so grips coincide
const PREP_T = (() => {
  const gI = { x: A.rod_idle.x + RIG.idle.grip.x, y: A.rod_idle.y + RIG.idle.grip.y };
  const gP = { x: A.rod_prep.x + RIG.prep.grip.x, y: A.rod_prep.y + RIG.prep.grip.y };
  const r = M.ap(rootMatrix(RIG.prepRot, 0, 0), gI.x, gI.y);
  return { x: gP.x - r[0], y: gP.y - r[1] };
})();
const PREP_REST_INV = M.inv(rootMatrix(RIG.prepRot, PREP_T.x, PREP_T.y));
const PR = RIG.prepRot, TX = PREP_T.x, TY = PREP_T.y;
const BACK = 24, BX = 40, BY = -8;            // wind-up pose of the straight rod
const RELEASE_T = .09;                         // s into the cast when the lure leaves the tip

// ---------- animation data (Spine-like timelines) ----------
const EASE = {
  lin: t => t, in: t => t * t * t, out: t => 1 - (1 - t) ** 3,
  io: t => t < .5 ? 4 * t * t * t : 1 - (-2 * t + 2) ** 3 / 2,
  back: t => { const c = 1.9; return 1 + (c + 1) * (t - 1) ** 3 + c * (t - 1) ** 2; },
  step: () => 0,
};
const ANIMS = {
  idle: { dur: 3.2, loop: true, t: {
    rot: [[0, 0], [1.6, -1.6], [3.2, 0]], y: [[0, 0], [1.6, 9], [3.2, 0]],
    bend: [[0, 0], [.8, -2], [2.4, 1.2], [3.2, 0]], prep: [[0, 0]] } },
  // wind-up: straight rod lifted back over the shoulder (idle attachment), lure swings on the line
  charge: { dur: .5, t: {
    rot: [[0, 0, 'out'], [.1, -3.5, 'io'], [.5, BACK, 'out']],
    x: [[0, 0], [.1, -10, 'io'], [.5, BX]], y: [[0, 0], [.1, 8, 'io'], [.5, BY]],
    bend: [[0, 0], [.1, 3], [.5, -3]], prep: [[0, 0]] } },
  hold: { dur: .8, loop: true, t: {
    rot: [[0, BACK], [.4, BACK + 1.5], [.8, BACK]], x: [[0, BX]], y: [[0, BY], [.4, BY - 6], [.8, BY]],
    bend: [[0, -3]], prep: [[0, 0]] } },
  // forward whip: fast swing, tip lags (spring) and snaps, lure released at RELEASE_T
  cast: { dur: .8, t: {
    rot: [[0, BACK, 'in'], [.17, -18, 'out'], [.45, -6, 'io'], [.8, -9]],
    x: [[0, BX, 'in'], [.17, 0]], y: [[0, BY, 'in'], [.17, -12, 'io'], [.8, 0]],
    bend: [[0, -2], [.17, -6], [.8, -3]], prep: [[0, 0]] } },
  wait: { dur: 2.8, loop: true, t: {
    rot: [[0, -9], [1.4, -10.2], [2.8, -9]], y: [[0, 0], [1.4, 6], [2.8, 0]],
    bend: [[0, -3], [1.4, -4], [2.8, -3]], prep: [[0, 0]] } },
  hook: { dur: .26, t: {
    rot: [[0, -9, 'in'], [.26, PR + 6, 'out']], x: [[0, 0], [.26, TX]], y: [[0, 0], [.26, TY]],
    bend: [[0, -10], [.26, -6]], prep: [[0, 0, 'step'], [.2, 1]] } },
  reel: { dur: .5, loop: true, t: {
    rot: [[0, PR + 2], [.25, PR + 1], [.5, PR + 2]], x: [[0, TX]], y: [[0, TY], [.25, TY + 5], [.5, TY]],
    bend: [[0, -6]], prep: [[0, 1]], mask: [[0, 1]] } },
  release: { dur: .5, t: {
    rot: [[0, PR, 'io'], [.5, 0]], x: [[0, TX, 'io'], [.5, 0]], y: [[0, TY, 'io'], [.5, 0]],
    bend: [[0, -6], [.5, 0]], prep: [[0, 0]] } },
};
const PROPS = { rot: 0, x: 0, y: 0, bend: 0, prep: 0, mask: 0 };
const STEPPED = { prep: 1, mask: 1 };

function sample(keys, t) {
  if (!keys) return undefined;
  if (t <= keys[0][0]) return keys[0][1];
  for (let i = 0; i < keys.length - 1; i++) {
    const a = keys[i], b = keys[i + 1];
    if (t < b[0]) {
      if (a[2] === 'step') return a[1];
      const u = (t - a[0]) / (b[0] - a[0]);
      return a[1] + (b[1] - a[1]) * EASE[a[2] || 'io'](u);
    }
  }
  return keys[keys.length - 1][1];
}

class AnimationState {
  constructor() { this.cur = null; this.t = 0; this.from = null; this.mix = 0; this.mixT = 0; this.pose = { ...PROPS }; this.done = false; }
  set(name, mix = .15) {
    this.from = { ...this.pose }; this.mix = mix; this.mixT = 0;
    this.cur = ANIMS[name]; this.name = name; this.t = 0; this.done = false;
  }
  update(dt) {
    const a = this.cur; this.t += dt; this.mixT += dt;
    let t = this.t;
    if (a.loop) t %= a.dur; else if (t >= a.dur) { t = a.dur; this.done = true; }
    const k = this.mix > 0 ? clamp(this.mixT / this.mix, 0, 1) : 1;
    for (const p in PROPS) {
      let v = sample(a.t[p], t); if (v === undefined) v = PROPS[p];
      this.pose[p] = (STEPPED[p] || !this.from) ? v : lerp(this.from[p], v, k);
    }
    return this.pose;
  }
}

// ---------- tip spring (physics constraint) ----------
const spring = { a: 0, v: 0, k: 210, d: 7.5 };
function stepSpring(target, dt) {
  const acc = spring.k * (target - spring.a) - spring.d * spring.v;
  spring.v += acc * dt; spring.a += spring.v * dt;
}

// ---------- bend deform ----------
function makeBender(rig, bendDeg) {
  const g = rig.grip, dx = rig.tip.x - g.x, dy = rig.tip.y - g.y, L = Math.hypot(dx, dy);
  const ux = dx / L, uy = dy / L, nx = -uy, ny = ux;
  const N = 48, tab = new Float32Array((N + 1) * 3), br = bendDeg * DEG;
  let X = 0, Y = 0;
  for (let i = 0; i <= N; i++) {
    const s = i / N, q = Math.max(0, (s - .12) / .88), ph = br * q * q;
    tab[i * 3] = X; tab[i * 3 + 1] = Y; tab[i * 3 + 2] = ph;
    X += Math.cos(ph) * L / N; Y += Math.sin(ph) * L / N;
  }
  return (x, y) => {
    const rx = x - g.x, ry = y - g.y, a = rx * ux + ry * uy;
    if (a <= 0 || br === 0) return [x, y];
    const b = rx * nx + ry * ny, s = a / L;
    let cx, cy, ph;
    if (s >= 1) { const j = N * 3; ph = tab[j + 2]; cx = tab[j] + Math.cos(ph) * (s - 1) * L; cy = tab[j + 1] + Math.sin(ph) * (s - 1) * L; }
    else { const f = s * N, i = f | 0, u = f - i, j = i * 3; cx = lerp(tab[j], tab[j + 3], u); cy = lerp(tab[j + 1], tab[j + 4], u); ph = lerp(tab[j + 2], tab[j + 5], u); }
    const px = cx - Math.sin(ph) * b, py = cy + Math.cos(ph) * b;
    return [g.x + ux * px + nx * py, g.y + uy * px + ny * py];
  };
}

// ---------- canvases ----------
const stage = document.getElementById('stage');
const back = document.getElementById('back'), ctx = back.getContext('2d');
const front = document.getElementById('front');
const gl = front.getContext('webgl2', { premultipliedAlpha: true, antialias: true }) || front.getContext('webgl', { premultipliedAlpha: true, antialias: true });
const isGL2 = typeof WebGL2RenderingContext !== 'undefined' && gl instanceof WebGL2RenderingContext;
let scale = 1;
function resize() {
  const r = stage.getBoundingClientRect(), dpr = Math.min(window.devicePixelRatio || 1, IS_TOUCH ? 1.5 : 2);
  const w = Math.min(W, Math.round(r.width * dpr)), h = Math.round(w * H / W);
  back.width = front.width = w; back.height = front.height = h; scale = w / W;
  // UI is sized in em: scale it with the game field, not the window (fits narrow frames / phones)
  stage.style.fontSize = (r.width * (IS_TOUCH ? .0125 : .009)) + 'px';
  gl.viewport(0, 0, w, h);
}
const IS_TOUCH = matchMedia('(pointer:coarse)').matches || 'ontouchstart' in window;
const reflow = () => { resize(); setTimeout(resize, 250); };
addEventListener('resize', reflow); addEventListener('orientationchange', reflow); document.addEventListener('fullscreenchange', reflow);
// ---------- Telegram Mini App (active only inside Telegram) ----------
const TG = (window.Telegram && Telegram.WebApp && Telegram.WebApp.platform && Telegram.WebApp.platform !== 'unknown') ? Telegram.WebApp : null;
const tgAtLeast = v => { try { return !!TG && TG.isVersionAtLeast(v); } catch (e) { return false; } };
if (TG) {
  document.documentElement.classList.add('tg');
  try { TG.ready(); TG.expand(); } catch (e) {}
  try { if (tgAtLeast('7.7')) TG.disableVerticalSwipes(); } catch (e) {}
  try { TG.setHeaderColor('#0b0e0f'); TG.setBackgroundColor('#0b0e0f'); if (tgAtLeast('7.10')) TG.setBottomBarColor('#0b0e0f'); } catch (e) {}
  try { if (IS_TOUCH && tgAtLeast('8.0') && !TG.isFullscreen) TG.requestFullscreen(); } catch (e) {}
  ['viewportChanged', 'fullscreenChanged', 'safeAreaChanged', 'contentSafeAreaChanged'].forEach(ev => { try { TG.onEvent(ev, reflow); } catch (e) {} });
}
// haptics: Telegram's engine in the app, plain vibration elsewhere (Android)
function haptic(kind, v) {
  try {
    const h = TG && tgAtLeast('6.1') && TG.HapticFeedback;
    if (h) { kind === 'n' ? h.notificationOccurred(v) : h.impactOccurred(v); return; }
    if (navigator.vibrate && IS_TOUCH && (!navigator.userActivation || navigator.userActivation.hasBeenActive)) navigator.vibrate(kind === 'n' ? (v === 'success' ? [25, 50, 25, 50, 60] : [80, 40, 80]) : ({ light: 10, soft: 12, medium: 20, rigid: 28, heavy: 40 }[v] || 15));
  } catch (e) {}
}

// ---------- WebGL mesh renderer ----------
const prog = (() => {
  const vs = `attribute vec2 p; attribute vec2 uv; uniform vec2 res; varying vec2 v;
    void main(){ v=uv; vec2 c=p/res*2.0-1.0; gl_Position=vec4(c.x,-c.y,0,1); }`;
  const fs = `precision mediump float; varying vec2 v; uniform sampler2D tex; uniform float al;
    void main(){ gl_FragColor=texture2D(tex,v)*al; }`;
  const sh = (t, s) => { const o = gl.createShader(t); gl.shaderSource(o, s); gl.compileShader(o); return o; };
  const p = gl.createProgram(); gl.attachShader(p, sh(gl.VERTEX_SHADER, vs)); gl.attachShader(p, sh(gl.FRAGMENT_SHADER, fs)); gl.linkProgram(p);
  return p;
})();
gl.useProgram(prog);
const loc = { p: gl.getAttribLocation(prog, 'p'), uv: gl.getAttribLocation(prog, 'uv'), res: gl.getUniformLocation(prog, 'res'), al: gl.getUniformLocation(prog, 'al') };
gl.uniform2f(loc.res, W, H);
gl.enable(gl.BLEND); gl.blendFunc(gl.ONE, gl.ONE_MINUS_SRC_ALPHA);
gl.enableVertexAttribArray(loc.p); gl.enableVertexAttribArray(loc.uv);

function texture(img) {
  const t = gl.createTexture(); gl.bindTexture(gl.TEXTURE_2D, t);
  gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, true);
  gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, img);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
  gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
  if (isGL2) { gl.generateMipmap(gl.TEXTURE_2D); gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR_MIPMAP_LINEAR); }
  else gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
  return t;
}
class Mesh {
  constructor(img, cols, rows, mask) {
    this.tex = texture(img); this.w = img.width; this.h = img.height; this.cols = cols; this.rows = rows;
    const n = (cols + 1) * (rows + 1); this.local = new Float32Array(n * 2); this.out = new Float32Array(n * 2);
    const uv = new Float32Array(n * 2);
    for (let r = 0, i = 0; r <= rows; r++) for (let c = 0; c <= cols; c++, i++) {
      uv[i * 2] = c / cols; uv[i * 2 + 1] = r / rows; this.local[i * 2] = c / cols * this.w; this.local[i * 2 + 1] = r / rows * this.h;
    }
    const build = pred => { const a = []; for (let r = 0; r < rows; r++) for (let c = 0; c < cols; c++) {
      if (pred && pred((c + .5) / cols * this.w, (r + .5) / rows * this.h)) continue;
      const i = r * (cols + 1) + c; a.push(i, i + 1, i + cols + 1, i + 1, i + cols + 2, i + cols + 1); } return new Uint16Array(a); };
    this.uvBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf); gl.bufferData(gl.ARRAY_BUFFER, uv, gl.STATIC_DRAW);
    this.posBuf = gl.createBuffer(); gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf); gl.bufferData(gl.ARRAY_BUFFER, this.out.byteLength, gl.DYNAMIC_DRAW);
    const mk = arr => { const b = gl.createBuffer(); gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, b); gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, arr, gl.STATIC_DRAW); return { b, n: arr.length }; };
    this.full = mk(build(null)); this.masked = mask ? mk(build(mask)) : this.full;
  }
  draw(fn, alpha = 1, masked = false) {
    const L = this.local, O = this.out;
    for (let i = 0; i < L.length; i += 2) { const p = fn(L[i], L[i + 1]); O[i] = p[0]; O[i + 1] = p[1]; }
    gl.bindBuffer(gl.ARRAY_BUFFER, this.posBuf); gl.bufferSubData(gl.ARRAY_BUFFER, 0, O);
    gl.vertexAttribPointer(loc.p, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, this.uvBuf); gl.vertexAttribPointer(loc.uv, 2, gl.FLOAT, false, 0, 0);
    const ib = masked ? this.masked : this.full; gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, ib.b);
    gl.bindTexture(gl.TEXTURE_2D, this.tex); gl.uniform1f(loc.al, alpha);
    gl.drawElements(gl.TRIANGLES, ib.n, gl.UNSIGNED_SHORT, 0);
  }
}

// ---------- audio (procedural) ----------
let AC = null;
function audio() { if (!AC) { try { AC = new (window.AudioContext || window.webkitAudioContext)(); } catch (e) {} } return AC; }
function noise(dur, f0, f1, vol, q = 1) {
  const ac = audio(); if (!ac) return;
  const n = ac.sampleRate * dur, b = ac.createBuffer(1, n, ac.sampleRate), d = b.getChannelData(0);
  for (let i = 0; i < n; i++) d[i] = (Math.random() * 2 - 1) * (1 - i / n) ** 1.5;
  const s = ac.createBufferSource(); s.buffer = b;
  const f = ac.createBiquadFilter(); f.type = 'bandpass'; f.Q.value = q;
  f.frequency.setValueAtTime(f0, ac.currentTime); f.frequency.exponentialRampToValueAtTime(f1, ac.currentTime + dur);
  const g = ac.createGain(); g.gain.value = vol; s.connect(f).connect(g).connect(ac.destination); s.start();
}
function tone(freq, dur, vol = .08, type = 'sine', delay = 0) {
  const ac = audio(); if (!ac) return; const t = ac.currentTime + delay;
  const o = ac.createOscillator(), g = ac.createGain(); o.type = type; o.frequency.value = freq;
  g.gain.setValueAtTime(0, t); g.gain.linearRampToValueAtTime(vol, t + .01); g.gain.exponentialRampToValueAtTime(.0001, t + dur);
  o.connect(g).connect(ac.destination); o.start(t); o.stop(t + dur + .02);
}
const SFX = {
  whoosh: () => noise(.45, 400, 2600, .5, .8),
  splash: s => { noise(.5, 1800, 300, .55 * s, .6); noise(.25, 4000, 1500, .2 * s, 1.5); },
  click: () => tone(rand(1700, 2100), .025, .03, 'square'),
  bite: () => { tone(660, .12, .09, 'triangle'); tone(990, .18, .09, 'triangle', .1); },
  catch: () => [523, 659, 784, 1046].forEach((f, i) => tone(f, .35, .07, 'triangle', i * .09)),
  fail: () => { tone(330, .25, .08, 'sawtooth'); tone(220, .4, .07, 'sawtooth', .15); },
};

// ---------- fish (sprites from fishes.psd) ----------
// mouth = hook point in sprite fractions (sprites face left); len = on-line length in doc px at mid weight
const FISH = [
  { id: 'fish_bass', n: 'Окунь-большерот', r: 0, w: [.4, 3.5], mouth: { x: .03, y: .49 }, len: 230,
    d: 'Жадный хищник с огромной пастью. Хватает всё, что блестит.' },
  { id: 'fish_pike', n: 'Щука', r: 1, w: [2, 12], mouth: { x: .02, y: .58 }, len: 400,
    d: 'Зубастая хозяйка водоёма. Рывки резкие — держи зону крепко.' },
  { id: 'fish_koi', n: 'Золотой кои', r: 2, w: [3, 15], mouth: { x: .04, y: .47 }, len: 300,
    d: 'Легенда этих вод. Говорят, приносит удачу тому, кто её отпустит.' },
];
const RAR = [{ n: 'обычная', c: '#76e07a', diff: 1 }, { n: 'редкая', c: '#b07cff', diff: 1.55 }, { n: 'легендарная', c: '#ffd56b', diff: 2.2 }];
function rollFish(loc, power) {
  const bonus = loc === 'ruins' ? 1 : 0;                       // star waters: rarer fish more often
  const wts = [62 - power * 25 - bonus * 12, 28 + power * 15 + bonus * 6, 7 + power * 10 + bonus * 6];
  let x = Math.random() * wts.reduce((a, b) => a + b), r = 0; while (r < 2 && x > wts[r]) x -= wts[r++];
  const f = FISH.find(q => q.r === r), u = Math.random();
  return { ...f, kg: +(lerp(f.w[0], f.w[1], u) * (0.85 + power * .3)).toFixed(2), size: .8 + u * .45 };
}
function drawFish(cv, f) {
  const c = cv.getContext('2d'), img = IMG[f.id]; c.clearRect(0, 0, cv.width, cv.height);
  const k = Math.min((cv.width - 40) / img.width, (cv.height - 30) / img.height), w = img.width * k, h = img.height * k;
  c.save(); c.shadowColor = RAR[f.r].c + '88'; c.shadowBlur = 28;
  c.drawImage(img, (cv.width - w) / 2, (cv.height - h) / 2, w, h); c.restore();
}

// ---------- game state ----------
const G = {
  loc: 'lake', fade: 1, prevLoc: null, state: 'idle', t: 0, power: 0, holdT: 0, held: false, queuedRelease: false,
  lure: { x: 0, y: 0 }, target: null, flight: null, bob: 0, biteT: 0, nibbleT: 0, biteOpen: 0,
  ripples: [], drops: [], sparks: [], fish: null, reel: null, crank: 0, crankV: 0, armIn: 0,
  catches: 0, best: null, debug: false, lastPrep: 0, lineLen: 150, retrieve: null,
};
const anim = new AnimationState(); anim.set('idle', 0);
const rope = { N: 26, pts: [], pin: false };

const ui = {
  power: document.getElementById('power'), pfill: document.querySelector('#power .bar i'), pval: document.getElementById('pval'),
  reel: document.getElementById('reel'), zone: document.querySelector('#reel .zone'), rfish: document.querySelector('#reel .fish'), prog: document.querySelector('#reel .prog i'),
  reelFoot: document.getElementById('reelFoot'),
  rfishImg: document.querySelector('#reel .fish img'),
  toast: document.getElementById('toast'), bang: document.getElementById('bang'), card: document.getElementById('card'),
  $: id => document.getElementById(id),
};
const LOC_NAME = { lake: 'Лесное озеро', ruins: 'Звёздные руины' };
const ST = { n: 0, by: [0, 0, 0], lost: 0, xp: 0, lvl: 1, best: null };
const xpNeed = l => 80 + l * 40;
function renderStats() {
  const $ = ui.$;
  $('cnt').textContent = ST.n; $('rare').textContent = ST.by[1]; $('leg').textContent = ST.by[2]; $('lost').textContent = ST.lost;
  $('lvl').textContent = ST.lvl; $('xptxt').textContent = `${ST.xp} / ${xpNeed(ST.lvl)}`;
  document.querySelector('#xpbar i').style.width = (ST.xp / xpNeed(ST.lvl) * 100) + '%';
  $('bestkg').textContent = ST.best ? ST.best.kg : '—'; $('locSub').textContent = LOC_NAME[G.loc];
}
function setBang(on) { ui.bang.classList.toggle('on', on); }
let toastTO = 0;
function toast(msg, color = '#e8f1ee', ms = 1600) { ui.toast.textContent = msg; ui.toast.style.color = color; ui.toast.classList.add('show'); clearTimeout(toastTO); toastTO = setTimeout(() => ui.toast.classList.remove('show'), ms); }

// ---------- images ----------
const IMG = {}; let meshes = null;
// progress: Telegram CloudStorage inside Telegram (follows the user across devices), localStorage elsewhere
const SAVE_KEY = 'isekai_fishing_v1';
const useCloud = () => !!(TG && TG.CloudStorage && tgAtLeast('6.9'));
function saveStats() {
  const s = JSON.stringify(ST);
  try { if (useCloud()) TG.CloudStorage.setItem(SAVE_KEY, s, () => {}); else localStorage.setItem(SAVE_KEY, s); } catch (e) {}
}
function loadStats(done) {
  const apply = s => { try { const o = s && JSON.parse(s); if (o && typeof o.n === 'number' && Array.isArray(o.by)) Object.assign(ST, o); } catch (e) {} done(); };
  try {
    if (useCloud()) { let fired = false; const t = setTimeout(() => { if (!fired) { fired = true; done(); } }, 2500);
      TG.CloudStorage.getItem(SAVE_KEY, (err, v) => { if (fired) return; fired = true; clearTimeout(t); apply(err ? null : v); }); return; }
    apply(localStorage.getItem(SAVE_KEY));
  } catch (e) { done(); }
}
let loadedN = 0;
function load(name) { return new Promise((res, rej) => { const i = new Image(); i.onload = () => { IMG[name] = i; const el = document.getElementById('loading'); if (el) el.textContent = 'ЗАГРУЗКА ' + Math.round(++loadedN / Object.keys(A).length * 100) + '%'; res(); }; i.onerror = rej; i.src = (window.ASSET_DATA && ASSET_DATA[name]) || A[name].src; }); }

// ---------- rig evaluation ----------
let R = null; // per-frame rig output
function evalRig(pose) {
  const root = rootMatrix(pose.rot, pose.x, pose.y);
  const prepM = M.mul(root, PREP_REST_INV);
  const bend = clamp(spring.a - pose.rot, -45, 45);
  const usePrep = pose.prep > .5;
  const rig = usePrep ? RIG.prep : RIG.idle, src = usePrep ? A.rod_prep : A.rod_idle;
  const spriteM = M.mul(usePrep ? prepM : root, M.T(src.x, src.y));
  const bender = makeBender(rig, bend * (usePrep ? .45 : 1));
  const tipL = bender(rig.tip.x, rig.tip.y), tip = M.ap(spriteM, tipL[0], tipL[1]);
  return { root, prepM, spriteM, bender, usePrep, tip, mask: pose.mask > .5 };
}
function lureHangPos() { // painted lure position on the prep sprite, in world
  const L = RIG.prep.lure; return M.ap(R.prepM, A.rod_prep.x + L.x, A.rod_prep.y + L.y);
}

// ---------- rope ----------
function ropeReset(x0, y0, x1, y1) {
  rope.pts = []; for (let i = 0; i < rope.N; i++) { const t = i / (rope.N - 1), x = lerp(x0, x1, t), y = lerp(y0, y1, t); rope.pts.push({ x, y, px: x, py: y }); }
}
function ropeStep(dt, len, lurePinned) {
  const P = rope.pts, n = P.length, seg = len / (n - 1), g = 2400 * dt * dt;
  for (let i = 1; i < n; i++) {
    if (i === n - 1 && lurePinned) continue;
    const p = P[i], vx = (p.x - p.px) * .985, vy = (p.y - p.py) * .985;
    p.px = p.x; p.py = p.y; p.x += vx; p.y += vy + g * (i === n - 1 ? 1.6 : 1);
  }
  P[0].x = R.tip[0]; P[0].y = R.tip[1];
  if (lurePinned) { P[n - 1].x = G.lure.x; P[n - 1].y = G.lure.y; }
  for (let it = 0; it < 14; it++) {
    for (let i = 0; i < n - 1; i++) {
      const a = P[i], b = P[i + 1], dx = b.x - a.x, dy = b.y - a.y, d = Math.hypot(dx, dy) || 1e-4;
      if (d <= seg && lurePinned) continue;               // slack line: no push
      const k = (d - seg) / d * .5;
      const fa = i === 0 ? 0 : 1, fb = (i + 1 === n - 1 && lurePinned) ? 0 : 1, s = fa + fb || 1;
      a.x += dx * k * 2 * fa / s; a.y += dy * k * 2 * fa / s; b.x -= dx * k * 2 * fb / s; b.y -= dy * k * 2 * fb / s;
    }
  }
  if (!lurePinned) { G.lure.x = P[n - 1].x; G.lure.y = P[n - 1].y; }
}

// ---------- effects ----------
function splash(x, y, s) {
  for (let i = 0; i < 26 * s; i++) { const a = rand(-Math.PI * .95, -Math.PI * .05), v = rand(200, 650) * s; G.drops.push({ x, y, vx: Math.cos(a) * v * .6, vy: Math.sin(a) * v, life: rand(.5, .9), t: 0, y0: y, r: rand(3, 8) * s }); }
  ripple(x, y, s); setTimeout(() => ripple(x, y, s * .8), 180);
}
function ripple(x, y, s) { G.ripples.push({ x, y, t: 0, life: 1.6, s }); }
function depthScale(y) { const h = WATER[G.loc]; return clamp(.35 + (y - h) / (H - h) * 1.1, .3, 1.2); }

// ---------- states ----------
function startCharge() { G.state = 'charge'; G.holdT = 0; G.queuedRelease = false; anim.set('charge', .1); ui.power.style.display = 'flex'; }
function releaseCast() {
  if (anim.name === 'charge' && !anim.done) { G.queuedRelease = true; return; }
  const p = G.power; ui.power.style.display = 'none';
  G.state = 'cast'; anim.set('cast', 0);
  const h = WATER[G.loc];
  const ty = lerp(1230, h + 70, p), tx = lerp(1380, 720, p) + rand(-110, 110);
  G.target = { x: tx, y: ty, p };
  // lure stays on the swinging line until the rod passes the release point
  G.flight = { t: -RELEASE_T, dur: .7 + .45 * p, sx: 0, sy: 0, arc: 260 + 420 * p };
  SFX.whoosh(); haptic('i', 'medium');
}
function landed() {
  G.state = 'wait'; anim.set('wait', .35); G.flight = null;
  const sc = depthScale(G.lure.y); splash(G.lure.x, G.lure.y, sc); SFX.splash(sc);
  G.biteT = rand(2.2, 6.5); G.nibbleT = rand(.8, 1.6); G.biteOpen = 0; G.bob = 0;
}
function hook() {
  setBang(false);
  G.fish = rollFish(G.loc, G.target.p); G.state = 'hook'; anim.set('hook', .05);
  const d = RAR[G.fish.r].diff;
  G.reel = { z: .3, zv: 0, h: .3 / Math.sqrt(d), f: .5, ft: .5, nextJ: 0, prog: .3, d };
  splash(G.lure.x, G.lure.y, depthScale(G.lure.y) * .8); SFX.splash(.6); toast('Подсечка!', '#8ef0cf', 900); haptic('i', 'rigid');
}
function startReel() { G.state = 'reel'; anim.set('reel', .1); ui.reel.style.display = 'block'; ui.rfishImg.src = IMG[G.fish.id].src; }
function endReel(win) {
  ui.reel.style.display = 'none'; ui.reel.classList.remove('shake');
  if (win) {
    const f = G.fish; ST.n++; ST.by[f.r]++;
    if (!ST.best || f.kg > ST.best.kg) ST.best = f;
    f.xp = Math.round([12, 35, 90][f.r] + f.kg * 3); f.lvlUp = false; ST.xp += f.xp;
    while (ST.xp >= xpNeed(ST.lvl)) { ST.xp -= xpNeed(ST.lvl); ST.lvl++; f.lvlUp = true; }
    renderStats(); saveStats(); SFX.catch(); haptic('n', 'success');
  } else { ST.lost++; renderStats(); saveStats(); toast('Сорвалась…', '#ff6b8a'); SFX.fail(); haptic('n', 'error'); }
  startRetrieve(win ? G.fish : null);
  if (!win) G.fish = null;
}
function startRetrieve(fish) {
  setBang(false);
  G.state = 'retrieve'; anim.set(R.usePrep ? 'release' : 'idle', R.usePrep ? 0 : .3);
  if (R.usePrep) { spring.a = PR - 15; spring.v = 0; }
  G.retrieve = { t: 0, dur: .75, sx: G.lure.x, sy: G.lure.y, fish };
  splash(G.lure.x, G.lure.y, depthScale(G.lure.y) * .5);
}
function showCard(f) {
  const r = RAR[f.r]; G.state = 'card';
  ui.card.querySelector('.rar').textContent = r.n; ui.card.querySelector('.rar').style.color = r.c;
  ui.card.querySelector('h2').textContent = f.n;
  ui.card.querySelector('.lead').textContent = f.lvlUp ? `Новый уровень рыболова — ${ST.lvl}!` : `${LOC_NAME[G.loc]} · новая рыба в садке`;
  ui.card.querySelector('.desc').innerHTML = `${f.d}<br>Вес <b>${f.kg} кг</b>. Даёт <b>+${f.xp}</b> опыта${ST.best === f ? ' — <b>новый рекорд!</b>' : '.'}`;
  ui.$('cW').textContent = f.kg >= 10 ? Math.round(f.kg) : f.kg.toFixed(1); ui.$('cXP').textContent = f.xp; ui.$('cLvl').textContent = ST.lvl;
  ui.card.style.borderColor = r.c; ui.card.querySelector('.ico').style.borderColor = r.c; drawFish(ui.card.querySelector('canvas'), f);
  ui.card.classList.add('show');
}

// ---------- input ----------
function down() {
  audio();
  if (G.state === 'idle') startCharge();
  else if (G.state === 'wait') { if (G.biteOpen > 0) hook(); else { toast('Пусто — вытягиваю', '#93a8a2', 1000); startRetrieve(null); } }
  else if (G.state === 'reel') G.held = true;
  else if (G.state === 'card') { ui.card.classList.remove('show'); G.state = 'idle'; G.fish = null; }
}
function up() {
  if (G.state === 'charge') releaseCast();
  G.held = false;
}
stage.addEventListener('pointerdown', e => { if (e.target.closest('.frame, #hint') && !e.target.closest('#card')) return; e.preventDefault(); down(); });
addEventListener('pointerup', up); addEventListener('pointercancel', up);
addEventListener('contextmenu', e => e.preventDefault());
document.addEventListener('visibilitychange', () => { if (document.hidden) up(); });
// phones: a start tap unlocks audio, goes fullscreen and locks landscape where the browser allows it
function goFullscreen() {
  const el = document.documentElement, rq = el.requestFullscreen || el.webkitRequestFullscreen;
  try { const p = rq && rq.call(el, { navigationUI: 'hide' }); if (p && p.then) p.then(() => screen.orientation && screen.orientation.lock && screen.orientation.lock('landscape').catch(() => {})).catch(() => {}); } catch (e) {}
}
document.getElementById('startScreen').addEventListener('pointerdown', e => { e.preventDefault(); e.currentTarget.classList.remove('show'); audio(); if (AC && AC.resume) AC.resume(); if (TG) { try { if (tgAtLeast('8.0') && innerWidth > innerHeight) TG.lockOrientation(); } catch (err) {} } else goFullscreen(); reflow(); });
addEventListener('keydown', e => {
  if (e.code === 'Space') { e.preventDefault(); if (!e.repeat) down(); }
  if (e.key === '1') setLoc('lake'); if (e.key === '2') setLoc('ruins');
  if (e.key === 'd' || e.key === 'D' || e.key === 'в' || e.key === 'В') G.debug = !G.debug;
});
addEventListener('keyup', e => { if (e.code === 'Space') up(); });
if (window.ASSET_DATA) document.querySelectorAll('.bgBtn').forEach(b => b.style.backgroundImage = 'url(' + ASSET_DATA['bg_' + b.dataset.bg] + ')');
document.querySelectorAll('.bgBtn').forEach(b => b.addEventListener('click', () => setLoc(b.dataset.bg)));
function setLoc(l) {
  if (l === G.loc) return; G.prevLoc = G.loc; G.loc = l; G.fade = 0;
  document.querySelectorAll('.bgBtn').forEach(b => b.classList.toggle('on', b.dataset.bg === l));
  makeSparks(); renderStats();
}
function makeSparks() {
  const h = WATER[G.loc], n = G.loc === 'ruins' ? 70 : 34; G.sparks = [];
  for (let i = 0; i < n; i++) G.sparks.push({ x: rand(0, W), y: rand(h + 30, H - 250), ph: rand(0, 7), sp: rand(1.5, 4), s: rand(.6, 1.5) });
}

// ---------- update ----------
function update(dt) {
  G.t += dt; G.fade = Math.min(1, G.fade + dt * 1.6);
  // state logic before rig (anim switching)
  if (G.state === 'charge') {
    G.holdT += dt; const ph = (G.holdT / 1.15) % 2; G.power = ph < 1 ? ph : 2 - ph;
    ui.pfill.style.width = (G.power * 100) + '%'; ui.pval.textContent = Math.round(G.power * 100) + '%';
    if (anim.name === 'charge' && anim.done) { anim.set('hold', .05); if (G.queuedRelease) { G.queuedRelease = false; } }
    if (G.queuedRelease && anim.name === 'hold') releaseCast();
  }
  if (G.state === 'hook' && anim.done) startReel();
  if (G.state === 'cast' && anim.done && !G.flight) anim.set('wait', .3);

  const pose = anim.update(dt);
  // extra procedural layers
  let extraBend = 0, shake = 0;
  if (G.state === 'charge') shake = Math.sin(G.t * 55) * G.power * .7;
  if (G.state === 'wait') extraBend = -G.bob * .35;
  if (G.state === 'reel') { const r = G.reel, inZ = r.f >= r.z && r.f <= r.z + r.h; extraBend = inZ ? -8 : -16; shake = Math.sin(G.t * 47) * (inZ ? .3 : 1.1) * r.d; }
  pose.rot += shake;
  // attachment swap -> keep the spring continuous
  if (pose.prep !== G.lastPrep) { if (pose.prep > .5) { spring.a = pose.rot; spring.v = 0; } G.lastPrep = pose.prep; }
  stepSpring(pose.rot + pose.bend + extraBend, dt);
  R = evalRig(pose);

  // crank
  G.armIn = clamp(G.armIn + ((G.state === 'reel' || G.state === 'hook') && R.usePrep ? dt : -dt) * 4, 0, 1);
  const crankTarget = G.state === 'reel' ? (G.held ? 15 : 3.5) : 0;
  G.crankV = lerp(G.crankV, crankTarget, Math.min(1, dt * 8));
  const before = G.crank; G.crank += G.crankV * dt;
  if (G.state === 'reel' && Math.floor(before / 1.2) !== Math.floor(G.crank / 1.2)) SFX.click();
  if (G.state !== 'reel' && G.state !== 'hook') G.crank = lerp(G.crank, Math.round(G.crank / (Math.PI * 2)) * Math.PI * 2, Math.min(1, dt * 6));

  // lure / line
  if (G.state === 'idle' || G.state === 'charge' || G.state === 'card') {
    if (!rope.pts.length) ropeReset(R.tip[0], R.tip[1], R.tip[0], R.tip[1] + 150);
    G.lineLen = lerp(G.lineLen, 150, Math.min(1, dt * 5));
    ropeStep(dt, G.lineLen, false);
  } else if (G.state === 'cast' && G.flight) {
    const f = G.flight; f.t += dt;
    if (f.t < 0) { ropeStep(dt, G.lineLen, false); f.sx = G.lure.x; f.sy = G.lure.y; }
    else {
    const u = clamp(f.t / f.dur, 0, 1);
    G.lure.x = lerp(f.sx, G.target.x, u); G.lure.y = lerp(f.sy, G.target.y, u) - f.arc * 4 * u * (1 - u);
    const d = Math.hypot(G.lure.x - R.tip[0], G.lure.y - R.tip[1]); ropeStep(dt, d * 1.12, true);
    if (u >= 1) landed();
    }
  } else if (G.state === 'wait' || G.state === 'cast') {
    // bites
    G.nibbleT -= dt; G.biteT -= dt;
    if (G.biteOpen > 0) { G.biteOpen -= dt; G.bob = lerp(G.bob, 16, dt * 12); if (G.biteOpen <= 0) { setBang(false); toast('Наживку сорвали', '#ff6b8a'); G.biteT = rand(2.5, 6); } }
    else {
      G.bob = lerp(G.bob, Math.sin(G.t * 2.2) * 2, dt * 6);
      if (G.nibbleT <= 0 && G.biteT > .6) { G.bob = 7; ripple(G.lure.x, G.lure.y, depthScale(G.lure.y) * .5); G.nibbleT = rand(.6, 1.8); haptic('i', 'soft'); }
      if (G.biteT <= 0) { G.biteOpen = .95; ripple(G.lure.x, G.lure.y, depthScale(G.lure.y)); splash(G.lure.x, G.lure.y, depthScale(G.lure.y) * .45); SFX.bite(); setBang(true); haptic('i', 'heavy'); }
    }
    const d = Math.hypot(G.lure.x - R.tip[0], G.lure.y - R.tip[1]); ropeStep(dt, d * 1.035, true);
  } else if (G.state === 'hook' || G.state === 'reel') {
    if (G.state === 'reel') updateReel(dt);
    const d = Math.hypot(G.lure.x - R.tip[0], G.lure.y - R.tip[1]); ropeStep(dt, d * .995, true);
  } else if (G.state === 'retrieve') {
    const r = G.retrieve; r.t += dt; const u = EASE.io(clamp(r.t / r.dur, 0, 1));
    const ex = R.tip[0], ey = R.tip[1] + 150;
    G.lure.x = lerp(r.sx, ex, u); G.lure.y = lerp(r.sy, ey, u) - 220 * Math.sin(u * Math.PI);
    const d = Math.hypot(G.lure.x - R.tip[0], G.lure.y - R.tip[1]); ropeStep(dt, Math.max(150, d * 1.05), true);
    if (r.t >= r.dur) { G.lineLen = 150; if (anim.name !== 'idle') anim.set('idle', .4); if (r.fish) showCard(r.fish); else G.state = 'idle'; }
  }
  if (G.state === 'retrieve' && anim.name === 'release' && anim.done) anim.set('idle', .4);

  // bang marker
  if (ui.bang.classList.contains('on')) { ui.bang.style.left = (G.lure.x / W * 100) + '%'; ui.bang.style.top = ((G.lure.y - 40) / H * 100) + '%'; }

  // fx
  G.ripples = G.ripples.filter(r => (r.t += dt) < r.life);
  G.drops = G.drops.filter(d => { d.t += dt; d.vy += 1800 * dt; d.x += d.vx * dt; d.y += d.vy * dt; return d.t < d.life && d.y < d.y0 + 10; });
}
function updateReel(dt) {
  const r = G.reel;
  // fish AI
  r.nextJ -= dt;
  if (r.nextJ <= 0) { r.ft = clamp(r.f + rand(-.55, .55) * Math.min(1, .55 + r.d * .25), .04, .96); r.nextJ = rand(.35, 1.3) / r.d; }
  r.f += (r.ft - r.f) * Math.min(1, dt * (1.6 + r.d * 1.3)) + Math.sin(G.t * 9) * .0025 * r.d;
  r.f = clamp(r.f, 0, 1);
  // player zone (0 = bottom)
  r.zv += (G.held ? 2.6 : -2.1) * dt; r.zv = clamp(r.zv, -1.4, 1.4); r.z += r.zv * dt;
  if (r.z < 0) { r.z = 0; r.zv = -r.zv * .3; } if (r.z > 1 - r.h) { r.z = 1 - r.h; r.zv = -r.zv * .3; }
  const inZ = r.f >= r.z && r.f <= r.z + r.h;
  r.prog = clamp(r.prog + (inZ ? .26 / Math.sqrt(r.d) : -.17 * Math.sqrt(r.d)) * dt, 0, 1);
  ui.zone.style.bottom = (r.z * 100) + '%'; ui.zone.style.height = (r.h * 100) + '%';
  ui.rfish.style.bottom = (r.f * 100) + '%'; ui.prog.style.height = (r.prog * 100) + '%';
  ui.reel.classList.toggle('shake', !inZ); ui.reelFoot.textContent = inZ ? 'держи рыбу в зоне' : 'рыба уходит!';
  // lure drifts with the fight, comes closer with progress
  const t = G.target, h = WATER[G.loc];
  const nearY = Math.min(1290, t.y + 140), nearX = t.x + 200;
  const tx = lerp(t.x, nearX, r.prog) + Math.sin(G.t * 1.7) * 60 * (1 - r.prog), ty = lerp(t.y, nearY, r.prog);
  G.lure.x = lerp(G.lure.x, tx, dt * 2); G.lure.y = clamp(lerp(G.lure.y, ty, dt * 2), h + 40, 1300);
  if (Math.random() < dt * 5) ripple(G.lure.x + rand(-20, 20), G.lure.y, depthScale(G.lure.y) * .45);
  if (Math.random() < dt * (inZ ? 2 : 6)) splash(G.lure.x, G.lure.y, depthScale(G.lure.y) * .3);
  if (r.prog >= 1) endReel(true); else if (r.prog <= 0) endReel(false);
}

// ---------- render: back (2D) ----------
function drawBg(loc, alpha) {
  const a = A['bg_' + loc], img = IMG['bg_' + loc], h = WATER[loc];
  ctx.globalAlpha = alpha;
  const sx = img.width / (img.width), top = h - a.y;            // source y of horizon
  ctx.drawImage(img, 0, 0, img.width, top, a.x, a.y, img.width, top);
  const step = 4;
  for (let y = h; y < H; y += step) {
    const k = (y - h) / (H - h), amp = 1.5 + k * 11;
    const off = Math.sin(y * .045 + G.t * 1.6) * amp + Math.sin(y * .113 - G.t * 2.4) * amp * .45;
    ctx.drawImage(img, 0, y - a.y, img.width, step + 1, a.x + off - 14, y, img.width + 28, step + 1);
  }
  ctx.globalAlpha = 1;
}
function renderBack() {
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  if (G.fade < 1 && G.prevLoc) drawBg(G.prevLoc, 1);
  drawBg(G.loc, G.fade < 1 ? EASE.io(G.fade) : 1);
  // glints
  ctx.globalCompositeOperation = 'lighter';
  for (const s of G.sparks) {
    const v = Math.max(0, Math.sin(G.t * s.sp + s.ph)) ** 6, r = (6 + 22 * v) * s.s * depthScale(s.y);
    if (v < .02) continue;
    ctx.globalAlpha = v * .9 * G.fade; ctx.fillStyle = G.loc === 'ruins' ? '#d9c2ff' : '#e9fbff';
    ctx.beginPath(); ctx.moveTo(s.x - r, s.y); ctx.lineTo(s.x, s.y - r * .18); ctx.lineTo(s.x + r, s.y); ctx.lineTo(s.x, s.y + r * .18); ctx.fill();
    ctx.beginPath(); ctx.moveTo(s.x, s.y - r * .6); ctx.lineTo(s.x + r * .1, s.y); ctx.lineTo(s.x, s.y + r * .6); ctx.lineTo(s.x - r * .1, s.y); ctx.fill();
  }
  ctx.globalAlpha = 1; ctx.globalCompositeOperation = 'source-over';
  // ripples
  for (const r of G.ripples) {
    const u = r.t / r.life, sc = r.s;
    ctx.strokeStyle = `rgba(255,255,255,${(1 - u) * .7})`; ctx.lineWidth = 4 * sc * (1 - u * .6);
    ctx.beginPath(); ctx.ellipse(r.x, r.y, 20 + 170 * u * sc, (20 + 170 * u * sc) * .28, 0, 0, 7); ctx.stroke();
  }
  // bobber in water
  const inWater = ['wait', 'hook', 'reel'].includes(G.state) || (G.state === 'cast' && !G.flight);
  if (inWater) drawBobber(G.lure.x, G.lure.y + G.bob * depthScale(G.lure.y), depthScale(G.lure.y));
  // fishing line
  if (rope.pts.length && !(R.usePrep && !R.mask)) {
    ctx.strokeStyle = 'rgba(245,240,225,.85)'; ctx.lineWidth = 2.6; ctx.lineJoin = 'round';
    ctx.beginPath(); ctx.moveTo(rope.pts[0].x, rope.pts[0].y);
    for (let i = 1; i < rope.pts.length - 1; i++) { const a = rope.pts[i], b = rope.pts[i + 1]; ctx.quadraticCurveTo(a.x, a.y, (a.x + b.x) / 2, (a.y + b.y) / 2); }
    const L = rope.pts[rope.pts.length - 1]; ctx.lineTo(L.x, L.y); ctx.stroke();
    if (!inWater) { const P = rope.pts[rope.pts.length - 2]; drawLure(L.x, L.y, Math.atan2(L.y - P.y, L.x - P.x), G.state === 'cast' ? .9 : 1, G.state === 'retrieve' ? G.retrieve.fish : G.state === 'card' ? G.fish : null); }
  }
  // drops
  ctx.fillStyle = G.loc === 'ruins' ? 'rgba(220,210,255,.9)' : 'rgba(235,250,255,.9)';
  for (const d of G.drops) { ctx.globalAlpha = 1 - d.t / d.life; ctx.beginPath(); ctx.arc(d.x, d.y, d.r, 0, 7); ctx.fill(); }
  ctx.globalAlpha = 1;
  // boat (foreground of the 2D layer)
  ctx.drawImage(IMG.boat, A.boat.x, A.boat.y);
}
function drawBobber(x, y, s) {
  ctx.save(); ctx.translate(x, y); ctx.scale(s * 1.6, s * 1.6);
  ctx.fillStyle = 'rgba(0,20,40,.25)'; ctx.beginPath(); ctx.ellipse(0, 3, 22, 6, 0, 0, 7); ctx.fill();
  ctx.lineWidth = 3; ctx.strokeStyle = '#1b1320';
  ctx.fillStyle = '#f7f3ea'; ctx.beginPath(); ctx.ellipse(0, -6, 11, 13, 0, 0, Math.PI); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#e2453c'; ctx.beginPath(); ctx.ellipse(0, -6, 11, 13, 0, Math.PI, 0); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#ffd04a'; ctx.fillRect(-2, -38, 4, 20); ctx.strokeRect(-2, -38, 4, 20);
  ctx.strokeStyle = 'rgba(255,255,255,.6)'; ctx.lineWidth = 2; ctx.beginPath(); ctx.ellipse(0, 1, 16, 4, 0, 0, Math.PI); ctx.stroke();
  ctx.restore();
}
function drawLure(x, y, ang, s, fish) {
  ctx.save(); ctx.translate(x, y); ctx.rotate(ang - Math.PI / 2); ctx.scale(s, s);
  if (fish) {
    // hangs from the hook by the mouth, tail down; thrashes (faster while being pulled out)
    const img = IMG[fish.id], k = fish.len * fish.size / img.width;
    const wig = Math.sin(G.t * (G.state === 'card' ? 7 : 16)) * (G.state === 'card' ? .18 : .38);
    ctx.rotate(Math.PI / 2 + wig);
    ctx.scale(1, 1 + Math.sin(G.t * 16 + 1) * .03);
    ctx.drawImage(img, -fish.mouth.x * img.width * k, -fish.mouth.y * img.height * k, img.width * k, img.height * k);
    ctx.restore(); return;
  }
  ctx.strokeStyle = '#3a2410'; ctx.lineWidth = 2.5;
  ctx.fillStyle = '#c8a24f'; ctx.beginPath(); ctx.ellipse(0, 8, 5, 9, 0, 0, 7); ctx.fill(); ctx.stroke();
  ctx.fillStyle = '#e04a3a'; ctx.beginPath(); ctx.arc(0, 0, 4, 0, 7); ctx.fill();
  const g = ctx.createLinearGradient(0, 14, 0, 60); g.addColorStop(0, '#b98ae8'); g.addColorStop(1, '#6a3fa8');
  ctx.fillStyle = g; ctx.beginPath(); ctx.moveTo(0, 14); ctx.quadraticCurveTo(18, 34, 2, 62); ctx.quadraticCurveTo(-14, 36, 0, 14); ctx.fill(); ctx.stroke();
  ctx.strokeStyle = '#d8d0c0'; ctx.lineWidth = 3; ctx.beginPath(); ctx.arc(-6, 22, 7, -1.2, 2.2); ctx.stroke();
  ctx.restore();
}

// ---------- render: front (WebGL rig) ----------
function renderFront() {
  gl.clearColor(0, 0, 0, 0); gl.clear(gl.COLOR_BUFFER_BIT);
  const sm = R.spriteM, bender = R.bender;
  const deformed = (x, y) => { const p = bender(x, y); return M.ap(sm, p[0], p[1]); };
  if (R.usePrep) {
    meshes.prep.draw(deformed, 1, R.mask);
    // crank & left hand live in prep space (spin group)
    const pm = R.prepM, ax = RIG.axle, k0 = RIG.knob0, d0x = k0.x - ax.x, d0y = k0.y - ax.y, q = RIG.crankQ;
    const c = Math.cos(G.crank), s = Math.sin(G.crank);
    const kx = ax.x + d0x * c + q.x * s, ky = ax.y + d0y * c + q.y * s;      // knob centre (prep doc)
    const dx = kx - k0.x, dy = ky - k0.y;
    if (G.armIn > .01) {
      // second hand (spin group): forearm swings from the elbow so the fist follows the crank knob
      const ar = A.arm_left, E = RIG.elbow, slide = (1 - EASE.out(G.armIn)) * 520;
      const hx = k0.x + dx, hy = k0.y + dy;
      const rot = Math.atan2(hy - E.y, hx - E.x) - Math.atan2(k0.y - E.y, k0.x - E.x);
      const r0 = M.ap(M.mul(M.mul(M.T(E.x, E.y), M.R(rot)), M.T(-E.x, -E.y)), k0.x, k0.y);
      const armM = M.mul(pm, M.mul(M.mul(M.T(E.x + hx - r0[0] + slide * .25, E.y + hy - r0[1] + slide), M.R(rot)), M.T(-E.x, -E.y)));
      meshes.arm.draw((x, y) => M.ap(armM, ar.x + x, ar.y + y), Math.min(1, G.armIn * 2.5));
    }
    const kn = A.crank_knob; meshes.knob.draw((x, y) => M.ap(pm, kn.x + x + dx, kn.y + y + dy));
    // crank arm: stretch from axle to knob (fake 3D)
    const ca = A.crank_arm, aA = RIG.armAxleLocal, aK = RIG.armKnobLocal;
    const vax = aK.x - aA.x, vay = aK.y - aA.y, la = Math.hypot(vax, vay), uax = vax / la, uay = vay / la;
    const vtx = kx - ax.x, vty = ky - ax.y, lt = Math.hypot(vtx, vty) || 1, utx = vtx / lt, uty = vty / lt;
    meshes.carm.draw((x, y) => {
      const rx = x - aA.x, ry = y - aA.y, a = (rx * uax + ry * uay) * lt / la, b = -rx * uay + ry * uax;
      return M.ap(pm, ax.x + utx * a - uty * b, ax.y + uty * a + utx * b);
    });
  } else {
    meshes.idle.draw(deformed);
  }
  if (G.debug) debugDraw();
}
function debugDraw() {
  ctx.setTransform(scale, 0, 0, scale, 0, 0);
  const dot = (p, c) => { ctx.fillStyle = c; ctx.beginPath(); ctx.arc(p[0], p[1], 14, 0, 7); ctx.fill(); };
  dot([RIG.pivot.x, RIG.pivot.y], '#f0f'); dot(R.tip, '#0ff');
  const rig = R.usePrep ? RIG.prep : RIG.idle; dot(M.ap(R.spriteM, rig.grip.x, rig.grip.y), '#ff0');
  dot(lureHangPos(), '#f80'); dot([RIG.axle.x, RIG.axle.y], '#0f0');
  ctx.fillStyle = '#fff'; ctx.font = '40px monospace';
  ctx.fillText(`${G.state} anim=${anim.name} bend=${(spring.a - anim.pose.rot).toFixed(1)}`, 40, H - 40);
}

// ---------- loop ----------
let last = 0;
function frame(ts) {
  const dt = Math.min(.033, (ts - last) / 1000 || .016); last = ts;
  update(dt); renderBack(); renderFront();
  requestAnimationFrame(frame);
}
Promise.all(Object.keys(A).map(load)).then(() => {
  resize();
  meshes = {
    idle: new Mesh(IMG.rod_idle, 44, 26),
    prep: new Mesh(IMG.rod_prep, 44, 26, RIG.prep.mask),
    arm: new Mesh(IMG.arm_left, 1, 1), knob: new Mesh(IMG.crank_knob, 1, 1), carm: new Mesh(IMG.crank_arm, 1, 1),
  };
  makeSparks(); renderStats(); loadStats(renderStats);
  R = evalRig(anim.update(0));
  document.getElementById('loading').remove();
  if (IS_TOUCH) document.getElementById('startScreen').classList.add('show');
  requestAnimationFrame(frame);
}).catch(e => { document.getElementById('loading').textContent = 'Ошибка загрузки: ' + e; });
window.__G = G;
