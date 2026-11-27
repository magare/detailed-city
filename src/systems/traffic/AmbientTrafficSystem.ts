import * as THREE from 'three';
import { mergeGeometries } from 'three/examples/jsm/utils/BufferGeometryUtils.js';
import type { MaterialLibrary } from '../../rendering/materials/MaterialLibrary';
import type { GeneratedCity, Updatable } from '../../types/city';

/**
 * Background traffic that fills the street grid with life. These cars are
 * purely visual (no picking metadata, not part of the validated TrafficPlan):
 * each general-purpose lane gets a platoon of cars driven by an Intelligent
 * Driver Model, and signalised intersections run a two-phase cycle so queues
 * form and release. The two central avenues continue out of town along the
 * regional highways, so cars visibly arrive from and leave for the horizon.
 */
const CAR_SPACING_METERS = 52;
const HIGHWAY_EXTENT_METERS = 2500;
const EDGE_FADE_METERS = 7;
const SIGNAL_CYCLE_SECONDS = 26;
const SIGNAL_GREEN_SECONDS = 10.5;
const SIGNAL_AMBER_SECONDS = 2.5;
const STOP_LINE_MARGIN_METERS = 1.5;
const MIN_GAP_METERS = 2.2;
const TIME_HEADWAY_SECONDS = 1.3;
const MAX_ACCELERATION = 1.6;
const COMFORT_BRAKING = 2.4;

const PAINT_COLORS = [
  0xe9ebee, 0xd5d8dc, 0x1d2024, 0x2b2e33, 0x6b7078, 0x8f949b, 0x9b1f1d, 0x1f3d6b, 0x2d5d8c, 0x3b4a3a, 0xc9b48a,
  0x5a1f2a, 0xf2f2ee, 0x111315, 0x7a8590
];

interface StopLine {
  /** Position along the lane (in travel-direction coordinates). */
  readonly s: number;
  readonly intersectionIndex: number;
  /** 0 = this lane's road runs north/south, 1 = east/west. */
  readonly phase: 0 | 1;
}

interface AmbientLane {
  readonly axis: 'x' | 'z';
  readonly direction: 1 | -1;
  readonly lateral: number;
  readonly start: number;
  readonly end: number;
  readonly speedLimit: number;
  readonly stopLines: readonly StopLine[];
  readonly cars: AmbientCar[];
}

interface AmbientCar {
  s: number;
  speed: number;
  readonly desiredSpeed: number;
  readonly length: number;
  readonly scale: THREE.Vector3;
  readonly instance: number;
}

export class AmbientTrafficSystem implements Updatable {
  readonly group = new THREE.Group();
  private readonly lanes: AmbientLane[] = [];
  private readonly parts: THREE.InstancedMesh[] = [];
  private readonly signalOffsets: number[] = [];
  private readonly matrix = new THREE.Matrix4();
  private readonly position = new THREE.Vector3();
  private readonly quaternion = new THREE.Quaternion();
  private readonly scale = new THREE.Vector3();
  private elapsed = 0;
  private carCount = 0;

  constructor(
    generated: Pick<GeneratedCity, 'roads' | 'intersections' | 'bounds'>,
    private readonly materials: MaterialLibrary
  ) {
    this.group.name = 'AmbientTraffic';
    this.buildLanes(generated);
    this.populate();
    this.buildMeshes();
    this.writeMatrices();
  }

  get vehicleCount(): number {
    return this.carCount;
  }

  update(deltaSeconds: number): void {
    const dt = Math.min(deltaSeconds, 0.05);
    if (dt <= 0) {
      return;
    }

    this.elapsed += dt;
    for (const lane of this.lanes) {
      this.stepLane(lane, dt);
    }
    this.writeMatrices();
  }

  dispose(): void {
    for (const part of this.parts) {
      part.geometry.dispose();
    }
  }

