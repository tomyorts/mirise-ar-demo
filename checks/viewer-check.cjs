// Checks index.html and teeth.html in headless Chromium (desktop size with a mouse, phone size with touch).
// Run:  node checks/viewer-check.cjs [folder]     (needs the `playwright` package and its Chromium)
// It serves this repository (or the folder given: a copy of the site) from a local port, so it tests the
// files as they are on disk. The pages are measured as shipped: the check changes no setting of the viewer.
// Touch is real touch input sent through the DevTools protocol, not synthetic events. One test is the
// exception and says so below: "two movements inside one drawn frame".
// Chromium only: nothing here says how Safari on an iPhone behaves.
//
// What it asserts for each page:
//  - only the page, the three scripts and the model file are requested, all from this server; no error
//  - the model is really drawn (pixels counted in a screenshot of the viewer) and its size is shown in mm
//  - one finger / left button: a drag of a quarter of the viewer width turns the view by about 86°, the
//    same at any speed and after the viewer changed size; the view stops when the finger stops; vertical
//    swipes go over the poles (upside down); sideways swipes go round more than 360°
//  - two movements that reach the page inside one drawn frame both count. Chromium hands real movement
//    to a page at most once per frame, so here the finger or button goes down for real and the two
//    movements are events made by the script
//  - two fingers: a pinch changes the camera distance in proportion to the finger distance; moving both
//    fingers moves the model by the same number of pixels, up/down and sideways, portrait and landscape,
//    without changing its distance; a second or third finger landing during a drag causes no jump
//  - mouse: one wheel notch zooms by a modest step, a right-button drag moves the model with the pointer,
//    and a mouse drag works after the screen was touched
//  - a view button ends exactly in its view, also when pressed in the same instant as a finger movement
//  - drags that start on the caption or between the view buttons turn the model and do not scroll the page
//  - controls meant for a finger are at least 44 px high
//  - while the model file is on its way the viewer says so; if the file or a script cannot be loaded, or
//    the WebGL context is lost, a message is painted inside the viewer and the size line stops saying
//    読み込み中…
//  - teeth.html: each jaw is drawn from above and from below (both sides of the scan surface)
//  - the AR links: Quick Look link is <a rel="ar"> whose first child is an <img>, points at the right file,
//    scale lock on the gauge only; Android intent carries the absolute GLB URL; a disabled AR button does
//    nothing from the keyboard; an enabled one reports that a launch was requested
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const zlib = require('node:zlib');
const { chromium, devices } = require('playwright');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.glb': 'model/gltf-binary', '.usdz': 'model/vnd.usdz+zip', '.css': 'text/css', '.json': 'application/json' };
const PAGES = [
  { name: 'index.html', glb: 'gauge.glb', usdz: 'gauge.usdz', locked: true, top: 'vy' },
  { name: 'teeth.html', glb: 'teeth.glb', usdz: 'teeth.usdz', locked: false, top: 'vy' },
];
const VENDOR = ['three.min.js', 'TrackballControls.js', 'GLTFLoader.js'].map((f) => `/vendor/three-0.147.0/${f}`);
const PHONE = { deviceScaleFactor: 3, hasTouch: true, isMobile: true };
const deg = (rad) => rad * 180 / Math.PI;

function serve() {
  const server = http.createServer((req, res) => {
    const rel = decodeURIComponent(new URL(req.url, 'http://x').pathname).replace(/\/$/, '/index.html');
    const file = path.join(ROOT, rel);
    if (!file.startsWith(ROOT + path.sep) || !fs.existsSync(file) || fs.statSync(file).isDirectory()) { res.writeHead(404).end('not found'); return; }
    res.writeHead(200, { 'Content-Type': TYPES[path.extname(file)] || 'application/octet-stream' });
    fs.createReadStream(file).pipe(res);
  });
  return new Promise((resolve) => server.listen(0, '127.0.0.1', () => resolve(server)));
}

