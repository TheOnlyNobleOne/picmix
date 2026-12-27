import { LOOKS, process, blur, blurNear, halve, plainDab, smartDab, fillHoles, pull, tapFill, fillGap, patchIn } from './engine.js';

const $ = id => document.getElementById(id);
const uid = () => Date.now().toString(36) + Math.random().toString(36).slice(2, 8);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

const MAX_LAYERS = 10;
// shortcut: photos are capped at 4096 px on the long side, the largest square canvas iOS allows. Tile the export to go bigger.
const FULL = 4096;
const PROXY = 1600; // editing and mask size, so sliders stay live
const MODES = {
  Normal: 'source-over', Multiply: 'multiply', Screen: 'screen', Overlay: 'overlay',
  'Soft Light': 'soft-light', 'Hard Light': 'hard-light', Darken: 'darken', Lighten: 'lighten',
  Dodge: 'color-dodge', Burn: 'color-burn', Difference: 'difference', Color: 'color', Luminosity: 'luminosity',
};
const NEUTRAL = { exposure: 0, contrast: 0, saturation: 0, warmth: 0 };

// doc is plain JSON. Pixels live in blobs under ids that are never rewritten, so undo is a list of JSON strings.
let doc = null, sel = null, tool = null, scope = 'layer';
let undo = [], redo = [], last = '';
const blobs = new Map(); // id -> { buf, type } for a photo, { m, w, h } for a mask
const px = new Map();    // photo id -> ImageData at proxy size
const cur = () => doc.layers.find(l => l.id === sel);
const alone = () => tool === 'cut' || tool === 'fix'; // the tools that show one photo upright, to paint on

// ---------- storage ----------
const req = r => new Promise((ok, no) => { r.onsuccess = () => ok(r.result); r.onerror = () => no(r.error); });
const done = t => new Promise((ok, no) => { t.oncomplete = ok; t.onabort = t.onerror = () => no(t.error); });
const range = pid => IDBKeyRange.bound([pid], [pid, []]);
const db = new Promise((ok, no) => {
  const r = indexedDB.open('strata', 1); // the app's first name; renaming this would lose saved projects
  r.onupgradeneeded = () => {
    r.result.createObjectStore('projects', { keyPath: 'id' });
    r.result.createObjectStore('blobs');
  };
  r.onsuccess = () => ok(r.result);
  r.onerror = () => no(r.error);
});
db.catch(() => toast('Projects can’t be saved in this browser. Is private browsing on?'));

let saveTimer, saving = Promise.resolve();
let thumb = '', behind = false; // the project's little picture, and whether it still has to catch up with a cut-out
function saveSoon() { clearTimeout(saveTimer); saveTimer = setTimeout(save, 600); }
/** Resolves true once everything up to now is stored. */
function save() {
  clearTimeout(saveTimer);
  saving = saving.then(write).then(() => true, e => {
    console.error(e);
    toast(e?.name === 'QuotaExceededError' ? 'Not saved: this phone is out of storage.' : 'Couldn’t save this project.');
    return false;
  });
  return saving;
}
async function write() {
  if (!doc) return;
  const d = JSON.parse(last), ids = new Set(d.layers.flatMap(l => l.mask ? [l.src, l.mask] : [l.src]));
  behind = !!thumb && alone() && !document.hidden; // drawing it between brush strokes would hold up the next one
  if (!behind) {
    const k = 320 / Math.max(d.w, d.h), c = canvas(d.w * k, d.h * k);
    compose(c.getContext('2d'), k, d);
    thumb = c.toDataURL();
  }
  const t = (await db).transaction(['projects', 'blobs'], 'readwrite'), end = done(t), store = t.objectStore('blobs');
  t.objectStore('projects').put({ id: d.id, updated: Date.now(), thumb, doc: d });
  store.getAllKeys(range(d.id)).onsuccess = e => {
    const have = new Set(e.target.result.map(key => key[1]));
    for (const id of ids) if (!have.has(id)) store.put(blobs.get(id), [d.id, id]);
    for (const id of have) if (!ids.has(id)) store.delete([d.id, id]);
  };
  await end;
}
addEventListener('visibilitychange', () => { if (document.hidden && doc) save(); });

// ---------- history ----------
function commit() {
  const now = JSON.stringify(doc);
  if (now === last) return;
  if (last) undo.push(last);
  if (undo.length > 30) undo.shift();
  last = now; redo = [];
  prune();
  while (undo.length && px.size > 20) { undo.shift(); prune(); } // every Remove leaves a whole photo behind for undo
  saveSoon(); strip(); render();
}
function step(from, to) {
  if (!from.length) return;
  to.push(last);
  last = from.pop();
  doc = JSON.parse(last);
  if (sel && !cur()) sel = doc.layers.at(-1).id;
  if (alone()) openCut(true);
  if (tool === 'crop') setTool(null);
  layout(); saveSoon(); strip(); panel(); render();
}
function prune() {
  const all = [...undo, ...redo, last].join();
  for (const m of [blobs, px]) for (const id of m.keys()) if (!all.includes(id)) m.delete(id);
  for (const [slot, v] of memo) if (!doc.layers.some(l => slot.endsWith(l.id))) { v.val.width = 0; memo.delete(slot); }
}

// ---------- pixels ----------
function canvas(w, h) {
  const c = document.createElement('canvas');
  c.width = Math.max(1, Math.round(w)); c.height = Math.max(1, Math.round(h));
  return c;
}
/** Decodes a stored photo, upright, with its long side at most max. */
async function decode({ buf, type }, max) {
  const url = URL.createObjectURL(new Blob([buf], { type })), img = new Image();
  try {
    img.src = url;
    await img.decode();
    const k = Math.min(1, max / Math.max(img.naturalWidth, img.naturalHeight));
    const c = canvas(img.naturalWidth * k, img.naturalHeight * k), x = c.getContext('2d', { willReadFrequently: true });
    x.imageSmoothingQuality = 'high';
    x.drawImage(img, 0, 0, c.width, c.height);
    return { c, x, w: img.naturalWidth, h: img.naturalHeight };
  } finally { URL.revokeObjectURL(url); }
}

