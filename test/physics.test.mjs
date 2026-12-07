import { test } from 'node:test';
import assert from 'node:assert/strict';
import { Vector3, Quaternion, Euler } from 'three';
import { Box, World } from '../src/physics.js';
import { GorillaPlayer, DEFAULTS } from '../src/player.js';
import { buildWorld, MAP, SPAWN } from '../src/map.js';

// deterministic RNG
function rng(seed) { return () => ((seed = (seed * 1664525 + 1013904223) >>> 0) / 4294967296); }

function refSphereCast(world, o, r, dir, maxD) {
  // brute-force reference: march along the ray, ignoring boxes overlapped at start
  const d = dir.clone().normalize();
  const live = world.boxes.filter(b => {
    const w = new World(); w.add(b); return w.distanceToPoint(o) >= r;
  });
  const w = new World(); live.forEach(b => w.add(b));
  const step = 1e-4;
  for (let t = 0; t <= maxD; t += step) {
    if (w.distanceToPoint(o.clone().addScaledVector(d, t)) <= r) return t;
  }
  return null;
}

test('sphereCast agrees with brute-force marching (random rotated boxes)', () => {
  const R = rng(1);
  let hits = 0;
  for (let k = 0; k < 150; k++) {
    const world = new World();
    world.add(new Box(new Vector3(R() * 2 - 1, R() * 2 - 1, R() * 2 - 1),
      new Vector3(0.2 + R(), 0.2 + R(), 0.2 + R()),
      new Quaternion().setFromEuler(new Euler(R() * 6, R() * 6, R() * 6))));
    const o = new Vector3(R() * 6 - 3, R() * 6 - 3, R() * 6 - 3);
    const target = new Vector3(R() - 0.5, R() - 0.5, R() - 0.5);
    const dir = target.sub(o);
    const r = 0.05 + R() * 0.3;
    const maxD = dir.length();
    const got = world.sphereCast(o, r, dir, maxD);
    const ref = refSphereCast(world, o, r, dir, maxD);
    if (ref === null) { assert.equal(got, null, `case ${k}: expected miss`); continue; }
    assert.ok(got, `case ${k}: expected hit at ${ref}`);
    assert.ok(Math.abs(got.distance - ref) < 2e-4, `case ${k}: ${got.distance} vs ${ref}`);
    // contact point lies on the box, sphere centre at contact is r away along the normal
    const centre = o.clone().addScaledVector(dir.clone().normalize(), got.distance);
    assert.ok(Math.abs(centre.distanceTo(got.point) - r) < 1e-6);
    assert.ok(world.distanceToPoint(got.point) < 1e-6);
    assert.ok(Math.abs(got.normal.length() - 1) < 1e-9);
    assert.ok(centre.clone().sub(got.point).normalize().dot(got.normal) > 0.9999);
    hits++;
  }
  assert.ok(hits > 20, 'enough hit cases exercised: ' + hits);
});

test('raycast: hit, miss, start-inside ignored, zero/negative length', () => {
  const w = new World();
  w.add(new Box(new Vector3(0, 0, 0), new Vector3(2, 2, 2)));
  const h = w.raycast(new Vector3(-5, 0, 0), new Vector3(3, 0, 0), 10);
  assert.ok(Math.abs(h.distance - 4) < 1e-12);
  assert.deepEqual(h.normal.toArray(), [-1, 0, 0]);
  assert.equal(w.raycast(new Vector3(-5, 0, 0), new Vector3(1, 0, 0), 3.9), null);
  assert.equal(w.raycast(new Vector3(0, 0, 0), new Vector3(1, 0, 0), 10), null);
  assert.equal(w.raycast(new Vector3(-5, 0, 0), new Vector3(0, 0, 0), 10), null);
  assert.equal(w.sphereCast(new Vector3(-5, 0, 0), 0.1, new Vector3(1, 0, 0), -1), null);
  // sphere overlapping at start is ignored (PhysX behaviour)
  assert.equal(w.sphereCast(new Vector3(-1.05, 0, 0), 0.1, new Vector3(1, 0, 0), 10), null);
});

