import * as THREE from 'three';
import type { Updatable } from '../../types/city';
import type { WeatherPreset } from '../../types/city';

const NIGHT_TRANSITION_SECONDS = 1.6;
const SKY_RADIUS = 3000;
const DAY_ENVIRONMENT_INTENSITY = 0.4;
const NIGHT_ENVIRONMENT_INTENSITY = 0.12;

// Matches the sun position in CityLighting so the sky glow sits behind the light source.
const SUN_DIRECTION = new THREE.Vector3(-270, 190, 160).normalize();

/**
 * Sky dome + image based lighting. The dome follows the camera so the ground
 * plane can never poke through it, its horizon colour matches the scene fog so
 * distant terrain dissolves seamlessly into the sky, and a prefiltered copy of
 * the sky is used as the scene environment so glass, paint and water pick up
 * plausible reflections.
 */
export class Atmosphere implements Updatable {
  private readonly sky: THREE.Mesh;
  private readonly skyMaterial: THREE.ShaderMaterial;
  private readonly environmentMaps: { day?: THREE.Texture; night?: THREE.Texture } = {};
  private nightTarget = 0;
  private elapsed = 0;

  constructor(
    private readonly scene: THREE.Scene,
    weatherPreset?: WeatherPreset
  ) {
    const rendering = weatherPreset?.rendering;
    const zenithDay = new THREE.Color(rendering?.skyColor ?? 0x4f83b8);
    const horizonDay = new THREE.Color(rendering?.fogColor ?? 0xc9d4dc);
    const geometry = new THREE.SphereGeometry(SKY_RADIUS, 48, 24);

    this.skyMaterial = new THREE.ShaderMaterial({
      name: 'AtmosphereSkyShader',
      side: THREE.BackSide,
      depthWrite: false,
      fog: false,
      uniforms: {
        uZenithDay: { value: zenithDay },
        uHorizonDay: { value: horizonDay },
        uZenithNight: { value: new THREE.Color(0x040814) },
        uHorizonNight: { value: new THREE.Color(0x1a2233) },
        uSunDirection: { value: SUN_DIRECTION.clone() },
        uSunColor: { value: new THREE.Color(0xffe2b8) },
        uMoonDirection: { value: new THREE.Vector3(0.45, 0.42, -0.79).normalize() },
        uNight: { value: 0 },
        uSunDisc: { value: 1 },
        uTime: { value: 0 }
      },
      vertexShader: /* glsl */ `
        varying vec3 vWorldDirection;

        void main() {
          vWorldDirection = position;
          gl_Position = projectionMatrix * modelViewMatrix * vec4(position, 1.0);
        }
      `,
      fragmentShader: /* glsl */ `
        uniform vec3 uZenithDay;
        uniform vec3 uHorizonDay;
        uniform vec3 uZenithNight;
        uniform vec3 uHorizonNight;
        uniform vec3 uSunDirection;
        uniform vec3 uSunColor;
        uniform vec3 uMoonDirection;
        uniform float uNight;
        uniform float uSunDisc;
        uniform float uTime;
        varying vec3 vWorldDirection;

        float skyHash(vec3 cell) {
          return fract(sin(dot(cell, vec3(12.9898, 78.233, 54.53))) * 43758.5453);
        }

        float skyNoise(vec2 p) {
          vec2 i = floor(p);
          vec2 f = fract(p);
          f = f * f * (3.0 - 2.0 * f);
          float a = skyHash(vec3(i, 1.0));
          float b = skyHash(vec3(i + vec2(1.0, 0.0), 1.0));
          float c = skyHash(vec3(i + vec2(0.0, 1.0), 1.0));
          float d = skyHash(vec3(i + vec2(1.0, 1.0), 1.0));
          return mix(mix(a, b, f.x), mix(c, d, f.x), f.y);
        }

        float skyFbm(vec2 p) {
          float value = 0.0;
          float amplitude = 0.5;
          for (int octave = 0; octave < 5; octave++) {
            value += amplitude * skyNoise(p);
            p = p * 2.03 + vec2(17.1, 9.4);
            amplitude *= 0.5;
          }
          return value;
        }

        void main() {
          vec3 dir = normalize(vWorldDirection);
          float elevation = clamp(dir.y, 0.0, 1.0);
          float horizonBlend = pow(1.0 - elevation, 3.2);

          vec3 day = mix(uZenithDay, uHorizonDay, horizonBlend);
          // Slightly brighter, warmer band right at the horizon (aerial perspective).
          day += vec3(0.05, 0.045, 0.03) * pow(1.0 - elevation, 12.0);
          vec3 night = mix(uZenithNight, uHorizonNight, horizonBlend);

          // Warm sodium-vapor city glow hugging the night horizon.
          night += vec3(0.13, 0.075, 0.03) * pow(1.0 - elevation, 9.0);

          // Sun disc and halo, fades out at night.
          float sunAmount = max(dot(dir, uSunDirection), 0.0);
          day += uSunColor * (pow(sunAmount, 12.0) * 0.22 + pow(sunAmount, 90.0) * 0.35 + smoothstep(0.9993, 0.9997, sunAmount) * 2.4 * uSunDisc);

          // Soft drifting cumulus layer projected onto a flat cloud ceiling.
          if (dir.y > 0.0) {
            vec2 cloudUv = dir.xz / (dir.y + 0.12) * 1.6 + vec2(uTime * 0.004, uTime * 0.0015);
            float cloudShape = skyFbm(cloudUv);
            float coverage = smoothstep(0.52, 0.78, cloudShape) * smoothstep(0.0, 0.2, dir.y);
            float cloudShade = mix(0.82, 1.06, smoothstep(0.5, 0.9, skyFbm(cloudUv * 1.7 + 3.1)));
            vec3 cloudDay = vec3(1.0, 0.99, 0.97) * cloudShade + uSunColor * pow(sunAmount, 6.0) * 0.18;
            day = mix(day, cloudDay, coverage * 0.82);
            vec3 cloudNight = vec3(0.07, 0.075, 0.1) + vec3(0.1, 0.06, 0.03) * pow(1.0 - elevation, 3.0);
            night = mix(night, cloudNight, coverage * 0.7);
          }

          // Sparse twinkling star field and a moon, only above the horizon, only at night.
          vec3 cell = floor(dir * 260.0);
          float starSeed = skyHash(cell);
          float twinkle = 0.65 + 0.35 * sin(uTime * (1.5 + starSeed * 3.0) + starSeed * 40.0);
          float star = step(0.9988, starSeed) * smoothstep(0.06, 0.3, dir.y);
          night += vec3(0.75, 0.82, 1.0) * star * (0.3 + 0.7 * skyHash(cell + 17.0)) * twinkle;
          float moonAmount = max(dot(dir, normalize(uMoonDirection)), 0.0);
          night += vec3(0.85, 0.9, 1.0) * smoothstep(0.99965, 0.9998, moonAmount) * 1.6;
          night += vec3(0.16, 0.2, 0.3) * pow(moonAmount, 60.0) * 0.5;

          vec3 color = mix(day, night, uNight);
          gl_FragColor = vec4(color, 1.0);
          #include <tonemapping_fragment>
          #include <colorspace_fragment>
        }
      `
    });

    this.sky = new THREE.Mesh(geometry, this.skyMaterial);
    this.sky.name = 'AtmosphereSkyDome';
    this.sky.frustumCulled = false;
    this.sky.renderOrder = -1000;
    this.sky.raycast = () => undefined;
    // Keep the dome centred on whichever camera renders it, so the ground and
    // distant landscape always sit inside the sky.
    this.sky.onBeforeRender = (_renderer, _scene, camera) => {
      this.sky.position.copy(camera.position);
      this.sky.updateMatrixWorld();
      this.sky.modelViewMatrix.multiplyMatrices(camera.matrixWorldInverse, this.sky.matrixWorld);
    };
    scene.add(this.sky);
  }