const memo = new Map(); // one canvas per slot; the old one is emptied at once because iOS frees canvases late
function cached(slot, key, make) {
  const hit = memo.get(slot);
  if (hit?.key === key) return hit.val;
  if (hit) hit.val.width = 0;
  const val = make();
  memo.set(slot, { key, val });
  return val;
}
function drop() { for (const v of memo.values()) v.val.width = 0; memo.clear(); }
function alphaCanvas({ m, w, h }, feather) {
  const c = canvas(w, h), out = new ImageData(w, h), a = blur(m, w, h, feather);
  for (let i = 0; i < a.length; i++) out.data[i * 4 + 3] = a[i];
  c.getContext('2d').putImageData(out, 0, 0);
  return c;
}
const plain = l => l.look === 'None' && !Object.values(l.adj).some(Boolean);
/** Adjustments, look and mask applied to a layer's pixels. Overwrites data. */
function bake(l, data) {
  const c = canvas(data.width, data.height), x = c.getContext('2d');
  process(data.data, l.adj, l.look);
  x.putImageData(data, 0, 0);
  if (l.mask) {
    x.globalCompositeOperation = 'destination-in';
    x.imageSmoothingQuality = 'high';
    x.drawImage(cached('mask' + l.id, l.mask + l.feather, () => alphaCanvas(blobs.get(l.mask), l.feather)), 0, 0, c.width, c.height);
  }
  return c;
}
/** The photo at editing size, for process to overwrite. It is only copied when process has something to do. */
function own(l) {
  const d = px.get(l.src);
  return plain(l) ? d : new ImageData(new Uint8ClampedArray(d.data), d.width);
}
let rough = 0; // runs while "All layers" slides: every layer is then drawn from a half-size copy, so the picture keeps up
const halves = new Map(); // photo id -> its half-size ImageData, only while rough
function roughly() { clearTimeout(rough); rough = setTimeout(() => { rough = 0; halves.clear(); render(); }, 250); }
function half(l) {
  const { data, width, height } = px.get(l.src);
  if (!halves.has(l.src)) halves.set(l.src, halve(data, width, height));
  return new ImageData(halves.get(l.src).slice(), Math.max(1, width >> 1));
}
const baked = l => cached('bake' + l.id, JSON.stringify([l.src, l.mask, l.mask && l.feather, l.adj, l.look, !!rough]), () => bake(l, rough ? half(l) : own(l)));

function place(x, l, img, k) {
  x.save();
  x.imageSmoothingQuality = 'high';
  x.globalAlpha = l.opacity;
  x.globalCompositeOperation = MODES[l.blend];
  x.translate(l.x * k, l.y * k);
  x.rotate(l.rot);
  x.scale(l.flip ? -l.scale * k : l.scale * k, l.scale * k);
  x.drawImage(img, -l.w / 2, -l.h / 2, l.w, l.h);
  x.restore();
}
const compose = (x, k, d = doc) => { for (const l of d.layers) if (l.visible) place(x, l, baked(l), k); };

// ---------- stage ----------
const stage = $('stage'), frame = $('frame'), view = $('view'), vx = view.getContext('2d');
const dpr = () => Math.min(3, devicePixelRatio || 1);
let raf = 0, cssK = 1; // cssK: screen points per document pixel
let cam = { z: 1, x: 0, y: 0 }; // zoom on the whole picture, and how far its middle is from the middle of the stage

function layout() {
  if (!doc) return;
  const W = stage.clientWidth, H = stage.clientHeight;
  Object.assign(view.style, { width: W + 'px', height: H + 'px' });
  view.width = Math.round(W * dpr()); view.height = Math.round(H * dpr());
  frame.classList.toggle('doc', !alone());
  aim(); render();
}
/** Puts the frame where the zoomed picture is. The canvas always covers just the stage, however far in you are. */
function aim() {
  const W = stage.clientWidth, H = stage.clientHeight;
  let w = W, h = H, left = 0, top = 0;
  if (!alone()) {
    cssK = Math.min((W - 24) / doc.w, (H - 16) / doc.h) * cam.z;
    w = doc.w * cssK; h = doc.h * cssK;
    const mx = Math.max(0, (w - W + 24) / 2), my = Math.max(0, (h - H + 16) / 2);
    cam.x = clamp(cam.x, -mx, mx); cam.y = clamp(cam.y, -my, my);
    left = Math.round((W - w) / 2 + cam.x); top = Math.round((H - h) / 2 + cam.y);
  }
  Object.assign(frame.style, { width: w + 'px', height: h + 'px', left: left + 'px', top: top + 'px' });
  Object.assign(view.style, { left: -left + 'px', top: -top + 'px' });
}
new ResizeObserver(layout).observe(stage);

function render() { raf ||= requestAnimationFrame(() => { raf = 0; paint(); }); }
function paint() {
  if (!doc) return;
  vx.setTransform(1, 0, 0, 1, 0, 0);
  vx.clearRect(0, 0, view.width, view.height);
  $('sel').hidden = !sel || alone() || tool === 'crop';
  $('crop').hidden = tool !== 'crop';
  if (alone()) {
    if (cut.stale) reshade();
    const l = cur(), s = cut.s * dpr();
    vx.setTransform(l.flip ? -s : s, 0, 0, s, cut.x * dpr() + (l.flip ? cut.w * s : 0), cut.y * dpr());
    tool === 'cut' ? behindCut(l) : vx.drawImage(baked(l), 0, 0);
    vx.drawImage(cut.shade, 0, 0);
    return;
  }
  const k = cssK * dpr(), l = cur();
  vx.save();
  vx.translate(frame.offsetLeft * dpr(), frame.offsetTop * dpr());
  vx.beginPath(); vx.rect(0, 0, doc.w * k, doc.h * k); vx.clip();
  compose(vx, k);
  vx.restore();
  if (l) Object.assign($('sel').style, {
    left: l.x * cssK + 'px', top: l.y * cssK + 'px', width: l.w * l.scale * cssK + 'px', height: l.h * l.scale * cssK + 'px',
    transform: `translate(-50%, -50%) rotate(${l.rot}rad)`,
  });
  if (tool === 'crop') Object.assign($('crop').style, {
    left: crop.x * cssK + 'px', top: crop.y * cssK + 'px', width: crop.w * cssK + 'px', height: crop.h * cssK + 'px',
  });
}
/** The layers behind the one being cut out, where they will be. They are turned to suit the photo, which stays upright. */
function behindCut(l) {
  vx.save();
  vx.scale(cut.w / l.w, cut.h / l.h);
  vx.translate(l.w / 2, l.h / 2);
  vx.scale(1 / (l.flip ? -l.scale : l.scale), 1 / l.scale);
  vx.rotate(-l.rot);
  vx.translate(-l.x, -l.y);
  vx.beginPath(); vx.rect(0, 0, doc.w, doc.h); vx.clip();
  compose(vx, 1, { layers: doc.layers.slice(0, doc.layers.indexOf(l)) });
  vx.restore();
}
let flashTimer;
function flash() {
  $('sel').classList.add('on');
  clearTimeout(flashTimer);
  flashTimer = setTimeout(() => $('sel').classList.remove('on'), 900);
}