test('prefab constants are the GorillaLocomotion ones', () => {
  assert.equal(DEFAULTS.velocityHistorySize, 8);
  assert.equal(DEFAULTS.maxArmLength, 1.5);
  assert.equal(DEFAULTS.unStickDistance, 1);
  assert.equal(DEFAULTS.velocityLimit, 0.4);
  assert.equal(DEFAULTS.maxJumpSpeed, 6.5);
  assert.equal(DEFAULTS.jumpMultiplier, 1.1);
  assert.equal(DEFAULTS.minimumRaycastDistance, 0.05);
  assert.equal(DEFAULTS.defaultSlideFactor, 0.03);
  assert.equal(DEFAULTS.defaultPrecision, 0.995);
  assert.equal(DEFAULTS.headRadius, 0.15);
});

// ---------- player simulation helpers ----------
const DT = 1 / 90;
function flatWorld(extra = []) {
  const w = new World();
  w.add(new Box(new Vector3(0, -0.5, 0), new Vector3(100, 1, 100)));
  extra.forEach(b => w.add(b));
  return w;
}
function makePlayer(world, head = new Vector3(0, 1.6, 0), hands = [[-0.25, 1.3, -0.3], [0.25, 1.3, -0.3]]) {
  const p = new GorillaPlayer(world);
  p.setTracking(new Vector3(0, 1.6, 0), new Quaternion(), new Vector3(...hands[0]), null, new Vector3(...hands[1]), null);
  p.teleport(head, 0);
  return p;
}
function setHands(p, l, r) { p.setTracking(null, null, new Vector3(...l), null, new Vector3(...r), null); }
function assertSane(p, world) {
  for (const v of [p.position, p.velocity, p.lastLeftHandPosition, p.lastRightHandPosition]) {
    assert.ok(Number.isFinite(v.x) && Number.isFinite(v.y) && Number.isFinite(v.z), 'finite');
  }
  assert.ok(world.distanceToPoint(p.lastLeftHandPosition) > 0.045, 'left hand outside geometry: ' + world.distanceToPoint(p.lastLeftHandPosition));
  assert.ok(world.distanceToPoint(p.lastRightHandPosition) > 0.045, 'right hand outside geometry');
  assert.ok(world.distanceToPoint(p.headPosition()) > 0.1, 'head outside geometry: ' + world.distanceToPoint(p.headPosition()));
}

test('no hands on the ground: falls and rests on the body capsule', () => {
  const w = flatWorld();
  const p = makePlayer(w, new Vector3(0, 3, 0));
  for (let i = 0; i < 400; i++) { p.frame(DT); assertSane(p, w); }
  const head = p.headPosition();
  // capsule bottom = head - 0.24 - (0.25-0.15) - 0.15 = head - 0.49
  assert.ok(Math.abs(head.y - 0.49) < 0.01, 'head rests at 0.49 m, got ' + head.y);
  assert.ok(p.velocity.length() < 0.05);
  assert.ok(!p.wasLeftHandTouching && !p.wasRightHandTouching);
});

test('hands on the ground hold the body up (gorilla stance)', () => {
  const w = flatWorld();
  // hands 0.8 m below the head
  const p = makePlayer(w, new Vector3(0, 2, 0), [[-0.25, 0.8, -0.3], [0.25, 0.8, -0.3]]);
  for (let i = 0; i < 400; i++) { p.frame(DT); assertSane(p, w); }
  const head = p.headPosition();
  assert.ok(p.wasLeftHandTouching && p.wasRightHandTouching, 'both hands touching');
  assert.ok(Math.abs(head.y - 0.85) < 0.02, 'head held at hand reach (~0.85), got ' + head.y);
  assert.ok(Math.abs(p.lastLeftHandPosition.y - 0.05) < 0.005, 'hand sphere rests on the ground');
});

