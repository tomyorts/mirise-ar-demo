// Marks the teeth sample as "draw both sides", in place. The scans are open shells: drawn one-sided,
// the upper jaw disappears when seen from above and the lower jaw when seen from below.
//
//   teeth.glb   "doubleSided": true on every material. Only the JSON chunk is written again; the binary
//               chunk (positions, indices, colours, normals) is copied byte for byte.
//   teeth.usdz  'uniform bool doubleSided = 1' in every Mesh prim of the .usda files. The package is written
//               again the way it was: same files in the same order, stored without compression, every
//               file's data starting on a 64-byte boundary. Textures and all other text stay as they are.
//
// Run:  node checks/make-double-sided.cjs [folder]      (plain node, no packages; default: this repository)
// Files that already carry the flag are left untouched, so running it twice changes nothing.
// Before writing, the new bytes are read back and compared with the old ones; any difference other than
// the flag stops the script. It cannot tell whether a viewer honours the flag: that needs the device.
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');

const ROOT = path.resolve(process.argv[2] || path.join(__dirname, '..'));
const sha256 = (b) => crypto.createHash('sha256').update(b).digest('hex');
const fail = (msg) => { throw new Error(msg); };

// ---------- GLB ----------
const GLTF = 0x46546c67, JSON_CHUNK = 0x4e4f534a, BIN_CHUNK = 0x004e4942;
function readGlb(buf) {
  if (buf.readUInt32LE(0) !== GLTF || buf.readUInt32LE(4) !== 2 || buf.readUInt32LE(8) !== buf.length) fail('not a glTF 2 binary file of the stated length');
  const jsonLen = buf.readUInt32LE(12);
  if (buf.readUInt32LE(16) !== JSON_CHUNK) fail('the first chunk is not JSON');
  const rest = buf.subarray(20 + jsonLen); // the binary chunk with its 8-byte header
  if (rest.readUInt32LE(4) !== BIN_CHUNK || rest.readUInt32LE(0) !== rest.length - 8) fail('expected exactly one binary chunk after the JSON chunk');
  return { text: buf.toString('utf8', 20, 20 + jsonLen), rest };
}
function glbDoubleSided(buf) {
  const { text, rest } = readGlb(buf), json = JSON.parse(text);
  if (JSON.stringify(json) !== text.trimEnd()) fail('the JSON chunk would not be written back unchanged');
  const todo = (json.materials || []).filter((m) => m.doubleSided !== true);
  if (!todo.length) return null;
  for (const m of todo) m.doubleSided = true;
  let chunk = Buffer.from(JSON.stringify(json), 'utf8');
  chunk = Buffer.concat([chunk, Buffer.alloc((4 - chunk.length % 4) % 4, 0x20)]); // chunks are padded to 4 bytes, JSON with spaces
  const head = Buffer.alloc(20);
  head.writeUInt32LE(GLTF, 0); head.writeUInt32LE(2, 4); head.writeUInt32LE(20 + chunk.length + rest.length, 8);
  head.writeUInt32LE(chunk.length, 12); head.writeUInt32LE(JSON_CHUNK, 16);
  const out = Buffer.concat([head, chunk, rest]);
  // read back: same binary chunk, same JSON apart from the flag
  const back = readGlb(out), a = JSON.parse(back.text), b = JSON.parse(text);
  for (const m of a.materials) delete m.doubleSided;
  for (const m of b.materials) delete m.doubleSided;
  if (!back.rest.equals(rest) || JSON.stringify(a) !== JSON.stringify(b) || out.length % 4) fail('GLB read-back differs in more than the flag');
  return { out, note: `${todo.length} material(s) marked; binary chunk unchanged (sha256 ${sha256(rest).slice(0, 16)}…)` };
}

// ---------- USDA text ----------
const FLAG = 'uniform bool doubleSided = 1';
function usdaDoubleSided(text) {
  const lines = text.split('\n'), added = [];
  for (let i = 0; i < lines.length; i++) {
    const m = /^([ \t]*)def Mesh "/.exec(lines[i]);
    if (!m) continue;
    const open = lines.indexOf(m[1] + '{', i), close = lines.indexOf(m[1] + '}', open);
    if (open < 0 || close < 0) fail('Mesh prim without a body');
    const body = lines.slice(open + 1, close);
    if (body.some((l) => /^\s*(uniform\s+)?bool\s+doubleSided\s*=/.test(l))) continue; // already says which sides to draw
    const indent = /^[ \t]*/.exec(body.find((l) => l.trim()) || m[1] + '\t')[0];
    lines.splice(open + 1, 0, indent + FLAG);
    added.push(open + 1);
  }
  if (!added.length) return null;
  const out = lines.join('\n');
  // read back: taking the added lines out again gives the old text
  const check = out.split('\n'); for (const k of added.slice().reverse()) check.splice(k, 1);
  if (check.join('\n') !== text) fail('USDA read-back differs in more than the flag');
  return { out, meshes: added.length };
}