// ---------- gestures ----------
const pts = new Map();
const pos = e => { const r = stage.getBoundingClientRect(); return { x: e.clientX - r.left, y: e.clientY - r.top }; };
/** How the pair of fingers moved: centre before and after, zoom and twist. */
function pinch(a0, a1, b) {
  const d0 = Math.hypot(a0.x - b.x, a0.y - b.y) || 1, d1 = Math.hypot(a1.x - b.x, a1.y - b.y) || 1;
  return {
    c0: { x: (a0.x + b.x) / 2, y: (a0.y + b.y) / 2 }, c1: { x: (a1.x + b.x) / 2, y: (a1.y + b.y) / 2 },
    zoom: d1 / d0, turn: Math.atan2(a1.y - b.y, a1.x - b.x) - Math.atan2(a0.y - b.y, a0.x - b.x),
  };
}
// Blocked storage throws in Safari; snap then just starts on every time.
let snap = true, free = null; // free: where the fingers alone would have put the layer
try { snap = localStorage.snap !== 'off'; } catch {}
$('snap').ariaPressed = snap;
$('snap').onclick = () => {
  snap = !snap;
  try { localStorage.snap = snap ? 'on' : 'off'; } catch {}
  $('snap').ariaPressed = snap;
  toast(snap ? 'Snap on' : 'Snap off');
};
/** Puts the layer where the fingers want it, pulled in when it is close to straight, centred or flush with a side. */
function settle(l, turning) {
  const square = Math.round(free.rot / (Math.PI / 2)) * Math.PI / 2;
  if (turning) l.rot = snap && Math.abs(free.rot - square) < .05 ? square : free.rot;
  const c = Math.abs(Math.cos(l.rot)), s = Math.abs(Math.sin(l.rot)), w = l.w * l.scale / 2, h = l.h * l.scale / 2, reach = 6 / cssK;
  const x = snap && pull(free.x, w * c + h * s, doc.w, reach), y = snap && pull(free.y, w * s + h * c, doc.h, reach);
  l.x = x ? x[0] : free.x; l.y = y ? y[0] : free.y;
  $('gx').hidden = !x; $('gy').hidden = !y;
  if (x) $('gx').style.left = x[1] * cssK + 'px';
  if (y) $('gy').style.top = y[1] * cssK + 'px';
  render();
}
stage.addEventListener('pointerdown', e => {
  if (!doc || pts.size === 2) return;
  stage.setPointerCapture(e.pointerId);
  const p = pos(e);
  pts.set(e.pointerId, p);
  if (pts.size === 1) free = null;
  if (alone()) pts.size === 1 ? strokeStart(p) : strokeStop(true);
  else if (tool === 'crop') { if (pts.size === 1) cropStart(p); }
  else flash();
});
stage.addEventListener('pointermove', e => {
  const a0 = pts.get(e.pointerId);
  if (!a0) return;
  const a1 = pos(e), b = [...pts].find(([id]) => id !== e.pointerId)?.[1];
  pts.set(e.pointerId, a1);
  if (tool === 'crop') { if (!b) cropMove(a1); return render(); }
  if (alone()) {
    if (!b) return strokeMove(a1);
    const { c0, c1, zoom } = pinch(a0, a1, b), s = clamp(cut.s * zoom, cut.fit * .5, cut.fit * 14), z = s / cut.s;
    cut.x = c1.x + z * (cut.x - c0.x); cut.y = c1.y + z * (cut.y - c0.y); cut.s = s;
    return render();
  }
  const l = cur();
  if (!l) { // nothing selected: the whole picture moves
    const { c0, c1, zoom } = b ? pinch(a0, a1, b) : { c0: a0, c1: a1, zoom: 1 }, z = clamp(cam.z * zoom, 1, 10) / cam.z;
    const X = stage.clientWidth / 2, Y = stage.clientHeight / 2;
    cam = { z: cam.z * z, x: c1.x - X + z * (cam.x - c0.x + X), y: c1.y - Y + z * (cam.y - c0.y + Y) };
    aim(); return render();
  }
  flash();
  if (free?.l !== l) free = { l, x: l.x, y: l.y, rot: l.rot };
  if (!b) { free.x += (a1.x - a0.x) / cssK; free.y += (a1.y - a0.y) / cssK; return settle(l); }
  const { c0, c1, zoom, turn } = pinch(a0, a1, b), s = clamp(l.scale * zoom, .02, 20), z = s / l.scale;
  const ox = frame.offsetLeft, oy = frame.offsetTop;
  const dx = free.x - (c0.x - ox) / cssK, dy = free.y - (c0.y - oy) / cssK, cos = Math.cos(turn) * z, sin = Math.sin(turn) * z;
  free.x = (c1.x - ox) / cssK + dx * cos - dy * sin;
  free.y = (c1.y - oy) / cssK + dx * sin + dy * cos;
  l.scale = s; free.rot += turn;
  settle(l, true);
});
const lift = e => {
  if (!pts.delete(e.pointerId) || pts.size) return;
  $('gx').hidden = $('gy').hidden = true;
  if (alone()) strokeStop(e.type === 'pointercancel');
  else if (tool !== 'crop') commit();
};
stage.addEventListener('pointerup', lift);
stage.addEventListener('pointercancel', lift);
// Safari zooms the page on a pinch even with touch-action set.
addEventListener('gesturestart', e => e.preventDefault());

// ---------- cut out ----------
const cut = { brush: 'Smart', keep: true, size: 24, range: 40, m: null, w: 0, h: 0, photo: null, shade: null, stale: null, x: 0, y: 0, s: 1, fit: 1 };
let stroke = null;
const smart = () => tool === 'cut' && cut.brush === 'Smart', magic = () => tool === 'cut' && cut.brush === 'Magic';
const paints = () => tool === 'fix' || cut.keep ? 255 : 0;

