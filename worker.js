/* worker.js – chạy nền, không làm đứng giao diện:
   nhận diện mép giấy (OpenCV), nắn thẳng theo tỉ lệ thật, lọc ảnh, nén JPEG cho PDF */
'use strict';
const CV_URL = 'https://cdn.jsdelivr.net/npm/@techstark/opencv-js@4.10.0-release.1/dist/opencv.js';
let cv = null;

/* Lưu ý: đối tượng cv có hàm .then trỏ lại chính nó – không bao giờ await/resolve bằng nó */
const cvLoaded = new Promise(res => {
  setTimeout(() => {
    try { importScripts(CV_URL) } catch (e) { postMessage({ type: 'cv', ready: false }); res(false); return }
    const t0 = Date.now();
    (function chk() {
      const m = self.cv;
      if (m && m.Mat && m.matFromImageData) { cv = m; postMessage({ type: 'cv', ready: true }); res(true); return }
      if (Date.now() - t0 < 120000) setTimeout(chk, 100); else { postMessage({ type: 'cv', ready: false }); res(false) }
    })();
  }, 0);
});
const waitCV = ms => cv ? Promise.resolve(true) : Promise.race([cvLoaded, new Promise(r => setTimeout(() => r(false), ms))]);

/* ---------- hàng đợi việc ---------- */
const queue = []; let running = false;
onmessage = e => { if (e.data.cmd === 'detect') queue.unshift(e.data); else queue.push(e.data); pump() };
async function pump() {
  if (running) return; running = true;
  while (queue.length) {
    const m = queue.shift();
    try { const r = await handle(m); postMessage(Object.assign({ id: m.id }, r.data), r.transfer || []) }
    catch (err) { postMessage({ id: m.id, err: String(err && err.message || err) }) }
  }
  running = false;
}
async function handle(m) {
  if (m.cmd === 'detect') {
    if (!cv) { m.bmp.close(); return { data: { quad: null, ready: false } } }
    const img = bmpData(m.bmp, 1e9); m.bmp.close();
    return { data: { quad: findQuad(img, !!m.fast), ready: true } };
  }
  if (m.cmd === 'process') return processPage(m);
  if (m.cmd === 'encode') {
    const bmp = await createImageBitmap(m.blob), s = Math.min(1, m.side / Math.max(bmp.width, bmp.height));
    const w = Math.round(bmp.width * s), h = Math.round(bmp.height * s), oc = new OffscreenCanvas(w, h), x = oc.getContext('2d');
    x.imageSmoothingQuality = 'high'; x.drawImage(bmp, 0, 0, w, h); bmp.close();
    const b = await oc.convertToBlob({ type: 'image/jpeg', quality: m.q }), buf = await b.arrayBuffer();
    return { data: { bytes: buf, w, h }, transfer: [buf] };
  }
  throw new Error('lệnh lạ');
}

/* ---------- tiện ích ---------- */
function bmpData(bmp, maxSide) {
  const s = Math.min(1, maxSide / Math.max(bmp.width, bmp.height)), w = Math.round(bmp.width * s), h = Math.round(bmp.height * s);
  const oc = new OffscreenCanvas(w, h), x = oc.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high'; x.drawImage(bmp, 0, 0, w, h); return x.getImageData(0, 0, w, h);
}
function scaleData(img, maxSide) {
  const s = Math.min(1, maxSide / Math.max(img.width, img.height)); if (s === 1) return { img, s };
  const a = new OffscreenCanvas(img.width, img.height); a.getContext('2d').putImageData(img, 0, 0);
  const w = Math.round(img.width * s), h = Math.round(img.height * s), b = new OffscreenCanvas(w, h), x = b.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high'; x.drawImage(a, 0, 0, w, h); return { img: x.getImageData(0, 0, w, h), s };
}
const area = q => Math.abs(q.reduce((s, p, i) => { const n = q[(i + 1) % 4]; return s + p[0] * n[1] - n[0] * p[1] }, 0)) / 2;
const dist = (a, b) => Math.hypot(a[0] - b[0], a[1] - b[1]);
function order4(pts) {
  /* sắp theo góc quanh tâm rồi xoay để góc trên-trái đứng đầu */
  const cx = pts.reduce((s, p) => s + p[0], 0) / 4, cy = pts.reduce((s, p) => s + p[1], 0) / 4;
  const o = pts.slice().sort((a, b) => Math.atan2(a[1] - cy, a[0] - cx) - Math.atan2(b[1] - cy, b[0] - cx));
  let k = 0, best = 1e18; o.forEach((p, i) => { if (p[0] + p[1] < best) { best = p[0] + p[1]; k = i } });
  return [0, 1, 2, 3].map(i => o[(k + i) % 4]);
}
function convex(q) {
  let sg = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i], b = q[(i + 1) % 4], c = q[(i + 2) % 4], cr = (b[0] - a[0]) * (c[1] - b[1]) - (b[1] - a[1]) * (c[0] - b[0]);
    if (cr === 0) return false; const s = Math.sign(cr); if (sg && s !== sg) return false; sg = s;
  }
  return true;
}
function angleScore(q) {
  let worst = 1;
  for (let i = 0; i < 4; i++) {
    const p = q[(i + 3) % 4], c = q[i], n = q[(i + 1) % 4];
    const v1 = [p[0] - c[0], p[1] - c[1]], v2 = [n[0] - c[0], n[1] - c[1]];
    const ang = Math.acos(Math.max(-1, Math.min(1, (v1[0] * v2[0] + v1[1] * v2[1]) / (Math.hypot(...v1) * Math.hypot(...v2))))) * 180 / Math.PI;
    worst = Math.min(worst, 1 - Math.min(1, Math.abs(ang - 90) / 50));
  }
  return worst;
}