const failures = [];
function check(ok, what, detail) {
  console.log(`${ok ? 'ok  ' : 'FAIL'} ${what}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(what);
}
// one failing step must not hide the steps after it
async function step(what, fn) {
  try { await fn(); } catch (e) { check(false, `${what} ran to the end`, String(e && e.message || e).split('\n')[0]); }
}

// ---------- reading the page ----------
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
// wait until the page has drawn `n` more frames (the viewer applies finger movement once per frame)
const frames = (page, n = 3) => page.evaluate((n) => new Promise((res) => { (function f() { if (n-- <= 0) res(); else requestAnimationFrame(f); })(); }), n);
const view = (page) => page.evaluate(() => {
  const d = window.__mxrDemo, c = d.camera, t = d.controls.target, e = c.position.clone().sub(t);
  return { dist: e.length(), dir: e.clone().normalize().toArray(), up: new THREE.Vector3(0, 1, 0).applyQuaternion(c.quaternion).toArray(), q: c.quaternion.toArray(), target: t.toArray() };
});
// where a point of the scene is on the screen (CSS px) and how far in front of the camera it is
const onScreen = (page, p) => page.evaluate((p) => {
  const d = window.__mxrDemo, c = d.camera; c.updateMatrixWorld();
  const v = new THREE.Vector3(p[0], p[1], p[2]), depth = -v.clone().applyMatrix4(c.matrixWorldInverse).z; v.project(c);
  const r = d.renderer.domElement.getBoundingClientRect();
  return { x: r.left + (v.x + 1) / 2 * r.width, y: r.top + (1 - v.y) / 2 * r.height, depth };
}, p);
const canvasBox = (page) => page.evaluate(() => { const r = document.querySelector('#stage canvas').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
const between = (a, b) => deg(Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2]))));
// angle of the rotation that takes one camera orientation to another
const turned = (a, b) => deg(2 * Math.acos(Math.min(1, Math.abs(a.q[0] * b.q[0] + a.q[1] * b.q[1] + a.q[2] * b.q[2] + a.q[3] * b.q[3]))));

function decodePng(buf) {
  let p = 8, w = 0, h = 0, bpp = 0; const idat = [];
  while (p < buf.length) {
    const len = buf.readUInt32BE(p), type = buf.toString('latin1', p + 4, p + 8), d = buf.subarray(p + 8, p + 8 + len);
    if (type === 'IHDR') { w = d.readUInt32BE(0); h = d.readUInt32BE(4); if (d[8] !== 8 || (d[9] !== 2 && d[9] !== 6) || d[12] !== 0) throw new Error('unexpected PNG format'); bpp = d[9] === 6 ? 4 : 3; }
    if (type === 'IDAT') idat.push(d);
    p += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat)), stride = w * bpp, out = Buffer.alloc(h * stride);
  for (let y = 0; y < h; y++) {
    const f = raw[y * (stride + 1)], line = y * (stride + 1) + 1, o = y * stride;
    for (let x = 0; x < stride; x++) {
      const a = x >= bpp ? out[o + x - bpp] : 0, b = y ? out[o + x - stride] : 0, c = x >= bpp && y ? out[o + x - stride - bpp] : 0;
      let v = raw[line + x];
      if (f === 1) v += a; else if (f === 2) v += b; else if (f === 3) v += (a + b) >> 1;
      else if (f === 4) { const pa = Math.abs(b - c), pb = Math.abs(a - c), pc = Math.abs(a + b - 2 * c); v += pa <= pb && pa <= pc ? a : pb <= pc ? b : c; }
      out[o + x] = v & 255;
    }
  }
  return { w, h, bpp, data: out };
}
// share of the pixels in a screenshot of `clip` for which `test(r, g, b)` holds
async function share(page, clip, test) {
  const png = decodePng(await page.screenshot({ clip }));
  let n = 0;
  for (let i = 0; i < png.data.length; i += png.bpp) if (test(png.data[i], png.data[i + 1], png.data[i + 2])) n++;
  return n / (png.w * png.h);
}
// share of the viewer (the band between the view buttons and the caption) that is not the background colour
async function drawn(page) {
  await frames(page);
  const r = await page.evaluate(() => {
    const s = document.getElementById('stage').getBoundingClientRect(), t = document.querySelector('.tools').getBoundingClientRect(), n = document.querySelector('.note').getBoundingClientRect();
    return { clip: { x: s.left, y: t.bottom + 2, width: s.width, height: n.top - t.bottom - 4 }, bg: getComputedStyle(document.getElementById('stage')).backgroundColor };
  });
  const bg = r.bg.match(/\d+/g).map(Number);
  return share(page, r.clip, (R, G, B) => Math.abs(R - bg[0]) + Math.abs(G - bg[1]) + Math.abs(B - bg[2]) > 24);
}
// the message in the viewer: its text, and whether that text is painted inside the visible viewer
async function overlay(page) {
  const o = await page.evaluate(() => {
    const m = document.querySelector('#stage .msg');
    if (!m) return null;
    const s = document.getElementById('stage').getBoundingClientRect(), range = document.createRange(); range.selectNodeContents(m);
    const r = range.getBoundingClientRect(), cs = getComputedStyle(m);
    return { text: m.textContent.trim(), laidOut: cs.display !== 'none' && cs.visibility !== 'hidden' && r.width > 0 && r.height > 0, inside: r.top >= s.top && r.bottom <= s.bottom && r.left >= s.left && r.right <= s.right, clip: { x: r.left, y: r.top, width: r.width, height: r.height } };
  });
  if (!o) return { text: '', shown: false };
  // light text on the dark viewer: count bright pixels where the text is
  const bright = o.laidOut && o.inside ? await share(page, o.clip, (R, G, B) => R + G + B > 450) : 0;
  return { text: o.text, shown: bright > 0.01 };
}
const dims = (page) => page.textContent('#dims');
// true once the size is shown; false if the page gave up (—) or nothing happened in time
async function loaded(page) {
  await page.waitForFunction(() => /mm|—/.test(document.getElementById('dims').textContent), null, { timeout: 20000 }).catch(() => {});
  return /mm/.test(await dims(page));
}

// ---------- input ----------
async function touchInput(page) {
  const cdp = await page.context().newCDPSession(page);
  const send = (type, pts) => cdp.send('Input.dispatchTouchEvent', { type, touchPoints: pts.map(([x, y, id]) => ({ x, y, id, radiusX: 4, radiusY: 4, force: 1 })) });
  const t = {
    start: (pts) => send('touchStart', pts), move: (pts) => send('touchMove', pts), end: (pts = []) => send('touchEnd', pts), cancel: () => send('touchCancel', []),
    // fingers (each [x, y, id]) go down at `from`, move to `to` in `steps` moves, and stay down
    glide: async (from, to, steps = 6, wait = 0) => {
      await t.start(from);
      for (let i = 1; i <= steps; i++) { await t.move(from.map((p, k) => [p[0] + (to[k][0] - p[0]) * i / steps, p[1] + (to[k][1] - p[1]) * i / steps, p[2]])); if (wait) await sleep(wait); }
    },
    swipe: async (from, to, steps = 6, wait = 0) => { await t.glide([[from[0], from[1], 1]], [[to[0], to[1], 1]], steps, wait); await t.end(); },
  };
  return t;
}
// the button goes down at `from`, the pointer moves to `to` in `steps` moves, and the button stays down
async function mouseDrag(page, from, to, steps = 6, button = 'left', wait = 0) {
  await page.mouse.move(from[0], from[1]); await page.mouse.down({ button });
  for (let i = 1; i <= steps; i++) { await page.mouse.move(from[0] + (to[0] - from[0]) * i / steps, from[1] + (to[1] - from[1]) * i / steps); if (wait) await sleep(wait); }
}

async function openPage(browser, origin, name, ctxOpts, opts = {}) {
  const ctx = await browser.newContext(ctxOpts);
  if (opts.init) await ctx.addInitScript(opts.init);
  const page = await ctx.newPage();
  const log = { requests: [], errors: [], thrown: [] };
  page.on('request', (r) => { const u = r.url(); if (!u.startsWith('data:') && !u.startsWith('blob:')) log.requests.push(u); });
  page.on('console', (m) => { if (m.type() === 'error') log.errors.push(m.text()); });
  page.on('pageerror', (e) => { log.errors.push(String(e)); log.thrown.push(String(e)); });
  if (opts.route) await opts.route(page);
  await page.goto(`${origin}/${name}`);
  return { ctx, page, log };
}

// ---------- the viewer, as a user handles it ----------
async function runViewer(browser, origin, P, ctxName, ctxOpts, sizes) {
  const tag = `${P.name} [${ctxName}]`, isTouch = !!ctxOpts.hasTouch;
  const { ctx, page, log } = await openPage(browser, origin, P.name, { ...ctxOpts, viewport: sizes[0] });
  const ok = await loaded(page);
  check(ok, `${tag} the size of the model is shown in mm`, await dims(page));
  if (!ok) { await ctx.close(); return; }
  const t = isTouch ? await touchInput(page) : null;
  const reset = async () => { await page.click('#reset'); await frames(page); return view(page); };
  // a one-finger (or left-button) drag from a to b, lifted at the end
  const drag = async (a, b, steps, wait) => {
    if (isTouch) await t.swipe(a, b, steps, wait); else { await mouseDrag(page, a, b, steps, 'left', wait); await page.mouse.up(); }
    await frames(page);
  };
  const quarter = async (steps = 6, wait = 0) => {
    const b = await canvasBox(page), before = await reset();
    await drag([b.x + b.w * 0.375, b.y + b.h / 2], [b.x + b.w * 0.625, b.y + b.h / 2], steps, wait);
    return turned(before, await view(page));
  };

  await step(`${tag} load`, async () => {
    const paths = log.requests.map((u) => (u.startsWith(origin) ? new URL(u).pathname : u)).filter((p) => p !== '/favicon.ico').sort();
    const want = [`/${P.name}`, ...VENDOR, `/${P.glb}`].sort();
    const bytes = want.reduce((n, p) => n + (fs.existsSync(path.join(ROOT, p)) ? fs.statSync(path.join(ROOT, p)).size : 0), 0);
    check(JSON.stringify(paths) === JSON.stringify(want), `${tag} only the page, three scripts and ${P.glb} are requested, all from this server`, `${paths.length} requests, ${bytes.toLocaleString('en-US')} bytes on disk${JSON.stringify(paths) === JSON.stringify(want) ? '' : ': ' + paths.join(' ')}`);
    const d = await drawn(page);
    check(d > 0.05, `${tag} the model is drawn`, `${(d * 100).toFixed(1)}% of the viewer is not background`);
    const o = await overlay(page);
    check(!o.shown, `${tag} no message covers the model`, o.text);
  });

  let a0 = 0;
  await step(`${tag} rotation`, async () => {
    a0 = await quarter();
    check(a0 > 80 && a0 < 92, `${tag} a drag of 25% of the viewer width turns the view by about 86°`, `${a0.toFixed(1)}°`);
    const slow = await quarter(6, 60), slower = await quarter(4, 150);
    check(Math.abs(slow - a0) < 1 && Math.abs(slower - a0) < 1, `${tag} the same drag turns the view by the same angle at any speed`, `${a0.toFixed(1)}°, ${slow.toFixed(1)}°, ${slower.toFixed(1)}°`);
    // finger moves 3 px and then rests on the glass
    const b = await canvasBox(page), x = b.x + b.w * 0.4, y = b.y + b.h / 2;
    await reset();
    if (isTouch) await t.glide([[x, y, 1]], [[x + 3, y, 1]], 1); else await mouseDrag(page, [x, y], [x + 3, y], 1);
    await frames(page); const v1 = await view(page);
    await sleep(700); const v2 = await view(page);
    if (isTouch) await t.end(); else await page.mouse.up();
    await sleep(300); await frames(page); const v3 = await view(page);
    check(turned(v1, v2) < 0.2 && turned(v2, v3) < 0.2, `${tag} the view stops when the finger stops`, `${turned(v1, v2).toFixed(2)}° while resting, ${turned(v2, v3).toFixed(2)}° after lifting`);
  });

  await step(`${tag} two movements in one frame`, async () => {
    const b = await canvasBox(page), y = b.y + b.h / 2, x0 = b.x + b.w * 0.375, before = await reset();
    await page.evaluate(() => { window.__down = null; window.addEventListener('pointerdown', (e) => { window.__down = { id: e.pointerId, type: e.pointerType }; }, { capture: true, once: true }); });
    if (isTouch) await t.start([[x0, y, 1]]); else { await page.mouse.move(x0, y); await page.mouse.down(); }
    await frames(page);
    // the two movements (an eighth of the width each) are dispatched in one task, so no frame is drawn between them
    const sent = await page.evaluate(([x0, y, w]) => {
      const p = window.__down, c = window.__mxrDemo.renderer.domElement;
      if (!p) return false;
      for (const x of [x0 + w / 8, x0 + w / 4]) c.dispatchEvent(new PointerEvent('pointermove', { pointerId: p.id, pointerType: p.type, isPrimary: true, bubbles: true, cancelable: true, clientX: x, clientY: y, buttons: 1 }));
      return true;
    }, [x0, y, b.w]);
    await frames(page);
    const a = turned(before, await view(page));
    if (isTouch) await t.end(); else await page.mouse.up();
    await frames(page);
    check(sent && Math.abs(a - a0) < 1, `${tag} two movements that arrive inside one drawn frame both count (script-made move events)`, `${a.toFixed(1)}° for 25% of the viewer width in two events; ${a0.toFixed(1)}° in a normal drag`);
  });

  await step(`${tag} free rotation`, async () => {
    // over the poles: vertical swipes through the middle
    let before = await reset(), minUp = before.up[1], b = await canvasBox(page);
    for (let i = 0; i < 5; i++) {
      await drag([b.x + b.w / 2, b.y + b.h * 0.25], [b.x + b.w / 2, b.y + b.h * 0.75]);
      minUp = Math.min(minUp, (await view(page)).up[1]);
    }
    check(minUp < -0.5, `${tag} vertical swipes turn the view upside down (no pole limit)`, `screen-up · world-up reached ${minUp.toFixed(2)}`);
    // all the way round: sideways swipes, angle summed about the axis that points up on the screen
    before = await reset(); const axis = before.up; let prev = before.dir, total = 0; const parts = [];
    for (let i = 0; i < 5; i++) {
      await drag([b.x + b.w * 0.375, b.y + b.h / 2], [b.x + b.w * 0.625, b.y + b.h / 2]);
      const d = (await view(page)).dir, c = [prev[1] * d[2] - prev[2] * d[1], prev[2] * d[0] - prev[0] * d[2], prev[0] * d[1] - prev[1] * d[0]];
      const part = deg(Math.atan2(axis[0] * c[0] + axis[1] * c[1] + axis[2] * c[2], prev[0] * d[0] + prev[1] * d[1] + prev[2] * d[2]));
      parts.push(part); total += part; prev = d;
    }
    check(Math.abs(total) > 360 && parts.every((p) => p * total > 0), `${tag} sideways swipes go round more than 360°`, `${Math.abs(total).toFixed(0)}° in 5 swipes (${parts.map((p) => Math.abs(p).toFixed(0)).join(', ')})`);
  });

  await step(`${tag} view buttons`, async () => {
    const b = await canvasBox(page), y = b.y + b.h / 2;
    await reset();
    // (a) pressed right after a swipe
    if (isTouch) await t.swipe([b.x + b.w * 0.25, y], [b.x + b.w * 0.75, y], 5); else { await mouseDrag(page, [b.x + b.w * 0.25, y], [b.x + b.w * 0.75, y], 5); await page.mouse.up(); }
    await page.evaluate(() => document.getElementById('vz').click());
    await sleep(600); await frames(page);
    const a = between((await view(page)).dir, [0, 0, 1]);
    // (b) pressed in the same instant as a finger movement, before the viewer has drawn it
    await reset();
    await page.evaluate(() => { let n = 0; window.addEventListener('pointermove', function f(e) { if (e.buttons && ++n === 3) { window.removeEventListener('pointermove', f); document.getElementById('vz').click(); window.__pressed = true; } }); });
    if (isTouch) { await t.glide([[b.x + b.w * 0.3, y, 1]], [[b.x + b.w * 0.5, y, 1]], 3); await frames(page); } else { await mouseDrag(page, [b.x + b.w * 0.3, y], [b.x + b.w * 0.5, y], 3); await frames(page); }
    const v = await view(page), pressed = await page.evaluate(() => window.__pressed === true);
    if (isTouch) await t.end(); else await page.mouse.up();
    check(a < 0.5 && pressed && between(v.dir, [0, 0, 1]) < 0.5, `${tag} "+Z視点" ends exactly in the +Z view when pressed right after a swipe, or during a finger movement`, `${a.toFixed(2)}° and ${between(v.dir, [0, 0, 1]).toFixed(2)}° away from +Z`);
    await page.click(`#${P.top}`); await frames(page);
    const top = await view(page);
    check(between(top.dir, [0, 1, 0]) < 0.5 && between(top.up, [0, 0, -1]) < 0.5, `${tag} the view from above looks straight down`, `${between(top.dir, [0, 1, 0]).toFixed(2)}° off`);
  });

  if (isTouch) {
    const twoFingers = async (label) => {
      const b = await canvasBox(page), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      // pinch: fingers 100 px apart spread to 200 px, then back
      const c0 = await reset();
      await t.glide([[cx - 50, cy, 1], [cx + 50, cy, 2]], [[cx - 100, cy, 1], [cx + 100, cy, 2]]); await frames(page);
      const c1 = await view(page);
      await t.move([[cx - 75, cy, 1], [cx + 75, cy, 2]]); await t.move([[cx - 50, cy, 1], [cx + 50, cy, 2]]); await frames(page);
      const c2 = await view(page); await t.end();
      check(Math.abs(c1.dist / c0.dist - 0.5) < 0.02 && Math.abs(c2.dist / c0.dist - 1) < 0.03 && turned(c0, c2) < 0.5, `${tag} ${label}: a pinch changes the distance in proportion to the finger distance`, `fingers 100 → 200 px: ×${(c1.dist / c0.dist).toFixed(3)}, back to 100 px: ×${(c2.dist / c0.dist).toFixed(3)}`);
      // repeated pinches stop at 10 x and at 0.02 x the fitted distance, and リセット returns to it
      const f0 = await reset();
      for (let i = 0; i < 6; i++) { await t.glide([[cx - 120, cy, 1], [cx + 120, cy, 2]], [[cx - 30, cy, 1], [cx + 30, cy, 2]]); await t.end(); }
      await frames(page); const far = await view(page);
      const drawnFar = await page.evaluate(() => { const d = window.__mxrDemo; return d.camera.far > d.camera.position.distanceTo(d.controls.target) * 1.2; });
      await reset();
      for (let i = 0; i < 8; i++) { await t.glide([[cx - 30, cy, 1], [cx + 30, cy, 2]], [[cx - 120, cy, 1], [cx + 120, cy, 2]]); await t.end(); }
      await frames(page); const near = await view(page);
      const again = await reset();
      check(Math.abs(far.dist / f0.dist - 10) < 0.05 && drawnFar && Math.abs(near.dist / f0.dist - 0.02) < 0.001 && Math.abs(again.dist / f0.dist - 1) < 1e-6, `${tag} ${label}: pinches stop at 10 x and 0.02 x the fitted distance, and リセット returns to it`, `farthest ×${(far.dist / f0.dist).toFixed(3)} (still inside the drawing range: ${drawnFar}), nearest ×${(near.dist / f0.dist).toFixed(4)}, after リセット ×${(again.dist / f0.dist).toFixed(6)}`);
      // both fingers move 60 px right and 40 px down; then 40 px up
      const home = await reset(), p0 = await onScreen(page, home.target);
      await t.glide([[cx - 40, cy - 10, 1], [cx + 40, cy - 10, 2]], [[cx + 20, cy + 30, 1], [cx + 100, cy + 30, 2]]); await frames(page);
      const p1 = await onScreen(page, home.target);
      await t.move([[cx + 20, cy - 10, 1], [cx + 100, cy - 10, 2]]); await frames(page);
      const p2 = await onScreen(page, home.target), c3 = await view(page); await t.end();
      const mx = p1.x - p0.x, my = p1.y - p0.y, back = p2.y - p1.y;
      check(Math.abs(mx - 60) < 6 && Math.abs(my - 40) < 4 && Math.abs(back + 40) < 4, `${tag} ${label}: moving two fingers moves the model by the same number of pixels`, `fingers 60 px right, 40 px down, 40 px up → model ${mx.toFixed(1)}, ${my.toFixed(1)}, ${(-back).toFixed(1)} px (viewer ${b.w.toFixed(0)}×${b.h.toFixed(0)})`);
      check(Math.abs(p1.depth / p0.depth - 1) < 0.01 && Math.abs(c3.dist / home.dist - 1) < 0.01, `${tag} ${label}: moving two fingers does not bring the model nearer or farther`, `depth ×${(p1.depth / p0.depth).toFixed(3)}`);
    };
    await step(`${tag} two fingers`, async () => {
      await twoFingers('portrait');
      const b = await canvasBox(page), cy = b.y + b.h / 2, x0 = b.x + 30;
      // a second finger lands while the first has already dragged 200 px
      for (const [what, x2] of [['40 px beside the first', x0 + 240], ['where the first started', x0 + 3]]) {
        const home = await reset();
        await t.glide([[x0, cy, 1]], [[x0 + 200, cy, 1]], 5); await frames(page);
        const m = await view(page), p0 = await onScreen(page, home.target);
        await t.start([[x0 + 200, cy, 1], [x2, cy, 2]]);
        await t.move([[x0 + 200, cy + 1, 1], [x2, cy + 1, 2]]); await frames(page);
        const a = await view(page), p1 = await onScreen(page, home.target); await t.end(); await frames(page);
        const moved = Math.hypot(p1.x - p0.x, p1.y - p0.y);
        check(Math.abs(a.dist / m.dist - 1) < 0.02 && moved < 3 && turned(m, a) < 0.5, `${tag} a second finger landing ${what} during a drag causes no jump`, `distance ×${(a.dist / m.dist).toFixed(3)}, model moved ${moved.toFixed(1)} px`);
      }
      // two fingers hold still; a third lands and moves; then the first lifts and the other two shift by 1 px;
      // then one more lifts and the last one shifts by 1 px
      const cx = b.x + b.w / 2, home = await reset(), p0 = await onScreen(page, home.target), f1 = [cx - 50, cy, 1], f2 = [cx + 50, cy, 2];
      const jump = async () => { await frames(page); const a = await view(page), p = await onScreen(page, home.target); return { zoom: a.dist / home.dist, px: Math.hypot(p.x - p0.x, p.y - p0.y), deg: turned(home, a) }; };
      await t.start([f1]); await t.start([f1, f2]);
      await t.start([f1, f2, [cx, cy + 90, 3]]); await t.move([f1, f2, [cx + 10, cy + 100, 3]]);
      const j1 = await jump();
      await t.end([f2, [cx + 10, cy + 100, 3]]); await t.move([[cx + 50, cy + 1, 2], [cx + 10, cy + 101, 3]]);
      const j2 = await jump();
      await t.end([[cx + 50, cy + 1, 2]]); await t.move([[cx + 50, cy + 2, 2]]);
      const j3 = await jump(); await t.end(); await frames(page);
      const quiet = (j) => Math.abs(j.zoom - 1) < 0.03 && j.px < 3;
      check(quiet(j1), `${tag} a third finger landing and moving during a two-finger gesture causes no jump`, `distance ×${j1.zoom.toFixed(3)}, model moved ${j1.px.toFixed(1)} px`);
      check(quiet(j2) && quiet(j3) && j3.deg < 2, `${tag} fingers lifting one after another cause no jump`, `three → two fingers: distance ×${j2.zoom.toFixed(3)}, ${j2.px.toFixed(1)} px; two → one: ×${j3.zoom.toFixed(3)}, ${j3.px.toFixed(1)} px, turned ${j3.deg.toFixed(2)}°`);
    });

    await step(`${tag} mouse after touch`, async () => {
      const b = await canvasBox(page), y = b.y + b.h / 2, from = [b.x + b.w * 0.375, y], to = [b.x + b.w * 0.625, y];
      const res = [];
      for (const how of ['lifted', 'cancelled']) {
        await reset();
        await t.glide([[from[0], y, 1]], [[to[0], y, 1]], 3);
        if (how === 'lifted') await t.end(); else await t.cancel();
        await frames(page);
        const v0 = await view(page);
        await mouseDrag(page, from, to); await page.mouse.up(); await frames(page);
        res.push(turned(v0, await view(page)));
      }
      check(res.every((r) => Math.abs(r - a0) < 1), `${tag} the first mouse drag after a touch turns the view like any other`, `${res[0].toFixed(1)}° after a touch that was lifted, ${res[1].toFixed(1)}° after one that was cancelled`);
    });

    await step(`${tag} whole viewer`, async () => {
      const spots = await page.evaluate(() => {
        const n = document.querySelector('.note').getBoundingClientRect(), tr = document.querySelector('.tools').getBoundingClientRect(), bs = [...document.querySelectorAll('.tools button')].map((e) => e.getBoundingClientRect());
        // the point of the button area that is farthest from every button (there is one when the buttons wrap)
        let free = null, best = 16;
        for (let y = tr.top + 4; y < tr.bottom; y += 4) for (let x = tr.left + 4; x < tr.right; x += 4) {
          const d = Math.min(...bs.map((r) => Math.hypot(Math.max(r.left - x, 0, x - r.right), Math.max(r.top - y, 0, y - r.bottom))));
          if (d > best) { best = d; free = [x, y]; }
        }
        return { caption: [n.left + n.width / 2, n.top + n.height / 2], free };
      });
      for (const [what, from, dy] of [['on the caption', spots.caption, -120], ['beside the view buttons, inside their rows', spots.free, 120]]) {
        if (!from) continue; // the buttons fill their row at this width
        const v0 = await reset();
        await t.swipe(from, [from[0], from[1] + dy]); await frames(page);
        const a = turned(v0, await view(page)), y = await page.evaluate(() => scrollY);
        check(a > 20 && y === 0, `${tag} a drag that starts ${what} turns the model and does not scroll the page`, `${a.toFixed(1)}°, page scrollY ${y}`);
        await page.evaluate(() => scrollTo(0, 0));
      }
      const small = await page.evaluate(() => [...document.querySelectorAll('.tools button, .jaw label, p.small > a, .btn')].filter((e) => e.getClientRects().length).map((e) => ({ text: e.textContent.trim().slice(0, 12), h: e.getBoundingClientRect().height })).filter((e) => e.h < 43.5));
      check(small.length === 0, `${tag} buttons, tick boxes and links are at least 44 px high`, small.map((e) => `${e.text} ${e.h.toFixed(0)} px`).join(', '));
    });
  } else {
    await step(`${tag} wheel and right button`, async () => {
      const b = await canvasBox(page), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
      const c0 = await reset();
      await page.mouse.move(cx, cy); await page.mouse.wheel(0, 100); await sleep(150); await frames(page);
      const c1 = await view(page);
      await page.mouse.wheel(0, -100); await sleep(150); await frames(page);
      const c2 = await view(page);
      check(c1.dist / c0.dist > 1.08 && c1.dist / c0.dist < 1.25 && c2.dist < c1.dist, `${tag} one wheel notch zooms by a modest step`, `×${(c1.dist / c0.dist).toFixed(3)} out, then ×${(c2.dist / c1.dist).toFixed(3)} in`);
      const home = await reset(), p0 = await onScreen(page, home.target);
      await mouseDrag(page, [cx, cy], [cx + 100, cy + 60], 6, 'right'); await frames(page);
      const p1 = await onScreen(page, home.target); await page.mouse.up({ button: 'right' });
      check(Math.abs(p1.x - p0.x - 100) < 8 && Math.abs(p1.y - p0.y - 60) < 5, `${tag} a right-button drag moves the model with the pointer`, `pointer 100 px right, 60 px down → model ${(p1.x - p0.x).toFixed(1)}, ${(p1.y - p0.y).toFixed(1)} px`);
    });
  }

  await step(`${tag} size change`, async () => {
    await page.setViewportSize(sizes[1]);
    await sleep(500); await frames(page);
    const b = await canvasBox(page);
    const buf = await page.evaluate(() => { const c = document.querySelector('#stage canvas'); return { w: c.width, h: c.height, dpr: Math.min(2, devicePixelRatio) }; });
    check(Math.abs(buf.w - Math.floor(b.w * buf.dpr)) <= 2 && Math.abs(buf.h - Math.floor(b.h * buf.dpr)) <= 2, `${tag} drawing buffer follows the new size`, `${buf.w}×${buf.h} for ${b.w.toFixed(0)}×${b.h.toFixed(0)} css px`);
    const a1 = await quarter();
    check(Math.abs(a1 - a0) < 1, `${tag} same drag share rotates the same after a size change`, `${a0.toFixed(1)}° before, ${a1.toFixed(1)}° after (${sizes[0].width}×${sizes[0].height} → ${sizes[1].width}×${sizes[1].height})`);
  });

  if (isTouch) await step(`${tag} two fingers after the size change`, async () => {
    const b = await canvasBox(page), cx = b.x + b.w / 2, cy = b.y + b.h / 2;
    const home = await reset(), p0 = await onScreen(page, home.target);
    await t.glide([[cx - 40, cy - 10, 1], [cx + 40, cy - 10, 2]], [[cx + 20, cy + 30, 1], [cx + 100, cy + 30, 2]]); await frames(page);
    const p1 = await onScreen(page, home.target); await t.end();
    check(Math.abs(p1.x - p0.x - 60) < 6 && Math.abs(p1.y - p0.y - 40) < 4, `${tag} landscape: moving two fingers moves the model by the same number of pixels`, `fingers 60 px right, 40 px down → model ${(p1.x - p0.x).toFixed(1)}, ${(p1.y - p0.y).toFixed(1)} px (viewer ${b.w.toFixed(0)}×${b.h.toFixed(0)})`);
  });

  check(log.errors.length === 0, `${tag} no errors in the console`, log.errors.slice(0, 3).join(' | '));
  await ctx.close();
}

