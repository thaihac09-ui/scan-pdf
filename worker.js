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
  if (m.cmd === 'orient') { const b = m.bmp, o = new OffscreenCanvas(b.width, b.height), x = o.getContext('2d'); x.drawImage(b, 0, 0); return { data: upsideDown(x.getImageData(0, 0, b.width, b.height)) } }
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
        const qs = []; let poly = null;
        for (const eps of [.01, .015, .02, .03, .045, .06, .08, .1]) {
          const ap = new cv.Mat(); cv.approxPolyDP(hull, ap, eps * peri, true); const n = ap.rows;
          const pts = []; for (let j = 0; j < n; j++) pts.push([ap.data32S[j * 2], ap.data32S[j * 2 + 1]]);
          ap.delete();
          if (n >= 5 && n <= 10 && !poly) poly = pts;
          if (n === 4) { qs.push([pts, false]); break }
          if (n < 4) break;
        }
        /* góc gấp / góc rách: kéo dài 4 mép dài nhất, lấy giao điểm làm góc thật */
        if (poly) { const v = longest4(poly); if (v) qs.push([v, false]) }
        if (!qs.length) {
          const r = cv.minAreaRect(hull), an = r.angle * Math.PI / 180, bb = Math.cos(an) * .5, a = Math.sin(an) * .5, w = r.size.width, h = r.size.height, x = r.center.x, y = r.center.y;
          const p0 = [x - a * h - bb * w, y + bb * h - a * w], p1 = [x + a * h - bb * w, y - bb * h - a * w];
          qs.push([[p0, p1, [2 * x - p0[0], 2 * y - p0[1]], [2 * x - p1[0], 2 * y - p1[1]]], true]);
        }
        hull.delete(); c.delete();
        for (let [q, rect] of qs) {
          q = order4(q); if (!convex(q)) continue;
          const qa = area(q); if (qa < total * .05 || qa > total * .98) continue;
          const as = angleScore(q); if (as <= 0) continue;
          const fill = Math.min(ha, qa) / Math.max(ha, qa); if (fill < .7) continue;
          cands.push({ q, qa, as, fill, rect });
        }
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
  /* tiêu cự ước tính hay bị nhiễu khi chụp gần như thẳng từ trên xuống: khi đó dùng tiêu cự điện thoại thông thường */
  let f = f2 > 0 ? Math.sqrt(f2) : 0; if (!(f > maxDim * .5 && f < maxDim * 2.2)) f = maxDim * .8;
  { /* một cặp cạnh đối gần song song (nghiêng 1 chiều) thì không ước tính được tiêu cự */
    const ang = (p, q, r, s) => { const ux = q[0] - p[0], uy = q[1] - p[1], vx = r[0] - s[0], vy = r[1] - s[1]; return Math.abs(Math.asin(Math.max(-1, Math.min(1, (ux * vy - uy * vx) / (Math.hypot(ux, uy) * Math.hypot(vx, vy)))))) };
    if (ang(tl, tr, br, bl) < .06 || ang(tl, bl, br, tr) < .06) f = maxDim * .8 }
  const nn = n => { const x = (n[0] - u0 * n[2]) / f, y = (n[1] - v0 * n[2]) / f; return x * x + y * y + n[2] * n[2] };
  const r = Math.sqrt(nn(n2) / nn(n3)); return isFinite(r) && r > 0 ? r : null;
}
function outSize(q, iw, ih, limit, snap = true, minL = 1754) {
  const [tl, tr, br, bl] = q, wT = dist(tl, tr), wB = dist(bl, br), hL = dist(tl, bl), hR = dist(tr, br);
  const simple = (wT + wB) / (hL + hR);
  let r = aspect(q, iw / 2, ih / 2, Math.max(iw, ih));
  if (!r || Math.abs(r / simple - 1) > .35) r = simple;
  const rr = r < 1 ? 1 / r : r;
  if (snap && Math.abs(rr - Math.SQRT2) / Math.SQRT2 < .15) r = r < 1 ? Math.SQRT1_2 : Math.SQRT2;   // khổ A4
  let H = Math.max(hL, hR), W = H * r;
  if (W < Math.max(wT, wB)) { W = Math.max(wT, wB); H = W / r }
  /* trang ra dài 1754–2400 điểm (A4 ≈ 150–200 dpi), phóng tối đa 1,6 lần */
  const L = Math.max(W, H), s = Math.min(limit / L, Math.max(1, Math.min(1.6, minL / L)));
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
  /* cân bằng trắng theo màu giấy (giấy ngả vàng / ánh đèn) để đo màu mực cho đúng */
  let sr = 0, sg = 0, sb = 0, sn = 0;
  for (let i = 0; i < n; i += 3) if (g[i] > Math.max(bg[i], 40) * .9) { sr += d[i * 4]; sg += d[i * 4 + 1]; sb += d[i * 4 + 2]; sn++ }
  const pl = sn ? (sr * .299 + sg * .587 + sb * .114) / sn : 1;
  const kr = sn ? Math.min(1.6, Math.max(.6, pl / (sr / sn))) : 1, kg = sn ? Math.min(1.6, Math.max(.6, pl / (sg / sn))) : 1, kb = sn ? Math.min(1.6, Math.max(.6, pl / (sb / sn))) : 1;
  for (let i = 0; i < n; i++) {
    const p = i * 4, b = Math.max(bg[i], 40), r = g[i] / b;
    d[p] = Math.min(255, d[p] * kr); d[p + 1] = Math.min(255, d[p + 1] * kg); d[p + 2] = Math.min(255, d[p + 2] * kb);
    /* mực màu (dấu đỏ, chữ ký xanh): độ đậm màu so với nền, kể cả mực đỏ đã phai nhạt */
    const R = d[p], G = d[p + 1], Bl = d[p + 2], mx = Math.max(R, G, Bl), mn = Math.min(R, G, Bl), chroma = (mx - mn) / b;
    const ink = chroma > .085 && r < .92 && (mx - mn) > 14;   // nét mực có màu thật (dấu, chữ ký)
    if (mode === 'color' || ((mode === 'bw' || mode === 'gray') && ink)) {
      /* độ sáng đích: nền giấy thành trắng, chữ đậm lên (giống bộ lọc Xám), nét màu giữ độ đậm vừa */
      let L;
      if (ink) L = Math.max(45, 255 - (1 - r) * 520);   // dấu phai cũng đậm như dấu mới
      else { let t = (r - .15) / .72; t = t < 0 ? 0 : t > 1 ? 1 : t; L = Math.pow(t, 1.7) * 255 }
      /* màu: nét màu thật thì tăng màu; chữ đen, nền giấy thì bớt ám màu cho đen, trắng sạch */
      const f = 255 / b, y = g[i] * f;
      /* mực phai (màu nhạt) được tăng màu mạnh hơn để mọi con dấu đậm đều nhau */
      const sat = ink ? Math.min(3.2, Math.max(mode === 'color' ? 1.35 : 1.6, .6 / chroma)) : .35 * (1 - Math.min(1, Math.max(0, (r - .7) / .2)));
      for (let k = 0; k < 3; k++) { const c = L + ([R, G, Bl][k] * f - y) * sat; d[p + k] = c < 0 ? 0 : c > 255 ? 255 : c }
      continue;
    }
    if (mode === 'bw') { let v = (r - .48) / .42; v = v < 0 ? 0 : v > 1 ? 1 : v; v = v * v * (3 - 2 * v); d[p] = d[p + 1] = d[p + 2] = v * 255 }
    else if (mode === 'gray') { let v = (r - .1) / .82; v = v < 0 ? 0 : v > 1 ? 1 : v; d[p] = d[p + 1] = d[p + 2] = Math.pow(v, 1.25) * 255 }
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
    const hint = m.hint ? m.hint.map(([a, b]) => [a * s, b * s]) : null;   // khung xanh đã khớp lúc ngắm
    if (cv) {
      const sm = scaleData(img, 1000), q = findQuad(sm.img);
      /* so khung dò lại với khung lúc ngắm, giữ khung nào khớp mép giấy hơn */
      const cands = [];
      if (q) cands.push(q);
      if (hint) cands.push(hint.map(([a, b]) => [a * sm.s, b * sm.s]));
      if (cands.length) {
        const best = cands.length > 1 ? pickBest(sm.img, cands) : cands[0];
        quad = best.map(([a, b]) => [a / sm.s, b / sm.s]); found = true;
      }
    }
    if (!quad && hint) { quad = hint; found = true }
    if (!quad) quad = [[0, 0], [sw, 0], [sw, sh], [0, sh]];
  }
  const orig = m.makeOrig ? await oc.convertToBlob({ type: 'image/jpeg', quality: .88 }) : null;
  /* sách mở đôi: tìm gáy sách rồi tách thành 2 trang, mỗi trang nắn riêng */
  if (m.split) {
    const t = gutter(img, quad), M = homog([[0, 0], [1, 0], [1, 1], [0, 1]], quad);
    const P = (u, v) => { const z = M[6] * u + M[7] * v + 1; return [(M[0] * u + M[1] * v + M[2]) / z, (M[3] * u + M[4] * v + M[5]) / z] };
    const top = P(t, 0), bot = P(t, 1);
    const halves = [await renderPage(img, [quad[0], top, bot, quad[3]], found, m), await renderPage(img, [top, quad[1], quad[2], bot], found, m)];
    return { data: { split: true, halves, found, orig, sw, sh } };
  }
  const r = await renderPage(img, quad, found, m);
  return { data: Object.assign(r, { found, orig, sw, sh }) };
}
/* nắn + làm sạch + lọc + xoay một trang theo khung quad */
async function renderPage(img, quad, found, m) {
  /* A3: giữ nét hơn (cạnh dài 2480–3400 điểm) vì tờ giấy to gấp đôi A4 */
  const a3 = m.paper === 'a3', [W, H] = outSize(quad, img.width, img.height, a3 ? 3400 : 2400, m.paper !== 'free', a3 ? 2480 : 1754);
  const out = cv ? cvWarp(img, quad, W, H) : jsWarp(img, quad, W, H);
  if (found) {
    /* góc gấp / góc rách: phần nền bàn lọt vào góc trang được tô lại bằng màu giấy */
    try { fillCorners(out) } catch (e) {}
    /* ngón tay giữ giấy ở mép trang, lỗ bấm/lỗ đục: tô lại bằng màu giấy */
    if (m.clean !== false) { try { cleanPage(out) } catch (e) {} }
  }
  /* lần đầu: tự xoay 180° nếu chữ đang lộn ngược */
  let rot = m.rot || 0;
  if (m.autoRot) { try { if (upsideDown(out).flip) rot = 2 } catch (e) {} }
  filterImg(out, m.filter);
  let c = new OffscreenCanvas(W, H); c.getContext('2d').putImageData(out, 0, 0);
  const r = ((rot % 4) + 4) % 4;
  if (r) { const o = new OffscreenCanvas(r % 2 ? H : W, r % 2 ? W : H), y = o.getContext('2d'); y.translate(o.width / 2, o.height / 2); y.rotate(r * Math.PI / 2); y.drawImage(c, -W / 2, -H / 2); c = o }
  const outBlob = await c.convertToBlob({ type: 'image/jpeg', quality: .92 });
  const ts = Math.min(1, 420 / Math.max(c.width, c.height)), tc = new OffscreenCanvas(Math.round(c.width * ts), Math.round(c.height * ts)), tx = tc.getContext('2d');
  tx.imageSmoothingQuality = 'high'; tx.drawImage(c, 0, 0, tc.width, tc.height);
  const thumb = await tc.convertToBlob({ type: 'image/jpeg', quality: .8 });
  return { quad, rot: r, out: outBlob, thumb, w: c.width, h: c.height };
}

