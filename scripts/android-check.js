'use strict';
/**
 * Full Android check, no window needed:
 *
 *   npm run check:android                 preflight, boot (if needed), health, report
 *   npm run check:android -- --no-boot    preflight only (and health if Android is already up)
 *   npm run check:android -- --android 14 check Android 14 instead of the selected version
 *   npm run check:android -- --stop       stop Android after the check
 *
 * Writes logs/android-check-<time>.json in Hydra's data folder and exits 1 when any error check fails.
 */
const fs = require('fs');
const path = require('path');

const store = require('../src/core/store');
const { Runtime } = require('../src/core/engine');

const argv = process.argv.slice(2);
const has = (f) => argv.includes(f);
const argOf = (f) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : ''; };

const MARK = { info: '✓', warn: '!', error: '✗' };
function print(title, checks) {
  console.log(`\n${title}`);
  for (const c of checks) {
    const mark = c.ok ? '✓' : MARK[c.level] || '✗';
    console.log(`  ${mark} ${c.id.padEnd(22)} ${c.detail}`);
    if (!c.ok && c.hint) console.log(`    → ${c.hint}`);
  }
}

(async () => {
  if (argOf('--android')) store.saveSettings({ runtime: { androidVersion: argOf('--android') } });
  const rt = new Runtime(path.join(__dirname, '..'));
  const t0 = Date.now();

  const preflight = await rt.provisioner.preflight();
  print('Before boot', preflight);
  const blocking = preflight.filter((c) => !c.ok && c.level === 'error' && /^(runtime|image\.present)/.test(c.id));

  let boot = null;
  if (!has('--no-boot') && !blocking.length) {
    console.log('\nBooting Android…');
    try {
      const before = store.getSettings().runtime.kernelsu !== false;
      const r = await rt.ensure({ onLog: (m) => console.log(`  [boot] ${m}`) });
      const after = store.getSettings().runtime.kernelsu !== false;
      boot = r && r.ok
        ? { ok: true, seconds: Math.round((Date.now() - t0) / 1000), kernelSuDisabled: before && !after }
        : { ok: false, error: (r && r.error) || 'Android did not start', diagnosis: (r && r.diagnosis) || null, report: r && r.report };
      if (boot.kernelSuDisabled) console.log('  ! KernelSU was turned off because Android panicked with it');
    } catch (e) {
      boot = { ok: false, error: e.message, diagnosis: e.diagnosis || null };
    }
    console.log(boot.ok ? `  ✓ Android ready in ${boot.seconds}s` : `  ✗ boot failed: ${boot.error}`);
    if (boot.diagnosis && boot.diagnosis.code === 'GUEST_PANIC') console.log(`    kernel: ${boot.diagnosis.detail}\n    log: ${boot.diagnosis.kernelLog}`);
  }

  const result = await rt.fullCheck();
  if (result.health.length) print('Inside Android', result.health);
  else if (!has('--no-boot')) console.log('\nInside Android: not checked (Android is not online)');

  const report = { ...result, boot, hydraVersion: require('../package.json').version };
  const file = path.join(store.DATA_DIR, 'logs', `android-check-${new Date().toISOString().replace(/[:.]/g, '-')}.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(report, null, 2));
  const errors = result.errors + (boot && !boot.ok ? 1 : 0);
  console.log(`\n${errors ? '✗' : '✓'} ${errors} error(s), ${result.warnings} warning(s). Report: ${file}`);
  console.log(`  Kernel log: ${path.join(store.DATA_DIR, 'logs', 'kernel.log')}`);

  if (has('--stop')) await rt.stop().catch(() => {});
  process.exit(errors ? 1 : 0);
})().catch((e) => {
  console.error(`check failed to run: ${e.stack || e.message}`);
  process.exit(2);
});
