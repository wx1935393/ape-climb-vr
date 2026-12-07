// Minimal collision world made of oriented boxes, with Unity-compatible
// Raycast / SphereCast semantics (the locomotion code relies on them):
//  - a cast ignores colliders that the ray origin / sphere already overlaps
//  - a zero-length direction or a negative max distance never hits
//  - hit.distance is how far the origin (sphere centre) travelled
//  - hit.point is the contact point on the surface, hit.normal its normal
import { Vector3, Quaternion } from 'three';

const EPS = 1e-9;

export class Box {
  /**
   * @param {Vector3} center world centre
   * @param {Vector3} size full extents (width, height, depth)
   * @param {Quaternion} [quat] world rotation
   * @param {object} [data] free user data (colour, goal flag, slipPercentage...)
   */
  constructor(center, size, quat = new Quaternion(), data = {}) {
    this.center = center.clone();
    this.size = size.clone();
    this.half = size.clone().multiplyScalar(0.5);
    this.quat = quat.clone().normalize();
    this.inv = this.quat.clone().invert();
    this.data = data;
    // world AABB for quick rejection
    const corner = new Vector3();
    this.aabbMin = new Vector3(Infinity, Infinity, Infinity);
    this.aabbMax = new Vector3(-Infinity, -Infinity, -Infinity);
    for (let i = 0; i < 8; i++) {
      corner.set(i & 1 ? this.half.x : -this.half.x, i & 2 ? this.half.y : -this.half.y, i & 4 ? this.half.z : -this.half.z)
        .applyQuaternion(this.quat).add(this.center);
      this.aabbMin.min(corner);
      this.aabbMax.max(corner);
    }
  }
  toLocalPoint(p, out) { return out.copy(p).sub(this.center).applyQuaternion(this.inv); }
  toLocalDir(d, out) { return out.copy(d).applyQuaternion(this.inv); }
  toWorldPoint(p, out) { return out.copy(p).applyQuaternion(this.quat).add(this.center); }
  toWorldDir(d, out) { return out.copy(d).applyQuaternion(this.quat); }
}

// --- local-space helpers (box centred at origin, half extents h) ---
function clampLocal(p, h, out) {
  return out.set(
    Math.min(Math.max(p.x, -h.x), h.x),
    Math.min(Math.max(p.y, -h.y), h.y),
    Math.min(Math.max(p.z, -h.z), h.z));
}
function distLocal(px, py, pz, h) {
  const dx = px < -h.x ? -h.x - px : px > h.x ? px - h.x : 0;
  const dy = py < -h.y ? -h.y - py : py > h.y ? py - h.y : 0;
  const dz = pz < -h.z ? -h.z - pz : pz > h.z ? pz - h.z : 0;
  return Math.sqrt(dx * dx + dy * dy + dz * dz);
}
// slab test of ray o + d t against box with half extents e. returns [tmin, tmax, axisOfTmin, signOfNormal] or null
function slab(o, d, e) {
  let tmin = -Infinity, tmax = Infinity, axis = -1, sign = 0;
  const os = [o.x, o.y, o.z], ds = [d.x, d.y, d.z], es = [e.x, e.y, e.z];
  for (let i = 0; i < 3; i++) {
    if (Math.abs(ds[i]) < 1e-15) {
      if (os[i] < -es[i] || os[i] > es[i]) return null;
    } else {
      const inv = 1 / ds[i];
      let t1 = (-es[i] - os[i]) * inv, t2 = (es[i] - os[i]) * inv;
      let s = -1; // entering through the -face
      if (t1 > t2) { const tmp = t1; t1 = t2; t2 = tmp; s = 1; }
      if (t1 > tmin) { tmin = t1; axis = i; sign = s; }
      if (t2 < tmax) tmax = t2;
      if (tmin > tmax) return null;
    }
  }
  return [tmin, tmax, axis, sign];
}

const _o = new Vector3(), _d = new Vector3(), _c = new Vector3(), _p = new Vector3(), _n = new Vector3();

export class World {
  constructor() { this.boxes = []; }
  add(box) { this.boxes.push(box); return box; }