/** A copy of the layer's cut-out at w x h. Remove can leave a photo's editing copy one pixel off the size its cut-out was made for. */
function maskAt(l, w, h) {
  const old = l.mask && blobs.get(l.mask);
  return !old ? null : old.w === w && old.h === h ? old.m.slice()
    : Uint8Array.from({ length: w * h }, (_, i) => old.m[((i / w | 0) * old.h / h | 0) * old.w + (i % w * old.w / w | 0)]);
}
function openCut(sameView) {
  const l = cur(), { width: w, height: h } = px.get(l.src);
  if (cut.shade) cut.shade.width = 0;
  Object.assign(cut, { w, h, m: null, photo: null, shade: canvas(w, h) });
  if (tool === 'cut') {
    cut.m = maskAt(l, w, h); cut.photo = own(l);
    process(cut.photo.data, l.adj, l.look);
  }
  if (!sameView) {
    cut.s = cut.fit = Math.min((stage.clientWidth - 24) / w, (stage.clientHeight - 16) / h);
    cut.x = (stage.clientWidth - w * cut.s) / 2; cut.y = (stage.clientHeight - h * cut.s) / 2;
  }
  shade(whole());
}
const join = (a, b) => a ? { x0: Math.min(a.x0, b.x0), y0: Math.min(a.y0, b.y0), x1: Math.max(a.x1, b.x1), y1: Math.max(a.y1, b.y1) } : b;
/** Has box b painted again with the next frame. */
function shade(b) {
  if (b.x0 <= b.x1 && b.y0 <= b.y1) cut.stale = join(cut.stale, b);
  render();
}
const GHOST = .2; // how much still shows of what is cut away, so it can be found and painted back
/** Paints the photo as cut out so far, or the colour over what Remove will take out, wherever that changed. */
function reshade() {
  const { m, w, h, photo } = cut, fix = tool === 'fix', x = cut.shade.getContext('2d');
  const b = m && !fix ? blurNear(m, w, h, cut.stale, cur().feather) : { ...cut.stale, a: null };
  cut.stale = null;
  if (!m) return fix ? x.clearRect(0, 0, w, h) : x.putImageData(photo, 0, 0);
  const bw = b.x1 - b.x0 + 1, out = new ImageData(bw, b.y1 - b.y0 + 1), o = new Uint32Array(out.data.buffer);
  if (fix) for (let j = 0; j < o.length; j++) o[j] = m[((j / bw | 0) + b.y0) * w + j % bw + b.x0] * .65 + .5 << 24 | 0x5c8aff; // orange, blue byte first
  else {
    const p = new Uint32Array(photo.data.buffer), alpha = Uint8Array.from({ length: 256 }, (_, v) => 255 * GHOST + v * (1 - GHOST) + .5);
    for (let y = b.y0, j = 0; y <= b.y1; y++) for (let i = y * w + b.x0, end = i + bw; i < end; i++, j++) {
      const v = p[i], a = v >>> 24;
      o[j] = (a === 255 ? alpha[b.a[j]] : alpha[b.a[j]] * a / 255 + .5) << 24 | v & 0xffffff;
    }
  }
  x.putImageData(out, b.x0, b.y0);
}
const whole = () => ({ x0: 0, y0: 0, x1: cut.w - 1, y1: cut.h - 1 });

function strokeStart(p) {
  stroke = { before: cut.m?.slice() ?? null, box: null, from: p, far: 0 };
  if (magic()) return; // waits for the finger to lift, in case it is the start of a pinch
  if (!cut.m) { cut.m = blank(); shade(whole()); }
  dab(p);
}
const blank = () => new Uint8Array(cut.w * cut.h).fill(255 - paints());
/** Where a point on the stage is in the photo. */
function spot(p) {
  const across = (p.x - cut.x) / cut.s;
  return { x: cur().flip ? cut.w - across : across, y: (p.y - cut.y) / cut.s };
}
function strokeMove(p) {
  if (!stroke) return;
  const { from } = stroke, d = Math.hypot(p.x - from.x, p.y - from.y), gap = cut.size / (smart() ? 2.5 : 5);
  if (magic()) { stroke.far = Math.max(stroke.far, d); return; }
  showRing(p);
  if (d < gap) return;
  for (let t = gap; t <= d; t += gap) dab({ x: from.x + (p.x - from.x) * t / d, y: from.y + (p.y - from.y) * t / d });
  stroke.from = p; stroke.far += d;
}
function dab(p) {
  const { x, y } = spot(p), r = cut.size / cut.s, val = paints();
  const b = smart() ? smartDab(cut.m, px.get(cur().src).data, cut.w, cut.h, x, y, r, val) : plainDab(cut.m, cut.w, cut.h, x, y, r, val);
  shade(b); showRing(p);
  if (b.x0 <= b.x1 && b.y0 <= b.y1) stroke.box = join(stroke.box, b);
}
/** Ends a stroke. If a second finger landed right away it was a pinch, so the first dabs are taken back. */
function strokeStop(pinching) {
  $('ring').hidden = true;
  if (!stroke) return;
  const { before, box, far, from } = stroke;
  stroke = null;
  if (magic()) {
    if (pinching || far > 12) return;
    const { x, y } = spot(from), b = tapFill(cut.m ??= blank(), px.get(cur().src).data, cut.w, cut.h, x, y, cut.range, paints());
    if (b.x0 > b.x1) { cut.m = before; return; }
    fillHoles(cut.m, cut.w, b, paints(), 64); shade(whole());
    return setMask(cut.m.slice());
  }
  if (!box || (pinching && far < 24)) { cut.m = before; return shade(whole()); }
  if (tool === 'fix') return panel();
  if (smart()) { fillHoles(cut.m, cut.w, box, paints(), (cut.size / cut.s) ** 2 * .5); shade(box); }
  setMask(cut.m.slice());
}
function setMask(m) {
  const id = m && uid();
  if (m) blobs.set(id, { m, w: cut.w, h: cut.h });
  cur().mask = id;
  commit(); panel();
}
function showRing(p) {
  $('ring').hidden = false;
  Object.assign($('ring').style, { left: p.x + 'px', top: p.y + 'px', width: cut.size * 2 + 'px', height: cut.size * 2 + 'px' });
}