/* ---------- tìm 4 góc trang giấy ---------- */
function findQuad(img, fast) {
  const mats = [], T = x => (mats.push(x), x);
  try {
    const W = img.width, H = img.height, total = W * H;
    const src = T(cv.matFromImageData(img)), gray = T(new cv.Mat()), g = T(new cv.Mat()), gc = T(new cv.Mat());
    cv.cvtColor(src, gray, cv.COLOR_RGBA2GRAY);
    cv.GaussianBlur(gray, g, new cv.Size(5, 5), 0);
    const ks = Math.max(5, Math.round(Math.max(W, H) / 70) | 1);
    const kc = T(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(ks, ks)));
    const k3 = T(cv.getStructuringElement(cv.MORPH_RECT, new cv.Size(3, 3)));
    cv.morphologyEx(g, gc, cv.MORPH_CLOSE, kc);                 // xoá chữ in, chỉ còn mảng giấy
    let med; { const h = new Uint32Array(256), d = gc.data; for (let i = 0; i < d.length; i++) h[d[i]]++; let c = 0; for (med = 0; med < 256; med++) { c += h[med]; if (c > d.length / 2) break } }
    const bins = [];
    const cannyList = fast ? [[30, 90]] : [[20, 60], [40, 120], [75, 200]];
    for (const [lo, hi] of cannyList) {
      const e = T(new cv.Mat()); cv.Canny(gc, e, lo, hi); cv.dilate(e, e, k3); bins.push([e, cv.RETR_LIST]);
    }
    if (!fast) {
      const th = T(new cv.Mat()); cv.threshold(gc, th, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
      cv.morphologyEx(th, th, cv.MORPH_OPEN, kc); bins.push([th, cv.RETR_EXTERNAL]);
    }
    /* "độ giống giấy" = sáng và ít màu: V − 1,5·S, tách giấy trắng khỏi bàn gỗ màu be */
    const rgb = T(new cv.Mat()), hsv = T(new cv.Mat());
    cv.cvtColor(src, rgb, cv.COLOR_RGBA2RGB); cv.cvtColor(rgb, hsv, cv.COLOR_RGB2HSV);
    const wp = T(new cv.Mat(H, W, cv.CV_8UC1));
    { const hd = hsv.data, o = wp.data; for (let i = 0, j = 0; i < o.length; i++, j += 3) { const v = hd[j + 2] - 1.5 * hd[j + 1]; o[i] = v < 0 ? 0 : v > 255 ? 255 : v } }
    cv.GaussianBlur(wp, wp, new cv.Size(5, 5), 0);
    const wm = T(new cv.Mat()); cv.threshold(wp, wm, 0, 255, cv.THRESH_BINARY + cv.THRESH_OTSU);
    cv.morphologyEx(wm, wm, cv.MORPH_CLOSE, kc); cv.morphologyEx(wm, wm, cv.MORPH_OPEN, kc);
    bins.push([wm, cv.RETR_EXTERNAL]);

    /* gom ứng viên khung 4 góc */
    const cands = [];
    for (const [b, mode] of bins) {
      const cs = T(new cv.MatVector()), hr = T(new cv.Mat());
      cv.findContours(b, cs, hr, mode, cv.CHAIN_APPROX_SIMPLE);
      for (let i = 0; i < cs.size(); i++) {
        const c = cs.get(i), ca = cv.contourArea(c);
        if (ca < total * .05) { c.delete(); continue }
        const hull = new cv.Mat(); cv.convexHull(c, hull);
        const ha = cv.contourArea(hull), peri = cv.arcLength(hull, true);
        let q = null, rect = false;
        for (const eps of [.015, .02, .03, .045, .06, .08, .1]) {
          const ap = new cv.Mat(); cv.approxPolyDP(hull, ap, eps * peri, true); const n = ap.rows;
          if (n === 4) { q = []; for (let j = 0; j < 4; j++) q.push([ap.data32S[j * 2], ap.data32S[j * 2 + 1]]) }
          ap.delete(); if (n <= 4) break;
        }
        if (!q) {
          const r = cv.minAreaRect(hull), an = r.angle * Math.PI / 180, bb = Math.cos(an) * .5, a = Math.sin(an) * .5, w = r.size.width, h = r.size.height, x = r.center.x, y = r.center.y;
          const p0 = [x - a * h - bb * w, y + bb * h - a * w], p1 = [x + a * h - bb * w, y - bb * h - a * w];
          q = [p0, p1, [2 * x - p0[0], 2 * y - p0[1]], [2 * x - p1[0], 2 * y - p1[1]]];
          rect = true;
        }
        hull.delete(); c.delete();
        q = order4(q); if (!convex(q)) continue;
        const qa = area(q); if (qa < total * .05 || qa > total * .98) continue;
        const as = angleScore(q); if (as <= 0) continue;
        const fill = Math.min(ha, qa) / Math.max(ha, qa); if (fill < .7) continue;
        cands.push({ q, qa, as, fill, rect });
      }
    }
    if (!cands.length) return null;
    /* chấm điểm: mỗi cạnh phải nằm đúng trên một đường mép thật và bên trong sáng hơn bên ngoài */
    const es = T(new cv.Mat()); cv.Canny(g, es, 25, 75);
    let best = null;
    cands.sort((x, y) => y.qa - x.qa);
    for (const c of cands.slice(0, 40)) {
      const sup = support(c.q, es.data, g.data, W, H);
      if (sup <= 0) continue;
      /* khung bám sát viền khung hình thường là cả ảnh chứ không phải tờ giấy */
      const mb = Math.max(W, H) * .03, nb = c.q.filter(([x, y]) => x < mb || y < mb || x > W - mb || y > H - mb).length;
      const sc = sup * (.5 + .5 * c.as) * c.fill * Math.sqrt(c.qa / total) * (c.rect ? .7 : 1) * (nb >= 3 ? .25 : nb === 2 ? .7 : 1);
      if (!best || sc > best.s) best = { q: c.q, s: sc };
    }
    if (!best || best.s < .05) return null;
    if (fast) return best.q;
    const e = T(new cv.Mat()); cv.Canny(gc, e, 30, 90);
    return refine(best.q, e.data, W, H) || best.q;
  } catch (err) { return null }
  finally { for (const m of mats) { try { m.delete() } catch (e) {} } }
}