  _rayMayHit(box, o, d, len, pad) {
    // world AABB (padded) vs segment, cheap reject
    const minx = Math.min(o.x, o.x + d.x * len) - pad, maxx = Math.max(o.x, o.x + d.x * len) + pad;
    if (maxx < box.aabbMin.x || minx > box.aabbMax.x) return false;
    const miny = Math.min(o.y, o.y + d.y * len) - pad, maxy = Math.max(o.y, o.y + d.y * len) + pad;
    if (maxy < box.aabbMin.y || miny > box.aabbMax.y) return false;
    const minz = Math.min(o.z, o.z + d.z * len) - pad, maxz = Math.max(o.z, o.z + d.z * len) + pad;
    if (maxz < box.aabbMin.z || minz > box.aabbMax.z) return false;
    return true;
  }

  /** Unity Physics.Raycast. direction need not be normalised. */
  raycast(origin, direction, maxDistance) {
    const len = direction.length();
    if (!(len > EPS) || !(maxDistance >= 0)) return null;
    const dir = direction.clone().divideScalar(len);
    let best = null;
    for (const box of this.boxes) {
      if (!this._rayMayHit(box, origin, dir, maxDistance, 0)) continue;
      box.toLocalPoint(origin, _o);
      const h = box.half;
      if (Math.abs(_o.x) <= h.x && Math.abs(_o.y) <= h.y && Math.abs(_o.z) <= h.z) continue; // starts inside
      box.toLocalDir(dir, _d);
      const s = slab(_o, _d, h);
      if (!s) continue;
      const t = s[0];
      if (t < 0 || t > maxDistance) continue;
      if (best && t >= best.distance) continue;
      _n.set(0, 0, 0).setComponent(s[2], s[3]);
      best = {
        distance: t,
        point: origin.clone().addScaledVector(dir, t),
        normal: box.toWorldDir(_n, new Vector3()),
        collider: box,
      };
    }
    return best;
  }

  /** Unity Physics.SphereCast(origin, radius, direction, out hit, maxDistance). */
  sphereCast(origin, radius, direction, maxDistance) {
    const len = direction.length();
    if (!(len > EPS) || !(maxDistance >= 0)) return null;
    const dir = direction.clone().divideScalar(len);
    let best = null;
    for (const box of this.boxes) {
      if (!this._rayMayHit(box, origin, dir, maxDistance, radius)) continue;
      const h = box.half;
      box.toLocalPoint(origin, _o);
      const d0 = distLocal(_o.x, _o.y, _o.z, h);
      if (d0 < radius - 1e-7) continue; // initial overlap: ignored, like PhysX
      box.toLocalDir(dir, _d);
      const e = _c.set(h.x + radius, h.y + radius, h.z + radius);
      const s = slab(_o, _d, e);
      if (!s) continue;
      let a = Math.max(0, s[0]);
      const b = Math.min(maxDistance, s[1]);
      if (a > b) continue;
      if (best && a >= best.distance) continue;
      const f = (t) => distLocal(_o.x + _d.x * t, _o.y + _d.y * t, _o.z + _d.z * t, h);
      let t;
      if (f(a) <= radius + 1e-9) {
        t = a;
      } else {
        // f is convex along the ray: golden-section search for its minimum on [a, b]
        let lo = a, hi = b;
        const g = 0.6180339887498949;
        let x1 = hi - g * (hi - lo), x2 = lo + g * (hi - lo);
        let f1 = f(x1), f2 = f(x2);
        for (let i = 0; i < 80 && hi - lo > 1e-12; i++) {
          if (f1 < f2) { hi = x2; x2 = x1; f2 = f1; x1 = hi - g * (hi - lo); f1 = f(x1); }
          else { lo = x1; x1 = x2; f1 = f2; x2 = lo + g * (hi - lo); f2 = f(x2); }
        }
        const tm = (lo + hi) / 2;
        if (f(tm) > radius) continue; // passes by
        // bisection for first contact on [a, tm]: f(a) > r, f(tm) <= r
        lo = a; hi = tm;
        for (let i = 0; i < 64 && hi - lo > 1e-13; i++) {
          const m = (lo + hi) / 2;
          if (f(m) > radius) lo = m; else hi = m;
        }
        t = hi;
      }
      if (best && t >= best.distance) continue;
      _c.copy(_o).addScaledVector(_d, t);       // local sphere centre at contact
      clampLocal(_c, h, _p);                    // local contact point
      _n.copy(_c).sub(_p);
      if (_n.lengthSq() < 1e-20) _n.set(0, 0, 0).setComponent(s[2], s[3]);
      _n.normalize();
      best = {
        distance: t,
        point: box.toWorldPoint(_p, new Vector3()),
        normal: box.toWorldDir(_n, new Vector3()),
        collider: box,
      };
    }
    return best;
  }