  private buildLanes(generated: Pick<GeneratedCity, 'roads' | 'intersections' | 'bounds'>): void {
    const halfSpan = generated.bounds.halfSpan;
    const centralVertical = closestToCenter(generated.roads.filter((road) => road.orientation === 'vertical'), 'x');
    const centralHorizontal = closestToCenter(generated.roads.filter((road) => road.orientation === 'horizontal'), 'z');
    const intersectionCenters = generated.intersections.map((intersection) => intersection.center);
    const signalised = generated.intersections.map(
      (intersection) => intersection.controlType === 'traffic-signal'
    );

    generated.intersections.forEach((intersection, index) => {
      // Offsets produce loose green waves along the avenues.
      this.signalOffsets[index] = ((intersection.center.x + intersection.center.z) * 0.035 + 1000 * SIGNAL_CYCLE_SECONDS) % SIGNAL_CYCLE_SECONDS;
    });

    for (const road of generated.roads) {
      const axis: 'x' | 'z' = road.orientation === 'vertical' ? 'z' : 'x';
      const roadCenterLateral = axis === 'z' ? road.center.x : road.center.z;
      const extendsToHighway = road.id === centralVertical?.id || road.id === centralHorizontal?.id;
      const start = extendsToHighway ? -HIGHWAY_EXTENT_METERS : -halfSpan;
      const end = extendsToHighway ? HIGHWAY_EXTENT_METERS : halfSpan;
      const lanes = [...road.lanes].sort((left, right) => left.laneIndex - right.laneIndex);
      const totalWidth = lanes.reduce((sum, lane) => sum + lane.widthMeters, 0);
      let cursor = -totalWidth / 2;

      for (const lane of lanes) {
        const offset = cursor + lane.widthMeters / 2;
        cursor += lane.widthMeters;

        if (lane.laneRole !== 'general' || lane.reversible) {
          continue;
        }

        const direction: 1 | -1 = lane.direction === 'backward' ? -1 : 1;
        // Vertical roads place forward lanes on -x, horizontal roads on +z
        // (right-hand traffic in both cases).
        const lateral = roadCenterLateral + (axis === 'z' ? offset : -offset);
        const stopLines: StopLine[] = [];

        intersectionCenters.forEach((center, intersectionIndex) => {
          if (!signalised[intersectionIndex]) {
            return;
          }
          const across = axis === 'z' ? center.x : center.z;
          if (Math.abs(across - roadCenterLateral) > 1) {
            return;
          }
          const along = axis === 'z' ? center.z : center.x;
          const crossingHalfWidth = 9 + STOP_LINE_MARGIN_METERS;
          stopLines.push({
            s: along * direction - crossingHalfWidth,
            intersectionIndex,
            phase: axis === 'z' ? 0 : 1
          });
        });
        stopLines.sort((left, right) => left.s - right.s);

        this.lanes.push({
          axis,
          direction,
          lateral,
          start,
          end,
          speedLimit: Math.max(8, (road.designSpeedKph ?? 40) / 3.6) * (extendsToHighway ? 1.1 : 1),
          stopLines,
          cars: []
        });
      }
    }
  }

  private populate(): void {
    let seed = 20240611;
    const random = () => {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      return seed / 4294967296;
    };

    for (const lane of this.lanes) {
      const length = lane.end - lane.start;
      const outside = (lane.end - lane.start) > 1000;
      const spacing = outside ? CAR_SPACING_METERS * 1.4 : CAR_SPACING_METERS;
      const count = Math.max(1, Math.floor(length / spacing));

      for (let index = 0; index < count; index += 1) {
        const kind = random();
        // Mostly sedans/hatchbacks, some SUVs and a few vans.
        const scale =
          kind < 0.62
            ? new THREE.Vector3(0.95 + random() * 0.08, 0.95 + random() * 0.08, 0.92 + random() * 0.12)
            : kind < 0.9
              ? new THREE.Vector3(1.04 + random() * 0.06, 1.18 + random() * 0.1, 1.02 + random() * 0.08)
              : new THREE.Vector3(1.08, 1.42, 1.18);
        lane.cars.push({
          s: -lane.end + (index + random() * 0.6) * (length / count),
          speed: lane.speedLimit * 0.6,
          desiredSpeed: lane.speedLimit * (0.82 + random() * 0.3),
          length: 4.6 * scale.z,
          scale,
          instance: this.carCount
        });
        this.carCount += 1;
      }

      lane.cars.sort((left, right) => left.s - right.s);
    }
  }

  private buildMeshes(): void {
    const geometries = createCarGeometries();
    const count = this.carCount;
    const body = new THREE.InstancedMesh(geometries.body, this.materials.ambientVehiclePaint, count);
    const glass = new THREE.InstancedMesh(geometries.glass, this.materials.vehicleGlass, count);
    const wheels = new THREE.InstancedMesh(geometries.wheels, this.materials.vehicleTire, count);
    const headlights = new THREE.InstancedMesh(geometries.headlights, this.materials.vehicleHeadlight, count);
    const taillights = new THREE.InstancedMesh(geometries.taillights, this.materials.vehicleTaillight, count);
    const beams = new THREE.InstancedMesh(geometries.beams, this.materials.headlightBeam, count);
    const tailGlows = new THREE.InstancedMesh(geometries.tailGlows, this.materials.taillightGlow, count);
    const color = new THREE.Color();
    let seed = 99;

    for (let index = 0; index < count; index += 1) {
      seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
      color.setHex(PAINT_COLORS[seed % PAINT_COLORS.length]);
      body.setColorAt(index, color);
    }

    body.name = 'AmbientVehicleBodyInstances';
    glass.name = 'AmbientVehicleGlassInstances';
    wheels.name = 'AmbientVehicleWheelInstances';
    headlights.name = 'AmbientVehicleHeadlightInstances';
    taillights.name = 'AmbientVehicleTaillightInstances';
    beams.name = 'AmbientVehicleHeadlightBeamInstances';
    tailGlows.name = 'AmbientVehicleTaillightGlowInstances';
    beams.renderOrder = 2;
    tailGlows.renderOrder = 2;

    for (const mesh of [body, glass, wheels, headlights, taillights, beams, tailGlows]) {
      mesh.instanceMatrix.setUsage(THREE.DynamicDrawUsage);
      mesh.frustumCulled = false;
      mesh.raycast = () => undefined;
      mesh.userData.decorative = true;
      this.parts.push(mesh);
      this.group.add(mesh);
    }
    body.castShadow = true;
    glass.castShadow = true;
    if (body.instanceColor) {
      body.instanceColor.needsUpdate = true;
    }
  }

