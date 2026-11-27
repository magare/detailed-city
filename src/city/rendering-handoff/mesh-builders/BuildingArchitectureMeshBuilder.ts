import * as THREE from 'three';
import { MaterialLibrary } from '../../../rendering/materials/MaterialLibrary';
import type { BuildingPlan } from '../../../types/city';
import {
  attachCityPickingInstanceMetadata,
  createCityPickingMetadata,
  type CityPickingMetadata
} from '../picking/pickingMetadata';

/**
 * Architectural articulation layered on the instanced building masses so the
 * skyline no longer reads as bare extruded boxes:
 *  - parapet walls around flat roofs (height from the roof grammar)
 *  - setback podium/tower massing for tower-on-podium footprints
 *  - mechanical penthouses and crowns on mid/high-rise roofs
 *  - pitched gable roofs on low-rise residential houses
 *  - antenna masts and blinking aviation obstruction lights on tall towers
 * Buildings in the detailed vertical slice already carry explicit roof detail
 * meshes, so penthouses/pitched roofs are skipped for them.
 */
const PARAPET_THICKNESS = 0.28;
const PITCHED_ROOF_MAX_HEIGHT = 20;
const PENTHOUSE_MIN_HEIGHT = 24;
const AVIATION_LIGHT_MIN_HEIGHT = 55;

interface BoxPlacement {
  readonly building: BuildingPlan;
  readonly position: THREE.Vector3;
  readonly scale: THREE.Vector3;
  readonly rotationY?: number;
  readonly color?: THREE.Color;
}

export class BuildingArchitectureMeshBuilder {
  constructor(
    private readonly materials: MaterialLibrary,
    private readonly metadataByObjectId: Readonly<Record<string, CityPickingMetadata>>
  ) {}

