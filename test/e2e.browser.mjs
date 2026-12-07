// End-to-end test: real Chromium + IWER (Meta's WebXR emulator) pretending to be a
// Quest 2. Drives the headset and both controllers frame by frame and checks the
// game reacts like it should, with zero console errors.
import { chromium } from 'playwright';
import { spawn } from 'node:child_process';
import path from 'node:path';
import fs from 'node:fs';
import { fileURLToPath } from 'node:url';
import assert from 'node:assert/strict';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const outDir = path.join(root, 'test-results');
fs.mkdirSync(outDir, { recursive: true });
const PORT = 8099;

const server = spawn(process.execPath, [path.join(root, 'server.mjs')], { env: { ...process.env, PORT: String(PORT), NO_HTTPS: '1' }, stdio: 'pipe' });
await new Promise((res, rej) => { server.stdout.on('data', d => { if (String(d).includes('HTTP')) res(); }); server.on('exit', rej); });

// Prefer the real GPU (Vulkan) so the emulated headset runs at a realistic frame rate;
// set E2E_SOFTWARE_GL=1 to force SwiftShader on machines without one.
const GL_ARGS = process.env.E2E_SOFTWARE_GL
  ? ['--use-angle=swiftshader', '--enable-unsafe-swiftshader']
  : ['--use-angle=vulkan', '--enable-gpu', '--ignore-gpu-blocklist', '--enable-features=Vulkan'];
const browser = await chromium.launch({ args: GL_ARGS });
const problems = [];
let passed = 0;
const check = (cond, msg) => { assert.ok(cond, msg); passed++; console.log('  ✔ ' + msg); };