  /** Distance from a world point to the closest box surface (0 if inside). */
  distanceToPoint(p) {
    let best = Infinity;
    for (const box of this.boxes) {
      box.toLocalPoint(p, _o);
      best = Math.min(best, distLocal(_o.x, _o.y, _o.z, box.half));
    }
    return best;
  }

  /**
   * Penetration contacts for a sphere at c with radius r.
   * Pushes {normal, depth, collider} for each overlapping box into out.
   */
  sphereContacts(c, r, out) {
    for (const box of this.boxes) {
      if (c.x + r < box.aabbMin.x || c.x - r > box.aabbMax.x ||
          c.y + r < box.aabbMin.y || c.y - r > box.aabbMax.y ||
          c.z + r < box.aabbMin.z || c.z - r > box.aabbMax.z) continue;
      out.push(...this._sphereBox(box, c, r));
    }
    return out;
  }

  _sphereBox(box, c, r) {
    const h = box.half;
    box.toLocalPoint(c, _o);
    const d = distLocal(_o.x, _o.y, _o.z, h);
    if (d >= r) return [];
    let depth;
    if (d > 1e-9) {
      clampLocal(_o, h, _p);
      _n.copy(_o).sub(_p).divideScalar(d);
      depth = r - d;
    } else {
      // centre inside: leave along the axis of least penetration
      const px = h.x - Math.abs(_o.x), py = h.y - Math.abs(_o.y), pz = h.z - Math.abs(_o.z);
      if (px <= py && px <= pz) { _n.set(Math.sign(_o.x) || 1, 0, 0); depth = px + r; }
      else if (py <= pz) { _n.set(0, Math.sign(_o.y) || 1, 0); depth = py + r; }
      else { _n.set(0, 0, Math.sign(_o.z) || 1); depth = pz + r; }
    }
    return [{ normal: box.toWorldDir(_n, new Vector3()), depth, collider: box }];
  }

  /** Penetration contacts for a capsule (segment a-b, radius r). */
  capsuleContacts(a, b, r, out) {
    const p = new Vector3();
    for (const box of this.boxes) {
      const pad = r;
      if (Math.max(a.x, b.x) + pad < box.aabbMin.x || Math.min(a.x, b.x) - pad > box.aabbMax.x ||
          Math.max(a.y, b.y) + pad < box.aabbMin.y || Math.min(a.y, b.y) - pad > box.aabbMax.y ||
          Math.max(a.z, b.z) + pad < box.aabbMin.z || Math.min(a.z, b.z) - pad > box.aabbMax.z) continue;
      // distance from segment point to a convex set is convex in s: golden search
      const f = (s) => { p.lerpVectors(a, b, s); box.toLocalPoint(p, _o); return distLocal(_o.x, _o.y, _o.z, box.half); };
      let lo = 0, hi = 1;
      const g = 0.6180339887498949;
      let x1 = hi - g, x2 = g, f1 = f(x1), f2 = f(x2);
      for (let i = 0; i < 50; i++) {
        if (f1 < f2) { hi = x2; x2 = x1; f2 = f1; x1 = hi - g * (hi - lo); f1 = f(x1); }
        else { lo = x1; x1 = x2; f1 = f2; x2 = lo + g * (hi - lo); f2 = f(x2); }
      }
      let s = (lo + hi) / 2;
      // endpoints can be the minimum too
      const fs = f(s), f0 = f(0), fe = f(1);
      if (f0 < fs && f0 <= fe) s = 0; else if (fe < fs) s = 1;
      // when the segment is inside, prefer the point that is deepest inside on the least-penetration axis
      p.lerpVectors(a, b, s);
      out.push(...this._sphereBox(box, p.clone(), r));
    }
    return out;
  }
}
