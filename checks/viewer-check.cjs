// Checks index.html and teeth.html in headless Chromium (desktop and phone-sized, mouse and touch).
// Run:  node checks/viewer-check.cjs        (needs the `playwright` package and its Chromium)
// It serves this repository from a local port, so it tests the files as they are on disk.
//
// What it asserts for each page:
//  - the page loads nothing from another server, and logs no error
//  - the model appears and its size is shown in mm
//  - dragging rotates the view, and a drag of the same share of the viewer width rotates it by the
//    same angle after the viewer changed size (window resize / phone rotation)
//  - the AR links are what the text says (Quick Look file, scale lock on the gauge only,
//    Android intent never pointing at localhost unless the page itself is opened from localhost)
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const { chromium, devices } = require('playwright');

const ROOT = path.resolve(__dirname, '..');
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript', '.glb': 'model/gltf-binary', '.usdz': 'model/vnd.usdz+zip', '.css': 'text/css', '.json': 'application/json' };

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

// direction from the orbit target to the camera, as a unit vector
const viewDir = (page) => page.evaluate(() => {
  const d = window.__mxrDemo, v = d.camera.position.clone().sub(d.controls.target).normalize();
  return [v.x, v.y, v.z];
});
const angleBetween = (a, b) => Math.acos(Math.max(-1, Math.min(1, a[0] * b[0] + a[1] * b[1] + a[2] * b[2])));
const settle = (page) => page.waitForTimeout(300);

async function canvasBox(page) {
  return page.evaluate(() => { const r = document.querySelector('#stage canvas').getBoundingClientRect(); return { x: r.left, y: r.top, w: r.width, h: r.height }; });
}

// drag horizontally through the middle of the viewer by `share` of its width
async function dragMouse(page, share) {
  const b = await canvasBox(page), y = b.y + b.h / 2, x0 = b.x + b.w * 0.5 - (b.w * share) / 2;
  await page.mouse.move(x0, y); await page.mouse.down();
  for (let i = 1; i <= 10; i++) { await page.mouse.move(x0 + (b.w * share * i) / 10, y); await page.waitForTimeout(16); }
  await page.mouse.up();
}
async function dragTouch(page, share) {
  // real touch input through the DevTools protocol (synthetic PointerEvents cannot be captured)
  const b = await canvasBox(page), y = b.y + b.h / 2, x0 = b.x + b.w * 0.5 - (b.w * share) / 2;
  const cdp = await page.context().newCDPSession(page);
  const pt = (x) => [{ x, y, id: 1, radiusX: 4, radiusY: 4, force: 1 }];
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: pt(x0) });
  for (let i = 1; i <= 10; i++) { await cdp.send('Input.dispatchTouchEvent', { type: 'touchMove', touchPoints: pt(x0 + (b.w * share * i) / 10) }); await page.waitForTimeout(16); }
  await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  await cdp.detach();
}

async function rotationFor(page, drag) {
  await page.click('#reset'); await settle(page);
  const before = await viewDir(page);
  await drag(page, 0.25); await settle(page);
  return angleBetween(before, await viewDir(page));
}

