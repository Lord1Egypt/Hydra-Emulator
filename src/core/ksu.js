'use strict';
/**
 * KernelSU root for the Android 14 and 17 emulator images, without a kernel rebuild.
 *
 * Applies the same ramdisk change as KernelSU's `ksud boot-patch` (LKM mode) to the emulator's
 * ramdisk.img: the original /init becomes /init.real, KernelSU's ksuinit becomes /init and loads
 * kernelsu.ko, then hands over to /init.real. The stock ramdisk is kept as ramdisk.img.stock.
 *
 * KernelSU files come from the pinned GitHub release and are checked against pinned SHA-256 values.
 */
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');
const crypto = require('crypto');

const KSU_VERSION = 'v3.3.1';
const KSU_BASE = `https://github.com/tiann/KernelSU/releases/download/${KSU_VERSION}/`;
// SHA-256 of the release assets, as published in GitHub's asset digests for the release.
const KSU_FILES = {
  ksuinit: { name: 'ksuinit-x86_64', sha256: '07df433255389dcf015dcec023aabee3d61df82055fa7eb4f66240f5d2c4a9c5' },
  manager: { name: 'KernelSU_v3.3.1_32680-release.apk', sha256: 'b4a059ace71de2fa65cc7f12b1c58d55fc23ab25e057ee4230ce779742abe450' },
};
const KMI_MODULES = {
  'android14-6.1': { name: 'lkm-x86_64-android14-6.1_kernelsu.ko', sha256: '91b23e528280ad891a96d455bb323b63ef51c181dc2b62d153c262e4577af78d' },
  'android16-6.12': { name: 'lkm-x86_64-android16-6.12_kernelsu.ko', sha256: '12b1efd6a6a71d9f40ddd1f40589905d95658b79206b40145409395d3778962d' },
  'android17-6.18': { name: 'lkm-x86_64-android17-6.18_kernelsu.ko', sha256: '4d7146935cc43ba52eab2dd7626ce032f7fb5f78aad1dec84020e9ae33db3627' },
};
const MANAGER_PACKAGE = 'me.weishu.kernelsu';

// ---------------------------------------------------------------- compression

const LZ4_LEGACY_MAGIC = 0x184c2102;

/** Decode one LZ4 block into out starting at pos; returns the new position. */
function lz4Block(src, out, pos) {
  let i = 0;
  while (i < src.length) {
    const token = src[i++];
    let lit = token >> 4;
    if (lit === 15) {
      let b;
      do { b = src[i++]; lit += b; } while (b === 255);
    }
    src.copy(out, pos, i, i + lit);
    i += lit;
    pos += lit;
    if (i >= src.length) break;
    const offset = src[i] | (src[i + 1] << 8);
    i += 2;
    let len = token & 15;
    if (len === 15) {
      let b;
      do { b = src[i++]; len += b; } while (b === 255);
    }
    len += 4;
    if (offset === 0 || offset > pos) throw new Error('corrupt LZ4 block');
    for (let k = 0; k < len; k++, pos++) out[pos] = out[pos - offset];
  }
  return pos;
}

function lz4LegacyDecode(buf) {
  const blocks = [];
  let i = 4;
  while (i + 4 <= buf.length) {
    const size = buf.readUInt32LE(i);
    if (size === LZ4_LEGACY_MAGIC) { i += 4; continue; } // concatenated frames
    i += 4;
    if (size === 0 || i + size > buf.length) break;
    const out = Buffer.allocUnsafe(8 * 1024 * 1024); // legacy format: 8 MiB per block
    const n = lz4Block(buf.subarray(i, i + size), out, 0);
    blocks.push(out.subarray(0, n));
    i += size;
  }
  return Buffer.concat(blocks);
}

function decompress(buf) {
  if (buf[0] === 0x1f && buf[1] === 0x8b) return { data: zlib.gunzipSync(buf), format: 'gzip' };
  if (buf.length >= 4 && buf.readUInt32LE(0) === LZ4_LEGACY_MAGIC) return { data: lz4LegacyDecode(buf), format: 'lz4-legacy' };
  if (buf.subarray(0, 6).toString('latin1') === '070701') return { data: buf, format: 'none' };
  throw new Error('unknown ramdisk compression');
}