/* Mức "có mép thật" của khung: với từng cạnh, đo tỉ lệ điểm có đường viền gần đó
   và độ chênh sáng trong/ngoài; cạnh yếu nhất quyết định nhiều nhất */
function support(q, e, g, W, H) {
  const diag = Math.hypot(W, H), d = Math.max(4, diag * .015), cx = q.reduce((s, p) => s + p[0], 0) / 4, cy = q.reduce((s, p) => s + p[1], 0) / 4;
  const m = Math.max(W, H) * .02, onBorder = p => p[0] < m || p[1] < m || p[0] > W - m || p[1] > H - m;
  const at = (x, y) => { x = x | 0; y = y | 0; return x < 0 || y < 0 || x >= W || y >= H ? -1 : y * W + x };
  const sides = [];
  for (let k = 0; k < 4; k++) {
    const a = q[k], b = q[(k + 1) % 4];
    if (onBorder(a) && onBorder(b)) { sides.push(.55); continue }      // cạnh trùng mép khung hình
    const dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy);
    let nx = -dy / L, ny = dx / L;
    const mx = (a[0] + b[0]) / 2, my = (a[1] + b[1]) / 2; if ((cx - mx) * nx + (cy - my) * ny < 0) { nx = -nx; ny = -ny }  // pháp tuyến hướng vào trong
    let hit = 0, n = 0, din = 0, dout = 0, nc = 0;
    for (let t = .06; t <= .94; t += .022) {
      const px = a[0] + dx * t, py = a[1] + dy * t; n++;
      for (let o = -2; o <= 2; o++) { const i = at(px + nx * o, py + ny * o); if (i >= 0 && e[i]) { hit++; break } }
      const ii = at(px + nx * d, py + ny * d), io = at(px - nx * d, py - ny * d);
      if (ii >= 0 && io >= 0) { din += g[ii]; dout += g[io]; nc++ }
    }
    const cov = hit / n, diff = nc ? (din - dout) / nc : 0, con = Math.min(1, Math.max(diff, Math.abs(diff) * .4) / 22);
    sides.push(cov * (.3 + .7 * con));
  }
  const mn = Math.min(...sides), avg = sides.reduce((s, v) => s + v, 0) / 4;
  return (2 * mn + avg) / 3;
}