/* gáy sách: cột tối nhất (bóng gáy) ở khoảng giữa trang mở đôi; không rõ thì lấy chính giữa */
function gutter(img, quad) {
  const [W, H] = outSize(quad, img.width, img.height, 600, false), o = cv ? cvWarp(img, quad, W, H) : jsWarp(img, quad, W, H), d = o.data;
  const col = new Float32Array(W), y0 = Math.round(H * .1), y1 = Math.round(H * .9);
  for (let y = y0; y < y1; y++) for (let x = 0; x < W; x++) { const p = (y * W + x) * 4; col[x] += d[p] * .299 + d[p + 1] * .587 + d[p + 2] * .114 }
  const sm = new Float32Array(W); for (let x = 2; x < W - 2; x++) sm[x] = (col[x - 2] + col[x - 1] + col[x] + col[x + 1] + col[x + 2]) / 5;
  const a = Math.round(W * .38), b = Math.round(W * .62); let bx = -1, bv = 1e18;
  for (let x = a; x <= b; x++) if (sm[x] < bv) { bv = sm[x]; bx = x }
  const ref = [...sm.slice(a, b + 1)].sort((p, q) => p - q)[Math.round((b - a) * .6)];
  return bx > 0 && bv < ref * .96 ? bx / W : .5;
}