// ---------------------------------------------------------------- cpio (newc)

const pad4 = (n) => (4 - (n % 4)) % 4;

/**
 * Entries of every archive in buf. Emulator ramdisks are several archives back to back (the
 * generic ramdisk, then the vendor ramdisk with fstab.ranchu and lib/modules), separated by
 * zero padding; the kernel unpacks them all, so all of them must survive the patch.
 */
function parseCpio(buf) {
  const entries = [];
  let off = 0;
  for (;;) {
    while (off < buf.length && buf[off] === 0) off++;
    if (off >= buf.length) break;
    if (buf.subarray(off, off + 6).toString('latin1') !== '070701') throw new Error(`bad cpio header at ${off}`);
    const field = (k) => parseInt(buf.toString('latin1', off + 6 + k * 8, off + 14 + k * 8), 16);
    const mode = field(1);
    const fileSize = field(6);
    const nameSize = field(11);
    const nameStart = off + 110;
    const name = buf.toString('utf8', nameStart, nameStart + nameSize - 1);
    const dataStart = nameStart + nameSize + pad4(110 + nameSize);
    if (name === 'TRAILER!!!') { off = dataStart + fileSize + pad4(fileSize); continue; }
    entries.push({
      name, mode,
      uid: field(2), gid: field(3), nlink: field(4), mtime: field(5),
      devmajor: field(7), devminor: field(8), rdevmajor: field(9), rdevminor: field(10),
      data: buf.subarray(dataStart, dataStart + fileSize),
    });
    off = dataStart + fileSize + pad4(fileSize);
  }
  return entries;
}

function writeCpio(entries) {
  const parts = [];
  const hex = (n) => (n >>> 0).toString(16).padStart(8, '0');
  const push = (e, ino) => {
    const name = Buffer.from(`${e.name}\0`, 'utf8');
    const head = '070701' + [ino, e.mode, e.uid || 0, e.gid || 0, e.nlink || 1, e.mtime || 0, e.data.length,
      e.devmajor || 0, e.devminor || 0, e.rdevmajor || 0, e.rdevminor || 0, name.length, 0].map(hex).join('');
    parts.push(Buffer.from(head, 'latin1'), name, Buffer.alloc(pad4(110 + name.length)), e.data, Buffer.alloc(pad4(e.data.length)));
  };
  entries.forEach((e, i) => push(e, 300000 + i));
  push({ name: 'TRAILER!!!', mode: 0, data: Buffer.alloc(0) }, 0);
  return Buffer.concat(parts);
}

// ---------------------------------------------------------------- patch

const S_IFREG = 0o100000;

/**
 * Kernel module interface of a kernel-ranchu, e.g. "android16-6.12". The image is an x86 bzImage,
 * whose setup header points at the uncompressed version string (offset 0x20E, relative to 0x200).
 */
function kernelKmi(kernelBuf) {
  let text = '';
  if (kernelBuf.length > 0x210 && kernelBuf.toString('latin1', 0x202, 0x206) === 'HdrS') {
    const at = kernelBuf.readUInt16LE(0x20e) + 0x200;
    text = kernelBuf.toString('latin1', at, Math.min(kernelBuf.length, at + 200)).split('\0')[0];
  }
  const m = /^(\d+)\.(\d+)\.\d+-(android\d+)-/.exec(text);
  return m ? `${m[3]}-${m[1]}.${m[2]}` : null;
}

function isPatched(ramdiskBuf) {
  return parseCpio(decompress(ramdiskBuf).data).some((e) => e.name === 'kernelsu.ko');
}

/** Returns the patched ramdisk (gzip, which GKI kernels accept) for a stock ramdisk. */
function patchRamdisk(ramdiskBuf, ksuinitBuf, moduleBuf) {
  const entries = parseCpio(decompress(ramdiskBuf).data);
  if (entries.some((e) => e.name === 'kernelsu.ko')) throw new Error('ramdisk is already patched');
  const init = entries.find((e) => e.name === 'init');
  if (!init) throw new Error('ramdisk has no /init');
  init.name = 'init.real';
  const file = (name, data) => ({ name, mode: S_IFREG | 0o755, data });
  entries.push(file('init', ksuinitBuf), file('kernelsu.ko', moduleBuf));
  return zlib.gzipSync(writeCpio(entries), { level: 9 });
}