test('pushing down lifts the body 1:1 (hands stick to the touched spot)', () => {
  const w = flatWorld();
  const p = makePlayer(w, new Vector3(0, 2, 0), [[-0.25, 0.8, -0.3], [0.25, 0.8, -0.3]]);
  for (let i = 0; i < 300; i++) p.frame(DT);
  const y0 = p.headPosition().y;
  const stuck = p.lastLeftHandPosition.clone();
  // slowly push hands 0.3 m down over 1 s (below velocityLimit -> no launch)
  for (let i = 1; i <= 90; i++) { const y = 0.8 - 0.3 * i / 90; setHands(p, [-0.25, y, -0.3], [0.25, y, -0.3]); p.frame(DT); assertSane(p, w); }
  const y1 = p.headPosition().y;
  assert.ok(Math.abs((y1 - y0) - 0.3) < 0.02, 'lifted 0.3 m, got ' + (y1 - y0));
  assert.ok(p.lastLeftHandPosition.distanceTo(stuck) < 0.01, 'hand stayed where it touched');
});

test('quick push down = jump, speed capped at maxJumpSpeed', () => {
  const w = flatWorld();
  const p = makePlayer(w, new Vector3(0, 2, 0), [[-0.25, 0.8, -0.3], [0.25, 0.8, -0.3]]);
  for (let i = 0; i < 300; i++) p.frame(DT);
  const y0 = p.headPosition().y;
  // hard shove: 0.5 m down in 0.1 s, then pull hands up toward the chest
  for (let i = 1; i <= 9; i++) { const y = 0.8 - 0.5 * i / 9; setHands(p, [-0.25, y, -0.3], [0.25, y, -0.3]); p.frame(DT); }
  const launch = p.velocity.clone();
  let peak = -Infinity;
  for (let i = 0; i < 120; i++) {
    setHands(p, [-0.25, 1.4, -0.3], [0.25, 1.4, -0.3]);
    p.frame(DT); assertSane(p, w);
    peak = Math.max(peak, p.headPosition().y);
  }
  // 0.5 m in 0.1 s ~ 5 m/s averaged over the 8-frame history, x1.1
  assert.ok(launch.length() > 4 && launch.length() <= 6.5 + 1e-9, 'launch speed ' + launch.length());
  assert.ok(launch.y > 0.95 * launch.length(), 'launched upward');
  assert.ok(peak - y0 > 1.0, 'jumped over 1 m, got ' + (peak - y0));
});

function runGait(p, w, seconds, { stride = 0.6, period = 0.4, ground = 0.6, lift = 1.2, sideways = 0 } = {}) {
  const frames = Math.round(seconds / DT);
  for (let i = 0; i < frames; i++) {
    const t = i * DT;
    const hand = (phase) => {
      const ph = ((t / period + phase) % 1 + 1) % 1;
      if (ph < 0.5) { // contact: sweep back
        const s = ph / 0.5;
        return [-stride / 2 + stride * s, ground];
      }
      const s = (ph - 0.5) / 0.5; // air: return forward, lifted
      return [stride / 2 - stride * s, lift];
    };
    const [lz, ly] = hand(0), [rz, ry] = hand(0.5);
    setHands(p, [-0.3 + sideways, ly, lz - 0.2], [0.3 + sideways, ry, rz - 0.2]);
    p.frame(DT);
    assertSane(p, w);
  }
}

test('swinging the arms backward runs forward (-Z)', () => {
  const w = flatWorld();
  const p = makePlayer(w, new Vector3(0, 1, 0), [[-0.3, 1.2, -0.3], [0.3, 1.2, -0.3]]);
  for (let i = 0; i < 120; i++) p.frame(DT);
  const z0 = p.headPosition().z;
  let vmax = 0;
  const origFrame = p.frame.bind(p);
  p.frame = (dt) => { origFrame(dt); vmax = Math.max(vmax, Math.hypot(p.velocity.x, p.velocity.z)); };
  runGait(p, w, 4);
  const dz = p.headPosition().z - z0;
  assert.ok(dz < -4, 'travelled forward > 4 m in 4 s, got ' + dz);
  assert.ok(vmax <= 6.5 + 1e-9 && vmax > 2, 'run speed ' + vmax);
});