  private signalAllowsPhase(stop: StopLine): 'green' | 'amber' | 'red' {
    const t = (this.elapsed + this.signalOffsets[stop.intersectionIndex]) % SIGNAL_CYCLE_SECONDS;
    const half = SIGNAL_CYCLE_SECONDS / 2;
    const local = stop.phase === 0 ? t : (t + half) % SIGNAL_CYCLE_SECONDS;

    if (local < SIGNAL_GREEN_SECONDS) {
      return 'green';
    }
    if (local < SIGNAL_GREEN_SECONDS + SIGNAL_AMBER_SECONDS) {
      return 'amber';
    }
    return 'red';
  }

  private stepLane(lane: AmbientLane, dt: number): void {
    const cars = lane.cars;
    const sMin = lane.direction === 1 ? lane.start : -lane.end;
    const sMax = lane.direction === 1 ? lane.end : -lane.start;
    const laneLength = sMax - sMin;

    for (let index = cars.length - 1; index >= 0; index -= 1) {
      const car = cars[index];
      const leader = cars[index + 1] ?? cars[0];
      let gap = leader === car ? Infinity : leader.s - car.s - (leader.length + car.length) / 2;
      let leaderSpeed = leader.speed;
      if (index === cars.length - 1 && leader !== car) {
        gap += laneLength;
      }

      // Treat the next red (or amber, if we can still stop) signal as a
      // stationary obstacle at the stop line.
      for (const stop of lane.stopLines) {
        const distance = stop.s - (car.s + car.length / 2);
        if (distance < -0.5) {
          continue;
        }
        if (distance > 90) {
          break;
        }
        const state = this.signalAllowsPhase(stop);
        const canStop = car.speed * car.speed <= 2 * COMFORT_BRAKING * 1.6 * Math.max(distance, 0.01);
        if (state === 'red' || (state === 'amber' && canStop)) {
          if (distance < gap) {
            gap = Math.max(distance, 0.01);
            leaderSpeed = 0;
          }
        }
        break;
      }

      const desired = Math.min(car.desiredSpeed, lane.speedLimit * 1.15);
      const deltaV = car.speed - leaderSpeed;
      const sStar = MIN_GAP_METERS + Math.max(0, car.speed * TIME_HEADWAY_SECONDS + (car.speed * deltaV) / (2 * Math.sqrt(MAX_ACCELERATION * COMFORT_BRAKING)));
      const freeRoad = 1 - Math.pow(car.speed / desired, 4);
      const interaction = Number.isFinite(gap) ? Math.pow(sStar / Math.max(gap, 0.1), 2) : 0;
      const acceleration = MAX_ACCELERATION * (freeRoad - interaction);

      car.speed = Math.max(0, car.speed + acceleration * dt);
      const maxAdvance = Number.isFinite(gap) ? Math.max(0, gap - 0.3) : Infinity;
      car.s += Math.min(car.speed * dt, maxAdvance);
    }

    // Recycle cars that drove off the end of the lane back to its start.
    while (cars.length > 0 && cars[cars.length - 1].s > sMax) {
      const car = cars.pop() as AmbientCar;
      car.s -= laneLength;
      const follower = cars[0];
      if (follower && car.s > follower.s - car.length - MIN_GAP_METERS) {
        car.s = follower.s - car.length - MIN_GAP_METERS;
      }
      cars.unshift(car);
    }
  }