try {
  // ---------- 1. plain desktop browser (no WebXR): page must load cleanly ----------
  {
    const page = await browser.newPage({ viewport: { width: 1280, height: 720 } });
    page.on('console', m => { if (m.type() === 'error' || m.type() === 'warning') problems.push(`[desktop ${m.type()}] ${m.text()}`); });
    page.on('pageerror', e => problems.push('[desktop pageerror] ' + e.message));
    await page.addInitScript(() => { try { Object.defineProperty(navigator, 'xr', { value: undefined, configurable: true }); } catch {} });
    await page.goto(`http://localhost:${PORT}/`);
    await page.waitForFunction(() => window.__game, null, { timeout: 15000 });
    await page.waitForTimeout(800);
    const status = await page.textContent('#status');
    check(/not available/.test(status), 'without WebXR the page explains what to do: "' + status + '"');
    check(await page.isDisabled('#enter'), 'ENTER VR disabled without WebXR');
    await page.screenshot({ path: path.join(outDir, '1-desktop-spectator.png') });
    await page.close();
  }

  // ---------- 2. emulated Quest 2 ----------
  const page = await browser.newPage({ viewport: { width: 960, height: 540 } });
  page.on('console', m => {
    if (m.type() === 'error' || m.type() === 'warning') {
      const t = m.text();
      // IWER's own notice when it replaces Chromium's (headset-less) native WebXR.
      if (/IWER|emulat/i.test(t) && /native|override|install/i.test(t)) return;
      problems.push(`[xr ${m.type()}] ${t}`);
    }
  });
  page.on('pageerror', e => problems.push('[xr pageerror] ' + e.message));
  await page.addInitScript({ path: path.join(root, 'node_modules/iwer/build/iwer.min.js') });
  await page.addInitScript(() => {
    const d = new window.IWER.XRDevice(window.IWER.metaQuest2);
    d.installRuntime({ forceInstall: true });
    d.stereoEnabled = true;
    window.__xrdevice = d;
  });
  await page.goto(`http://localhost:${PORT}/`);
  await page.waitForFunction(() => !document.querySelector('#enter').disabled, null, { timeout: 15000 });
  check(true, 'emulated Quest 2 detected, ENTER VR enabled');

  // the driver: a scripted "player" moving the emulated head and controllers each XR frame
  await page.evaluate(() => {
    const d = window.__xrdevice;
    const L = d.controllers.left, R = d.controllers.right;
    const log = [];
    window.__log = log;
    window.__script = null;
    let t0 = null;
    window.__testHook = (time) => {
      if (t0 === null) t0 = time;
      const t = (time - t0) / 1000;
      if (window.__script) window.__script(t, d, L, R);
      const g = window.__game, p = g.player, h = p.headPosition();
      log.push({ t, hx: h.x, hy: h.y, hz: h.z, lt: p.wasLeftHandTouching, rt: p.wasRightHandTouching,
        vx: p.velocity.x, vy: p.velocity.y, vz: p.velocity.z });
    };
    // standing user, 1.6 m, looking straight ahead; hands relaxed in front
    d.position.set(0, 1.6, 0);
    d.quaternion.set(0, 0, 0, 1);
    L.position.set(-0.3, 1.3, -0.3); R.position.set(0.3, 1.3, -0.3);
  });

  // software GPU: render the eye buffers at low resolution so the emulator runs near Quest frame rates
  await page.evaluate(() => window.__game.renderer.xr.setFramebufferScaleFactor(0.25));
  await page.click('#enter');
  await page.waitForFunction(() => window.__game.session && window.__game.state.started, null, { timeout: 15000 });
  check(true, 'immersive-vr session started');
  await page.waitForFunction(() => window.__log.length > 120, null, { timeout: 30000 });

  // a: resting on the body capsule
  let st = await page.evaluate(() => window.__log.at(-1));
  check(Math.abs(st.hy - 0.49) < 0.02, `idle with hands up: player sits on its body collider (head y ${st.hy.toFixed(3)})`);
  check(Math.hypot(st.hx - 0, st.hz - 4) < 0.05, `spawned at the spawn point (${st.hx.toFixed(2)}, ${st.hz.toFixed(2)})`);

  const runPhase = async (fnSrc, seconds) => {
    await page.evaluate(({ src }) => { window.__phaseStart = null; window.__script = new Function('t', 'd', 'L', 'R', src); }, { src: fnSrc });
    const n0 = await page.evaluate(() => window.__log.length);
    await page.waitForFunction(({ n0, frames }) => window.__log.length >= n0 + frames, { n0, frames: Math.round(seconds * 72) }, { timeout: 120000 });
    return page.evaluate(() => window.__log.at(-1));
  };
  const phaseClock = `if (window.__phaseStart === null) window.__phaseStart = t; const T = t - window.__phaseStart;`;

  // b: push both hands down -> body rises and hands rest on the floor
  st = await runPhase(`${phaseClock}
    const y = Math.max(0.75, 1.3 - T * 0.5);
    L.position.set(-0.3, y, -0.3); R.position.set(0.3, y, -0.3);`, 1.5);
  check(st.lt && st.rt, 'both hands touching the floor');
  check(st.hy > 0.7, `pushing down lifted the body (head y ${st.hy.toFixed(3)})`);
  await page.screenshot({ path: path.join(outDir, '2-vr-standing.png') });

  // c: gorilla run: swing hands backwards on the floor, return them through the air
  const start = st;
  st = await runPhase(`${phaseClock}
    const hand = (phase) => {
      const ph = ((T / 0.4 + phase) % 1 + 1) % 1;
      if (ph < 0.5) { const s = ph / 0.5; return [-0.3 + 0.6 * s, 0.6]; }
      const s = (ph - 0.5) / 0.5; return [0.3 - 0.6 * s, 1.2];
    };
    const [lz, ly] = hand(0), [rz, ry] = hand(0.5);
    L.position.set(-0.3, ly, lz - 0.2); R.position.set(0.3, ry, rz - 0.2);`, 4);
  const log = await page.evaluate(() => window.__log);
  fs.writeFileSync(path.join(outDir, 'run-log.json'), JSON.stringify(log));
  const runLog = log.filter(e => e.t > start.t);
  const minZ = Math.min(...runLog.map(e => e.hz));
  const maxSpeed = Math.max(...runLog.map(e => Math.hypot(e.vx, e.vz)));
  const dtsRun = runLog.slice(1).map((e, i) => e.t - runLog[i].t);
  console.log('    (emulated frame rate ~' + (dtsRun.length / dtsRun.reduce((a, b) => a + b, 0)).toFixed(0) + ' fps)');
  // never through the wall: any crossing of its slab (z -6.2..-5.8, x -3..3) must happen above it (top y = 3)
  const crossing = runLog.find((e, i) => i > 0 && runLog[i - 1].hz > -5.8 && e.hz < -6.2 && Math.abs(e.hx) < 3 && Math.min(e.hy, runLog[i - 1].hy) < 3.15);
  check(!crossing, 'never passed through the climbing wall');
  check(minZ < start.hz - 3, `running moved the player forward ${(start.hz - minZ).toFixed(2)} m`);
  const maxY = Math.max(...runLog.map(e => e.hy));
  if (maxY < 3) check(minZ > -5.8 + 0.1, `...and the 3 m climbing wall stopped it (closest z ${minZ.toFixed(3)}, wall face z -5.8)`);
  check(maxSpeed <= 6.5 + 1e-6, `horizontal speed never above maxJumpSpeed (max ${maxSpeed.toFixed(2)} m/s)`);
  await page.screenshot({ path: path.join(outDir, '3-vr-at-wall.png') });

  // d: snap turn with the right thumbstick
  const yaw = () => page.evaluate(() => { const q = window.__game.player.rotation; return 2 * Math.atan2(q.y, q.w) * 180 / Math.PI; });
  await runPhase(`L.position.set(-0.3, 1.2, -0.3); R.position.set(0.3, 1.2, -0.3);`, 0.5);
  const yaw0 = await yaw();
  await runPhase(`${phaseClock} R.updateAxes('thumbstick', T < 0.2 ? 1 : 0, 0);`, 0.5);
  const yaw1 = await yaw();
  check(Math.abs(((yaw0 - yaw1 + 540) % 360) - 180 - 45) < 0.01 || Math.abs(yaw0 - yaw1 - 45) < 0.01, `right stick snap-turned 45° to the right (${yaw0.toFixed(1)}° -> ${yaw1.toFixed(1)}°)`);

  // e: B button respawns
  await runPhase(`${phaseClock} R.updateButtonValue('b-button', T < 0.2 ? 1 : 0);`, 0.6);
  st = await page.evaluate(() => window.__log.at(-1));
  check(Math.hypot(st.hx - 0, st.hz - 4) < 0.3, `B button respawned the player (${st.hx.toFixed(2)}, ${st.hz.toFixed(2)})`);
  const resets = await page.evaluate(() => window.__game.state.resets);
  check(resets >= 2, 'reset counter incremented');

  // f: jump: hard shove down then hands up
  await runPhase(`L.position.set(-0.3, 0.8, -0.3); R.position.set(0.3, 0.8, -0.3);`, 1.5);
  const before = await page.evaluate(() => window.__log.at(-1));
  await runPhase(`${phaseClock}
    const y = T < 0.12 ? 0.8 - 0.5 * T / 0.12 : 1.4;
    L.position.set(-0.3, y, -0.3); R.position.set(0.3, y, -0.3);`, 1.5);
  const jl = (await page.evaluate(() => window.__log)).filter(e => e.t > before.t);
  const peak = Math.max(...jl.map(e => e.hy));
  const dts = jl.slice(1).map((e, i) => e.t - jl[i].t);
  console.log('    (emulated frame rate ~' + (dts.length / dts.reduce((a, b) => a + b, 0)).toFixed(0) + ' fps, launch v ' + Math.max(...jl.map(e => e.vy)).toFixed(2) + ' m/s)');
  check(peak - before.hy > 0.8, `shoving the floor jumped ${(peak - before.hy).toFixed(2)} m`);

  // g: timer started once the player left the spawn area, sign rendered
  const state = await page.evaluate(() => ({ ...window.__game.state }));
  check(state.touches > 4, `hand contact events fired (${state.touches})`);

  // h: exit VR cleanly
  await page.evaluate(() => window.__game.session.end());
  await page.waitForFunction(() => !window.__game.session, null, { timeout: 10000 });
  await page.waitForTimeout(300);
  check((await page.textContent('#enter')) === 'ENTER VR', 'session ended, button reset');
  await page.screenshot({ path: path.join(outDir, '4-after-exit.png') });
  await page.close();

  check(problems.length === 0, 'zero console errors / warnings / page errors' + (problems.length ? ':\n' + problems.join('\n') : ''));
  console.log(`\nE2E: ${passed} checks passed`);
} catch (e) {
  console.error('E2E FAILED:', e.message);
  if (problems.length) console.error(problems.join('\n'));
  process.exitCode = 1;
} finally {
  await browser.close();
  server.kill();
}