/* Làm sạch trang: xoá ngón tay chạm mép trang và lỗ bấm/lỗ đục gần lề, tô bằng màu giấy */
function cleanPage(id) {
  const W = id.width, H = id.height, d = id.data, n = W * H, S = Math.min(W, H);
  /* màu giấy: trung bình các điểm sáng nhất */
  const ls = []; for (let i = 0; i < n; i += 7) { const p = i * 4; ls.push(d[p] * .299 + d[p + 1] * .587 + d[p + 2] * .114) }
  ls.sort((a, b) => a - b); const th = ls[Math.floor(ls.length * .7)];
  let pr = 0, pg = 0, pb = 0, pn = 0;
  for (let i = 0; i < n; i += 7) { const p = i * 4; if (d[p] * .299 + d[p + 1] * .587 + d[p + 2] * .114 >= th) { pr += d[p]; pg += d[p + 1]; pb += d[p + 2]; pn++ } }
  if (!pn) return; pr /= pn; pg /= pn; pb /= pn; const PL = pr * .299 + pg * .587 + pb * .114;
  if (PL < 90) return;
  const kr = PL / pr, kg = PL / pg, kb = PL / pb;
  const lab = new Uint8Array(n), q = new Int32Array(n);
  const paint = (len, rad) => {
    const R = rad | 0;
    for (let k = 0; k < len; k++) { const i = q[k], x = i % W, y = (i / W) | 0;
      for (let yy = Math.max(0, y - R); yy <= Math.min(H - 1, y + R); yy++) for (let xx = Math.max(0, x - R); xx <= Math.min(W - 1, x + R); xx++) { const p = (yy * W + xx) * 4; d[p] = pr; d[p + 1] = pg; d[p + 2] = pb } }
  };
  /* 1) ngón tay: vùng màu da liền khối chạm mép trang */
  const skin = i => { const p = i * 4, r = d[p] * kr, g = d[p + 1] * kg, b = d[p + 2] * kb, mx = r > g ? (r > b ? r : b) : (g > b ? g : b), mn = r < g ? (r < b ? r : b) : (g < b ? g : b);
    return mx > 60 && r >= g && g >= b && r - g > 10 && g - b > 4 && (mx - mn) / mx > .16 && (mx - mn) / mx < .75 && r < PL * 1.02 };
  const seeds = []; for (let x = 0; x < W; x++) seeds.push(x, (H - 1) * W + x); for (let y = 0; y < H; y++) seeds.push(y * W, y * W + W - 1);
  for (const s0 of seeds) {
    if (lab[s0] || !skin(s0)) continue; lab[s0] = 1; let h = 0, t = 0; q[t++] = s0; let x0 = W, x1 = 0, y0 = H, y1 = 0;
    while (h < t) { const i = q[h++], x = i % W, y = (i / W) | 0; if (x < x0) x0 = x; if (x > x1) x1 = x; if (y < y0) y0 = y; if (y > y1) y1 = y;
      if (x > 0 && !lab[i - 1] && skin(i - 1)) { lab[i - 1] = 1; q[t++] = i - 1 } if (x < W - 1 && !lab[i + 1] && skin(i + 1)) { lab[i + 1] = 1; q[t++] = i + 1 }
      if (y > 0 && !lab[i - W] && skin(i - W)) { lab[i - W] = 1; q[t++] = i - W } if (y < H - 1 && !lab[i + W] && skin(i + W)) { lab[i + W] = 1; q[t++] = i + W } }
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1, deep = Math.min(x1 + 1, W - x0, y1 + 1, H - y0);
    if (t > n * .0012 && t / (bw * bh) > .35 && deep < S * .35) paint(t, S * .006 + 2);
  }
  /* 2) lỗ bấm / lỗ đục: chấm tròn tối, đặc, cỡ 4–12 mm, nằm trong dải lề */
  const bx = Math.round(W * .13), by = Math.round(H * .1);
  const inBand = (x, y) => x < bx || x >= W - bx || y < by || y >= H - by;
  const dark = i => { const p = i * 4; return d[p] * .299 + d[p + 1] * .587 + d[p + 2] * .114 < PL * .62 };
  const dmin = S * .017, dmax = S * .06;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const s0 = y * W + x; if (lab[s0] || !inBand(x, y) || !dark(s0)) continue;
    lab[s0] = 2; let h = 0, t = 0; q[t++] = s0; let x0 = W, x1 = 0, y0 = H, y1 = 0, big = false;
    while (h < t) { const i = q[h++], xx = i % W, yy = (i / W) | 0; if (xx < x0) x0 = xx; if (xx > x1) x1 = xx; if (yy < y0) y0 = yy; if (yy > y1) y1 = yy;
      if (t > dmax * dmax * 2) { big = true }
      const nb = [xx > 0 ? i - 1 : -1, xx < W - 1 ? i + 1 : -1, yy > 0 ? i - W : -1, yy < H - 1 ? i + W : -1];
      for (const j of nb) if (j >= 0 && !lab[j] && dark(j)) { lab[j] = 2; if (t < n) q[t++] = j } }
    if (big) continue;
    const bw = x1 - x0 + 1, bh = y1 - y0 + 1, ar = bw / bh, fill = t / (bw * bh);
    if (bw >= dmin && bw <= dmax && bh >= dmin && bh <= dmax && ar > .75 && ar < 1.33 && fill > .62 && fill < .9 &&
        inBand(x0, y0) && inBand(x1, y1) && (x1 < bx || x0 >= W - bx || y1 < by || y0 >= H - by)) paint(t, S * .004 + 2);
  }
}