test('one hand on a ledge carries the whole body; slow pull lifts 1:1 (no launch)', () => {
  const ledge = new Box(new Vector3(0, 0.5, -1.2), new Vector3(2, 1, 1)); // top at y = 1, front face z = -0.7
  const w = flatWorld([ledge]);
  const p = makePlayer(w, new Vector3(0, 2, 0), [[-0.3, 0.8, -0.1], [0.3, 0.8, -0.1]]);
  for (let i = 0; i < 200; i++) p.frame(DT);
  const headY = p.headPosition().y; // ~0.85
  // right hand goes up, forward over the ledge, then down onto it (gently)
  const lyTop = 1.0 + 0.05 - p.position.y; // local height of the ledge top for the hand centre
  for (let i = 1; i <= 30; i++) { setHands(p, [-0.3, 0.8, -0.1], [0.3, 0.8 + (lyTop + 0.15 - 0.8) * i / 30, -0.1]); p.frame(DT); }
  for (let i = 1; i <= 30; i++) { setHands(p, [-0.3, 0.8, -0.1], [0.3, lyTop + 0.15, -0.1 - 0.9 * i / 30]); p.frame(DT); }
  for (let i = 1; i <= 30; i++) { setHands(p, [-0.3, 0.8, -0.1], [0.3, lyTop + 0.15 - 0.155 * i / 30, -1.0]); p.frame(DT); }
  assert.ok(p.wasRightHandTouching, 'right hand on the ledge');
  assert.ok(Math.abs(p.lastRightHandPosition.y - 1.05) < 0.005);
  // lift the left hand, then pull the right hand down 0.4 m over 2 s (0.2 m/s < velocityLimit)
  for (let i = 1; i <= 20; i++) { setHands(p, [-0.3, 0.8 + 0.5 * i / 20, -0.1], [0.3, lyTop - 0.005, -1.0]); p.frame(DT); }
  assert.ok(!p.wasLeftHandTouching && p.wasRightHandTouching, 'hanging on one hand');
  const y0 = p.headPosition().y;
  assert.ok(Math.abs(y0 - headY) < 0.02, 'one hand holds the body up');
  for (let i = 1; i <= 180; i++) { setHands(p, [-0.3, 1.3, -0.1], [0.3, lyTop - 0.005 - 0.4 * i / 180, -1.0]); p.frame(DT); assertSane(p, w); }
  const rise = p.headPosition().y - y0;
  assert.ok(Math.abs(rise - 0.4) < 0.02, 'rose 0.4 m, got ' + rise);
  assert.ok(p.velocity.length() < 1e-9, 'no launch below velocityLimit');
});

