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
  if (sat === 1) { // each channel stands alone, so one table per channel does both steps
    const [r, g, b] = [[r0, r1], [g0, g1], [b0, b1]].map(([first, then]) => first.map(v => then[v]));
    for (let i = 0; i < d.length; i += 4) { d[i] = r[d[i]]; d[i + 1] = g[d[i + 1]]; d[i + 2] = b[d[i + 2]]; }
    return;
  }
  const at = v => v < 0 ? 0 : v > 255 ? 255 : v | 0;
  for (let i = 0; i < d.length; i += 4) {
    const r = r0[d[i]], g = g0[d[i + 1]], b = b0[d[i + 2]];
    const y = .299 * r + .587 * g + .114 * b;
    d[i] = r1[at(y + (r - y) * sat + .5)];
    d[i + 1] = g1[at(y + (g - y) * sat + .5)];
    d[i + 2] = b1[at(y + (b - y) * sat + .5)];
  }
}

// Box blurs: along each row, then down with a running total per column, so memory is always read in order.
function across(src, w, h, r) {
  const out = new Uint8Array(src.length), k = 1 / (2 * r + 1);
  for (let y = 0; y < h; y++) {
    const o = y * w, e = o + w - 1;
    let sum = src[o] * (r + 1);
    for (let i = 1; i <= r; i++) sum += src[Math.min(o + i, e)];
    for (let i = o; i <= e; i++) {
      out[i] = sum * k + .5;
      const a = i + r + 1, b = i - r;
      sum += src[a < e ? a : e] - src[b > o ? b : o];
    }
  }
  return out;
}
function down(src, w, h, r) {
  const out = new Uint8Array(src.length), k = 1 / (2 * r + 1), sums = new Int32Array(w);
  for (let x = 0; x < w; x++) sums[x] = src[x] * (r + 1);
  for (let i = 1; i <= r; i++) for (let x = 0, o = Math.min(i, h - 1) * w; x < w; x++) sums[x] += src[o + x];
  for (let y = 0; y < h; y++) {
    const o = y * w, a = Math.min(y + r + 1, h - 1) * w, b = Math.max(y - r, 0) * w;
    for (let x = 0; x < w; x++) { const sum = sums[x]; out[o + x] = sum * k + .5; sums[x] = sum + src[a + x] - src[b + x]; }
  }
  return out;
}

/** Three box passes, close to a gaussian. Canvas filters are not dependable in Safari. */
export function blur(m, w, h, r) {
  if (r > 0) for (let i = 0; i < 3; i++) m = down(across(m, w, h, r), w, h, r);
  return m;
}
/** The same values as blur, but only where a change inside box b can show. Returns that wider box, with its values in a. */
export function blurNear(m, w, h, b, r) {
  const grow = by => ({ x0: Math.max(0, b.x0 - by), y0: Math.max(0, b.y0 - by), x1: Math.min(w - 1, b.x1 + by), y1: Math.min(h - 1, b.y1 + by) });
  const part = (m, w, { x0, y0, x1, y1 }) => {
    const bw = x1 - x0 + 1, out = new Uint8Array(bw * (y1 - y0 + 1));
    for (let y = y0; y <= y1; y++) out.set(m.subarray(y * w + x0, y * w + x1 + 1), (y - y0) * bw);
    return out;
  };
  const out = grow(3 * r), from = grow(6 * r), fw = from.x1 - from.x0 + 1; // each pass reaches r further
  const a = blur(part(m, w, from), fw, from.y1 - from.y0 + 1, r);
  return { ...out, a: part(a, fw, { x0: out.x0 - from.x0, y0: out.y0 - from.y0, x1: out.x1 - from.x0, y1: out.y1 - from.y0 }) };
}