/* Từ đa giác 5–10 đỉnh (góc bị gấp/cắt), giữ 4 cạnh dài nhất rồi lấy giao điểm cạnh kề làm góc */
function longest4(P) {
  const n = P.length, E = [];
  for (let i = 0; i < n; i++) { const a = P[i], b = P[(i + 1) % n]; E.push({ i, a, b, L: Math.hypot(b[0] - a[0], b[1] - a[1]) }) }
  const top = E.slice().sort((x, y) => y.L - x.L).slice(0, 4).sort((x, y) => x.i - y.i);
  const per = E.reduce((s, e) => s + e.L, 0); if (top.reduce((s, e) => s + e.L, 0) < per * .7) return null;
  const line = e => { const dx = e.b[0] - e.a[0], dy = e.b[1] - e.a[1], L = Math.hypot(dx, dy); return { x: e.a[0], y: e.a[1], vx: dx / L, vy: dy / L } };
  const q = [];
  for (let k = 0; k < 4; k++) {
    const L1 = line(top[k]), L2 = line(top[(k + 1) % 4]);
    if (Math.abs(L1.vx * L2.vy - L1.vy * L2.vx) < .5) return null;     // 2 cạnh kề phải gần vuông góc
    const p = cross(L1, L2); if (!p) return null; q.push(p);
  }
  return q;
}