/* Căn từng cạnh theo đường thẳng thật của mép giấy rồi lấy giao điểm làm góc */
function fitLine(a) {
  if (a.length < 30) return null;
  let pts = a;
  for (let it = 0; it < 2; it++) {
    const n = pts.length / 2; let mx = 0, my = 0;
    for (let i = 0; i < pts.length; i += 2) { mx += pts[i]; my += pts[i + 1] } mx /= n; my /= n;
    let sxx = 0, sxy = 0, syy = 0;
    for (let i = 0; i < pts.length; i += 2) { const dx = pts[i] - mx, dy = pts[i + 1] - my; sxx += dx * dx; sxy += dx * dy; syy += dy * dy }
    const ang = .5 * Math.atan2(2 * sxy, sxx - syy), vx = Math.cos(ang), vy = Math.sin(ang);
    if (it === 1) return { x: mx, y: my, vx, vy };
    const res = []; for (let i = 0; i < pts.length; i += 2) res.push(Math.abs((pts[i] - mx) * vy - (pts[i + 1] - my) * vx));
    const sorted = res.slice().sort((p, q) => p - q), cut = Math.max(1, sorted[Math.floor(sorted.length / 2)] * 2.5), keep = [];
    for (let i = 0; i < res.length; i++) if (res[i] <= cut) keep.push(pts[i * 2], pts[i * 2 + 1]);
    if (keep.length < 30) return null; pts = keep;
  }
}
function cross(L1, L2) {
  const d = L1.vx * L2.vy - L1.vy * L2.vx; if (Math.abs(d) < 1e-6) return null;
  const t = ((L2.x - L1.x) * L2.vy - (L2.y - L1.y) * L2.vx) / d; return [L1.x + t * L1.vx, L1.y + t * L1.vy];
}
function refine(q, e, W, H) {
  const diag = Math.hypot(W, H), band = Math.max(3, diag * .012);
  const S = [0, 1, 2, 3].map(i => { const a = q[i], b = q[(i + 1) % 4], dx = b[0] - a[0], dy = b[1] - a[1], L = Math.hypot(dx, dy); return { a, dx: dx / L, dy: dy / L, L } });
  const P = [[], [], [], []];
  const x0 = Math.max(0, Math.floor(Math.min(...q.map(p => p[0])) - band)), x1 = Math.min(W - 1, Math.ceil(Math.max(...q.map(p => p[0])) + band));
  const y0 = Math.max(0, Math.floor(Math.min(...q.map(p => p[1])) - band)), y1 = Math.min(H - 1, Math.ceil(Math.max(...q.map(p => p[1])) + band));
  for (let y = y0; y <= y1; y++) for (let x = x0; x <= x1; x++) {
    if (!e[y * W + x]) continue;
    for (let k = 0; k < 4; k++) {
      const s = S[k], px = x - s.a[0], py = y - s.a[1], t = px * s.dx + py * s.dy;
      if (t < s.L * .1 || t > s.L * .9) continue;
      if (Math.abs(px * s.dy - py * s.dx) < band) P[k].push(x, y);
    }
  }
  const L = P.map((p, k) => fitLine(p) || { x: S[k].a[0], y: S[k].a[1], vx: S[k].dx, vy: S[k].dy });
  const out = [];
  for (let i = 0; i < 4; i++) {
    const c = cross(L[(i + 3) % 4], L[i]);
    out.push(c && dist(c, q[i]) < diag * .04 ? c : q[i]);
  }
  return convex(out) ? out.map(([x, y]) => [Math.min(W, Math.max(0, x)), Math.min(H, Math.max(0, y))]) : null;
}