  build(buildings: readonly BuildingPlan[], detailedBuildingIds: ReadonlySet<string>): THREE.Group {
    const group = new THREE.Group();
    group.name = 'BuildingArchitecture';

    const parapets: BoxPlacement[] = [];
    const podiumCornices: BoxPlacement[] = [];
    const penthouses: BoxPlacement[] = [];
    const crowns: BoxPlacement[] = [];
    const pitchedRoofs: BoxPlacement[] = [];
    const masts: BoxPlacement[] = [];
    const beacons: BoxPlacement[] = [];

    for (const building of buildings) {
      const hash = hashString(building.id);
      const detailed = detailedBuildingIds.has(building.id);
      const baseColor = this.materials.getBuildingColor(building);
      const pitched = isPitchedRoofCandidate(building, hash) && !detailed;
      const top = building.heightMeters;

      if (pitched) {
        pitchedRoofs.push(createPitchedRoof(building, hash));
        continue;
      }

      const parapetHeight = Math.max(0.6, building.roofGrammar.roofPlane.parapetHeightMeters || 0.9);
      parapets.push(...createRimBoxes(building, top, parapetHeight, PARAPET_THICKNESS, 0, trimColor(baseColor, 0.82)));

      const podium = building.footprintGrammar.podium;
      if (podium && podium.heightMeters > 4 && podium.heightMeters < top - 4) {
        // A projecting cornice band marks the podium line of mixed-use blocks.
        podiumCornices.push(...createRimBoxes(building, podium.heightMeters, 0.45, 0.35, 0.22, trimColor(baseColor, 0.7)));
      }

      if (detailed) {
        continue;
      }

      if (top >= PENTHOUSE_MIN_HEIGHT && building.typology.kind !== 'industrial' && building.typology.kind !== 'warehouse') {
        const tower = top > 48 && building.district === 'downtown';
        const ratio = tower ? 0.62 + normalized(hash, 3) * 0.14 : 0.42 + normalized(hash, 5) * 0.16;
        const height = tower ? 4 + normalized(hash, 7) * 5 : 2.6 + normalized(hash, 9) * 1.4;
        penthouses.push({
          building,
          position: new THREE.Vector3(
            building.center.x + (normalized(hash, 11) - 0.5) * building.size.x * (1 - ratio) * 0.6,
            top + height / 2,
            building.center.z + (normalized(hash, 13) - 0.5) * building.size.z * (1 - ratio) * 0.6
          ),
          scale: new THREE.Vector3(building.size.x * ratio, height, building.size.z * ratio),
          color: trimColor(baseColor, tower ? 0.72 : 0.6)
        });

        if (tower) {
          // Thin crown slab capping the penthouse.
          crowns.push({
            building,
            position: new THREE.Vector3(building.center.x, top + height + 0.35, building.center.z),
            scale: new THREE.Vector3(building.size.x * (ratio + 0.08), 0.7, building.size.z * (ratio + 0.08)),
            color: trimColor(baseColor, 0.5)
          });
        }
      }

      if (building.roofStyle === 'antenna' || (top > 70 && normalized(hash, 17) > 0.45)) {
        const mastHeight = 8 + normalized(hash, 19) * 14;
        const mastBase = top + (top > 48 ? 8 : 0);
        masts.push({
          building,
          position: new THREE.Vector3(building.center.x, mastBase + mastHeight / 2, building.center.z),
          scale: new THREE.Vector3(0.35, mastHeight, 0.35)
        });
        beacons.push({
          building,
          position: new THREE.Vector3(building.center.x, mastBase + mastHeight + 0.3, building.center.z),
          scale: new THREE.Vector3(0.7, 0.7, 0.7)
        });
      }

      if (top >= AVIATION_LIGHT_MIN_HEIGHT) {
        // Obstruction lights on the roof corners.
        const halfX = building.size.x / 2 - 0.3;
        const halfZ = building.size.z / 2 - 0.3;
        for (const [sx, sz] of [[-1, -1], [1, 1]] as const) {
          beacons.push({
            building,
            position: new THREE.Vector3(building.center.x + sx * halfX, top + parapetHeight + 0.25, building.center.z + sz * halfZ),
            scale: new THREE.Vector3(0.5, 0.5, 0.5)
          });
        }
      }
    }

    const boxGeometry = new THREE.BoxGeometry(1, 1, 1);
    const gableGeometry = createGableGeometry();

    this.addInstances(group, 'BuildingParapetInstances', boxGeometry, this.materials.buildingTrim, parapets, true);
    this.addInstances(group, 'BuildingPodiumCorniceInstances', boxGeometry, this.materials.buildingTrim, podiumCornices, true);
    this.addInstances(group, 'BuildingPenthouseInstances', boxGeometry, this.materials.buildingTrim, penthouses, true);
    this.addInstances(group, 'BuildingCrownInstances', boxGeometry, this.materials.buildingTrim, crowns, true);
    this.addInstances(group, 'BuildingPitchedRoofInstances', gableGeometry, this.materials.roofTile, pitchedRoofs, true);
    this.addInstances(group, 'BuildingAntennaMastInstances', new THREE.CylinderGeometry(0.5, 0.5, 1, 6), this.materials.metal, masts, true);
    this.addInstances(group, 'BuildingAviationLightInstances', new THREE.SphereGeometry(0.5, 8, 6), this.materials.aviationLight, beacons, false);

    return group;
  }

  private addInstances(
    group: THREE.Group,
    name: string,
    geometry: THREE.BufferGeometry,
    material: THREE.Material,
    placements: readonly BoxPlacement[],
    castShadow: boolean
  ): void {
    if (placements.length === 0) {
      return;
    }

    const mesh = new THREE.InstancedMesh(geometry, material, placements.length);
    const matrix = new THREE.Matrix4();
    const quaternion = new THREE.Quaternion();
    const up = new THREE.Vector3(0, 1, 0);

    placements.forEach((placement, index) => {
      quaternion.setFromAxisAngle(up, placement.rotationY ?? 0);
      matrix.compose(placement.position, quaternion, placement.scale);
      mesh.setMatrixAt(index, matrix);
      if (placement.color) {
        mesh.setColorAt(index, placement.color);
      }
    });

    mesh.name = name;
    mesh.castShadow = castShadow;
    mesh.receiveShadow = true;
    mesh.instanceMatrix.needsUpdate = true;
    if (mesh.instanceColor) {
      mesh.instanceColor.needsUpdate = true;
    }
    attachCityPickingInstanceMetadata(
      mesh,
      placements.map((placement) => this.metadataByObjectId[placement.building.id] ?? createCityPickingMetadata(placement.building))
    );
    group.add(mesh);
  }
}