  private writeMatrices(): void {
    const up = new THREE.Vector3(0, 1, 0);

    for (const lane of this.lanes) {
      const heading = lane.axis === 'z' ? (lane.direction === 1 ? 0 : Math.PI) : lane.direction === 1 ? Math.PI / 2 : -Math.PI / 2;
      this.quaternion.setFromAxisAngle(up, heading);
      const sMin = lane.direction === 1 ? lane.start : -lane.end;
      const sMax = lane.direction === 1 ? lane.end : -lane.start;

      for (const car of lane.cars) {
        const along = car.s * lane.direction;
        if (lane.axis === 'z') {
          this.position.set(lane.lateral, 0, along);
        } else {
          this.position.set(along, 0, lane.lateral);
        }
        // Shrink cars in/out at lane ends so recycling never pops visibly.
        const fade = Math.min(1, Math.max(0, Math.min(car.s - sMin, sMax - car.s) / EDGE_FADE_METERS));
        this.scale.copy(car.scale).multiplyScalar(Math.max(fade, 0.0001));
        this.matrix.compose(this.position, this.quaternion, this.scale);
        for (const part of this.parts) {
          part.setMatrixAt(car.instance, this.matrix);
        }
      }
    }

    for (const part of this.parts) {
      part.instanceMatrix.needsUpdate = true;
    }
  }
}

function closestToCenter<T extends { readonly center: { readonly x: number; readonly z: number }; readonly id: string }>(
  roads: readonly T[],
  key: 'x' | 'z'
): T | undefined {
  return [...roads].sort((left, right) => Math.abs(left.center[key]) - Math.abs(right.center[key]) || left.id.localeCompare(right.id))[0];
}

/** Unit car (length 4.6m, width 1.9m, height 1.5m), +z forward, origin on the road. */
function createCarGeometries(): Record<
  'body' | 'glass' | 'wheels' | 'headlights' | 'taillights' | 'beams' | 'tailGlows',
  THREE.BufferGeometry
> {
  const length = 4.6;
  const width = 1.9;
  const wheelRadius = 0.33;
  const clearance = 0.22;
  const beltLine = 0.9;

  const lower = new THREE.BoxGeometry(width, beltLine - clearance, length);
  lower.translate(0, clearance + (beltLine - clearance) / 2, 0);
  const hoodSlope = new THREE.BoxGeometry(width * 0.98, 0.08, length * 0.26);
  hoodSlope.translate(0, beltLine + 0.02, length * 0.34);
  const roof = new THREE.BoxGeometry(width * 0.84, 0.07, length * 0.42);
  roof.translate(0, 1.47, -length * 0.06);
  const body = mergeGeometries([lower.toNonIndexed(), hoodSlope.toNonIndexed(), roof.toNonIndexed()]);

  // Tapered greenhouse: a box whose top face is pulled in for a windscreen rake.
  const glass = new THREE.BoxGeometry(width * 0.86, 0.56, length * 0.5);
  const glassPositions = glass.getAttribute('position');
  for (let index = 0; index < glassPositions.count; index += 1) {
    const y = glassPositions.getY(index);
    const z = glassPositions.getZ(index);
    if (y > 0) {
      glassPositions.setZ(index, z * 0.78 - length * 0.02);
      glassPositions.setX(index, glassPositions.getX(index) * 0.94);
    }
  }
  glass.computeVertexNormals();
  glass.translate(0, beltLine + 0.28, -length * 0.06);

  const wheelParts: THREE.BufferGeometry[] = [];
  for (const sideX of [-1, 1]) {
    for (const sideZ of [-1, 1]) {
      const wheel = new THREE.CylinderGeometry(wheelRadius, wheelRadius, 0.24, 12);
      wheel.rotateZ(Math.PI / 2);
      wheel.translate(sideX * (width / 2 - 0.12), wheelRadius, sideZ * (length / 2 - 0.85));
      wheelParts.push(wheel.toNonIndexed());
    }
  }

  const lightParts = (z: number, w: number): THREE.BufferGeometry =>
    mergeGeometries(
      [-1, 1].map((side) => {
        const light = new THREE.BoxGeometry(w, 0.12, 0.06);
        light.translate(side * (width / 2 - 0.3), 0.72, z);
        return light.toNonIndexed();
      })
    );

  // Flat light pools on the road surface (uv v = 1 at the car).
  const beams = new THREE.PlaneGeometry(3.4, 11);
  beams.rotateX(-Math.PI / 2);
  beams.translate(0, 0.14, length / 2 + 5.5);
  const tailGlows = new THREE.PlaneGeometry(2.8, 2.6);
  tailGlows.rotateX(-Math.PI / 2);
  tailGlows.translate(0, 0.14, -length / 2 - 0.9);

  return {
    beams,
    tailGlows,
    body,
    glass,
    wheels: mergeGeometries(wheelParts),
    headlights: lightParts(length / 2 + 0.02, 0.32),
    taillights: lightParts(-length / 2 - 0.02, 0.36)
  };
}