/** RGBA at half the width and height, for quick previews. */
export function halve(d, w, h) {
  const w2 = Math.max(1, w >> 1), h2 = Math.max(1, h >> 1), out = new Uint8ClampedArray(w2 * h2 * 4), right = w > 1 ? 4 : 0, below = h > 1 ? w * 4 : 0;
  for (let y = 0, o = 0; y < h2; y++) for (let x = 0; x < w2; x++) {
    const i = (y * w + x) * 8;
    for (let c = i; c < i + 4; c++) out[o++] = (d[c] + d[c + right] + d[c + below] + d[c + right + below] + 2) >> 2;
  }
  return out;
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

/** Magic tap: spreads from one point through everything near the colour there, and one pixel over its rim. range is how far off a colour may be. */
export function tapFill(m, px, w, h, cx, cy, range, val) {
  cx = Math.floor(cx); cy = Math.floor(cy);
  if (cx < 0 || cy < 0 || cx >= w || cy >= h) return { x0: 0, y0: 0, x1: -1, y1: -1 };
  const s = box(w, h, cx, cy, 1), mean = [0, 0, 0], n = (s.x1 - s.x0 + 1) * (s.y1 - s.y0 + 1);
  for (let y = s.y0; y <= s.y1; y++) for (let x = s.x0; x <= s.x1; x++)
    for (let c = 0; c < 3; c++) mean[c] += px[(y * w + x) * 4 + c] / n;
  const b = { x0: cx, y0: cy, x1: cx, y1: cy }, seen = new Uint8Array(w * h), stack = new Int32Array(w * h);
  const off = (i, r, g, b) => (px[i * 4] - r) ** 2 + (px[i * 4 + 1] - g) ** 2 + (px[i * 4 + 2] - b) ** 2, near = range * range;
  const [red, green, blue] = mean, next = new Int32Array(4); // one list for every step: this runs once per pixel
  let top = 0;
  stack[top++] = cy * w + cx; seen[stack[0]] = 1; m[stack[0]] = val;
  while (top) {
    const i = stack[--top], x = i % w;
    next[0] = x > 0 ? i - 1 : -1; next[1] = x < w - 1 ? i + 1 : -1; next[2] = i - w; next[3] = i + w;
    for (const j of next) {
      if (j < 0 || j >= seen.length || seen[j]) continue;
      const u = j % w, v = j / w | 0, d = off(j, red, green, blue);
      m[j] = val; // the first pixel past the edge goes too: it is a blend of both sides
      if (u < b.x0) b.x0 = u; if (u > b.x1) b.x1 = u;
      if (v < b.y0) b.y0 = v; if (v > b.y1) b.y1 = v;
      // Further off is fine while the colour changes this slowly, as a sky does towards the horizon.
      if (d > near && (d > near * 6 || off(j, px[i * 4], px[i * 4 + 1], px[i * 4 + 2]) > near / 64)) continue;
      seen[j] = 1; stack[top++] = j;
    }
  }
  return b;
}

const R = 3; // half a patch, so patches are 7 x 7

/** One size of the picture for fillGap: which patches touch the gap, and which are whole and can be copied. */
function sized(w, h, rgb, gap) {
  const s = w + 1, deep = new Uint16Array(w * h), ok = new Uint8Array(w * h);
  // Running totals, so that counting inside any box takes four look-ups.
  const counter = test => {
    const sum = new Int32Array(s * (h + 1));
    for (let y = 0, i = 0; y < h; y++) for (let x = 0, row = 0; x < w; x++, i++) {
      row += test(gap[i]);
      sum[(y + 1) * s + x + 1] = sum[y * s + x + 1] + row;
    }
    return (x0, y0, x1, y1) => sum[y1 * s + x1] - sum[y0 * s + x1] - sum[y1 * s + x0] + sum[y0 * s + x0];
  };
  const fills = counter(g => g & 1), barred = counter(g => g ? 1 : 0);
  // deep: steps to the nearest pixel that can be trusted, in two sweeps.
  const sweep = (at, next) => {
    const y = at / w | 0, x = at % w;
    let d = deep[at];
    for (let k = -1; k <= 1; k++) if (x + k >= 0 && x + k < w && y + next >= 0 && y + next < h) d = Math.min(d, deep[at + next * w + k] + 1);
    if (x + next >= 0 && x + next < w) d = Math.min(d, deep[at + next] + 1);
    deep[at] = d;
  };
  for (let i = 0; i < gap.length; i++) deep[i] = gap[i] ? 9999 : 0;
  for (let i = 0; i < gap.length; i++) if (gap[i]) sweep(i, -1);
  let deepest = 0;
  for (let i = gap.length - 1; i >= 0; i--) if (gap[i]) { sweep(i, 1); if (gap[i] & 1) deepest = Math.max(deepest, deep[i]); }
  const spots = [], sources = [];
  for (let y = 0, i = 0; y < h; y++) for (let x = 0; x < w; x++, i++) {
    const x0 = Math.max(0, x - R), x1 = Math.min(w, x + R + 1), y0 = Math.max(0, y - R), y1 = Math.min(h, y + R + 1);
    if (fills(x0, y0, x1, y1)) spots.push(i);
    else if (x1 - x0 + y1 - y0 === 4 * R + 2 && !barred(x0, y0, x1, y1)) { ok[i] = 1; sources.push(i); }
  }
  return { w, h, rgb, gap, deep, deepest, ok, spots, sources };
}
function halved({ w, h, rgb, gap }) {
  const w2 = w >> 1, h2 = h >> 1, c = new Float32Array(w2 * h2 * 3), g = new Uint8Array(w2 * h2);
  for (let y = 0, i = 0; y < h2; y++) for (let x = 0; x < w2; x++, i++) {
    const a = y * 2 * w + x * 2;
    g[i] = gap[a] | gap[a + 1] | gap[a + w] | gap[a + w + 1];
    for (let k = 0; k < 3; k++) c[i * 3 + k] = (rgb[a * 3 + k] + rgb[a * 3 + 3 + k] + rgb[(a + w) * 3 + k] + rgb[(a + w) * 3 + 3 + k]) / 4;
  }
  return sized(w2, h2, c, g);
}

/**
 * Works out how to fill a gap: for each patch that touches it, the whole patch elsewhere that fits best, and how well.
 * PatchMatch with voting, from a tiny version of the picture up to this size. px is RGBA. gap is 1 where something goes, 2 where the photo is hidden: not filled, and not copied from either.
 * Returns null when too little is left to copy from.
 */
export function fillGap(px, w, h, gap) {
  const rgb = new Float32Array(w * h * 3);
  for (let i = 0; i < w * h; i++) for (let k = 0; k < 3; k++) rgb[i * 3 + k] = px[i * 4 + k];
  const sizes = [sized(w, h, rgb, gap)];
  if (!sizes[0].sources.length) return null;
  while (sizes[0].deepest > R) {
    const s = halved(sizes[0]);
    if (s.sources.length < 100) break;
    sizes.unshift(s);
  }
  let seed = 1, up = null;
  // seed * 48271 % 2147483647, in steps small enough for whole-number arithmetic, which is several times faster.
  const rnd = n => {
    seed = 48271 * (seed % 44488) - 3399 * (seed / 44488 | 0);
    if (seed < 0) seed += 2147483647;
    return seed % n;
  };
  for (const a of sizes) {
    const { w, h, rgb, gap, deep, ok, spots, sources } = a, conf = new Float32Array(w * h);
    const from = a.from = new Int32Array(w * h).fill(-1), cost = new Float32Array(w * h), trust = a.trust = new Float32Array(w * h);
    const sure = i => gap[i] === 2 ? 0 : Math.max(.02, 1.3 ** -deep[i]); // the further into the gap, the less a pixel counts
    for (let i = 0; i < conf.length; i++) conf[i] = sure(i);
    const off = (t, s, best) => {
      const x = t % w, y = t / w | 0, x0 = Math.max(-R, -x), x1 = Math.min(R, w - 1 - x), y1 = Math.min(R, h - 1 - y);
      let d = 3e6 * ((y - (s / w | 0)) / h) ** 2; // copying from the same height keeps horizons and shorelines straight
      for (let v = Math.max(-R, -y); v <= y1; v++) {
        for (let u = x0; u <= x1; u++) {
          const p = t + v * w + u, i = p * 3, j = (s + v * w + u) * 3;
          const r = rgb[i] - rgb[j], g = rgb[i + 1] - rgb[j + 1], b = rgb[i + 2] - rgb[j + 2];
          d += conf[p] * (r * r + g * g + b * b);
        }
        if (d >= best) return d;
      }
      return d;
    };
    for (const t of spots) {
      let s = -1;
      if (up) {
        const x = Math.min(t % w >> 1, up.w - 1), y = Math.min((t / w | 0) >> 1, up.h - 1), v = up.from[y * up.w + x];
        if (v >= 0) s = ((v / up.w | 0) * 2 + (t / w | 0) - y * 2) * w + v % up.w * 2 + t % w - x * 2;
      }
      from[t] = s >= 0 && ok[s] ? s : sources[rnd(sources.length)];
      trust[t] = 1;
    }
    const holes = spots.filter(i => gap[i] & 1);
    const vote = list => {
      for (const i of list) {
        const x = i % w, y = i / w | 0;
        let r = 0, g = 0, b = 0, n = 0;
        for (let v = Math.max(0, y - R); v <= Math.min(h - 1, y + R); v++) for (let u = Math.max(0, x - R); u <= Math.min(w - 1, x + R); u++) {
          const q = v * w + u, j = (from[q] + i - q) * 3, k = trust[q];
          r += k * rgb[j]; g += k * rgb[j + 1]; b += k * rgb[j + 2]; n += k;
        }
        rgb[i * 3] = r / n; rgb[i * 3 + 1] = g / n; rgb[i * 3 + 2] = b / n;
      }
    };
    const search = passes => {
      for (const t of spots) cost[t] = off(t, from[t], Infinity);
      for (let pass = 0; pass < passes; pass++) {
        const dir = pass % 2 ? -1 : 1;
        for (let n = 0; n < spots.length; n++) {
          const t = spots[dir > 0 ? n : spots.length - 1 - n];
          const attempt = s => { if (ok[s]) { const d = off(t, s, cost[t]); if (d < cost[t]) { cost[t] = d; from[t] = s; } } };
          for (const step of [dir, dir * w]) if (from[t - step] >= 0) attempt(from[t - step] + step);
          for (let r = up ? 64 : Math.max(w, h); r >= 1; r >>= 1) {
            const x = from[t] % w + rnd(2 * r + 1) - r, y = (from[t] / w | 0) + rnd(2 * r + 1) - r;
            if (x >= R && y >= R && x < w - R && y < h - R) attempt(y * w + x);
          }
        }
      }
      let mean = 0;
      for (const t of spots) {
        const x = t % w, y = t / w | 0;
        let n = 1e-9;
        for (let v = Math.max(0, y - R); v <= Math.min(h - 1, y + R); v++) for (let u = Math.max(0, x - R); u <= Math.min(w - 1, x + R); u++) n += conf[v * w + u];
        cost[t] /= n; trust[t] = n; mean += cost[t] / spots.length;
      }
      for (const t of spots) trust[t] = trust[t] * Math.exp(-cost[t] / (mean * .15 + 1)) + 1e-9;
    };
    if (up) vote(holes);
    else { // smallest size: ring by ring from the rim, so only real or already filled pixels guide it
      for (let ring = 1; ring <= a.deepest; ring++) {
        for (const i of holes) conf[i] = deep[i] < ring ? sure(i) : 0;
        search(6);
        vote(holes.filter(i => deep[i] === ring));
      }
      for (const i of holes) conf[i] = sure(i);
    }
    const rounds = Math.min(5, Math.max(1, Math.round(9e4 / spots.length)));
    for (let round = 0; round < rounds; round++) { search(up ? 2 : 4); vote(holes); }
    up = a;
  }
  return up;
}

/** Fills the gap in the photo itself. d is RGBA, W x H, showing the same area as the w x h that fillGap saw. */
export function patchIn(d, W, H, { from, trust, gap, w, h }) {
  const sx = W / w, sy = H / h;
  let x0 = w, y0 = h, x1 = -1, y1 = -1;
  for (let i = 0; i < gap.length; i++) if (gap[i] & 1) { const x = i % w, y = i / w | 0; x0 = Math.min(x0, x); x1 = Math.max(x1, x); y0 = Math.min(y0, y); y1 = Math.max(y1, y); }
  const X0 = Math.max(0, Math.floor((x0 - 1) * sx)), X1 = Math.min(W, Math.ceil((x1 + 2) * sx)), Y1 = Math.min(H, Math.ceil((y1 + 2) * sy));
  for (let Y = Math.max(0, Math.floor((y0 - 1) * sy)); Y < Y1; Y++) for (let X = X0; X < X1; X++) {
    const cx = (X + .5) / sx - .5, cy = (Y + .5) / sy - .5, x = Math.floor(cx), y = Math.floor(cy);
    let a = 0, n = 0, r = 0, g = 0, b = 0, o = 0;
    for (let v = y; v <= y + 1; v++) for (let u = x; u <= x + 1; u++)
      if (u >= 0 && v >= 0 && u < w && v < h) a += (gap[v * w + u] & 1) * (1 - Math.abs(cx - u)) * (1 - Math.abs(cy - v));
    if (!a) continue;
    for (let v = Math.max(0, y - 1); v <= Math.min(h - 1, y + 2); v++) for (let u = Math.max(0, x - 1); u <= Math.min(w - 1, x + 2); u++) {
      const q = v * w + u, s = from[q];
      if (s < 0) continue;
      const k = trust[q] / (1 + (cx - u) ** 2 + (cy - v) ** 2) ** 2;
      const j = ((Y + Math.round(((s / w | 0) - v) * sy)) * W + X + Math.round((s % w - u) * sx)) * 4;
      r += k * d[j]; g += k * d[j + 1]; b += k * d[j + 2]; o += k * d[j + 3]; n += k;
    }
    const i = (Y * W + X) * 4;
    d[i] += a * (r / n - d[i]); d[i + 1] += a * (g / n - d[i + 1]); d[i + 2] += a * (b / n - d[i + 2]); d[i + 3] += a * (o / n - d[i + 3]);
  }
}