// ---------- teeth.html: both sides of the scan surface ----------
async function runSides(browser, origin) {
  const tag = 'teeth.html [phone, touch]';
  const { ctx, page } = await openPage(browser, origin, 'teeth.html', { ...PHONE, viewport: { width: 390, height: 844 } });
  if (!(await loaded(page))) { check(false, `${tag} both sides: the model loads`, await dims(page)); await ctx.close(); return; }
  for (const [jaw, u, l] of [['上顎', true, false], ['下顎', false, true]]) {
    await page.setChecked('#showU', u); await page.setChecked('#showL', l);
    await page.click('#vy'); const above = await drawn(page);
    await page.click('#vny'); const below = await drawn(page);
    const r = above / Math.max(below, 1e-6);
    check(above > 0.05 && below > 0.05 && r > 0.6 && r < 1.67, `${tag} ${jaw} alone is drawn from above and from below`, `${(above * 100).toFixed(1)}% of the viewer from above, ${(below * 100).toFixed(1)}% from below`);
  }
  await ctx.close();
}

// ---------- when something cannot be loaded or the 3D display stops ----------
async function runFailures(browser, origin, P) {
  const ctxOpts = { ...PHONE, viewport: { width: 390, height: 844 } };
  await step(`${P.name} slow model`, async () => {
    const { ctx, page } = await openPage(browser, origin, P.name, ctxOpts, { route: (page) => page.route(`**/${P.glb}`, async (r) => { await sleep(2500); await r.continue().catch(() => {}); }) });
    const o = await overlay(page);
    check(o.shown && /読み込み中/.test(o.text), `${P.name} while the model file is on its way the viewer says so`, `"${o.text}"`);
    const ok = await loaded(page); await frames(page);
    const after = await overlay(page);
    check(ok && !after.shown, `${P.name} the loading message goes away when the model is shown`, after.text);
    await ctx.close();
  });
  await step(`${P.name} model missing`, async () => {
    const { ctx, page, log } = await openPage(browser, origin, P.name, ctxOpts, { route: (page) => page.route(`**/${P.glb}`, (r) => r.abort('failed')) });
    await page.waitForFunction(() => !/読み込み中/.test(document.getElementById('dims').textContent), null, { timeout: 5000 }).catch(() => {});
    const o = await overlay(page), d = await dims(page);
    check(o.shown && /読み込めません/.test(o.text), `${P.name} if the model file cannot be loaded, a message is painted inside the viewer`, `"${o.text}"`);
    check(!/読み込み中/.test(d) && log.thrown.length === 0, `${P.name} if the model file cannot be loaded, the size line stops saying 読み込み中…`, `"${d}" ${log.thrown.join(' | ')}`);
    await ctx.close();
  });
  await step(`${P.name} script missing`, async () => {
    const { ctx, page, log } = await openPage(browser, origin, P.name, ctxOpts, { route: (page) => page.route('**/TrackballControls.js', (r) => r.abort('failed')) });
    await sleep(500);
    const o = await overlay(page), d = await dims(page);
    check(o.shown && !/読み込み中/.test(o.text) && !/読み込み中/.test(d) && log.thrown.length === 0, `${P.name} if a 3D script cannot be loaded, the viewer says so instead of stopping with an error`, `"${o.text}" / "${d}" ${log.thrown.join(' | ')}`);
    await ctx.close();
  });
  await step(`${P.name} context lost`, async () => {
    const { ctx, page } = await openPage(browser, origin, P.name, ctxOpts);
    if (!(await loaded(page))) { check(false, `${P.name} context lost: the model loads`, await dims(page)); await ctx.close(); return; }
    const before = await drawn(page);
    await page.evaluate(() => { window.__lose = window.__mxrDemo.renderer.getContext().getExtension('WEBGL_lose_context'); window.__lose.loseContext(); });
    await sleep(500);
    const o = await overlay(page);
    check(o.shown && /再読み込み/.test(o.text), `${P.name} when the WebGL context is lost the viewer says so`, `"${o.text}"`);
    await page.evaluate(() => window.__lose.restoreContext());
    await page.waitForFunction(() => !window.__mxrDemo.renderer.getContext().isContextLost(), null, { timeout: 5000 }).catch(() => {});
    await sleep(500);
    const after = await overlay(page), again = await drawn(page);
    check(!after.shown && again > 0.05 && Math.abs(again - before) < 0.02, `${P.name} when the context comes back the message goes and the model is drawn again`, `${(before * 100).toFixed(1)}% drawn before, ${(again * 100).toFixed(1)}% after`);
    await ctx.close();
  });
}

