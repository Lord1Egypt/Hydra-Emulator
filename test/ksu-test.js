'use strict';
/**
 * KernelSU ramdisk patch: pure Node, no emulator, no network.
 * Set HYDRA_TEST_IMAGE to an extracted Android 17 x86_64 image folder to also patch the real ramdisk.
 *
 * Run: node test/ksu-test.js
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const zlib = require('zlib');

const ksu = require('../src/core/ksu');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
}

const REG = 0o100000;
const DIR = 0o040000;
const stockEntries = () => [
  { name: 'dev', mode: DIR | 0o755, data: Buffer.alloc(0) },
  { name: 'init', mode: REG | 0o750, data: Buffer.from('stock-init') },
  { name: 'system/bin/x', mode: REG | 0o644, data: Buffer.from('abc') },
];

/** LZ4 legacy frame made of literal-only blocks (valid LZ4, no matches). */
function lz4LegacyLiterals(data) {
  const lit = [];
  let n = data.length - 15;
  lit.push(0xf0);
  while (n >= 255) { lit.push(255); n -= 255; }
  lit.push(n);
  const block = Buffer.concat([Buffer.from(lit), data]);
  const head = Buffer.alloc(8);
  head.writeUInt32LE(0x184c2102, 0);
  head.writeUInt32LE(block.length, 4);
  return Buffer.concat([head, block]);
}

/** Minimal bzImage-like buffer with a setup header that points at a version string. */
function fakeKernel(version) {
  const buf = Buffer.alloc(0x400);
  buf.write('HdrS', 0x202, 'latin1');
  buf.writeUInt16LE(0x100, 0x20e);
  buf.write(`${version}\0`, 0x300, 'latin1');
  return buf;
}

console.log('\n[ksu.js]');

test('cpio round trip keeps names, modes and data', () => {
  const back = ksu.parseCpio(ksu.writeCpio(stockEntries()));
  assert.deepEqual(back.map((e) => [e.name, e.mode, e.data.toString()]), stockEntries().map((e) => [e.name, e.mode, e.data.toString()]));
});

test('back-to-back archives (generic + vendor ramdisk) are all kept', () => {
  const vendor = [{ name: 'fstab.ranchu', mode: REG | 0o644, data: Buffer.from('/dev/block/vda') }];
  const joined = Buffer.concat([ksu.writeCpio(stockEntries()), Buffer.alloc(400), ksu.writeCpio(vendor)]);
  const out = ksu.patchRamdisk(zlib.gzipSync(joined), Buffer.from('K'), Buffer.from('M'));
  const names = ksu.parseCpio(ksu.decompress(out).data).map((e) => e.name);
  assert.ok(names.includes('fstab.ranchu'), names.join(' '));
  assert.ok(names.includes('init.real') && names.includes('system/bin/x'));
});

test('gzip and lz4-legacy ramdisks decompress to the same cpio', () => {
  const cpio = ksu.writeCpio(stockEntries());
  assert.ok(ksu.decompress(zlib.gzipSync(cpio)).data.equals(cpio));
  const lz = ksu.decompress(lz4LegacyLiterals(cpio));
  assert.equal(lz.format, 'lz4-legacy');
  assert.ok(lz.data.equals(cpio));
});

test('patch renames init, adds ksuinit and the module, keeps the rest', () => {
  const out = ksu.patchRamdisk(lz4LegacyLiterals(ksu.writeCpio(stockEntries())), Buffer.from('KSUINIT'), Buffer.from('MODULE'));
  const e = ksu.parseCpio(ksu.decompress(out).data);
  const by = (n) => e.find((x) => x.name === n);
  assert.equal(by('init.real').data.toString(), 'stock-init');
  assert.equal(by('init').data.toString(), 'KSUINIT');
  assert.equal(by('init').mode, REG | 0o755);
  assert.equal(by('kernelsu.ko').data.toString(), 'MODULE');
  assert.equal(by('system/bin/x').data.toString(), 'abc');
  assert.ok(ksu.isPatched(out));
  assert.throws(() => ksu.patchRamdisk(out, Buffer.from('a'), Buffer.from('b')), /already patched/);
});

test('kernel KMI comes from the bzImage version string', () => {
  assert.equal(ksu.kernelKmi(fakeKernel('6.12.81-android16-6-g4f69fc7b210c-ab16167562 (kleaf@build-host) #1')), 'android16-6.12');
  assert.equal(ksu.kernelKmi(Buffer.from('not a kernel')), null);
});

