import { expect, test } from '@playwright/test';
import * as THREE from 'three';
import { City } from '../../src/world/city/City';
import { MaterialLibrary } from '../../src/rendering/materials/MaterialLibrary';
import { cityConfig } from '../../src/config/cityConfig';
import { CityGenerator } from '../../src/generation/CityGenerator';
import { TrafficLaneGenerator } from '../../src/generation/traffic/TrafficLaneGenerator';
import { AmbientTrafficSystem } from '../../src/systems/traffic/AmbientTrafficSystem';

function createCity() {
  const city = new CityGenerator(cityConfig).generate();
  const traffic = new TrafficLaneGenerator().create({
    roads: city.roads,
    crossings: city.crossings,
    intersections: city.intersections,
    trafficCalmingDevices: city.trafficCalmingDevices
  });

  return { city, traffic };
}

test('city scene adds regional landscape, building articulation and ambient traffic', () => {
  const { city, traffic } = createCity();
  const materials = new MaterialLibrary();
  const cityScene = new City(city, traffic, materials);

  try {
    const landscape = cityScene.layerGroups.terrain.getObjectByName('DistantLandscape');
    const architecture = cityScene.layerGroups.buildings.getObjectByName('BuildingArchitecture');
    const ambient = cityScene.layerGroups.agents.getObjectByName('AmbientTraffic');
    const parapets = architecture?.getObjectByName('BuildingParapetInstances') as THREE.InstancedMesh | undefined;
    const pitchedRoofs = architecture?.getObjectByName('BuildingPitchedRoofInstances') as THREE.InstancedMesh | undefined;
    const aviationLights = architecture?.getObjectByName('BuildingAviationLightInstances') as THREE.InstancedMesh | undefined;
    const ambientBodies = ambient?.getObjectByName('AmbientVehicleBodyInstances') as THREE.InstancedMesh | undefined;
    const forest = landscape?.getObjectByName('DistantForestConiferInstances') as THREE.InstancedMesh | undefined;
    const buildingInstances = cityScene.group.getObjectByName('BuildingInstances') as THREE.InstancedMesh | undefined;

    expect(landscape?.getObjectByName('DistantLandscapeHills')).toBeTruthy();
    expect(landscape?.getObjectByName('DistantHighways')).toBeTruthy();
    expect(forest?.count).toBeGreaterThan(500);
    expect(parapets?.count).toBeGreaterThan(city.buildings.length);
    expect(pitchedRoofs?.count).toBeGreaterThan(20);
    expect(aviationLights?.count).toBeGreaterThan(0);
    expect(ambientBodies?.count).toBeGreaterThan(300);

    // Facade style attribute is aligned with the building instances.
    const facadeStyle = buildingInstances?.geometry.getAttribute('aFacadeStyle') as THREE.InstancedBufferAttribute | undefined;
    expect(facadeStyle?.count).toBe(city.buildings.length);
    const styles = new Set<number>();
    for (let index = 0; index < (facadeStyle?.count ?? 0); index += 1) {
      styles.add(facadeStyle!.getX(index));
      expect(facadeStyle!.getY(index)).toBeGreaterThan(2);
      expect(facadeStyle!.getZ(index)).toBeGreaterThanOrEqual(1);
      expect(facadeStyle!.getW(index)).toBeGreaterThanOrEqual(1);
    }
    expect([...styles].sort()).toEqual([0, 1, 2, 3]);

    // Decorative scenery must never be returned by picking.
    const raycaster = new THREE.Raycaster(new THREE.Vector3(1200, 400, 0), new THREE.Vector3(-1, -0.3, 0).normalize());
    const hits: THREE.Intersection[] = [];
    landscape?.traverse((object) => object.raycast(raycaster, hits));
    ambient?.traverse((object) => object.raycast(raycaster, hits));
    expect(hits).toHaveLength(0);
  } finally {
    cityScene.dispose();
    materials.dispose();
  }
});

test('ambient traffic keeps lanes ordered and cars from overlapping', () => {
  const { city } = createCity();
  const materials = new MaterialLibrary();
  const ambient = new AmbientTrafficSystem(city, materials);

  try {
    const lanes = (ambient as unknown as { lanes: { cars: { s: number; length: number; speed: number; instance: number }[] }[] })
      .lanes;
    const initialPositions = new Map(lanes.flatMap((lane) => lane.cars.map((car) => [car.instance, car.s] as const)));

    for (let step = 0; step < 600; step += 1) {
      ambient.update(0.05);
    }

    let moved = 0;
    let stopped = 0;
    lanes.forEach((lane) => {
      for (let index = 1; index < lane.cars.length; index += 1) {
        const follower = lane.cars[index - 1];
        const leader = lane.cars[index];
        expect(leader.s).toBeGreaterThan(follower.s);
        expect(leader.s - follower.s).toBeGreaterThanOrEqual((leader.length + follower.length) / 2 - 0.05);
      }
      for (const car of lane.cars) {
        expect(Number.isFinite(car.s)).toBe(true);
        expect(car.speed).toBeGreaterThanOrEqual(0);
        stopped += car.speed < 0.1 ? 1 : 0;
      }
    });
    lanes.flatMap((lane) => lane.cars).forEach((car) => {
      moved += Math.abs(car.s - (initialPositions.get(car.instance) ?? car.s)) > 1 ? 1 : 0;
    });

    expect(ambient.vehicleCount).toBeGreaterThan(300);
    expect(moved).toBeGreaterThan(ambient.vehicleCount * 0.5);
    // Signals hold some queues at any instant.
    expect(stopped).toBeGreaterThan(0);
  } finally {
    ambient.dispose();
    materials.dispose();
  }
});
