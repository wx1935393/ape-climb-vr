// Line-by-line port of GorillaLocomotion/Player.cs (MIT, (c) 2021 Another-Axiom,
// https://github.com/Another-Axiom/GorillaLocomotion) with the values of its
// "Gorilla Rig" prefab, plus a small rigidbody simulation that stands in for
// Unity/PhysX (gravity, compound head sphere + body capsule, default friction).
//
// Coordinates: three.js / WebXR (right-handed, -Z forward). Unity is left-handed
// (+Z forward); the only constant that depends on handedness is the body
// capsule offset (0,-0.24,-0.06 in Unity = 6 cm behind the face) -> (0,-0.24,+0.06).
import { Vector3, Quaternion } from 'three';

export const DEFAULTS = Object.freeze({
  // Player component (Gorilla Rig.prefab)
  velocityHistorySize: 8,
  maxArmLength: 1.5,
  unStickDistance: 1,
  velocityLimit: 0.4,
  maxJumpSpeed: 6.5,
  jumpMultiplier: 1.1,
  minimumRaycastDistance: 0.05,
  defaultSlideFactor: 0.03,
  defaultPrecision: 0.995,
  leftHandOffset: [0, 0, 0],
  rightHandOffset: [0, 0, 0],
  // Colliders (prefab): SphereCollider r=0.15 on the camera, CapsuleCollider r=0.15 h=0.5 Y-axis
  headRadius: 0.15,
  bodyRadius: 0.15,
  bodyHeight: 0.5,
  bodyOffset: [0, -0.24, 0.06],
  // Rigidbody: mass 1, drag 0, gravity, rotation frozen. Unity default gravity and
  // default PhysicMaterial (friction 0.6/0.6, bounciness 0, combine average).
  gravity: -9.81,
  friction: 0.6,
  maxDepenetrationVelocity: 10, // PhysX default (m/s)
});

const ZERO = new Vector3();
const UP = new Vector3(0, 1, 0);

export class GorillaPlayer {
  constructor(world, params = {}) {
    this.world = world;
    this.p = { ...DEFAULTS, ...params };
    this.leftHandOffset = new Vector3(...this.p.leftHandOffset);
    this.rightHandOffset = new Vector3(...this.p.rightHandOffset);
    this.bodyOffset = new Vector3(...this.p.bodyOffset);

    // transform of the GorillaPlayer object (rig): position + yaw
    this.position = new Vector3();
    this.rotation = new Quaternion();
    this.velocity = new Vector3(); // playerRigidBody.velocity

    // raw tracking poses in tracking (reference) space
    this.headLocalPos = new Vector3(0, 1.6, 0);
    this.headLocalQuat = new Quaternion();
    this.leftLocalPos = new Vector3(-0.2, 1.0, -0.2);
    this.leftLocalQuat = new Quaternion();
    this.rightLocalPos = new Vector3(0.2, 1.0, -0.2);
    this.rightLocalQuat = new Quaternion();

    this.lastLeftHandPosition = new Vector3();
    this.lastRightHandPosition = new Vector3();
    this.lastHeadPosition = new Vector3();
    this.velocityHistory = [];
    this.velocityIndex = 0;
    this.currentVelocity = new Vector3();
    this.denormalizedVelocityAverage = new Vector3();
    this.lastPosition = new Vector3();
    this.wasLeftHandTouching = false;
    this.wasRightHandTouching = false;
    this.disableMovement = false;
    // events for audio / haptics: called with (isLeft, surfaceHit)
    this.onHandTouch = null;
    this.initializeValues();
  }

  // ---------- Unity transform helpers ----------
  headPosition(out = new Vector3()) {
    return out.copy(this.headLocalPos).applyQuaternion(this.rotation).add(this.position);
  }
  headRotation(out = new Quaternion()) {
    return out.copy(this.rotation).multiply(this.headLocalQuat);
  }
  positionWithOffset(localPos, localQuat, offset, out = new Vector3()) {
    // transform.position + transform.rotation * offset
    const worldQuat = new Quaternion().copy(this.rotation).multiply(localQuat);
    out.copy(localPos).applyQuaternion(this.rotation).add(this.position);
    return out.add(offset.clone().applyQuaternion(worldQuat));
  }
  _currentHand(isLeft) {
    const raw = isLeft
      ? this.positionWithOffset(this.leftLocalPos, this.leftLocalQuat, this.leftHandOffset)
      : this.positionWithOffset(this.rightLocalPos, this.rightLocalQuat, this.rightHandOffset);
    const head = this.headPosition();
    if (raw.clone().sub(head).length() < this.p.maxArmLength) return raw;
    return head.add(raw.sub(head).normalize().multiplyScalar(this.p.maxArmLength));
  }
  currentLeftHandPosition() { return this._currentHand(true); }
  currentRightHandPosition() { return this._currentHand(false); }