// ---------- remove ----------
/** Replaces the painted part of the photo with what is around it, at full size, as a new photo. */
async function removeObject() {
  const l = cur(), { w, h, m } = cut, { data } = px.get(l.src), shown = maskAt(l, w, h);
  let x0 = w, y0 = h, x1 = -1, y1 = -1, full;
  for (let i = 0; i < m.length; i++) if (m[i]) { const x = i % w, y = i / w | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  if (x1 < 0) return;
  const pad = Math.max(48, x1 - x0, y1 - y0);
  x0 = Math.max(0, x0 - pad); y0 = Math.max(0, y0 - pad); x1 = Math.min(w, x1 + pad + 1); y1 = Math.min(h, y1 + pad + 1);
  const bw = x1 - x0, bh = y1 - y0, part = new Uint8ClampedArray(bw * bh * 4), gap = new Uint8Array(bw * bh);
  for (let y = 0; y < bh; y++) {
    const i = (y + y0) * w + x0;
    part.set(data.subarray(i * 4, (i + bw) * 4), y * bw * 4);
    for (let x = 0; x < bw; x++) gap[y * bw + x] = m[i + x] ? 1 : shown && shown[i + x] < 255 ? 2 : 0;
  }
  pts.clear();
  $('editor').inert = true;
  toast('Removing…', true);
  await new Promise(ok => setTimeout(ok, 50)); // lets the message appear first
  try {
    const fill = fillGap(part, bw, bh, gap);
    if (!fill) return toast('That’s too much to fill. Leave more of the photo around it.');
    drop(); // the full-size copy needs the room
    full = await decode(blobs.get(l.src), FULL);
    const kx = full.c.width / w, ky = full.c.height / h, X = Math.round(x0 * kx), Y = Math.round(y0 * ky);
    const d = full.x.getImageData(X, Y, Math.round(x1 * kx) - X, Math.round(y1 * ky) - Y);
    patchIn(d.data, d.width, d.height, fill);
    full.x.putImageData(d, X, Y);
    // shortcut: every Remove saves the photo as a JPEG again, which loses a trace of detail. Store only the patch if that ever shows.
    const blob = await new Promise(ok => full.c.toBlob(ok, clearIn(data) ? 'image/png' : 'image/jpeg', .95));
    if (!blob) throw new Error('toBlob returned nothing');
    full.c.width = 0;
    const src = uid(), rec = { buf: await blob.arrayBuffer(), type: blob.type }, { c, x } = await decode(rec, PROXY);
    blobs.set(src, rec); px.set(src, x.getImageData(0, 0, c.width, c.height));
    c.width = 0;
    l.src = src;
    commit(); openCut(true); panel(); toast('');
  } catch (e) { console.error(e); toast('Couldn’t remove that. Try a smaller area.'); render(); }
  finally { $('editor').inert = false; if (full) full.c.width = 0; }
}

// ---------- crop ----------
// shortcut: a crop can only be widened again with undo. Keep the uncropped size in doc if that is missed.
const RATIOS = { Free: 0, '1:1': 1, '4:5': 4 / 5, '5:4': 5 / 4, '9:16': 9 / 16, '16:9': 16 / 9, '3:4': 3 / 4, '4:3': 4 / 3 };
let crop = null;
function setRatio(name) {
  const q = RATIOS[name] || doc.w / doc.h, w = Math.min(doc.w, doc.h * q), h = w / q;
  crop = { ratio: name, x: (doc.w - w) / 2, y: (doc.h - h) / 2, w, h };
  render();
}
function cropStart(p) {
  const x = (p.x - frame.offsetLeft) / cssK, y = (p.y - frame.offsetTop) / cssK, near = 32 / cssK;
  const corners = [[0, 0], [1, 0], [0, 1], [1, 1]].map(([a, b]) => ({ a, b, d: Math.hypot(x - crop.x - a * crop.w, y - crop.y - b * crop.h) }));
  const best = corners.sort((m, n) => m.d - n.d)[0];
  crop.grab = { x, y, start: { ...crop }, corner: best.d < near ? best : null };
}
function cropMove(p) {
  const x = (p.x - frame.offsetLeft) / cssK, y = (p.y - frame.offsetTop) / cssK, { start: s, corner: c } = crop.grab;
  const dx = x - crop.grab.x, dy = y - crop.grab.y;
  if (!c) { crop.x = clamp(s.x + dx, 0, doc.w - s.w); crop.y = clamp(s.y + dy, 0, doc.h - s.h); return; }
  const q = RATIOS[crop.ratio], min = Math.min(doc.w, doc.h) * .08;
  const roomW = c.a ? doc.w - s.x : s.x + s.w, roomH = c.b ? doc.h - s.y : s.y + s.h;
  let w = clamp(s.w + (c.a ? dx : -dx), min, roomW), h = clamp(s.h + (c.b ? dy : -dy), min, roomH);
  if (q) { w = Math.min(Math.max(w, h * q), roomW, roomH * q); h = w / q; }
  crop.w = w; crop.h = h;
  crop.x = c.a ? s.x : s.x + s.w - w; crop.y = c.b ? s.y : s.y + s.h - h;
}
function applyCrop() {
  for (const l of doc.layers) { l.x -= crop.x; l.y -= crop.y; }
  doc.w = Math.max(1, Math.round(crop.w)); doc.h = Math.max(1, Math.round(crop.h));
  setTool(null);
  commit();
}

// ---------- panels ----------
const targets = () => scope === 'all' ? doc.layers : [cur()];
function el(tag, props = {}, ...kids) {
  const n = Object.assign(document.createElement(tag), props);
  n.append(...kids);
  return n;
}
function choices(cls, label, names, get, set) {
  const box = el('div', { className: cls, role: 'group', ariaLabel: label });
  const mark = () => [...box.children].forEach(b => b.ariaPressed = String(b.value === get()));
  box.append(...names.map(name => el('button', { value: name, textContent: name, onclick: () => { set(name); mark(); } })));
  mark();
  return box;
}
function slider(label, min, max, get, set, end = commit) {
  const out = el('output'), i = el('input', { type: 'range', min, max });
  i.value = get(); out.textContent = i.value;
  i.oninput = () => { set(+i.value); out.textContent = i.value; render(); };
  i.onchange = end;
  return el('label', { className: 'slider' }, el('span', { textContent: label }), i, out);
}
const scopeSwitch = () => choices('seg', 'Apply to', ['This layer', 'All layers'],
  () => scope === 'all' ? 'All layers' : 'This layer', v => scope = v === 'All layers' ? 'all' : 'layer');
const button = (text, onclick, className = 'quiet', disabled = false) => el('button', { textContent: text, onclick, className, disabled });

const PANELS = {
  blend: () => [
    choices('chips', 'Blend mode', Object.keys(MODES), () => cur().blend, v => { cur().blend = v; commit(); }),
    slider('Opacity', 0, 100, () => Math.round(cur().opacity * 100), v => cur().opacity = v / 100),
  ],
  adjust: () => [
    el('div', { className: 'row' }, scopeSwitch(), button('Reset', () => { for (const l of targets()) l.adj = { ...NEUTRAL }; commit(); panel(); })),
    ...Object.keys(NEUTRAL).map(k => slider(k[0].toUpperCase() + k.slice(1), -100, 100, () => cur().adj[k], v => { for (const l of targets()) l.adj[k] = v; if (scope === 'all') roughly(); })),
  ],
  looks: () => {
    const row = choices('chips looks', 'Look', Object.keys(LOOKS), () => cur().look, v => { for (const l of targets()) l.look = v; commit(); });
    const src = px.get(cur().src), small = canvas(136, 136), x = small.getContext('2d', { willReadFrequently: true });
    const full = canvas(src.width, src.height), side = Math.min(src.width, src.height);
    full.getContext('2d').putImageData(src, 0, 0);
    x.drawImage(full, (src.width - side) / 2, (src.height - side) / 2, side, side, 0, 0, 136, 136);
    full.width = 0;
    for (const b of row.children) b.prepend(bake({ adj: cur().adj, look: b.value }, x.getImageData(0, 0, 136, 136)));
    return [scopeSwitch(), row];
  },
  cut: () => [
    el('p', { className: 'hint', textContent: magic() ? 'Tap a plain area, like a sky. Raise Range to take in more.' : cur().mask ? 'Pinch with two fingers to zoom in.' : 'Paint over what you want to keep.' }),
    el('div', { className: 'row' },
      choices('seg', 'Brush', ['Smart', 'Plain', 'Magic'], () => cut.brush, v => { cut.brush = v; if (v === 'Magic') cut.keep = false; panel(); }),
      choices('seg', 'Brush action', ['Keep', 'Erase'], () => cut.keep ? 'Keep' : 'Erase', v => cut.keep = v === 'Keep')),
    magic() ? slider('Range', 5, 150, () => cut.range, v => cut.range = v, null) : slider('Size', 6, 80, () => cut.size, v => cut.size = v, null),
    slider('Feather', 0, 40, () => cur().feather, v => { cur().feather = v; shade(whole()); }),
    el('div', { className: 'row end' },
      button('Invert', () => { setMask(cut.m.map(v => 255 - v)); openCut(true); }, 'quiet', !cur().mask),
      button('Reset', () => { setMask(null); openCut(true); }, 'quiet', !cur().mask),
      button('Done', () => setTool(null), 'primary')),
  ],
  fix: () => [
    el('p', { className: 'hint', textContent: 'Paint over what you want gone, a little past its edges.' }),
    slider('Size', 6, 80, () => cut.size, v => cut.size = v, null),
    el('div', { className: 'row end' },
      button('Clear', () => { openCut(true); panel(); render(); }, 'quiet', !cut.m),
      button('Done', () => setTool(null)),
      button('Remove', removeObject, 'primary', !cut.m)),
  ],
  crop: () => [
    choices('chips', 'Shape', Object.keys(RATIOS), () => crop.ratio, setRatio),
    el('div', { className: 'row end' }, button('Cancel', () => setTool(null)), button('Apply', applyCrop, 'primary')),
  ],
};
function panel() {
  const scroll = $('panel').querySelector('.chips')?.scrollLeft;
  const t = sel || tool === 'crop' ? tool : null; // the other tools work on a layer
  $('panel').replaceChildren(...(t ? PANELS[t]() : []));
  $('panel').hidden = !t;
  if (scroll) $('panel').querySelector('.chips')?.scrollTo(scroll, 0);
  for (const b of $('tools').children) { b.ariaPressed = String(b.dataset.tool === t); b.disabled = !sel && b.dataset.tool !== 'crop'; }
  $('zoom').ariaPressed = String(!sel);
  $('zoom').disabled = alone() || tool === 'crop';
  $('layers').hidden = alone() || tool === 'crop';
  $('layers').querySelector('[aria-pressed=true]')?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
}
function setTool(t) {
  const painted = alone();
  tool = t; cut.m = cut.photo = null;
  if (painted && !alone()) { strip(); if (behind) saveSoon(); } // both wait while a photo is shown by itself
  if (t === 'crop') { cam = { z: 1, x: 0, y: 0 }; setRatio('Free'); }
  $('panel').replaceChildren();
  panel(); layout();
  if (alone()) openCut();
  render();
}
$('tools').onclick = e => { const t = e.target.closest('button')?.dataset.tool; if (t) setTool(t === tool ? null : t); };

// ---------- layers ----------
const icon = name => { const t = document.createElement('template'); t.innerHTML = `<svg class="i"><use href="#i-${name}"/></svg>`; return t.content.firstChild; };
function strip() {
  $('undo').disabled = !undo.length; $('redo').disabled = !redo.length;
  if (alone()) return; // the row is out of sight, and its pictures take a while
  $('layers').replaceChildren(...doc.layers.map((l, i) => {
    const img = baked(l), k = 112 / Math.max(img.width, img.height), c = canvas(img.width * k, img.height * k), on = l.id === sel;
    const x = c.getContext('2d');
    if (l.flip) x.setTransform(-1, 0, 0, 1, c.width, 0);
    x.drawImage(img, 0, 0, c.width, c.height);
    const b = el('button', {
      className: l.visible ? '' : 'off', ariaPressed: String(on),
      ariaLabel: `Layer ${i + 1}${l.visible ? '' : ', hidden'}${on ? ', options' : ''}`,
      onclick: () => { if (l.id === sel) return openMenu(); pick(l.id); flash(); },
    }, c);
    if (on) b.append(el('span', { className: 'more' }, icon('more')));
    return b;
  }));
  if (doc.layers.length < MAX_LAYERS) $('layers').append(el('button', { ariaLabel: 'Add photos', onclick: () => $('file').click() }, icon('plus')));
}
// Hold a layer's picture, then slide it along the row to change what is in front. A quick swipe still scrolls the row.
const row = $('layers'), SLOT = 66; // one picture and the gap beside it
let held = null;
row.addEventListener('pointerdown', e => {
  if (!e.isPrimary) return;
  letGo();
  const b = e.target.closest('[aria-pressed]');
  if (!b || e.button) return;
  const from = [...row.children].indexOf(b);
  held = { b, from, at: from, x: e.clientX, x0: e.clientX, y0: e.clientY, scroll: row.scrollLeft, timer: setTimeout(pickUp, 250, e.pointerId) };
});
row.addEventListener('pointermove', e => {
  if (!held || !e.isPrimary) return;
  held.x = e.clientX;
  const far = Math.hypot(e.clientX - held.x0, e.clientY - held.y0) > 6;
  if (!held.up) {
    if (!far) return;
    if (e.pointerType !== 'mouse') return letGo(); // a swipe
    pickUp(e.pointerId);
  }
  held.far ||= far;
  slide();
});
row.addEventListener('pointerup', e => { if (e.isPrimary) letGo(); });
row.addEventListener('pointercancel', e => { if (e.isPrimary) letGo(); });
row.addEventListener('touchmove', e => { if (held?.up) e.preventDefault(); }, { passive: false }); // or the row would scroll instead
function pickUp(pointer) {
  clearTimeout(held.timer);
  held.up = true;
  held.b.setPointerCapture(pointer);
  held.b.classList.add('held');
  requestAnimationFrame(creep);
}
/** Keeps a long row scrolling while the finger waits at either end. */
function creep() {
  if (!held?.up) return;
  if (!doc || !held.b.isConnected) { held = null; return; }
  if (held.far) {
    const { left, right } = row.getBoundingClientRect();
    row.scrollLeft += held.x < left + 40 ? -6 : held.x > right - 90 ? 6 : 0;
    slide();
  }
  requestAnimationFrame(creep);
}
function slide() {
  const { b, from } = held, dx = clamp(held.x - held.x0 + row.scrollLeft - held.scroll, -from * SLOT, (doc.layers.length - 1 - from) * SLOT);
  const to = from + Math.round(dx / SLOT);
  b.style.translate = dx - (to - from) * SLOT + 'px';
  if (to === held.at) return;
  doc.layers.splice(to, 0, doc.layers.splice(held.at, 1)[0]);
  // The neighbours step over it: taking the held picture itself out of the page would end the touch.
  for (; held.at < to; held.at++) b.before(b.nextElementSibling);
  for (; held.at > to; held.at--) b.after(b.previousElementSibling);
  render();
}
function letGo() {
  if (!held) return;
  const { b, from, at, far, timer } = held;
  held = null;
  clearTimeout(timer);
  b.classList.remove('held');
  if (far) at === from ? strip() : commit(); // both put in new buttons, so letting go doesn't count as a tap
}
function pick(id) { sel = id; strip(); panel(); render(); toast(id ? '' : 'No layer selected. Pinch to zoom, drag to look around.'); }
let was = null; // the layer to go back to
$('zoom').onclick = () => {
  if (!sel) { pick((doc.layers.find(l => l.id === was) ?? doc.layers.at(-1)).id); return flash(); }
  was = sel;
  pick(null);
};
function openMenu() {
  const l = cur(), i = doc.layers.indexOf(l), n = doc.layers.length;
  const move = to => () => { doc.layers.splice(i, 1); doc.layers.splice(to, 0, l); };
  const act = (text, fn, disabled, cls = '') => button(text, () => { $('menu').close(); fn(); commit(); panel(); }, cls, disabled);
  $('menu').firstElementChild.replaceChildren(
    act('Bring forward', move(i + 1), i === n - 1),
    act('Send backward', move(i - 1), i === 0),
    act(l.visible ? 'Hide' : 'Show', () => l.visible = !l.visible),
    // Mirrored as seen on screen, so a tilted photo leans the other way. Top to bottom is the same mirror plus half a turn.
    act('Flip horizontal', () => { l.flip = !l.flip; l.rot = -l.rot; }),
    act('Flip vertical', () => { l.flip = !l.flip; l.rot = Math.PI - l.rot; }),
    act('Duplicate', () => {
      const twin = { ...structuredClone(l), id: uid(), x: l.x + doc.w * .04, y: l.y + doc.w * .04 };
      doc.layers.splice(i + 1, 0, twin); sel = twin.id;
    }, n === MAX_LAYERS),
    act('Delete layer', () => { doc.layers.splice(i, 1); sel = doc.layers[Math.max(0, i - 1)].id; }, n === 1, 'danger'),
  );
  $('menu').showModal();
}
for (const d of document.querySelectorAll('dialog')) d.addEventListener('click', e => { if (e.target === d) d.close(); });

// ---------- adding photos ----------
$('new').onclick = $('first').onclick = () => $('file').click();
$('file').onchange = async () => {
  const files = [...$('file').files], room = MAX_LAYERS - (doc?.layers.length ?? 0), target = doc;
  $('file').value = '';
  if (!files.length) return;
  toast('Opening…', true);
  const got = [];
  let failed = 0;
  for (const f of files.slice(0, room)) {
    try {
      const rec = { buf: await f.arrayBuffer(), type: f.type }, { c, x, w, h } = await decode(rec, PROXY), k = Math.min(1, FULL / Math.max(w, h));
      got.push({ rec, data: x.getImageData(0, 0, c.width, c.height), w: Math.round(w * k), h: Math.round(h * k) });
      c.width = 0;
    } catch (e) { console.error(e); failed++; }
  }
  toast(failed ? 'Some files couldn’t be opened as photos.' : files.length > room ? `A project holds ${MAX_LAYERS} photos, so the rest were left out.` : '');
  if (!got.length || doc !== target) return;
  if (!doc) { reset(); doc = { id: uid(), w: got[0].w, h: got[0].h, layers: [] }; }
  for (const { rec, data, w, h } of got) {
    const src = uid(), id = uid();
    blobs.set(src, rec); px.set(src, data);
    doc.layers.push({
      id, src, w, h, mask: null, feather: 1, x: doc.w / 2, y: doc.h / 2, scale: Math.min(doc.w / w, doc.h / h), rot: 0,
      visible: true, opacity: 1, blend: 'Normal', adj: { ...NEUTRAL }, look: 'None',
    });
    sel = id;
  }
  if (!target) showEditor();
  commit(); panel(); flash();
  navigator.storage?.persist?.(); // asks the browser not to clear projects
};

// ---------- screens ----------
function reset() {
  undo = []; redo = []; last = ''; tool = null; doc = null; cam = { z: 1, x: 0, y: 0 }; thumb = ''; behind = false;
  blobs.clear(); px.clear();
  drop();
}
function showEditor() { $('home').hidden = true; $('editor').hidden = false; panel(); layout(); }
async function openProject(id) {
  toast('Opening…', true);
  try {
    const t = (await db).transaction(['projects', 'blobs']), store = t.objectStore('blobs');
    const [p, keys, vals] = await Promise.all([req(t.objectStore('projects').get(id)), req(store.getAllKeys(range(id))), req(store.getAll(range(id)))]);
    reset();
    keys.forEach((k, i) => blobs.set(k[1], vals[i]));
    for (const src of new Set(p.doc.layers.map(l => l.src))) {
      const { c, x } = await decode(blobs.get(src), PROXY);
      px.set(src, x.getImageData(0, 0, c.width, c.height));
      c.width = 0;
    }
    doc = p.doc; last = JSON.stringify(doc); sel = doc.layers.at(-1).id;
    strip(); showEditor(); toast('');
  } catch (e) { console.error(e); reset(); toast('Couldn’t open that project.'); }
}
$('back').onclick = async () => {
  if (alone() || tool === 'crop') setTool(null);
  if (!await save() && !confirm('The latest changes aren’t saved. Leave anyway?')) return;
  reset();
  $('editor').hidden = true; $('home').hidden = false;
  home();
};
async function home() {
  const all = (await req((await db).transaction('projects').objectStore('projects').getAll())).sort((a, b) => b.updated - a.updated);
  $('list').replaceChildren(...all.map(p => {
    const when = new Date(p.updated).toLocaleString([], { month: 'short', day: 'numeric', hour: 'numeric', minute: '2-digit' });
    const del = el('button', { className: 'del', ariaLabel: `Delete project from ${when}`, onclick: () => remove(p.id) }, icon('del'));
    return el('div', { className: 'card' }, el('button', { className: 'open', ariaLabel: `Open project from ${when}`, onclick: () => openProject(p.id) }, el('img', { src: p.thumb, alt: '' }), el('time', { textContent: when })), del);
  }));
  $('list').hidden = $('new').hidden = !all.length;
  $('empty').hidden = !!all.length;
}
async function remove(id) {
  if (!confirm('Delete this project? This can’t be undone.')) return;
  const t = (await db).transaction(['projects', 'blobs'], 'readwrite'), end = done(t);
  t.objectStore('projects').delete(id); t.objectStore('blobs').delete(range(id));
  await end.catch(() => toast('Couldn’t delete that project.'));
  home();
}
$('undo').onclick = () => { if (tool === 'fix' && cut.m) { openCut(true); panel(); render(); } else step(undo, redo); }; // paint goes first
$('redo').onclick = () => step(redo, undo);

let toastTimer;
function toast(text, stay) {
  clearTimeout(toastTimer);
  $('toast').textContent = text;
  if (text && !stay) toastTimer = setTimeout(() => $('toast').textContent = '', 4000);
}

// ---------- export ----------
let file = null;
const clearIn = d => { for (let i = 3; i < d.length; i += 4) if (d[i] < 250) return true; return false; };
async function flatten() {
  const c = canvas(doc.w, doc.h), x = c.getContext('2d', { willReadFrequently: true });
  for (const l of doc.layers) {
    if (!l.visible) continue;
    // One photo at a time, with the editing copies let go: all of them together would run an iPhone out of canvas memory.
    drop();
    const p = await decode(blobs.get(l.src), FULL), img = bake(l, p.x.getImageData(0, 0, p.c.width, p.c.height));
    p.c.width = 0;
    place(x, l, img, 1);
    img.width = 0;
  }
  let clear = false;
  for (let y = 0; y < c.height && !clear; y += 256) clear = clearIn(x.getImageData(0, y, c.width, Math.min(256, c.height - y)).data);
  const blob = await new Promise(ok => c.toBlob(ok, clear ? 'image/png' : 'image/jpeg', .95));
  const size = `${c.width} × ${c.height}`;
  c.width = 0;
  if (!blob) throw new Error('toBlob returned nothing');
  return { file: new File([blob], `picmix-${Date.now()}.${clear ? 'png' : 'jpg'}`, { type: blob.type }), size, clear };
}
$('share').onclick = async () => {
  if (!doc.layers.some(l => l.visible)) return toast('Every layer is hidden.');
  if (tool) setTool(null);
  $('share').disabled = true;
  toast('Making the full-size picture…', true);
  await new Promise(ok => setTimeout(ok, 50)); // lets the message appear first
  try {
    const r = await flatten();
    file = r.file;
    const img = $('out').querySelector('img');
    URL.revokeObjectURL(img.src);
    img.src = URL.createObjectURL(file);
    $('out').querySelector('.hint').textContent = `${r.size}, ${r.clear ? 'PNG with a see-through background' : 'JPEG'}`;
    toast('');
    $('out').showModal();
  } catch (e) { console.error(e); toast('Couldn’t make the picture. Try again with fewer layers.'); }
  $('share').disabled = false;
};
// Sharing needs a fresh tap, which is why it is a second button.
$('out-go').onclick = async () => {
  if (navigator.canShare?.({ files: [file] })) {
    try { await navigator.share({ files: [file] }); } catch (e) { if (e.name !== 'AbortError') toast('Couldn’t share. Press and hold the picture to save it.'); }
    return;
  }
  el('a', { href: $('out').querySelector('img').src, download: file.name }).click();
};
$('out-close').onclick = () => $('out').close();

home().catch(() => { $('empty').hidden = false; });
if ('serviceWorker' in navigator) navigator.serviceWorker.register('sw.js').catch(console.error);