function isPitchedRoofCandidate(building: BuildingPlan, hash: number): boolean {
  if (building.heightMeters > PITCHED_ROOF_MAX_HEIGHT || building.roofStyle !== 'flat') {
    return false;
  }

  if (building.district === 'residential' || building.typology.kind === 'residential') {
    return normalized(hash, 21) < 0.85;
  }

  return building.district === 'civic' && building.heightMeters < 15 && normalized(hash, 23) < 0.35;
}

function createPitchedRoof(building: BuildingPlan, hash: number): BoxPlacement {
  const overhang = 0.45;
  const ridgeAlongX = building.size.x >= building.size.z;
  const span = Math.min(building.size.x, building.size.z);
  const pitch = 0.32 + normalized(hash, 25) * 0.22;
  const height = Math.min(4.5, span * pitch);
  const palette = [0x8a4a36, 0x9b5a3c, 0x5b5f66, 0x6b3b2e, 0x4c5560, 0x7d6a58];
  const color = new THREE.Color(palette[hash % palette.length]);
  color.offsetHSL(0, 0, (normalized(hash, 27) - 0.5) * 0.06);

  return {
    building,
    position: new THREE.Vector3(building.center.x, building.heightMeters, building.center.z),
    // The gable geometry runs its ridge along local x.
    scale: ridgeAlongX
      ? new THREE.Vector3(building.size.x + overhang * 2, height, building.size.z + overhang * 2)
      : new THREE.Vector3(building.size.z + overhang * 2, height, building.size.x + overhang * 2),
    rotationY: ridgeAlongX ? 0 : Math.PI / 2,
    color
  };
}

function createRimBoxes(
  building: BuildingPlan,
  baseY: number,
  height: number,
  thickness: number,
  outset: number,
  color: THREE.Color
): BoxPlacement[] {
  const halfX = building.size.x / 2 + outset;
  const halfZ = building.size.z / 2 + outset;
  const y = baseY + height / 2;
  const cx = building.center.x;
  const cz = building.center.z;

  return [
    { building, position: new THREE.Vector3(cx, y, cz + halfZ - thickness / 2), scale: new THREE.Vector3(halfX * 2, height, thickness), color },
    { building, position: new THREE.Vector3(cx, y, cz - halfZ + thickness / 2), scale: new THREE.Vector3(halfX * 2, height, thickness), color },
    { building, position: new THREE.Vector3(cx + halfX - thickness / 2, y, cz), scale: new THREE.Vector3(thickness, height, halfZ * 2 - thickness * 2), color },
    { building, position: new THREE.Vector3(cx - halfX + thickness / 2, y, cz), scale: new THREE.Vector3(thickness, height, halfZ * 2 - thickness * 2), color }
  ];
}

/** Unit gable prism: footprint [-0.5, 0.5]^2 at y=0, ridge along x at y=1. */
function createGableGeometry(): THREE.BufferGeometry {
  const positions = [
    // South slope (z+)
    -0.5, 0, 0.5, 0.5, 0, 0.5, 0.5, 1, 0, -0.5, 0, 0.5, 0.5, 1, 0, -0.5, 1, 0,
    // North slope (z-)
    0.5, 0, -0.5, -0.5, 0, -0.5, -0.5, 1, 0, 0.5, 0, -0.5, -0.5, 1, 0, 0.5, 1, 0,
    // East gable end
    0.5, 0, 0.5, 0.5, 0, -0.5, 0.5, 1, 0,
    // West gable end
    -0.5, 0, -0.5, -0.5, 0, 0.5, -0.5, 1, 0,
    // Underside
    -0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5
  ];
  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.Float32BufferAttribute(positions, 3));
  geometry.computeVertexNormals();
  return geometry;
}

function trimColor(base: THREE.Color, factor: number): THREE.Color {
  return base.clone().multiplyScalar(factor);
}

function hashString(value: string): number {
  let hash = 2166136261;

  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 16777619);
  }

  return hash >>> 0;
}

function normalized(hash: number, shift: number): number {
  return ((Math.imul(hash ^ (hash >>> shift), 0x45d9f3b) >>> 8) & 0xffff) / 0xffff;
}