/* Tô góc gấp: ở mỗi góc trang đã nắn, loang từ đúng điểm góc qua các điểm KHÔNG giống màu giấy
   (mặt bàn lọt vào chỗ góc bị gấp), rồi tô vùng đó bằng màu giấy lấy ngay cạnh góc. */
function fillCorners(id) {
  const W = id.width, H = id.height, d = id.data, R = Math.round(Math.min(W, H) * .3);
  for (let k = 0; k < 4; k++) {
    const cx = k === 1 || k === 2 ? W - 1 : 0, cy = k >= 2 ? H - 1 : 0, sx = cx ? -1 : 1, sy = cy ? -1 : 1;
    /* màu giấy: những điểm sáng nhất trong ô vuông quanh góc */
    const lum = [], at = (x, y) => (y * W + x) * 4;
    for (let j = 0; j < R; j += 3) for (let i = 0; i < R; i += 3) { const p = at(cx + sx * i, cy + sy * j); lum.push([d[p] * .299 + d[p + 1] * .587 + d[p + 2] * .114, p]) }
    lum.sort((a, b) => b[0] - a[0]);
    const top = lum.slice(0, Math.max(10, lum.length * .3 | 0)); let pr = 0, pg = 0, pb = 0;
    for (const [, p] of top) { pr += d[p]; pg += d[p + 1]; pb += d[p + 2] } pr /= top.length; pg /= top.length; pb /= top.length;
    const paperL = pr * .299 + pg * .587 + pb * .114; if (paperL < 90) continue;
    const notPaper = p => { const dr = d[p] - pr, dg = d[p + 1] - pg, db = d[p + 2] - pb; const l = d[p] * .299 + d[p + 1] * .587 + d[p + 2] * .114; return l < paperL * .78 || Math.sqrt(dr * dr + dg * dg + db * db) > 70 };
    if (!notPaper(at(cx, cy)) && !notPaper(at(cx + sx * 2, cy + sy * 2))) continue;   // góc vẫn là giấy
    /* loang trong ô R×R quanh góc */
    const seen = new Uint8Array(R * R), st = [0], idx = (i, j) => j * R + i; seen[0] = 1; let n = 0, over = false;
    const cells = [];
    while (st.length) {
      const v = st.pop(), i = v % R, j = (v / R) | 0; cells.push(v); n++;
      if (i >= R - 2 || j >= R - 2) over = true;
      for (const [di, dj] of [[1, 0], [0, 1], [-1, 0], [0, -1]]) {
        const ni = i + di, nj = j + dj; if (ni < 0 || nj < 0 || ni >= R || nj >= R) continue;
        const q = idx(ni, nj); if (seen[q]) continue; seen[q] = 1;
        /* chỉ đi qua vùng mặt bàn "dày" (điểm lệch vào trong 4 điểm cũng là mặt bàn), không chạy theo viền mỏng dọc mép */
        const ii = Math.min(R - 1, ni + 4), jj = Math.min(R - 1, nj + 4);
        if (notPaper(at(cx + sx * ni, cy + sy * nj)) && notPaper(at(cx + sx * ii, cy + sy * jj))) st.push(q);
      }
    }
    if (over || n < 20) continue;            // loang ra quá xa: không phải góc gấp, bỏ qua cho an toàn
    /* nới vùng thêm 3 điểm để xoá viền mép gấp, rồi tô màu giấy */
    const mask = new Uint8Array(R * R); for (const v of cells) mask[v] = 1;
    for (let pass = 0; pass < 6; pass++) {
      const add = [];
      for (let j = 0; j < R; j++) for (let i = 0; i < R; i++) if (!mask[idx(i, j)] && ((i > 0 && mask[idx(i - 1, j)]) || (j > 0 && mask[idx(i, j - 1)]) || (i < R - 1 && mask[idx(i + 1, j)]) || (j < R - 1 && mask[idx(i, j + 1)]))) add.push(idx(i, j));
      for (const v of add) mask[v] = 1;
    }
    for (let v = 0; v < R * R; v++) if (mask[v]) { const p = at(cx + sx * (v % R), cy + sy * ((v / R) | 0)); d[p] = pr; d[p + 1] = pg; d[p + 2] = pb }
  }
}

