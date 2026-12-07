// Test map: a walled arena with obstacles that exercise every movement case.
// Each entry: [cx, cy, cz, sx, sy, sz, colour, extra?]  (centre + full size, metres)
// extra: { rotX, rotY, rotZ (degrees), goal, slipPercentage, name }
import { Vector3, Quaternion, Euler } from 'three';
import { Box, World } from './physics.js';

const C = {
  ground: 0x6f9a4a, wall: 0x8a7a66, stone: 0x9aa0a8, wood: 0x9b6b3d, leaf: 0x4f8f3a,
  red: 0xc8553d, blue: 0x3d7cc8, yellow: 0xe0b23a, purple: 0x8e5cc4, ice: 0xbfe6ff, goal: 0xffd23f,
};

export const SPAWN = new Vector3(0, 0, 4);   // floor point where the player starts
export const SPAWN_YAW = 0;                  // looking toward -Z (into the course)
export const KILL_Y = -15;

export const MAP = [
  // ground (top at y = 0) and arena walls (4 m high)
  [0, -0.5, -6, 40, 1, 40, C.ground, { name: 'ground' }],
  [0, 2, -26.25, 40, 4, 0.5, C.wall], [0, 2, 14.25, 40, 4, 0.5, C.wall],
  [-20.25, 2, -6, 0.5, 4, 41, C.wall], [20.25, 2, -6, 0.5, 4, 41, C.wall],

  // 1. staircase of blocks (0.4 / 0.8 / 1.2 / 1.6 m) to the left of spawn
  [-4, 0.2, 2, 1.2, 0.4, 1.2, C.red], [-5.2, 0.4, 2, 1.2, 0.8, 1.2, C.red],
  [-6.4, 0.6, 2, 1.2, 1.2, 1.2, C.red], [-7.6, 0.8, 2, 1.2, 1.6, 1.2, C.red],

  // 2. climbing wall 3 m with a platform behind it
  [0, 1.5, -6, 6, 3, 0.4, C.stone, { name: 'climb wall' }],
  [0, 2.9, -7.4, 6, 0.2, 2.4, C.stone],

  // 3. tower 7 m with alternating ledges, goal pad on top
  [8, 3.5, -12, 1.6, 7, 1.6, C.stone, { name: 'tower' }],
  [8, 1.2, -10.9, 1.6, 0.15, 0.6, C.wood], [9.1, 2.4, -12, 0.6, 0.15, 1.6, C.wood],
  [8, 3.6, -13.1, 1.6, 0.15, 0.6, C.wood], [6.9, 4.8, -12, 0.6, 0.15, 1.6, C.wood],
  [8, 6.0, -10.9, 1.6, 0.15, 0.6, C.wood],
  [8, 7.1, -12, 2.6, 0.2, 2.6, C.goal, { goal: true, name: 'goal' }],

  // 4. ramps: gentle 20° and steep 45°
  [6, 0.9, 0, 2, 0.3, 5, C.blue, { rotX: 20 }],
  [10, 1.4, 0, 2, 0.3, 4, C.blue, { rotX: 45 }],

  // 5. gap jumps: platforms at 1.5 m with growing gaps
  [-6, 0.75, -6, 1.5, 1.5, 1.5, C.yellow], [-6, 0.75, -9, 1.5, 1.5, 1.5, C.yellow],
  [-6, 0.75, -12.5, 1.5, 1.5, 1.5, C.yellow], [-6, 0.75, -16.5, 1.5, 1.5, 1.5, C.yellow],

  // 6. low tunnel (1 m clearance, 6 m long)
  [-13, 0.5, -4, 0.3, 1, 6, C.purple], [-11, 0.5, -4, 0.3, 1, 6, C.purple],
  [-12, 1.1, -4, 2.3, 0.2, 6, C.purple],

  // 7. tree: trunk with branches (thin bars to grab)
  [12, 2.5, -20, 0.6, 5, 0.6, C.wood, { name: 'tree' }],
  [13.2, 2.0, -20, 1.8, 0.15, 0.15, C.wood], [10.8, 3.0, -20, 1.8, 0.15, 0.15, C.wood],
  [12, 4.0, -18.8, 0.15, 0.15, 1.8, C.wood], [12, 5.3, -20, 3, 0.6, 3, C.leaf],

  // 8. thin poles to wall-hop between
  [2, 1.75, -16, 0.2, 3.5, 0.2, C.wood], [3.5, 1.75, -17.5, 0.2, 3.5, 0.2, C.wood],
  [2, 1.75, -19, 0.2, 3.5, 0.2, C.wood], [3.5, 1.75, -20.5, 0.2, 3.5, 0.2, C.wood],

  // 9. overhang: tilted wall leaning toward the player + ledge
  [-14, 2, -16, 4, 4, 0.3, C.stone, { rotX: -15 }],

  // 10. slippery ice slab (custom Surface.slipPercentage, like the Surface component)
  [14, 0.15, 6, 4, 0.3, 4, C.ice, { slipPercentage: 1, name: 'ice' }],

  // instruction sign (solid: board on a post), text is drawn on its front face
  [2.0, 1.1, 2.2, 1.8, 1.1, 0.06, 0x1d2433, { rotY: -28.65, sign: true, name: 'sign' }],
  [2.0, 0.275, 2.2, 0.1, 0.55, 0.06, C.wood, { rotY: -28.65 }],

  // 11. step blocks next to the wall for an easier way up
  [4, 0.5, -5, 1, 1, 1, C.red], [5, 1, -6.2, 1, 2, 1, C.red],
];

export function buildWorld(map = MAP) {
  const world = new World();
  for (const [cx, cy, cz, sx, sy, sz, color, extra = {}] of map) {
    const q = new Quaternion().setFromEuler(new Euler(
      (extra.rotX || 0) * Math.PI / 180, (extra.rotY || 0) * Math.PI / 180, (extra.rotZ || 0) * Math.PI / 180));
    world.add(new Box(new Vector3(cx, cy, cz), new Vector3(sx, sy, sz), q, { color, ...extra }));
  }
  return world;
}