  setTracking(headPos, headQuat, leftPos, leftQuat, rightPos, rightQuat) {
    if (headPos) this.headLocalPos.copy(headPos);
    if (headQuat) this.headLocalQuat.copy(headQuat);
    if (leftPos) this.leftLocalPos.copy(leftPos);
    if (leftQuat) this.leftLocalQuat.copy(leftQuat);
    if (rightPos) this.rightLocalPos.copy(rightPos);
    if (rightQuat) this.rightLocalQuat.copy(rightQuat);
  }

  initializeValues() {
    this.velocityHistory = Array.from({ length: this.p.velocityHistorySize }, () => new Vector3());
    this.denormalizedVelocityAverage.set(0, 0, 0);
    this.lastLeftHandPosition.copy(this.currentLeftHandPosition());
    this.lastRightHandPosition.copy(this.currentRightHandPosition());
    this.lastHeadPosition.copy(this.headPosition());
    this.velocityIndex = 0;
    this.lastPosition.copy(this.position);
  }

  /** Places the rig so that the head ends up at worldHead, facing yaw (radians). */
  teleport(worldHead, yaw = 0) {
    this.rotation.setFromAxisAngle(UP, yaw);
    this.position.copy(worldHead).sub(this.headLocalPos.clone().applyQuaternion(this.rotation));
    this.velocity.set(0, 0, 0);
    this.wasLeftHandTouching = this.wasRightHandTouching = false;
    this.initializeValues();
  }