test('patchImage keeps the stock ramdisk and unpatchImage restores it', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-ksu-'));
  try {
    const stock = zlib.gzipSync(ksu.writeCpio(stockEntries()));
    fs.writeFileSync(path.join(dir, 'ramdisk.img'), stock);
    fs.writeFileSync(path.join(dir, 'kernel-ranchu'), fakeKernel('6.12.1-android16-6-x'));
    fs.writeFileSync(path.join(dir, 'ksuinit'), 'KSUINIT');
    fs.writeFileSync(path.join(dir, 'm.ko'), 'MODULE');
    const files = { ksuinit: path.join(dir, 'ksuinit'), modules: { 'android16-6.12': path.join(dir, 'm.ko') } };
    assert.equal(ksu.patchImage(dir, files).kmi, 'android16-6.12');
    assert.ok(ksu.imageIsRooted(dir));
    assert.ok(fs.readFileSync(path.join(dir, 'ramdisk.img.stock')).equals(stock));
    ksu.patchImage(dir, files); // again: patches from the stock copy, not on top of itself
    assert.ok(ksu.imageIsRooted(dir));
    ksu.unpatchImage(dir);
    assert.ok(fs.readFileSync(path.join(dir, 'ramdisk.img')).equals(stock));
    assert.ok(!ksu.imageIsRooted(dir));
    fs.writeFileSync(path.join(dir, 'kernel-ranchu'), fakeKernel('5.4.1-android11-0-x'));
    fs.rmSync(path.join(dir, 'ramdisk.img.stock'));
    assert.throws(() => ksu.patchImage(dir, files), /no KernelSU module for kernel android11-5.4/);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('inspectImage flags a rooted ramdisk that lost the vendor half (fstab)', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-ksu-'));
  try {
    const vendor = [{ name: 'first_stage_ramdisk/fstab.ranchu', mode: REG | 0o644, data: Buffer.from('x') }];
    const stock = zlib.gzipSync(Buffer.concat([ksu.writeCpio(stockEntries()), ksu.writeCpio(vendor)]));
    fs.writeFileSync(path.join(dir, 'kernel-ranchu'), fakeKernel('6.12.1-android16-6-x'));
    fs.writeFileSync(path.join(dir, 'ramdisk.img'), stock);
    fs.writeFileSync(path.join(dir, 'ramdisk.img.stock'), stock);
    assert.deepEqual(ksu.inspectImage(dir).problems, []);
    // What the first-archive-only patch produced: KernelSU files present, fstab gone.
    const broken = ksu.writeCpio([...stockEntries().map((e) => (e.name === 'init' ? { ...e, name: 'init.real' } : e)),
      { name: 'init', mode: REG | 0o755, data: Buffer.from('K') }, { name: 'kernelsu.ko', mode: REG | 0o755, data: Buffer.from('M') }]);
    fs.writeFileSync(path.join(dir, 'ramdisk.img'), zlib.gzipSync(broken));
    const r = ksu.inspectImage(dir);
    assert.ok(r.rooted && !r.ok && r.problems.some((p) => /fstab/.test(p)), JSON.stringify(r));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const real = process.env.HYDRA_TEST_IMAGE;
if (real) {
  test(`real image ${real}: Android 17 kernel is android16-6.12 and the ramdisk patches cleanly`, () => {
    assert.equal(ksu.kernelKmi(fs.readFileSync(path.join(real, 'kernel-ranchu'))), 'android16-6.12');
    const stock = fs.readFileSync(path.join(real, 'ramdisk.img'));
    const out = ksu.patchRamdisk(stock, Buffer.from('K'), Buffer.from('M'));
    const a = ksu.parseCpio(ksu.decompress(stock).data);
    const b = ksu.parseCpio(ksu.decompress(out).data);
    assert.equal(b.length, a.length + 2);
    assert.ok(a.some((e) => /(^|\/)fstab\./.test(e.name)), 'the vendor ramdisk (fstab) must be parsed too');
    for (const e of a) {
      const f = b.find((x) => x.name === (e.name === 'init' ? 'init.real' : e.name));
      assert.ok(f && f.mode === e.mode && f.data.equals(e.data), `entry changed: ${e.name}`);
    }
  });
}

console.log(`\n Result: ${passed} Through, ${failed}  Failed \n`);
process.exit(failed ? 1 : 0);