test('fast hand-over-hand slapping climbs a wall (> 2.3 m)', () => {
  const wall = new Box(new Vector3(0, 2, -1), new Vector3(4, 4, 0.4));
  const w = flatWorld([wall]);
  const p = makePlayer(w, new Vector3(0, 1.0, -0.5), [[-0.3, 1.2, -0.2], [0.3, 1.2, -0.2]]);
  for (let i = 0; i < 60; i++) p.frame(DT);
  const y0 = p.headPosition().y;
  // each hand: reach up off the wall, gently touch it where it is seen, pull down
  // to the hip hugging toward it, let go. Hands alternate. 2.5 slaps per second.
  const face = -0.8, R = 0.05, period = 0.4, top = 2.1, bot = 1.0, PRESS = 0.005, APP = 0.12, HUG = 0.04;
  const aim = [0, 0];
  let peak = -Infinity;
  for (let i = 0; i < Math.round(8 / DT); i++) {
    const t = i * DT;
    const hand = (k, phase) => {
      const ph = ((t / period + phase) % 1 + 1) % 1;
      if (ph >= 0.6 && ph < 0.9) aim[k] = face + R - p.position.z - PRESS;
      const off = aim[k] + APP;
      if (ph < 0.5) { const s = ph / 0.5; return [top - (top - bot) * s, aim[k] - HUG * s]; }
      if (ph < 0.6) { const s = (ph - 0.5) / 0.1; return [bot, aim[k] - HUG + (HUG + APP) * s]; }
      if (ph < 0.9) { const s = (ph - 0.6) / 0.3; return [bot + (top - bot) * s, off]; }
      const s = (ph - 0.9) / 0.1; return [top, off - APP * s];
    };
    const [ly, lz] = hand(0, 0), [ry, rz] = hand(1, 0.5);
    setHands(p, [-0.3, ly, lz], [0.3, ry, rz]);
    p.frame(DT); assertSane(p, w);
    peak = Math.max(peak, p.headPosition().y);
  }
  assert.ok(peak - y0 > 2.3, 'climbed ' + (peak - y0));
});

test('a violent shove is capped at exactly maxJumpSpeed (6.5 m/s)', () => {
  const w = flatWorld();
  const p = makePlayer(w, new Vector3(0, 2, 0), [[-0.25, 0.8, -0.3], [0.25, 0.8, -0.3]]);
  for (let i = 0; i < 300; i++) p.frame(DT);
  for (let i = 1; i <= 5; i++) { const y = 0.8 - 0.6 * i / 5; setHands(p, [-0.25, y, -0.3], [0.25, y, -0.3]); p.frame(DT); }
  assert.ok(Math.abs(p.velocity.length() - 6.5) < 1e-9, 'capped: ' + p.velocity.length());
});

test('maxArmLength clamps the hand to 1.5 m from the head', () => {
  const w = flatWorld();
  const p = makePlayer(w, new Vector3(0, 5, 0));
  setHands(p, [-3, 1.6, 0], [0.2, 1.0, -0.2]);
  const h = p.currentLeftHandPosition();
  assert.ok(Math.abs(h.distanceTo(p.headPosition()) - 1.5) < 1e-9);
});

test('unstick: hand pulled > 1 m away from its stuck point with clear line of sight releases', () => {
  const w = flatWorld();
  const p = makePlayer(w, new Vector3(0, 2, 0), [[-0.25, 0.8, -0.3], [0.25, 0.8, -0.3]]);
  for (let i = 0; i < 300; i++) p.frame(DT);
  assert.ok(p.wasLeftHandTouching);
  // teleport the tracked hand far up (tracking glitch) - should release and follow
  setHands(p, [-0.25, 3.0, -0.3], [0.25, 0.8, -0.3]);
  p.update(DT);
  assert.ok(!p.wasLeftHandTouching);
  assert.ok(p.lastLeftHandPosition.distanceTo(p.currentLeftHandPosition()) < 1e-9);
});

test('snap turn keeps the head in place and does not launch the player', () => {
  const w = flatWorld();
  const p = makePlayer(w, new Vector3(0, 2, 0), [[-0.25, 0.8, -0.3], [0.25, 0.8, -0.3]]);
  p.setTracking(new Vector3(0.4, 1.6, 0.3), null, null, null, null, null); // user off-centre
  for (let i = 0; i < 300; i++) p.frame(DT);
  const head = p.headPosition();
  p.turn(45);
  assert.ok(p.headPosition().distanceTo(head) < 1e-9, 'pivot on head');
  for (let i = 0; i < 30; i++) { p.frame(DT); assert.ok(p.velocity.length() < 0.5, 'no launch: ' + p.velocity.length()); }
});