  // ---------- Player.Update() ----------
  update(deltaTime) {
    const p = this.p;
    let leftHandColliding = false;
    let rightHandColliding = false;
    let rigidBodyMovement = new Vector3();
    let firstIterationLeftHand = new Vector3();
    let firstIterationRightHand = new Vector3();
    let r;
    const gravityFudge = new Vector3(0, -1, 0).multiplyScalar(2 * 9.8 * deltaTime * deltaTime);

    // left hand
    let distanceTraveled = this.currentLeftHandPosition().sub(this.lastLeftHandPosition).add(gravityFudge);
    r = this.iterativeCollisionSphereCast(this.lastLeftHandPosition, p.minimumRaycastDistance, distanceTraveled, p.defaultPrecision, true);
    if (r.hit) {
      if (this.wasLeftHandTouching) firstIterationLeftHand = this.lastLeftHandPosition.clone().sub(this.currentLeftHandPosition());
      else firstIterationLeftHand = r.endPosition.clone().sub(this.currentLeftHandPosition());
      this.velocity.set(0, 0, 0);
      leftHandColliding = true;
    }

    // right hand
    distanceTraveled = this.currentRightHandPosition().sub(this.lastRightHandPosition).add(gravityFudge);
    r = this.iterativeCollisionSphereCast(this.lastRightHandPosition, p.minimumRaycastDistance, distanceTraveled, p.defaultPrecision, true);
    if (r.hit) {
      if (this.wasRightHandTouching) firstIterationRightHand = this.lastRightHandPosition.clone().sub(this.currentRightHandPosition());
      else firstIterationRightHand = r.endPosition.clone().sub(this.currentRightHandPosition());
      this.velocity.set(0, 0, 0);
      rightHandColliding = true;
    }

    // average or add
    if ((leftHandColliding || this.wasLeftHandTouching) && (rightHandColliding || this.wasRightHandTouching)) {
      rigidBodyMovement = firstIterationLeftHand.clone().add(firstIterationRightHand).divideScalar(2);
    } else {
      rigidBodyMovement = firstIterationLeftHand.clone().add(firstIterationRightHand);
    }

    // check valid head movement
    const headPos = this.headPosition();
    r = this.iterativeCollisionSphereCast(this.lastHeadPosition, p.headRadius,
      headPos.clone().add(rigidBodyMovement).sub(this.lastHeadPosition), p.defaultPrecision, false);
    if (r.hit) {
      rigidBodyMovement = r.endPosition.clone().sub(this.lastHeadPosition);
      const dir = headPos.clone().sub(this.lastHeadPosition).add(rigidBodyMovement);
      if (this.world.raycast(this.lastHeadPosition, dir, dir.length() + p.headRadius * p.defaultPrecision * 0.999)) {
        rigidBodyMovement = this.lastHeadPosition.clone().sub(headPos);
      }
    }

    if (!rigidBodyMovement.equals(ZERO)) this.position.add(rigidBodyMovement);

    this.lastHeadPosition.copy(this.headPosition());

    const bothTouching = (leftHandColliding || this.wasLeftHandTouching) && (rightHandColliding || this.wasRightHandTouching);

    // final left hand position
    distanceTraveled = this.currentLeftHandPosition().sub(this.lastLeftHandPosition);
    r = this.iterativeCollisionSphereCast(this.lastLeftHandPosition, p.minimumRaycastDistance, distanceTraveled, p.defaultPrecision, !bothTouching);
    if (r.hit) { this.lastLeftHandPosition.copy(r.endPosition); leftHandColliding = true; }
    else this.lastLeftHandPosition.copy(this.currentLeftHandPosition());

    // final right hand position
    distanceTraveled = this.currentRightHandPosition().sub(this.lastRightHandPosition);
    r = this.iterativeCollisionSphereCast(this.lastRightHandPosition, p.minimumRaycastDistance, distanceTraveled, p.defaultPrecision, !bothTouching);
    if (r.hit) { this.lastRightHandPosition.copy(r.endPosition); rightHandColliding = true; }
    else this.lastRightHandPosition.copy(this.currentRightHandPosition());

    // Safety net (not in the original): in acute creases the casts above, which
    // ignore colliders they already overlap, can let a hand sphere creep into a
    // surface a little more every frame. Push it back out. The threshold is the
    // radius the casts themselves use, so it never fires during normal contact.
    this._pushHandOut(this.lastLeftHandPosition);
    this._pushHandOut(this.lastRightHandPosition);

    this.storeVelocities(deltaTime);

    if ((rightHandColliding || leftHandColliding) && !this.disableMovement) {
      const mag = this.denormalizedVelocityAverage.length();
      if (mag > p.velocityLimit) {
        if (mag * p.jumpMultiplier > p.maxJumpSpeed) {
          this.velocity.copy(this.denormalizedVelocityAverage).normalize().multiplyScalar(p.maxJumpSpeed);
        } else {
          this.velocity.copy(this.denormalizedVelocityAverage).multiplyScalar(p.jumpMultiplier);
        }
      }
    }

    // unstick left hand
    if (leftHandColliding && this.currentLeftHandPosition().sub(this.lastLeftHandPosition).length() > p.unStickDistance) {
      const head = this.headPosition();
      const toHand = this.currentLeftHandPosition().sub(head);
      if (!this.world.sphereCast(head, p.minimumRaycastDistance * p.defaultPrecision, toHand, toHand.length() - p.minimumRaycastDistance)) {
        this.lastLeftHandPosition.copy(this.currentLeftHandPosition());
        leftHandColliding = false;
      }
    }
    // unstick right hand
    if (rightHandColliding && this.currentRightHandPosition().sub(this.lastRightHandPosition).length() > p.unStickDistance) {
      const head = this.headPosition();
      const toHand = this.currentRightHandPosition().sub(head);
      if (!this.world.sphereCast(head, p.minimumRaycastDistance * p.defaultPrecision, toHand, toHand.length() - p.minimumRaycastDistance)) {
        this.lastRightHandPosition.copy(this.currentRightHandPosition());
        rightHandColliding = false;
      }
    }

    if (this.onHandTouch) {
      if (leftHandColliding && !this.wasLeftHandTouching) this.onHandTouch(true, this.lastLeftHandPosition);
      if (rightHandColliding && !this.wasRightHandTouching) this.onHandTouch(false, this.lastRightHandPosition);
    }

    this.wasLeftHandTouching = leftHandColliding;
    this.wasRightHandTouching = rightHandColliding;
  }

