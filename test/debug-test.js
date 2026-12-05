'use strict';
/**
 * Early problem detection: guest kernel panic capture and diagnosis. Pure Node, no emulator.
 *
 * Run: node test/debug-test.js
 */
const assert = require('assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');

process.env.APPDATA = fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-debug-'));
const doctor = require('../src/core/doctor');
const { EmulatorEngine } = require('../src/core/emulator');

let passed = 0;
let failed = 0;
function test(name, fn) {
  try { fn(); passed++; console.log(`  ✓ ${name}`); }
  catch (e) { failed++; console.error(`  ✗ ${name}\n    ${e.message}`); }
}

console.log('\n[debug: kernel console + panic diagnosis]');

const PANIC_LOG = [
  '[    1.731717] ksuinit::init[1]: Hello, KernelSU!',
  '[    1.965241] KernelSU: welcome to KernelSU version 32680, package name me.weishu.kernelsu',
  '[    2.041241] ksuinit::init[1]: init is init.real',
  '[    2.046125] init: init first stage started!',
  '[    2.050700] init: [libfstab] ReadDefaultFstab(): failed to find device default fstab',
  '[    2.055015] init: FirstStageMount not available',
  '[    2.056373] Kernel panic - not syncing: Attempted to kill init! exitcode=0x00007f00',
];

test('kernel.log is followed as QEMU appends to it, and a panic is flagged', () => {
  const emu = new EmulatorEngine(path.join(__dirname, '..'));
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'hydra-klog-'));
  const klog = path.join(dir, 'kernel.log');
  const elog = path.join(dir, 'emulator.log');
  emu.proc = {};
  emu._followKernelLog(klog, elog);
  fs.writeFileSync(klog, `${PANIC_LOG.slice(0, 3).join('\r\n')}\r\n[    2.0461`);
  emu._readKernelNow();
  assert.equal(emu.kernelLines.length, 3, 'a half-written line waits for the rest');
  assert.equal(emu.guestPanic, null);
  fs.appendFileSync(klog, `25] init: init first stage started!\n${PANIC_LOG.slice(4).join('\n')}\n`);
  emu._readKernelNow();
  assert.equal(emu.kernelLines.length, PANIC_LOG.length);
  assert.ok(emu.guestPanic && /Kernel panic/.test(emu.guestPanic.line));
  const notable = fs.readFileSync(elog, 'utf8');
  assert.ok(/kernel: .*KernelSU: welcome/.test(notable) && /kernel: .*Kernel panic/.test(notable), notable);
  emu.proc = null;
  emu._readKernelNow();
  assert.equal(emu._kernelTimer, null, 'stops following when the emulator is gone');
});

test('panic after KernelSU with no fstab is diagnosed as a KernelSU-related GUEST_PANIC', () => {
  const d = doctor.guestPanicDiagnosis({ line: PANIC_LOG[6], context: PANIC_LOG, kernelLog: 'k.log' });
  assert.equal(d.code, 'GUEST_PANIC');
  assert.ok(d.kernelSu, 'KernelSU must be named so the engine can boot the stock ramdisk');
  assert.ok(/fstab/.test(d.hint));
});

test('a panic without KernelSU is not blamed on KernelSU', () => {
  const ctx = ['[    1.0] init: init first stage started!', '[    1.2] Kernel panic - not syncing: VFS: Unable to mount root fs'];
  const d = doctor.guestPanicDiagnosis({ line: ctx[1], context: ctx });
  assert.equal(d.kernelSu, false);
});

test('the emulator is started with the kernel console and without the RAM warning dialog', () => {
  const emu = new EmulatorEngine(path.join(__dirname, '..'));
  const args = emu.buildArgs({ kernelLog: 'C:/x/logs/kernel.log' });
  assert.deepEqual(args.slice(args.indexOf('-show-kernel'), args.indexOf('-show-kernel') + 3), ['-show-kernel', '-shell-serial', 'file:C:/x/logs/kernel.log']);
  assert.ok(!emu.buildArgs({}).includes('-show-kernel'), 'no kernel console without a file to write it to');
  assert.equal(emu.env('C:/rt').ANDROID_EMU_SKIP_SYSTEM_CHECKS, '1');
});

(async () => {
  // A fake emulator console: answers "avd path" with the folder it was told to report.
  const net = require('net');
  const { Runtime } = require('../src/core/engine');
  const rt = new Runtime(path.join(__dirname, '..'));
  const ourAvd = path.join(rt.provisioner.paths().avdHome, 'hydra.avd');
  const consoleReporting = (avdPath) => new Promise((resolve) => {
    const srv = net.createServer((sock) => {
      sock.write('Android Console: type \'help\' for a list of commands\r\nOK\r\n');
      sock.on('data', (d) => {
        if (/^auth /.test(String(d))) sock.write('OK\r\n');
        else if (/^avd path/.test(String(d))) sock.write(`${avdPath}\r\nOK\r\n`);
      });
    });
    srv.listen(0, '127.0.0.1', () => resolve(srv));
  });
  for (const [label, reported, expect] of [['its own AVD', ourAvd, true], ['another profile\'s AVD', path.join(os.tmpdir(), 'other', 'hydra.avd'), false]]) {
    // eslint-disable-next-line no-await-in-loop
    const srv = await consoleReporting(reported);
    try {
      // eslint-disable-next-line no-await-in-loop
      const ours = await rt.isOurEmulator(srv.address().port);
      test(`an emulator running ${label} is ${expect ? 'reused' : 'left alone'}`, () => assert.equal(ours, expect));
    } finally { srv.close(); }
  }
  const closed = await rt.isOurEmulator(1);
  test('a port with no emulator console is not ours', () => assert.equal(closed, false));

  console.log(`\n Result: ${passed} Through, ${failed}  Failed \n`);
  process.exit(failed ? 1 : 0);
})();
