// Pixel work only, no DOM, so node can test it.

// exp in stops; sat, con, warm, fade as fractions; lo/hi tint shadows/highlights per channel.
export const LOOKS = {
  None: {},
  Vivid: { sat: .35, con: .15 },
  Golden: { warm: .5, con: .05, hi: [.04, .02, -.03] },
  Frost: { warm: -.5, sat: -.1 },
  Faded: { fade: .14, sat: -.25, con: -.1 },
  Cinema: { con: .15, lo: [-.05, .02, .07], hi: [.06, .01, -.06] },
  Mono: { sat: -1 },
  Noir: { sat: -1, con: .5, exp: -.15 },
  Sepia: { sat: -1, lo: [.09, .03, -.04], hi: [.02, -.03, -.16] },
};

const lut = f => Uint8ClampedArray.from({ length: 256 }, (_, i) => 255 * f(i / 255));

/** Applies adjustments (-100..100 each) and a look to RGBA bytes in place. */
export function process(d, adj, look) {
  if (look === 'None' && !Object.values(adj).some(Boolean)) return;
  const L = LOOKS[look], c = adj.contrast / 100;
  const gain = 2 ** ((adj.exposure / 100 * 1.5 + (L.exp || 0)) / 2.2);
  const warm = adj.warmth / 100 + (L.warm || 0);
  const sat = (1 + adj.saturation / 100) * (1 + (L.sat || 0));
  const con = (c > 0 ? 1 + c : 1 + c * .7) * (1 + (L.con || 0));
  const fade = L.fade || 0;
  const [r0, g0, b0] = [1 + .22 * warm, 1, 1 - .22 * warm].map(k => lut(v => v * gain * k));
  const [r1, g1, b1] = [0, 1, 2].map(i => lut(v => {
    v = Math.min(1, Math.max(0, (v - .5) * con + .5));
    v += (L.lo?.[i] || 0) * (1 - v) + (L.hi?.[i] || 0) * v;
    return fade + v * (1 - fade);
  }));
  const at = v => v < 0 ? 0 : v > 255 ? 255 : v | 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = r0[d[i]], g = g0[d[i + 1]], b = b0[d[i + 2]];
    const y = .299 * r + .587 * g + .114 * b;
    d[i] = r1[at(y + (r - y) * sat + .5)];
    d[i + 1] = g1[at(y + (g - y) * sat + .5)];
    d[i + 2] = b1[at(y + (b - y) * sat + .5)];
  }
}

// Box-blurs each row and returns the result transposed, so two calls blur both ways.
function boxT(src, w, h, r) {
  const out = new Uint8Array(src.length), n = 2 * r + 1;
  for (let y = 0; y < h; y++) {
    const o = y * w;
    let sum = src[o] * (r + 1);
    for (let i = 1; i <= r; i++) sum += src[o + Math.min(i, w - 1)];
    for (let x = 0; x < w; x++) {
      out[x * h + y] = sum / n + .5;
      sum += src[o + Math.min(x + r + 1, w - 1)] - src[o + Math.max(x - r, 0)];
    }
  }
  return out;
}

/** Three box passes, close to a gaussian. Canvas filters are not dependable in Safari. */
export function blur(m, w, h, r) {
  if (r > 0) for (let i = 0; i < 3; i++) m = boxT(boxT(m, w, h, r), h, w, r);
  return m;
}

const box = (w, h, cx, cy, r) => ({
  x0: Math.max(0, Math.floor(cx - r)), y0: Math.max(0, Math.floor(cy - r)),
  x1: Math.min(w - 1, Math.ceil(cx + r)), y1: Math.min(h - 1, Math.ceil(cy + r)),
});

/** Round brush with a one-pixel soft edge. val is 255 to keep, 0 to erase. Returns the touched box. */
export function plainDab(m, w, h, cx, cy, r, val) {
  const b = box(w, h, cx, cy, r + 1);
  for (let y = b.y0; y <= b.y1; y++) for (let x = b.x0; x <= b.x1; x++) {
    const a = 255 * Math.min(1, Math.max(0, r + .5 - Math.hypot(x - cx, y - cy)));
    const i = y * w + x;
    m[i] = val ? Math.max(m[i], a) : Math.min(m[i], 255 - a);
  }
  return b;
}