/* Chấm 2–3 khung bằng mức "có mép thật", trả khung tốt nhất */
function pickBest(img, cands) {
  const mats = [], T = x => (mats.push(x), x);
  try {
    const src = T(cv.matFromImageData(img)), g = T(new cv.Mat()), e = T(new cv.Mat());
    cv.cvtColor(src, g, cv.COLOR_RGBA2GRAY); cv.GaussianBlur(g, g, new cv.Size(5, 5), 0); cv.Canny(g, e, 25, 75);
    let best = cands[0], bs = -1;
    for (const q of cands) { const o = order4(q), sc = support(o, e.data, g.data, img.width, img.height); if (sc > bs) { bs = sc; best = o } }
    return best;
  } catch (err) { return cands[0] }
  finally { for (const m of mats) { try { m.delete() } catch (e) {} } }
}

/* Chữ lộn ngược? Chữ Việt/Latin có nhiều nét và dấu NẰM TRÊN thân chữ (b d h k l t, chữ hoa, dấu sắc huyền hỏi ngã mũ)
   hơn là thò xuống dưới (g p q y, dấu nặng). Đo lượng mực trên và dưới thân chữ của từng dòng. */
function upsideDown(id) {
  const W0 = id.width, H0 = id.height, k = Math.min(1, 1400 / H0), w = Math.round(W0 * k), h = Math.round(H0 * k);
  const d = id.data, g = new Float32Array(w * h);
  for (let y = 0; y < h; y++) { const sy = Math.min(H0 - 1, (y / k) | 0); for (let x = 0; x < w; x++) { const i = (sy * W0 + Math.min(W0 - 1, (x / k) | 0)) * 4; g[y * w + x] = d[i] * .299 + d[i + 1] * .587 + d[i + 2] * .114 } }
  const bg = background(g, w, h);
  const ink = new Uint8Array(w * h);
  for (let i = 0; i < w * h; i++) ink[i] = g[i] < Math.max(bg[i], 40) * .6 ? 1 : 0;
  /* bỏ vật đen lớn (kẹp giấy, bóng): ô 16×16 có quá nửa là mực thì không tính */
  const C = 16;
  for (let by = 0; by < h; by += C) for (let bx = 0; bx < w; bx += C) {
    let s = 0, n = 0; for (let y = by; y < Math.min(h, by + C); y++) for (let x = bx; x < Math.min(w, bx + C); x++) { s += ink[y * w + x]; n++ }
    if (s > n * .5) for (let y = by; y < Math.min(h, by + C); y++) for (let x = bx; x < Math.min(w, bx + C); x++) ink[y * w + x] = 0;
  }
  let A = 0, B = 0, lines = 0, votes = 0;
  /* đo theo 5 dải dọc: dòng chữ hơi nghiêng vẫn tách được */
  const NS = 5, prof = new Float32Array(h);
  for (let st = 0; st < NS; st++) {
    const x0 = Math.round(w * (.04 + .92 * st / NS)), x1 = Math.round(w * (.04 + .92 * (st + 1) / NS));
    prof.fill(0);
    for (let y = Math.round(h * .02); y < h * .98; y++) { let c = 0; for (let x = x0; x < x1; x++) c += ink[y * w + x]; prof[y] = c }
    const nz = Array.from(prof).filter(v => v > 0).sort((a, b) => a - b); if (nz.length < 20) continue;
    const thr = Math.max(1, nz[Math.floor(nz.length * .9)] * .12);
    let y = 0;
    while (y < h) {
      if (prof[y] < thr) { y++; continue }
      let y2 = y; while (y2 < h && prof[y2] >= thr) y2++;
      const L = y2 - y;
      if (L >= 6 && L <= 60) {
        let pk = 0; for (let j = y; j < y2; j++) pk = Math.max(pk, prof[j]);
        let c0 = y; while (c0 < y2 && prof[c0] < pk * .5) c0++;
        let c1 = y2 - 1; while (c1 > c0 && prof[c1] < pk * .5) c1--;
        let a = 0, b = 0; for (let j = y; j < c0; j++) a += prof[j]; for (let j = c1 + 1; j < y2; j++) b += prof[j];
        if (a + b > pk * .3) { A += a; B += b; lines++; votes += a > b * 1.15 ? 1 : b > a * 1.15 ? -1 : 0 }
      }
      y = y2;
    }
  }
  const flip = lines >= 15 && votes <= -Math.max(5, lines * .04) && B > A * 1.04;
  return { flip, A: Math.round(A), B: Math.round(B), lines, votes };
}