  /**
   * Prefilters the day and night sky into environment maps used for image
   * based lighting. Must be called once a renderer exists.
   */
  createEnvironment(renderer: THREE.WebGLRenderer): void {
    const pmrem = new THREE.PMREMGenerator(renderer);
    const envScene = new THREE.Scene();
    const envSky = new THREE.Mesh(this.sky.geometry, this.skyMaterial);
    envScene.add(envSky);

    const previousNight = this.skyMaterial.uniforms.uNight.value;
    // A full-strength sun disc in the reflection map produces blown-out glints
    // on every smooth surface; the direct light already provides highlights.
    this.skyMaterial.uniforms.uSunDisc.value = 0.12;
    this.skyMaterial.uniforms.uNight.value = 0;
    this.environmentMaps.day = pmrem.fromScene(envScene, 0.02, 1, SKY_RADIUS * 2).texture;
    this.skyMaterial.uniforms.uNight.value = 1;
    this.environmentMaps.night = pmrem.fromScene(envScene, 0.02, 1, SKY_RADIUS * 2).texture;
    this.skyMaterial.uniforms.uNight.value = previousNight;
    this.skyMaterial.uniforms.uSunDisc.value = 1;
    pmrem.dispose();

    this.applyEnvironment();
  }

  setNightModeEnabled(enabled: boolean): void {
    this.nightTarget = enabled ? 1 : 0;
    this.applyEnvironment();
  }

  update(deltaSeconds: number): void {
    this.elapsed += deltaSeconds;
    this.skyMaterial.uniforms.uTime.value = this.elapsed;
    const uniform = this.skyMaterial.uniforms.uNight;
    const step = deltaSeconds / NIGHT_TRANSITION_SECONDS;
    uniform.value = THREE.MathUtils.clamp(
      uniform.value + Math.sign(this.nightTarget - uniform.value) * step,
      Math.min(uniform.value, this.nightTarget),
      Math.max(uniform.value, this.nightTarget)
    );
  }

  dispose(): void {
    this.environmentMaps.day?.dispose();
    this.environmentMaps.night?.dispose();
    this.skyMaterial.dispose();
    this.sky.geometry.dispose();
  }

  private applyEnvironment(): void {
    const night = this.nightTarget > 0.5;
    const environment = night ? this.environmentMaps.night : this.environmentMaps.day;

    if (!environment) {
      return;
    }

    this.scene.environment = environment;
    this.scene.environmentIntensity = night ? NIGHT_ENVIRONMENT_INTENSITY : DAY_ENVIRONMENT_INTENSITY;
  }
}