async function runPage(browser, origin, name, ctxName, ctxOpts, sizes) {
  const tag = `${name} [${ctxName}]`;
  const ctx = await browser.newContext(ctxOpts);
  const page = await ctx.newPage();
  const foreign = [], errors = [];
  page.on('request', (r) => { const u = r.url(); if (!u.startsWith(origin) && !u.startsWith('data:') && !u.startsWith('blob:')) foreign.push(u); });
  page.on('console', (m) => { if (m.type() === 'error') errors.push(m.text()); });
  page.on('pageerror', (e) => errors.push(String(e)));
  await page.setViewportSize(sizes[0]);
  await page.goto(`${origin}/${name}`);
  await page.waitForFunction(() => /mm/.test(document.getElementById('dims').textContent), null, { timeout: 30000 });
  check(true, `${tag} model loaded`, await page.textContent('#dims'));
  // the pages use inertia (the view keeps turning a little after release), whose amount depends on
  // frame timing; switch it off here so that the same drag always gives the same angle
  await page.evaluate(() => { window.__mxrDemo.controls.staticMoving = true; });

  const drag = ctxOpts.hasTouch ? dragTouch : dragMouse;
  const a0 = await rotationFor(page, drag);
  check(a0 > 0.3, `${tag} dragging rotates the view`, `${(a0 * 180 / Math.PI).toFixed(1)}° for a drag of 25% of the width`);

  await page.setViewportSize(sizes[1]);
  await page.waitForTimeout(400);
  const b = await canvasBox(page);
  const buf = await page.evaluate(() => { const c = document.querySelector('#stage canvas'); return { w: c.width, h: c.height, dpr: Math.min(2, devicePixelRatio) }; });
  check(Math.abs(buf.w - Math.floor(b.w * buf.dpr)) <= 2 && Math.abs(buf.h - Math.floor(b.h * buf.dpr)) <= 2, `${tag} drawing buffer follows the new size`, `${buf.w}×${buf.h} for ${b.w.toFixed(0)}×${b.h.toFixed(0)} css px`);
  const a1 = await rotationFor(page, drag);
  check(Math.abs(a1 / a0 - 1) < 0.03, `${tag} same drag share rotates the same after a size change`, `${(a0 * 180 / Math.PI).toFixed(1)}° before, ${(a1 * 180 / Math.PI).toFixed(1)}° after (${sizes[0].width}×${sizes[0].height} → ${sizes[1].width}×${sizes[1].height})`);

  // a whole turn is possible in any direction (no pole lock): drag vertically several times
  await page.click('#reset'); await settle(page);
  const up0 = await page.evaluate(() => window.__mxrDemo.camera.up.clone().applyQuaternion(window.__mxrDemo.camera.quaternion).y);
  let minUp = up0;
  for (let i = 0; i < 6; i++) {
    const bb = await canvasBox(page), x = bb.x + bb.w / 2;
    await page.mouse.move(x, bb.y + bb.h * 0.25); await page.mouse.down();
    for (let k = 1; k <= 8; k++) { await page.mouse.move(x, bb.y + bb.h * (0.25 + 0.5 * k / 8)); await page.waitForTimeout(16); }
    await page.mouse.up(); await page.waitForTimeout(250);
    minUp = Math.min(minUp, await page.evaluate(() => { const c = window.__mxrDemo.camera; return new c.up.constructor(0, 1, 0).applyQuaternion(c.quaternion).y; }));
  }
  check(minUp < -0.5, `${tag} the view can be turned upside down (free rotation)`, `screen-up · world-up reached ${minUp.toFixed(2)}`);

  check(foreign.length === 0, `${tag} nothing is loaded from another server`, foreign.slice(0, 3).join(', '));
  check(errors.length === 0, `${tag} no errors in the console`, errors.slice(0, 3).join(' | '));
  await ctx.close();
}

async function runLinks(browser, origin) {
  for (const [name, usdz, locked] of [['index.html', 'gauge.usdz', true], ['teeth.html', 'teeth.usdz', false]]) {
    const ios = await browser.newContext({ ...devices['iPhone 13'] });
    const p = await ios.newPage(); await p.goto(`${origin}/${name}`);
    const href = await p.getAttribute('#ql', 'href'), rel = await p.getAttribute('#ql', 'rel');
    check(rel === 'ar' && href.split('#')[0] === usdz, `${name} Quick Look link points at ${usdz} with rel="ar"`, href);
    check(/allowsContentScaling=0/.test(href) === locked, `${name} Quick Look scale lock is ${locked ? 'requested' : 'not requested'}`, href);
    await ios.close();
    const and = await browser.newContext({ ...devices['Pixel 7'] });
    const q = await and.newPage(); await q.goto(`${origin}/${name}`);
    const intent = await q.getAttribute('#sv', 'href');
    const params = new URLSearchParams(intent.slice(intent.indexOf('?') + 1, intent.indexOf('#Intent')));
    check(intent.startsWith('intent://arvr.google.com/scene-viewer/1.0?') && params.get('file') === `${origin}/${usdz.replace('.usdz', '.glb')}`, `${name} Android intent carries the absolute GLB URL`, params.get('file'));
    check(params.get('resizable') === (locked ? 'false' : 'true'), `${name} Android resizable=${locked ? 'false' : 'true'}`, params.get('resizable'));
    await and.close();
  }
}

(async () => {
  const server = await serve();
  const origin = `http://127.0.0.1:${server.address().port}`;
  const browser = await chromium.launch();
  try {
    for (const name of ['index.html', 'teeth.html']) {
      await runPage(browser, origin, name, 'desktop, mouse', { deviceScaleFactor: 1 }, [{ width: 1280, height: 800 }, { width: 700, height: 800 }]);
      await runPage(browser, origin, name, 'phone, touch', { deviceScaleFactor: 3, hasTouch: true, isMobile: true }, [{ width: 390, height: 844 }, { width: 844, height: 390 }]);
    }
    await runLinks(browser, origin);
  } finally {
    await browser.close(); server.close();
  }
  console.log(failures.length ? `\n${failures.length} check(s) failed` : '\nall checks passed');
  process.exit(failures.length ? 1 : 0);
})();