/**
 * Smart brush: floods out from the brush centre through similar colours and stops at edges.
 * It reaches a little past the brush circle. px is RGBA at the mask's size.
 */
export function smartDab(m, px, w, h, cx, cy, r, val) {
  cx = Math.round(cx); cy = Math.round(cy);
  const reach = r * 1.5, b = box(w, h, cx, cy, reach);
  if (cx < 0 || cy < 0 || cx >= w || cy >= h) return b;

  // Average colour and spread under the centre. Busy texture gets a wider tolerance.
  const s = box(w, h, cx, cy, Math.max(1, Math.min(8, r * .2)));
  const mean = [0, 0, 0];
  let n = 0, sq = 0;
  for (let y = s.y0; y <= s.y1; y++) for (let x = s.x0; x <= s.x1; x++, n++)
    for (let c = 0; c < 3; c++) { const v = px[(y * w + x) * 4 + c]; mean[c] += v; sq += v * v; }
  for (let c = 0; c < 3; c++) mean[c] /= n;
  const variance = Math.max(0, sq / n - mean[0] ** 2 - mean[1] ** 2 - mean[2] ** 2);
  const tol = Math.min(90, 40 + 2.2 * Math.sqrt(variance)), tol2 = tol * tol, step2 = tol2 * .5;

  const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
  const seen = new Uint8Array(bw * bh), stack = new Int32Array(bw * bh);
  let top = 0;
  stack[top++] = (cy - b.y0) * bw + cx - b.x0;
  seen[stack[0]] = 1;
  while (top) {
    const j = stack[--top], x = j % bw + b.x0, y = (j / bw | 0) + b.y0, i = y * w + x;
    m[i] = val;
    for (let k = 0; k < 4; k++) {
      const nx = x + (k === 0) - (k === 1), ny = y + (k === 2) - (k === 3);
      if (nx < b.x0 || nx > b.x1 || ny < b.y0 || ny > b.y1) continue;
      const nj = (ny - b.y0) * bw + nx - b.x0;
      if (seen[nj] || (nx - cx) ** 2 + (ny - cy) ** 2 > reach * reach) continue;
      const p = (ny * w + nx) * 4, q = i * 4;
      const near = (px[p] - mean[0]) ** 2 + (px[p + 1] - mean[1]) ** 2 + (px[p + 2] - mean[2]) ** 2;
      const step = (px[p] - px[q]) ** 2 + (px[p + 1] - px[q + 1]) ** 2 + (px[p + 2] - px[q + 2]) ** 2;
      if (near > tol2 || step > step2) continue;
      seen[nj] = 1;
      stack[top++] = nj;
    }
  }
  return b;
}

/** Sets specks smaller than maxArea to val, but only specks fully inside the box b. */
export function fillHoles(m, w, b, val, maxArea) {
  const bw = b.x1 - b.x0 + 1, bh = b.y1 - b.y0 + 1;
  const seen = new Uint8Array(bw * bh), stack = new Int32Array(bw * bh);
  const at = j => ((j / bw | 0) + b.y0) * w + j % bw + b.x0;
  const isHole = j => val ? m[at(j)] < 128 : m[at(j)] >= 128;
  for (let start = 0; start < seen.length; start++) {
    if (seen[start] || !isHole(start)) continue;
    const found = [];
    let top = 0, open = false, area = 0;
    stack[top++] = start; seen[start] = 1;
    while (top) {
      const j = stack[--top], x = j % bw, y = j / bw | 0;
      if (area++ < maxArea) found.push(j);
      if (x === 0 || y === 0 || x === bw - 1 || y === bh - 1) open = true;
      for (const nj of [x > 0 ? j - 1 : -1, x < bw - 1 ? j + 1 : -1, j - bw, j + bw])
        if (nj >= 0 && nj < seen.length && !seen[nj] && isHole(nj)) { seen[nj] = 1; stack[top++] = nj; }
    }
    if (!open && area < maxArea) for (const j of found) m[at(j)] = val;
  }
}

/** Snap along one direction: the nearest of centre-to-centre and side-to-side within reach, as [centre, line], or null. */
export function pull(at, half, size, reach) {
  const [best] = [[size / 2, size / 2], [half, 0], [size - half, size]].sort((a, b) => Math.abs(a[0] - at) - Math.abs(b[0] - at));
  return Math.abs(best[0] - at) < reach ? best : null;
}