  // ---------- IterativeCollisionSphereCast ----------
  iterativeCollisionSphereCast(startPosition, sphereRadius, movementVector, precision, singleHand) {
    let c = this.collisionsSphereCast(startPosition, sphereRadius * precision, movementVector, precision);
    if (c.hit) {
      const firstPosition = c.finalPosition.clone();
      const surfaceSlip = c.hitInfo.collider && c.hitInfo.collider.data && c.hitInfo.collider.data.slipPercentage;
      const slipPercentage = surfaceSlip != null ? surfaceSlip : (!singleHand ? this.p.defaultSlideFactor : 0.001);
      const target = startPosition.clone().add(movementVector);
      const movementToProjectedAboveCollisionPlane =
        projectOnPlane(target.clone().sub(firstPosition), c.hitInfo.normal).multiplyScalar(slipPercentage);
      c = this.collisionsSphereCast(firstPosition, sphereRadius, movementToProjectedAboveCollisionPlane, precision * precision);
      if (c.hit) return { hit: true, endPosition: c.finalPosition };
      const slidPos = movementToProjectedAboveCollisionPlane.clone().add(firstPosition);
      c = this.collisionsSphereCast(slidPos, sphereRadius, target.clone().sub(slidPos), precision * precision * precision);
      if (c.hit) return { hit: true, endPosition: c.finalPosition };
      return { hit: true, endPosition: firstPosition };
    }
    const len = movementVector.length();
    const dir = len > 1e-5 ? movementVector.clone().divideScalar(len) : new Vector3(); // Vector3.normalized
    c = this.collisionsSphereCast(startPosition, sphereRadius * precision * 0.66,
      dir.multiplyScalar(len + sphereRadius * precision * 0.34), precision * 0.66);
    if (c.hit) return { hit: true, endPosition: startPosition.clone() };
    return { hit: false, endPosition: new Vector3() };
  }

  // ---------- CollisionsSphereCast ----------
  collisionsSphereCast(startPosition, sphereRadius, movementVector, precision) {
    const w = this.world;
    let hitInfo = w.sphereCast(startPosition, sphereRadius * precision, movementVector,
      movementVector.length() + sphereRadius * (1 - precision));
    if (hitInfo) {
      let finalPosition = hitInfo.point.clone().addScaledVector(hitInfo.normal, sphereRadius);
      const toFinal = finalPosition.clone().sub(startPosition);
      const innerHit = w.sphereCast(startPosition, sphereRadius * precision * precision, toFinal,
        toFinal.length() + sphereRadius * (1 - precision * precision));
      if (innerHit) {
        const n = toFinal.length() > 1e-5 ? toFinal.clone().divideScalar(toFinal.length()) : new Vector3();
        finalPosition = startPosition.clone().add(n.multiplyScalar(Math.max(0, hitInfo.distance - sphereRadius * (1 - precision * precision))));
        hitInfo = innerHit;
      } else {
        const rayHit = w.raycast(startPosition, toFinal, toFinal.length() + sphereRadius * precision * precision * 0.999);
        if (rayHit) return { hit: true, finalPosition: startPosition.clone(), hitInfo: rayHit };
      }
      return { hit: true, finalPosition, hitInfo };
    }
    const rayHit = w.raycast(startPosition, movementVector, movementVector.length() + sphereRadius * precision * 0.999);
    if (rayHit) return { hit: true, finalPosition: startPosition.clone(), hitInfo: rayHit };
    return { hit: false, finalPosition: new Vector3(), hitInfo: null };
  }

  _pushHandOut(pos) {
    const r = this.p.minimumRaycastDistance * this.p.defaultPrecision * this.p.defaultPrecision;
    for (let i = 0; i < 6; i++) {
      const contacts = this.world.sphereContacts(pos, r, []);
      if (!contacts.length) return;
      let deepest = contacts[0];
      for (const c of contacts) if (c.depth > deepest.depth) deepest = c;
      pos.addScaledVector(deepest.normal, deepest.depth + 1e-6);
    }
  }

  storeVelocities(deltaTime) {
    const n = this.p.velocityHistorySize;
    this.velocityIndex = (this.velocityIndex + 1) % n;
    const oldestVelocity = this.velocityHistory[this.velocityIndex];
    this.currentVelocity.copy(this.position).sub(this.lastPosition).divideScalar(deltaTime);
    this.denormalizedVelocityAverage.add(this.currentVelocity.clone().sub(oldestVelocity).divideScalar(n));
    this.velocityHistory[this.velocityIndex] = this.currentVelocity.clone();
    this.lastPosition.copy(this.position);
  }

