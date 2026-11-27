import * as THREE from 'three';
import { MaterialLibrary } from '../../../rendering/materials/MaterialLibrary';
import type { GeneratedCity } from '../../../types/city';

export class TerrainMeshBuilder {
  constructor(private readonly materials: MaterialLibrary) {}

  build(generated: Pick<GeneratedCity, 'bounds'>): THREE.Mesh {
    // Large enough to reach the far plane from any orbit position; the horizon
    // fade in the fog chunk dissolves its edge into the sky.
    const size = Math.max(generated.bounds.span * 4, 7000);
    const geometry = new THREE.PlaneGeometry(size, size, 1, 1);
    geometry.rotateX(-Math.PI / 2);
    // Keep the grass texel density of the original city-sized plane.
    const uvScale = size / (generated.bounds.span * 4);
    const uv = geometry.getAttribute('uv');
    for (let index = 0; index < uv.count; index += 1) {
      uv.setXY(index, uv.getX(index) * uvScale, uv.getY(index) * uvScale);
    }

    const mesh = new THREE.Mesh(geometry, this.materials.getMaterialForZone('terrain', 'terrain'));
    mesh.name = 'GroundPlane';
    mesh.receiveShadow = true;
    return mesh;
  }
}
