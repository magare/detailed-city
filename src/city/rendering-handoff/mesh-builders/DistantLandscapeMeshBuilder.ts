import * as THREE from 'three';
import { MaterialLibrary } from '../../../rendering/materials/MaterialLibrary';
import type { GeneratedCity } from '../../../types/city';

/**
 * Regional context around the generated city: rolling hills that rise out of
 * the ground plane, forests, the river continuing to the horizon and the two
 * main arterials leaving town as highways. Everything here is decorative
 * scenery — it carries no picking metadata and is ignored by raycasts.
 */
const LANDSCAPE_OUTER_RADIUS = 2600;
const RADIAL_SEGMENTS = 220;
const RING_SEGMENTS = 72;
const RIVER_CORRIDOR_HALF_WIDTH = 70;
const HIGHWAY_CORRIDOR_HALF_WIDTH = 34;
const HIGHWAY_WIDTH = 17.6;
const FOREST_TREE_LIMIT = 3600;

interface LandscapeContext {
  readonly cityHalfSpan: number;
  readonly riverZ: number | undefined;
  readonly riverWidth: number;
  readonly highwayX: number;
  readonly highwayZ: number;
}

export class DistantLandscapeMeshBuilder {
  constructor(private readonly materials: MaterialLibrary) {}

  build(generated: Pick<GeneratedCity, 'bounds' | 'waterways' | 'roads'>): THREE.Group {
    const group = new THREE.Group();
    group.name = 'DistantLandscape';

    const river = generated.waterways[0];
    const verticalArterial = pickCentralRoad(generated, 'vertical');
    const horizontalArterial = pickCentralRoad(generated, 'horizontal');
    const context: LandscapeContext = {
      cityHalfSpan: generated.bounds.halfSpan,
      riverZ: river?.center.z,
      riverWidth: river?.width ?? 28,
      highwayX: verticalArterial?.center.x ?? 0,
      highwayZ: horizontalArterial?.center.z ?? 0
    };

    group.add(this.createHills(context));
    if (context.riverZ !== undefined) {
      group.add(...this.createRiverExtensions(context));
    }
    group.add(this.createHighways(context));
    group.add(...this.createForests(context));

    group.traverse((object) => {
      object.raycast = () => undefined;
      object.userData.decorative = true;
    });

    return group;
  }

  private createHills(context: LandscapeContext): THREE.Mesh {
    const innerRadius = context.cityHalfSpan * Math.SQRT2 + 30;
    const positions: number[] = [];
    const colors: number[] = [];
    const indices: number[] = [];
    const color = new THREE.Color();

    for (let ring = 0; ring <= RING_SEGMENTS; ring += 1) {
      // Denser rings near the city where hills are seen up close.
      const t = ring / RING_SEGMENTS;
      const radius = innerRadius + (LANDSCAPE_OUTER_RADIUS - innerRadius) * Math.pow(t, 1.6);

      for (let segment = 0; segment <= RADIAL_SEGMENTS; segment += 1) {
        const angle = (segment / RADIAL_SEGMENTS) * Math.PI * 2;
        const x = Math.cos(angle) * radius;
        const z = Math.sin(angle) * radius;
        const height = landscapeHeight(x, z, context);

        positions.push(x, height, z);
        landscapeColor(color, x, z, height);
        colors.push(color.r, color.g, color.b);
      }
    }

    const stride = RADIAL_SEGMENTS + 1;
    for (let ring = 0; ring < RING_SEGMENTS; ring += 1) {
      for (let segment = 0; segment < RADIAL_SEGMENTS; segment += 1) {
        const a = ring * stride + segment;
        const b = a + 1;
        const c = a + stride;
        const d = c + 1;
        indices.push(a, c, b, b, c, d);
      }
    }

    const geometry = new THREE.BufferGeometry();
    geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
    geometry.setAttribute('color', new THREE.Float32BufferAttribute(colors, 3));
    geometry.setIndex(indices);
    geometry.computeVertexNormals();

    const mesh = new THREE.Mesh(geometry, this.materials.landscape);
    mesh.name = 'DistantLandscapeHills';
    mesh.receiveShadow = true;
    return mesh;
  }