/* ---------- tỉ lệ thật của tờ giấy (bù phối cảnh camera) ---------- */
function aspect(q, u0, v0, maxDim) {
  const [tl, tr, br, bl] = q, m1 = [tl[0], tl[1], 1], m2 = [tr[0], tr[1], 1], m3 = [bl[0], bl[1], 1], m4 = [br[0], br[1], 1];
  const X = (a, b) => [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]], D = (a, b) => a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
  const k2 = D(X(m1, m4), m3) / D(X(m2, m4), m3), k3 = D(X(m1, m4), m2) / D(X(m3, m4), m2);
  const n2 = [k2 * m2[0] - m1[0], k2 * m2[1] - m1[1], k2 - 1], n3 = [k3 * m3[0] - m1[0], k3 * m3[1] - m1[1], k3 - 1];
  const [a1, a2, a3] = n2, [b1, b2, b3] = n3;
  if (Math.abs(a3 * b3) < 1e-9) return null;
  const f2 = -((a1 * b1 - (a1 * b3 + a3 * b1) * u0 + a3 * b3 * u0 * u0) + (a2 * b2 - (a2 * b3 + a3 * b2) * v0 + a3 * b3 * v0 * v0)) / (a3 * b3);
  if (!(f2 > 0)) return null;
  const f = Math.sqrt(f2); if (f < maxDim * .3 || f > maxDim * 6) return null;
  const nn = n => { const x = (n[0] - u0 * n[2]) / f, y = (n[1] - v0 * n[2]) / f; return x * x + y * y + n[2] * n[2] };
  const r = Math.sqrt(nn(n2) / nn(n3)); return isFinite(r) && r > 0 ? r : null;
}
function outSize(q, iw, ih, limit) {
  const [tl, tr, br, bl] = q, wT = dist(tl, tr), wB = dist(bl, br), hL = dist(tl, bl), hR = dist(tr, br);
  const simple = (wT + wB) / (hL + hR);
  let r = aspect(q, iw / 2, ih / 2, Math.max(iw, ih));
  if (!r || Math.abs(r / simple - 1) > .35) r = simple;
  const rr = r < 1 ? 1 / r : r;
  if (Math.abs(rr - Math.SQRT2) / Math.SQRT2 < .15) r = r < 1 ? Math.SQRT1_2 : Math.SQRT2;   // khổ A4
  let H = Math.max(hL, hR), W = H * r;
  if (W < Math.max(wT, wB)) { W = Math.max(wT, wB); H = W / r }
  /* trang ra dài 1754–2400 điểm (A4 ≈ 150–200 dpi), phóng tối đa 1,6 lần */
  const L = Math.max(W, H), s = Math.min(limit / L, Math.max(1, Math.min(1.6, 1754 / L)));
  return [Math.max(2, Math.round(W * s)), Math.max(2, Math.round(H * s))];
}