test('fuzz: chaotic arm movement in the real test map never clips through anything', () => {
  const world = buildWorld(MAP);
  const R = rng(7);
  for (let run = 0; run < 6; run++) {
    const p = makePlayer(world, new Vector3(SPAWN.x + (R() - 0.5) * 6, 1.2, SPAWN.z - R() * 8));
    const f = Array.from({ length: 12 }, () => 0.5 + R() * 3);
    const ph = Array.from({ length: 12 }, () => R() * 6.28);
    const a = Array.from({ length: 12 }, () => 0.2 + R() * 0.5);
    let minX = Infinity, maxX = -Infinity, minZ = Infinity, maxZ = -Infinity;
    for (let i = 0; i < 90 * 20; i++) {
      const t = i * DT;
      const s = (k) => a[k] * Math.sin(f[k] * t * 6.28 + ph[k]);
      // head bobs too (tracking pushes the head toward walls)
      p.setTracking(new Vector3(s(6) * 0.4, 1.4 + s(7) * 0.3, s(8) * 0.4), new Quaternion().setFromEuler(new Euler(s(9), s(10) * 3, 0)),
        new Vector3(-0.3 + s(0), 1.0 + s(1) * 1.2, -0.3 + s(2)), null,
        new Vector3(0.3 + s(3), 1.0 + s(4) * 1.2, -0.3 + s(5)), null);
      p.frame(DT);
      if (i % 200 === 0) p.turn(R() < 0.5 ? 45 : -45);
      const hp = p.headPosition();
      assert.ok(Number.isFinite(hp.x + hp.y + hp.z), 'finite');
      assert.ok(world.distanceToPoint(p.lastLeftHandPosition) > 0.04, `run ${run} frame ${i}: left hand clipped`);
      assert.ok(world.distanceToPoint(p.lastRightHandPosition) > 0.04, `run ${run} frame ${i}: right hand clipped`);
      assert.ok(world.distanceToPoint(hp) > 0.05, `run ${run} frame ${i}: head inside geometry (${world.distanceToPoint(hp)})`);
      assert.ok(p.velocity.length() < 25, 'sane speed');
      minX = Math.min(minX, hp.x); maxX = Math.max(maxX, hp.x); minZ = Math.min(minZ, hp.z); maxZ = Math.max(maxZ, hp.z);
    }
    // never escaped the arena (inner wall faces at x=±20, z=-26 / 14)
    assert.ok(minX > -20 && maxX < 20 && minZ > -26 && maxZ < 14, `run ${run} stayed inside: x ${minX}..${maxX} z ${minZ}..${maxZ}`);
  }
});

test('fuzz: running full speed in random directions into every obstacle never tunnels', () => {
  const world = buildWorld(MAP);
  const R = rng(99);
  for (let run = 0; run < 8; run++) {
    const p = makePlayer(world, new Vector3(SPAWN.x, 1.0, SPAWN.z), [[-0.3, 1.2, -0.3], [0.3, 1.2, -0.3]]);
    for (let i = 0; i < 60; i++) p.frame(DT);
    for (let leg = 0; leg < 6; leg++) {
      p.turn((R() < 0.5 ? -45 : 45) * (1 + Math.floor(R() * 3)));
      runGait(p, world, 2.5, { stride: 0.5 + R() * 0.4, period: 0.3 + R() * 0.2, ground: 0.4 + R() * 0.4, lift: 1.4 });
      const hp = p.headPosition();
      assert.ok(hp.x > -20 && hp.x < 20 && hp.z > -26 && hp.z < 14 && hp.y > -1, `run ${run} leg ${leg}: inside arena ${hp.toArray()}`);
    }
  }
});