  isHandTouching(forLeftHand) { return forLeftHand ? this.wasLeftHandTouching : this.wasRightHandTouching; }

  /** Player.Turn(degrees): rotate around the head (Unity degrees are clockwise from above). */
  turn(degrees) {
    const head = this.headPosition();
    const q = new Quaternion().setFromAxisAngle(UP, -degrees * Math.PI / 180);
    const before = this.position.clone();
    this.position.sub(head).applyQuaternion(q).add(head);
    this.rotation.premultiply(q);
    this.denormalizedVelocityAverage.applyQuaternion(q);
    for (const v of this.velocityHistory) v.applyQuaternion(q);
    // The original leaves lastPosition untouched, so the pivot shift would be read
    // as a one-frame velocity spike by StoreVelocities (and could launch the player
    // while a hand touches). Shift it by the same amount to keep the turn neutral.
    this.lastPosition.add(this.position.clone().sub(before));
    // Stuck hands would otherwise yank the body back toward their old spot on the
    // next Update. Carry them around the head with the turn, swept from the head so
    // they can never end up inside geometry.
    for (const last of [this.lastLeftHandPosition, this.lastRightHandPosition]) {
      const target = last.clone().sub(head).applyQuaternion(q).add(head);
      const r = this.collisionsSphereCast(head, this.p.minimumRaycastDistance, target.clone().sub(head), this.p.defaultPrecision);
      last.copy(r.hit ? r.finalPosition : target);
    }
  }

  // ---------- Rigidbody (FixedUpdate / PhysX stand-in) ----------
  bodySegment(outA = new Vector3(), outB = new Vector3()) {
    // capsule is a child of the camera (position follows the full head pose),
    // its rotation is forced upright (only yaw) -> axis is world up
    const c = this.headPosition().add(this.bodyOffset.clone().applyQuaternion(this.headRotation()));
    const half = Math.max(0, this.p.bodyHeight / 2 - this.p.bodyRadius);
    outA.copy(c).y -= half;
    outB.copy(c).y += half;
    return [outA, outB];
  }

  collectContacts() {
    const contacts = [];
    this.world.sphereContacts(this.headPosition(), this.p.headRadius, contacts);
    const [a, b] = this.bodySegment();
    this.world.capsuleContacts(a, b, this.p.bodyRadius, contacts);
    return contacts;
  }

  physicsStep(dt) {
    const steps = Math.max(1, Math.ceil(dt / 0.004));
    const h = dt / steps;
    for (let s = 0; s < steps; s++) {
      this.velocity.y += this.p.gravity * h;
      this.position.addScaledVector(this.velocity, h);
      this.resolveContacts(h);
    }
  }

  resolveContacts(h) {
    const maxPush = this.p.maxDepenetrationVelocity * h;
    for (let iter = 0; iter < 4; iter++) {
      const contacts = this.collectContacts();
      if (!contacts.length) return;
      // deepest first
      contacts.sort((x, y) => y.depth - x.depth);
      const c = contacts[0];
      const n = c.normal;
      const vn = this.velocity.dot(n);
      // positional correction: anything penetrating because we moved is removed at once,
      // deeper penetration (tracking pushed the head into a wall) at the PhysX depenetration speed
      const push = Math.min(c.depth, Math.max(maxPush, vn < 0 ? -vn * h + 1e-4 : 0));
      this.position.addScaledVector(n, push);
      if (vn < 0) {
        // inelastic normal impulse + Coulomb friction
        this.velocity.addScaledVector(n, -vn);
        const vt = this.velocity.clone().addScaledVector(n, -this.velocity.dot(n));
        const vtLen = vt.length();
        if (vtLen > 1e-9) {
          const dec = Math.min(vtLen, this.p.friction * -vn);
          this.velocity.addScaledVector(vt, -dec / vtLen);
        }
      }
      if (push < c.depth - 1e-6) return; // limited depenetration this step
    }
  }

  /** One frame: physics (FixedUpdate) then locomotion (Update), like Unity's loop. */
  frame(dt) {
    this.physicsStep(dt);
    this.update(dt);
  }
}

function projectOnPlane(v, n) {
  const sq = n.lengthSq();
  if (sq < 1e-12) return v.clone();
  return v.clone().addScaledVector(n, -v.dot(n) / sq);
}