/* ---------- nắn thẳng ---------- */
function cvWarp(img, q, W, H) {
  const mats = [], T = x => (mats.push(x), x);
  try {
    const src = T(cv.matFromImageData(img)), dst = T(new cv.Mat());
    const sp = T(cv.matFromArray(4, 1, cv.CV_32FC2, q.flat())), dp = T(cv.matFromArray(4, 1, cv.CV_32FC2, [0, 0, W, 0, W, H, 0, H]));
    const M = T(cv.getPerspectiveTransform(sp, dp));
    cv.warpPerspective(src, dst, M, new cv.Size(W, H), cv.INTER_LINEAR, cv.BORDER_REPLICATE, new cv.Scalar());
    return new ImageData(new Uint8ClampedArray(dst.data), W, H);
  } finally { for (const m of mats) { try { m.delete() } catch (e) {} } }
}
function homog(src, dst) {
  const A = [], b = [];
  for (let i = 0; i < 4; i++) { const [u, v] = src[i], [x, y] = dst[i]; A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]); b.push(x); A.push([0, 0, 0, u, v, 1, -u * y, -v * y]); b.push(y) }
  for (let c = 0; c < 8; c++) {
    let p = c; for (let r = c + 1; r < 8; r++) if (Math.abs(A[r][c]) > Math.abs(A[p][c])) p = r;
    [A[c], A[p]] = [A[p], A[c]]; [b[c], b[p]] = [b[p], b[c]];
    for (let r = 0; r < 8; r++) if (r !== c) { const f = A[r][c] / A[c][c]; for (let k = c; k < 8; k++) A[r][k] -= f * A[c][k]; b[r] -= f * b[c] }
  }
  return b.map((v, i) => v / A[i][i]);
}
function jsWarp(img, q, W, H) {
  const M = homog([[0, 0], [W, 0], [W, H], [0, H]], q), sw = img.width, sh = img.height, sd = img.data, out = new ImageData(W, H), od = out.data, mx = sw - 1.001, my = sh - 1.001;
  for (let v = 0; v < H; v++) for (let u = 0; u < W; u++) {
    const uu = u + .5, vv = v + .5, z = M[6] * uu + M[7] * vv + 1;
    let x = (M[0] * uu + M[1] * vv + M[2]) / z - .5, y = (M[3] * uu + M[4] * vv + M[5]) / z - .5;
    x = x < 0 ? 0 : x > mx ? mx : x; y = y < 0 ? 0 : y > my ? my : y;
    const x0 = x | 0, y0 = y | 0, fx = x - x0, fy = y - y0, i0 = (y0 * sw + x0) * 4, i1 = i0 + sw * 4, o = (v * W + u) * 4;
    for (let k = 0; k < 3; k++) { const a = sd[i0 + k] + (sd[i0 + 4 + k] - sd[i0 + k]) * fx, b = sd[i1 + k] + (sd[i1 + 4 + k] - sd[i1 + k]) * fx; od[o + k] = a + (b - a) * fy }
    od[o + 3] = 255;
  }
  return out;
}

/* ---------- bộ lọc ---------- */
function blur(g, w, h) {
  const t = new Float32Array(g.length), o = new Float32Array(g.length);
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; t[i] = (g[x > 0 ? i - 1 : i] + g[i] + g[x < w - 1 ? i + 1 : i]) / 3 }
  for (let y = 0; y < h; y++) for (let x = 0; x < w; x++) { const i = y * w + x; o[i] = (t[y > 0 ? i - w : i] + t[i] + t[y < h - 1 ? i + w : i]) / 3 }
  return o;
}
function background(g, w, h) {
  const B = Math.max(8, Math.round(Math.max(w, h) / 48)), gw = Math.ceil(w / B), gh = Math.ceil(h / B);
  let m = new Float32Array(gw * gh);
  for (let y = 0; y < h; y++) { const r = ((y / B) | 0) * gw; for (let x = 0; x < w; x++) { const v = g[y * w + x], gi = r + ((x / B) | 0); if (v > m[gi]) m[gi] = v } }
  const dil = new Float32Array(m.length);
  for (let y = 0; y < gh; y++) for (let x = 0; x < gw; x++) { let v = 0; for (let j = -1; j <= 1; j++) for (let i = -1; i <= 1; i++) { const yy = y + j, xx = x + i; if (yy >= 0 && yy < gh && xx >= 0 && xx < gw) v = Math.max(v, m[yy * gw + xx]) } dil[y * gw + x] = v }
  m = blur(blur(dil, gw, gh), gw, gh);
  const bg = new Float32Array(w * h);
  for (let y = 0; y < h; y++) {
    let gy = (y + .5) / B - .5; gy = gy < 0 ? 0 : gy > gh - 1 ? gh - 1 : gy; const y0 = gy | 0, y1 = Math.min(gh - 1, y0 + 1), fy = gy - y0;
    for (let x = 0; x < w; x++) {
      let gx = (x + .5) / B - .5; gx = gx < 0 ? 0 : gx > gw - 1 ? gw - 1 : gx; const x0 = gx | 0, x1 = Math.min(gw - 1, x0 + 1), fx = gx - x0;
      const a = m[y0 * gw + x0] + (m[y0 * gw + x1] - m[y0 * gw + x0]) * fx, b = m[y1 * gw + x0] + (m[y1 * gw + x1] - m[y1 * gw + x0]) * fx;
      bg[y * w + x] = a + (b - a) * fy;
    }
  }
  return bg;
}
function filterImg(id, mode) {
  if (mode === 'orig') return;
  const { width: w, height: h, data: d } = id, n = w * h, g = new Float32Array(n);
  for (let i = 0; i < n; i++) g[i] = d[i * 4] * .299 + d[i * 4 + 1] * .587 + d[i * 4 + 2] * .114;
  const bg = background(g, w, h);
  for (let i = 0; i < n; i++) {
    const p = i * 4, b = Math.max(bg[i], 40), r = g[i] / b;
    if (mode === 'bw') { let v = (r - .48) / .42; v = v < 0 ? 0 : v > 1 ? 1 : v; v = v * v * (3 - 2 * v); d[p] = d[p + 1] = d[p + 2] = v * 255 }
    else if (mode === 'gray') { let v = (r - .1) / .82; v = v < 0 ? 0 : v > 1 ? 1 : v; d[p] = d[p + 1] = d[p + 2] = Math.pow(v, 1.25) * 255 }
    else { const f = 250 / b; for (let k = 0; k < 3; k++) { const v = d[p + k] * f; d[p + k] = (v - 128) * 1.18 + 128 } }
  }
}