test('fuzz: irregular / low frame rates (hitches up to the 50 ms clamp) never clip or explode', () => {
  const world = buildWorld(MAP);
  const R = rng(1234);
  for (let run = 0; run < 6; run++) {
    const p = makePlayer(world, new Vector3(SPAWN.x + (R() - 0.5) * 10, 1.0, SPAWN.z - R() * 18), [[-0.3, 1.2, -0.3], [0.3, 1.2, -0.3]]);
    let t = 0;
    for (let i = 0; i < 1500; i++) {
      const dt = R() < 0.1 ? 1 / 20 : 1 / 120 + R() * (1 / 30 - 1 / 120);
      t += dt;
      const ph = (k) => ((t / 0.45 + k) % 1 + 1) % 1;
      const hand = (k) => { const q = ph(k); return q < 0.5 ? [-0.3 + 0.7 * q * 2, 0.5] : [0.4 - 0.7 * (q - 0.5) * 2, 1.3]; };
      const [lz, ly] = hand(0), [rz, ry] = hand(0.5);
      p.setTracking(null, null, new Vector3(-0.3, ly, lz - 0.2), null, new Vector3(0.3, ry, rz - 0.2), null);
      p.frame(dt);
      if (i % 150 === 0) p.turn(R() < 0.5 ? 90 : -45);
      const hp = p.headPosition();
      assert.ok(Number.isFinite(hp.x + hp.y + hp.z));
      assert.ok(world.distanceToPoint(p.lastLeftHandPosition) > 0.04, `run ${run} frame ${i}: left hand clipped`);
      assert.ok(world.distanceToPoint(p.lastRightHandPosition) > 0.04, `run ${run} frame ${i}: right hand clipped`);
      assert.ok(world.distanceToPoint(hp) > 0.05, `run ${run} frame ${i}: head inside geometry`);
      assert.ok(hp.x > -20 && hp.x < 20 && hp.z > -26 && hp.z < 14 && hp.y > -1, `run ${run} frame ${i}: escaped ${hp.toArray()}`);
      assert.ok(p.velocity.length() <= 6.5 + 9.81 * 3, 'sane speed');
    }
  }
});

test('map sanity: spawn is clear, goal exists on top of the tower, every box is valid', () => {
  const world = buildWorld(MAP);
  const head = new Vector3(SPAWN.x, SPAWN.y + 1.6, SPAWN.z);
  assert.ok(world.distanceToPoint(head) > 1, 'nothing near the spawn head position');
  assert.ok(world.distanceToPoint(new Vector3(SPAWN.x, 0.5, SPAWN.z)) > 0.4, 'nothing around the spawn body');
  const goals = world.boxes.filter(b => b.data.goal);
  assert.equal(goals.length, 1);
  assert.ok(goals[0].center.y > 6, 'goal is high up');
  for (const b of world.boxes) {
    assert.ok(b.size.x > 0 && b.size.y > 0 && b.size.z > 0);
    assert.ok(Number.isFinite(b.center.x + b.center.y + b.center.z));
  }
});

test('Surface.slipPercentage overrides the slide factor of IterativeCollisionSphereCast', () => {
  // a hand swept diagonally into the floor: slides along it by slip * tangential remainder
  const slide = (data, singleHand) => {
    const w = new World();
    w.add(new Box(new Vector3(0, -0.5, 0), new Vector3(10, 1, 10), new Quaternion(), data));
    const p = new GorillaPlayer(w);
    const r = p.iterativeCollisionSphereCast(new Vector3(0, 0.2, 0), 0.05, new Vector3(0.5, -0.3, 0), 0.995, singleHand);
    assert.ok(r.hit);
    assert.ok(Math.abs(r.endPosition.y - 0.05) < 0.002, 'resting on the surface: ' + r.endPosition.y);
    return r.endPosition.x;
  };
  // the sweep first touches the floor ~half way, at x ~ 0.25; tangential remainder ~ 0.25
  const one = slide({}, true), two = slide({}, false), ice = slide({ slipPercentage: 1 }, true);
  assert.ok(one > 0.25 && one < 0.253, 'single hand: ~0.1 % slide (' + one + ')');
  assert.ok(two > 0.255 && two < 0.262, 'both hands: ~3 % slide (' + two + ')');
  assert.ok(Math.abs(ice - 0.5) < 0.01, 'ice (slip 1): slides all the way to the target x (' + ice + ')');
});