// ---------- AR links ----------
async function runLinks(browser, origin, P) {
  const name = P.name;
  // says rel="ar" is supported, as Safari does (Chromium does not)
  const safariLike = () => { const s = DOMTokenList.prototype.supports; DOMTokenList.prototype.supports = function (t) { return t === 'ar' ? true : s.apply(this, arguments); }; };
  const launch = async (page, id) => {
    await page.evaluate((id) => document.getElementById(id).addEventListener('click', (e) => e.preventDefault()), id); // stay on the page
    await page.click(`#${id}`);
    return page.textContent('#reason');
  };
  await step(`${name} Quick Look link`, async () => {
    const { ctx, page } = await openPage(browser, origin, name, { ...devices['iPhone 13'] }, { init: safariLike });
    const a = await page.evaluate(() => { const e = document.getElementById('ql'); return { href: e.getAttribute('href'), rel: e.getAttribute('rel'), first: e.firstElementChild && e.firstElementChild.tagName, firstNode: e.firstChild && e.firstChild.nodeName, n: e.childElementCount, target: e.getAttribute('target'), download: e.getAttribute('download'), disabled: e.getAttribute('aria-disabled'), tab: e.tabIndex, sv: document.getElementById('sv').getAttribute('aria-disabled') }; });
    check(a.rel === 'ar' && a.href.split('#')[0] === P.usdz && a.target === null && a.download === null, `${name} Quick Look link points at ${P.usdz} with rel="ar"`, a.href);
    check(a.first === 'IMG' && a.firstNode === 'IMG' && a.n <= 2, `${name} the first child of the Quick Look link is an <img>`, `first child ${a.firstNode}, ${a.n} element children`);
    check(/allowsContentScaling=0/.test(a.href) === P.locked, `${name} Quick Look scale lock is ${P.locked ? 'requested' : 'not requested'}`, a.href);
    check(a.disabled === 'false' && a.tab === 0 && a.sv === 'true', `${name} where rel="ar" is supported the Quick Look button is enabled and the Android one is not`, `aria-disabled ${a.disabled}, tabIndex ${a.tab}`);
    const said = await launch(page, 'ql');
    check(/起動を要求しました/.test(said), `${name} pressing the enabled Quick Look button reports that a launch was requested`, said);
    await ctx.close();
  });
  await step(`${name} Android link`, async () => {
    const { ctx, page } = await openPage(browser, origin, name, { ...devices['Pixel 7'] });
    const intent = await page.getAttribute('#sv', 'href');
    const params = new URLSearchParams(intent.slice(intent.indexOf('?') + 1, intent.indexOf('#Intent')));
    check(intent.startsWith('intent://arvr.google.com/scene-viewer/1.0?') && params.get('file') === `${origin}/${P.glb}`, `${name} Android intent carries the absolute GLB URL`, params.get('file'));
    check(params.get('resizable') === (P.locked ? 'false' : 'true'), `${name} Android resizable=${P.locked ? 'false' : 'true'}`, params.get('resizable'));
    const said = await launch(page, 'sv');
    check(/起動を要求しました/.test(said), `${name} pressing the enabled Android button reports that a launch was requested`, said);
    await ctx.close();
  });
  await step(`${name} disabled AR buttons`, async () => {
    const { ctx, page } = await openPage(browser, origin, name, { viewport: { width: 1280, height: 800 } });
    const before = await page.textContent('#reason'), url = page.url();
    const st = await page.evaluate(() => ['ql', 'sv'].map((id) => { const e = document.getElementById(id); return `${id}: aria-disabled ${e.getAttribute('aria-disabled')}, tabIndex ${e.tabIndex}`; }));
    const tabbable = await page.evaluate(() => ['ql', 'sv'].some((id) => document.getElementById(id).tabIndex >= 0));
    let download = null;
    for (const id of ['sv', 'ql']) {
      const dl = page.waitForEvent('download', { timeout: 1200 }).catch(() => null);
      await page.focus(`#${id}`); await page.keyboard.press('Enter');
      download = download || await dl;
    }
    const after = await page.textContent('#reason');
    check(!tabbable && after === before && !download && page.url() === url, `${name} on a PC the disabled AR buttons cannot be reached with Tab and do nothing on Enter`, `${st.join('; ')}; message "${after.slice(0, 24)}…"${download ? '; download started: ' + download.suggestedFilename() : ''}`);
    await ctx.close();
  });
}

(async () => {
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    for (const P of PAGES) {
      await step(`${P.name} [desktop, mouse]`, () => runViewer(browser, origin, P, 'desktop, mouse', { deviceScaleFactor: 1 }, [{ width: 1280, height: 800 }, { width: 700, height: 800 }]));
      await step(`${P.name} [phone, touch]`, () => runViewer(browser, origin, P, 'phone, touch', PHONE, [{ width: 390, height: 844 }, { width: 844, height: 390 }]));
      await runFailures(browser, origin, P);
      await runLinks(browser, origin, P);
    }
    await step('teeth.html both sides', () => runSides(browser, origin));
  } finally {
    await browser.close(); server.close();
  }
  console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
  process.exit(failures.length ? 1 : 0);
})();