  private createRiverExtensions(context: LandscapeContext): THREE.Mesh[] {
    return [-1, 1].map((direction) => {
      const positions: number[] = [];
      const indices: number[] = [];
      const steps = 120;
      const start = context.cityHalfSpan - 2;

      for (let step = 0; step <= steps; step += 1) {
        const along = start + (LANDSCAPE_OUTER_RADIUS - start) * (step / steps);
        const x = along * direction;
        const centerZ = riverCenterZ(x, context);
        const halfWidth = (context.riverWidth / 2) * (1 + 0.6 * smoothstep(context.cityHalfSpan, 1400, along));
        const slope = (riverCenterZ(x + 1, context) - riverCenterZ(x - 1, context)) / 2;
        const normalLength = Math.hypot(1, slope);
        const nx = (-slope / normalLength) * halfWidth;
        const nz = (1 / normalLength) * halfWidth;

        positions.push(x + nx, 0.09, centerZ + nz, x - nx, 0.09, centerZ - nz);
        if (step < steps) {
          const base = step * 2;
          indices.push(base, base + 2, base + 1, base + 1, base + 2, base + 3);
        }
      }

      const geometry = new THREE.BufferGeometry();
      geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
      geometry.setIndex(indices);
      geometry.computeVertexNormals();
      if (direction < 0) {
        // Flip winding so both ribbons face up.
        const index = geometry.getIndex();
        if (index) {
          for (let i = 0; i < index.count; i += 3) {
            const first = index.getX(i + 1);
            index.setX(i + 1, index.getX(i + 2));
            index.setX(i + 2, first);
          }
        }
        geometry.computeVertexNormals();
      }

      const mesh = new THREE.Mesh(geometry, this.materials.water);
      mesh.name = direction < 0 ? 'DistantRiverWest' : 'DistantRiverEast';
      mesh.receiveShadow = true;
      return mesh;
    });
  }

  private createHighways(context: LandscapeContext): THREE.Group {
    const group = new THREE.Group();
    group.name = 'DistantHighways';
    const start = context.cityHalfSpan + 4;
    const length = LANDSCAPE_OUTER_RADIUS - start;
    const surfaceGeometry = new THREE.PlaneGeometry(HIGHWAY_WIDTH, length);
    surfaceGeometry.rotateX(-Math.PI / 2);
    const dashLength = 3;
    const dashSpacing = 12;
    const dashCount = Math.floor(length / dashSpacing);
    const dashGeometry = new THREE.PlaneGeometry(0.18, dashLength);
    dashGeometry.rotateX(-Math.PI / 2);
    const edgeGeometry = new THREE.PlaneGeometry(0.16, length);
    edgeGeometry.rotateX(-Math.PI / 2);
    const directions = [
      { x: 0, z: 1, axis: 'x' as const },
      { x: 0, z: -1, axis: 'x' as const },
      { x: 1, z: 0, axis: 'z' as const },
      { x: -1, z: 0, axis: 'z' as const }
    ];
    const dashMesh = new THREE.InstancedMesh(dashGeometry, this.materials.highwayPaint, dashCount * directions.length * 3);
    const edgeMesh = new THREE.InstancedMesh(edgeGeometry, this.materials.highwayPaint, directions.length * 2);
    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const unitScale = new THREE.Vector3(1, 1, 1);
    let dashIndex = 0;
    let edgeIndex = 0;

    for (const direction of directions) {
      const alongX = direction.axis === 'z';
      const rotation = alongX ? Math.PI / 2 : 0;
      quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), rotation);
      const centerAlong = start + length / 2;
      const center = new THREE.Vector3(
        alongX ? direction.x * centerAlong : context.highwayX,
        0.05,
        alongX ? context.highwayZ : direction.z * centerAlong
      );
      const surface = new THREE.Mesh(surfaceGeometry, this.materials.asphalt);
      surface.position.copy(center);
      surface.quaternion.copy(quaternion);
      surface.receiveShadow = true;
      surface.name = 'DistantHighwaySurface';
      group.add(surface);

      for (const side of [-1, 1]) {
        const offset = side * (HIGHWAY_WIDTH / 2 - 0.5);
        matrix.compose(
          new THREE.Vector3(center.x + (alongX ? 0 : offset), 0.07, center.z + (alongX ? offset : 0)),
          quaternion,
          unitScale
        );
        edgeMesh.setMatrixAt(edgeIndex, matrix);
        edgeIndex += 1;
      }