const sha256 = (buf) => crypto.createHash('sha256').update(buf).digest('hex');

/**
 * Patch <imageDir>/ramdisk.img in place (stock copy kept as ramdisk.img.stock).
 * files: { ksuinit, modules: { [kmi]: path } } local paths of verified KernelSU assets.
 */
function patchImage(imageDir, files) {
  const ramdisk = path.join(imageDir, 'ramdisk.img');
  const stock = `${ramdisk}.stock`;
  const kmi = kernelKmi(fs.readFileSync(path.join(imageDir, 'kernel-ranchu')));
  if (!kmi || !files.modules[kmi]) throw new Error(`no KernelSU module for kernel ${kmi || 'unknown'}`);
  if (!fs.existsSync(stock)) {
    if (isPatched(fs.readFileSync(ramdisk))) throw new Error('ramdisk.img is patched but ramdisk.img.stock is missing');
    fs.copyFileSync(ramdisk, stock);
  }
  const out = patchRamdisk(fs.readFileSync(stock), fs.readFileSync(files.ksuinit), fs.readFileSync(files.modules[kmi]));
  const tmp = `${ramdisk}.tmp`;
  fs.writeFileSync(tmp, out);
  fs.renameSync(tmp, ramdisk);
  return { kmi, sha256: sha256(out) };
}

/** Put the stock ramdisk back (root off). */
function unpatchImage(imageDir) {
  const ramdisk = path.join(imageDir, 'ramdisk.img');
  const stock = `${ramdisk}.stock`;
  if (fs.existsSync(stock)) fs.copyFileSync(stock, ramdisk);
}

/**
 * Pre-boot check of an image folder: everything the kernel and first-stage init need from the
 * ramdisk, and for a rooted image, everything KernelSU needs. Returns { ok, rooted, kmi, problems }.
 * A problem found here would otherwise surface as a kernel panic in a reboot loop.
 */
function inspectImage(imageDir, modules = KMI_MODULES) {
  const problems = [];
  const ramdisk = path.join(imageDir, 'ramdisk.img');
  let kmi = null;
  try { kmi = kernelKmi(fs.readFileSync(path.join(imageDir, 'kernel-ranchu'))); } catch (e) { problems.push(`kernel-ranchu unreadable: ${e.message}`); }
  let entries = [];
  try { entries = parseCpio(decompress(fs.readFileSync(ramdisk)).data); } catch (e) { problems.push(`ramdisk.img unreadable: ${e.message}`); }
  const names = new Set(entries.map((e) => e.name));
  const rooted = names.has('kernelsu.ko');
  if (entries.length) {
    if (!names.has('init')) problems.push('ramdisk has no /init');
    if (![...names].some((n) => /(^|\/)fstab\./.test(n))) problems.push('ramdisk has no fstab: first-stage init cannot mount partitions');
  }
  if (rooted) {
    if (!names.has('init.real')) problems.push('KernelSU ramdisk has no /init.real (original init)');
    if (!fs.existsSync(`${ramdisk}.stock`)) problems.push('ramdisk.img.stock (original ramdisk) is missing');
    if (!kmi || !modules[kmi]) problems.push(`no KernelSU module for kernel ${kmi || 'unknown'}`);
  }
  return { ok: problems.length === 0, rooted, kmi, entries: entries.length, problems };
}

function imageIsRooted(imageDir) {
  try { return isPatched(fs.readFileSync(path.join(imageDir, 'ramdisk.img'))); } catch (_) { return false; }
}

module.exports = {
  KSU_VERSION, KSU_BASE, KSU_FILES, KMI_MODULES, MANAGER_PACKAGE,
  decompress, parseCpio, writeCpio, kernelKmi, patchRamdisk, patchImage, unpatchImage, imageIsRooted, inspectImage, isPatched, sha256,
};