/* ---------- xử lý một trang ---------- */
async function processPage(m) {
  /* giữ ảnh gốc độ phân giải cao (tới 4096 điểm) để chữ nét sau khi nắn */
  const bmp = m.bmp, s = Math.min(1, 4096 / Math.max(bmp.width, bmp.height));
  const sw = Math.round(bmp.width * s), sh = Math.round(bmp.height * s);
  const oc = new OffscreenCanvas(sw, sh), x = oc.getContext('2d', { willReadFrequently: true });
  x.imageSmoothingQuality = 'high'; x.drawImage(bmp, 0, 0, sw, sh); bmp.close();
  const img = x.getImageData(0, 0, sw, sh);
  let quad = m.quad ? m.quad.map(([a, b]) => [a * s, b * s]) : null, found = !!quad;
  if (!quad) {
    await waitCV(20000);
    if (cv) { const sm = scaleData(img, 1000), q = findQuad(sm.img); if (q) { quad = q.map(([a, b]) => [a / sm.s, b / sm.s]); found = true } }
    if (!quad && m.hint) { quad = m.hint.map(([a, b]) => [a * s, b * s]); found = true }   // khung đã khớp lúc ngắm
    if (!quad) quad = [[0, 0], [sw, 0], [sw, sh], [0, sh]];
  }
  const [W, H] = outSize(quad, sw, sh, 2400);
  const out = cv ? cvWarp(img, quad, W, H) : jsWarp(img, quad, W, H);
  filterImg(out, m.filter);
  let c = new OffscreenCanvas(W, H); c.getContext('2d').putImageData(out, 0, 0);
  const r = ((m.rot % 4) + 4) % 4;
  if (r) { const o = new OffscreenCanvas(r % 2 ? H : W, r % 2 ? W : H), y = o.getContext('2d'); y.translate(o.width / 2, o.height / 2); y.rotate(r * Math.PI / 2); y.drawImage(c, -W / 2, -H / 2); c = o }
  const outBlob = await c.convertToBlob({ type: 'image/jpeg', quality: .92 });
  const ts = Math.min(1, 420 / Math.max(c.width, c.height)), tc = new OffscreenCanvas(Math.round(c.width * ts), Math.round(c.height * ts)), tx = tc.getContext('2d');
  tx.imageSmoothingQuality = 'high'; tx.drawImage(c, 0, 0, tc.width, tc.height);
  const thumb = await tc.convertToBlob({ type: 'image/jpeg', quality: .8 });
  const orig = m.makeOrig ? await oc.convertToBlob({ type: 'image/jpeg', quality: .88 }) : null;
  return { data: { quad, found, out: outBlob, thumb, orig, w: c.width, h: c.height, sw, sh } };
}