      for (let dash = 0; dash < dashCount; dash += 1) {
        const along = start + dash * dashSpacing + dashLength;
        for (const laneOffset of [-HIGHWAY_WIDTH / 4, 0, HIGHWAY_WIDTH / 4]) {
          const position = alongX
            ? new THREE.Vector3(direction.x * along, 0.07, context.highwayZ + laneOffset)
            : new THREE.Vector3(context.highwayX + laneOffset, 0.07, direction.z * along);
          // The centre line is a solid double line on real highways; render it
          // as long dashes so it still reads at distance.
          const scale = laneOffset === 0 ? new THREE.Vector3(1.6, 1, dashSpacing / dashLength) : unitScale;
          matrix.compose(position, quaternion, scale);
          dashMesh.setMatrixAt(dashIndex, matrix);
          dashIndex += 1;
        }
      }
    }

    dashMesh.count = dashIndex;
    dashMesh.name = 'DistantHighwayLaneMarkings';
    edgeMesh.name = 'DistantHighwayEdgeLines';
    dashMesh.instanceMatrix.needsUpdate = true;
    edgeMesh.instanceMatrix.needsUpdate = true;
    group.add(dashMesh, edgeMesh);
    return group;
  }

  private createForests(context: LandscapeContext): THREE.InstancedMesh[] {
    const coniferGeometry = new THREE.ConeGeometry(1, 1, 7, 1);
    coniferGeometry.translate(0, 0.5, 0);
    const broadleafGeometry = new THREE.IcosahedronGeometry(1, 1);
    broadleafGeometry.translate(0, 0.35, 0);
    const conifers = new THREE.InstancedMesh(coniferGeometry, this.materials.landscapeFoliage, FOREST_TREE_LIMIT);
    const broadleaf = new THREE.InstancedMesh(broadleafGeometry, this.materials.landscapeFoliage, FOREST_TREE_LIMIT);
    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const color = new THREE.Color();
    let coniferCount = 0;
    let broadleafCount = 0;
    let seed = 1337;
    const random = () => {
      seed = (seed * 1664525 + 1013904223) >>> 0;
      return seed / 4294967296;
    };
    const minimumDistance = context.cityHalfSpan + 26;

    for (let attempt = 0; attempt < 60000 && (coniferCount < FOREST_TREE_LIMIT || broadleafCount < FOREST_TREE_LIMIT); attempt += 1) {
      const angle = random() * Math.PI * 2;
      const radius = minimumDistance + Math.pow(random(), 1.35) * 1250;
      const x = Math.cos(angle) * radius;
      const z = Math.sin(angle) * radius;

      if (Math.max(Math.abs(x), Math.abs(z)) < minimumDistance) {
        continue;
      }
      if (corridorMask(x, z, context) < 0.95) {
        continue;
      }

      // Forest stands cluster where low-frequency noise is high.
      const density = valueNoise(x * 0.006 + 40, z * 0.006 - 12);
      if (density < 0.5 || random() > (density - 0.5) * 2.6) {
        continue;
      }

      const ground = Math.max(0, landscapeHeight(x, z, context));
      const isConifer = ground > 26 || valueNoise(x * 0.02, z * 0.02 + 7) > 0.55;
      const height = (isConifer ? 9 : 7) + random() * 8;
      const width = isConifer ? height * 0.32 : height * 0.45;
      quaternion.setFromAxisAngle(new THREE.Vector3(0, 1, 0), random() * Math.PI * 2);
      matrix.compose(
        new THREE.Vector3(x, ground - 0.5, z),
        quaternion,
        new THREE.Vector3(width, height, width)
      );
      color.setHSL(
        isConifer ? 0.3 + random() * 0.04 : 0.22 + random() * 0.07,
        isConifer ? 0.38 : 0.42,
        isConifer ? 0.14 + random() * 0.05 : 0.2 + random() * 0.07
      );

      if (isConifer && coniferCount < FOREST_TREE_LIMIT) {
        conifers.setMatrixAt(coniferCount, matrix);
        conifers.setColorAt(coniferCount, color);
        coniferCount += 1;
      } else if (!isConifer && broadleafCount < FOREST_TREE_LIMIT) {
        broadleaf.setMatrixAt(broadleafCount, matrix);
        broadleaf.setColorAt(broadleafCount, color);
        broadleafCount += 1;
      }
    }

    conifers.count = coniferCount;
    broadleaf.count = broadleafCount;
    conifers.name = 'DistantForestConiferInstances';
    broadleaf.name = 'DistantForestBroadleafInstances';

    for (const mesh of [conifers, broadleaf]) {
      mesh.instanceMatrix.needsUpdate = true;
      if (mesh.instanceColor) {
        mesh.instanceColor.needsUpdate = true;
      }
      mesh.receiveShadow = true;
      mesh.computeBoundingSphere();
    }

    return [conifers, broadleaf];
  }
}

function pickCentralRoad(
  generated: Pick<GeneratedCity, 'roads'>,
  orientation: 'vertical' | 'horizontal'
): GeneratedCity['roads'][number] | undefined {
  return generated.roads
    .filter((road) => road.orientation === orientation)
    .sort((left, right) => {
      const leftOffset = Math.abs(orientation === 'vertical' ? left.center.x : left.center.z);
      const rightOffset = Math.abs(orientation === 'vertical' ? right.center.x : right.center.z);
      return leftOffset - rightOffset || left.id.localeCompare(right.id);
    })[0];
}