// ---------- USDZ (a zip archive with stored entries, each file's data on a 64-byte boundary) ----------
const CRC = (() => { const t = new Uint32Array(256); for (let n = 0; n < 256; n++) { let c = n; for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1; t[n] = c >>> 0; } return t; })();
function crc32(buf) { let c = 0xffffffff; for (let i = 0; i < buf.length; i++) c = CRC[(c ^ buf[i]) & 255] ^ (c >>> 8); return (c ^ 0xffffffff) >>> 0; }
function readZip(buf) {
  const end = buf.length - 22;
  if (buf.readUInt32LE(end) !== 0x06054b50) fail('no zip end record at the end of the file (archive comment?)');
  const count = buf.readUInt16LE(end + 10), entries = [];
  let p = buf.readUInt32LE(end + 16);
  for (let i = 0; i < count; i++) {
    if (buf.readUInt32LE(p) !== 0x02014b50) fail('bad central directory');
    const e = { madeBy: buf.readUInt16LE(p + 4), needed: buf.readUInt16LE(p + 6), flags: buf.readUInt16LE(p + 8), method: buf.readUInt16LE(p + 10), time: buf.readUInt16LE(p + 12), date: buf.readUInt16LE(p + 14), crc: buf.readUInt32LE(p + 16), size: buf.readUInt32LE(p + 20), usize: buf.readUInt32LE(p + 24), intAttr: buf.readUInt16LE(p + 36), extAttr: buf.readUInt32LE(p + 38), offset: buf.readUInt32LE(p + 42) };
    const nameLen = buf.readUInt16LE(p + 28), extraLen = buf.readUInt16LE(p + 30), commentLen = buf.readUInt16LE(p + 32);
    e.name = buf.subarray(p + 46, p + 46 + nameLen);
    if (e.method !== 0 || e.size !== e.usize || e.flags & 0x0009 || commentLen) fail(`${e.name}: only plain stored entries are handled`);
    if (buf.readUInt32LE(e.offset) !== 0x04034b50) fail(`${e.name}: bad local header`);
    e.dataAt = e.offset + 30 + buf.readUInt16LE(e.offset + 26) + buf.readUInt16LE(e.offset + 28);
    e.data = buf.subarray(e.dataAt, e.dataAt + e.size);
    if (crc32(e.data) !== e.crc) fail(`${e.name}: checksum does not match`);
    entries.push(e);
    p += 46 + nameLen + extraLen + commentLen;
  }
  return entries;
}
function writeZip(entries) {
  const parts = [], central = [];
  let at = 0;
  for (const e of entries) {
    // an extra field of zero bytes (id 12345, as three.js USDZExporter writes it) moves the data to a multiple of 64
    const pad = (64 - (at + 30 + e.name.length + 4) % 64) % 64, extra = Buffer.alloc(4 + pad);
    extra.writeUInt16LE(12345, 0); extra.writeUInt16LE(pad, 2);
    const crc = crc32(e.data), local = Buffer.alloc(30), cd = Buffer.alloc(46);
    local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(e.needed, 4); local.writeUInt16LE(e.flags, 6); local.writeUInt16LE(0, 8);
    local.writeUInt16LE(e.time, 10); local.writeUInt16LE(e.date, 12); local.writeUInt32LE(crc, 14); local.writeUInt32LE(e.data.length, 18); local.writeUInt32LE(e.data.length, 22);
    local.writeUInt16LE(e.name.length, 26); local.writeUInt16LE(extra.length, 28);
    cd.writeUInt32LE(0x02014b50, 0); cd.writeUInt16LE(e.madeBy, 4); cd.writeUInt16LE(e.needed, 6); cd.writeUInt16LE(e.flags, 8); cd.writeUInt16LE(0, 10);
    cd.writeUInt16LE(e.time, 12); cd.writeUInt16LE(e.date, 14); cd.writeUInt32LE(crc, 16); cd.writeUInt32LE(e.data.length, 20); cd.writeUInt32LE(e.data.length, 24);
    cd.writeUInt16LE(e.name.length, 28); cd.writeUInt16LE(extra.length, 30); cd.writeUInt16LE(e.intAttr, 36); cd.writeUInt32LE(e.extAttr, 38); cd.writeUInt32LE(at, 42);
    parts.push(local, e.name, extra, e.data); central.push(cd, e.name, extra);
    at += 30 + e.name.length + extra.length + e.data.length;
  }
  const dir = Buffer.concat(central), end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(dir.length, 12); end.writeUInt32LE(at, 16);
  return Buffer.concat([...parts, dir, end]);
}
function usdzDoubleSided(buf) {
  const old = readZip(buf);
  if (!/\.usd[ac]?$/.test(old[0].name.toString())) fail('the first file of the package is not the USD layer');
  // the writer below must lay a package out exactly as this one is laid out
  if (!writeZip(old).equals(buf)) fail('writing the package back unchanged does not give the same bytes');
  let meshes = 0;
  const next = old.map((e) => {
    if (!e.name.toString().endsWith('.usda')) return e;
    const r = usdaDoubleSided(e.data.toString('utf8'));
    if (!r) return e;
    meshes += r.meshes;
    return { ...e, data: Buffer.from(r.out, 'utf8') };
  });
  if (!meshes) return null;
  const out = writeZip(next), back = readZip(out);
  // read back: same names in the same order, 64-byte alignment, untouched files identical
  back.forEach((e, i) => {
    if (!e.name.equals(old[i].name) || e.dataAt % 64 || !e.data.equals(next[i].data)) fail(`${e.name}: read-back differs`);
    if (next[i] === old[i] && !e.data.equals(old[i].data)) fail(`${e.name}: a file that should be untouched changed`);
  });
  if (back.length !== old.length) fail('number of files changed');
  return { out, note: `${meshes} Mesh prim(s) marked; ${old.filter((e, i) => next[i] === e).length} of ${old.length} files copied unchanged` };
}

for (const [name, convert] of [['teeth.glb', glbDoubleSided], ['teeth.usdz', usdzDoubleSided]]) {
  const file = path.join(ROOT, name), buf = fs.readFileSync(file), r = convert(buf);
  if (!r) { console.log(`${name}: already marked double-sided, left as it is (sha256 ${sha256(buf)})`); continue; }
  fs.writeFileSync(file + '.tmp', r.out); fs.renameSync(file + '.tmp', file);
  console.log(`${name}: ${r.note}\n  before ${buf.length} bytes sha256 ${sha256(buf)}\n  after  ${r.out.length} bytes sha256 ${sha256(r.out)}`);
}