function riverCenterZ(x: number, context: LandscapeContext): number {
  const base = context.riverZ ?? 0;
  const distance = Math.max(0, Math.abs(x) - context.cityHalfSpan);
  const meander = Math.sin(x * 0.0042 + 1.3) * 55 + Math.sin(x * 0.0113) * 18;

  return base + meander * smoothstep(0, 400, distance);
}

/** 0 inside a river/highway corridor, 1 well clear of it. */
function corridorMask(x: number, z: number, context: LandscapeContext): number {
  let mask = 1;

  if (context.riverZ !== undefined) {
    const riverDistance = Math.abs(z - riverCenterZ(x, context));
    mask = Math.min(mask, smoothstep(RIVER_CORRIDOR_HALF_WIDTH * 0.55, RIVER_CORRIDOR_HALF_WIDTH * 2.2, riverDistance));
  }

  if (Math.abs(z) > context.cityHalfSpan) {
    mask = Math.min(mask, smoothstep(HIGHWAY_CORRIDOR_HALF_WIDTH * 0.5, HIGHWAY_CORRIDOR_HALF_WIDTH * 2.5, Math.abs(x - context.highwayX)));
  }
  if (Math.abs(x) > context.cityHalfSpan) {
    mask = Math.min(mask, smoothstep(HIGHWAY_CORRIDOR_HALF_WIDTH * 0.5, HIGHWAY_CORRIDOR_HALF_WIDTH * 2.5, Math.abs(z - context.highwayZ)));
  }

  return mask;
}

/**
 * Terrain height outside the city. Values below zero sit under the city ground
 * plane, so the hills appear to rise naturally out of the flat urban ground.
 */
function landscapeHeight(x: number, z: number, context: LandscapeContext): number {
  const squareDistance = Math.max(Math.abs(x), Math.abs(z));
  const radialDistance = Math.hypot(x, z);
  const rise = smoothstep(context.cityHalfSpan + 60, context.cityHalfSpan + 700, squareDistance);
  const mountains = smoothstep(900, 2000, radialDistance);
  const rolling = fbm(x * 0.0035, z * 0.0035) * 70;
  const ridges = Math.pow(1 - Math.abs(valueNoise(x * 0.0014 + 9, z * 0.0014 - 3) * 2 - 1), 2.2) * 190;
  const height = (rolling + 6) * rise + ridges * mountains;

  return height * corridorMask(x, z, context) - 1.2;
}

function landscapeColor(target: THREE.Color, x: number, z: number, height: number): void {
  const field = valueNoise(x * 0.012, z * 0.012);
  const grass = new THREE.Color().setHSL(0.24 + field * 0.05, 0.32, 0.27 + field * 0.06);
  const forest = new THREE.Color(0x2c4a2a);
  const rock = new THREE.Color(0x6f6a60);
  const scree = new THREE.Color(0x8a867c);

  target.copy(grass);
  target.lerp(forest, smoothstep(18, 70, height) * 0.75);
  target.lerp(rock, smoothstep(95, 165, height));
  target.lerp(scree, smoothstep(160, 200, height));
}

function smoothstep(edge0: number, edge1: number, value: number): number {
  const t = Math.min(1, Math.max(0, (value - edge0) / (edge1 - edge0)));
  return t * t * (3 - 2 * t);
}

function hash2(x: number, z: number): number {
  let h = Math.imul(x | 0, 374761393) ^ Math.imul(z | 0, 668265263);
  h = Math.imul(h ^ (h >>> 13), 1274126177);
  return ((h ^ (h >>> 16)) >>> 0) / 4294967295;
}

function valueNoise(x: number, z: number): number {
  const ix = Math.floor(x);
  const iz = Math.floor(z);
  const fx = x - ix;
  const fz = z - iz;
  const ux = fx * fx * (3 - 2 * fx);
  const uz = fz * fz * (3 - 2 * fz);
  const a = hash2(ix, iz);
  const b = hash2(ix + 1, iz);
  const c = hash2(ix, iz + 1);
  const d = hash2(ix + 1, iz + 1);

  return a + (b - a) * ux + (c - a) * uz + (a - b - c + d) * ux * uz;
}

function fbm(x: number, z: number): number {
  let value = 0;
  let amplitude = 0.5;
  let frequency = 1;

  for (let octave = 0; octave < 4; octave += 1) {
    value += amplitude * valueNoise(x * frequency, z * frequency);
    frequency *= 2.1;
    amplitude *= 0.5;
  }

  return value;
}
