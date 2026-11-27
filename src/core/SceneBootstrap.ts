import * as THREE from 'three';
import type { RenderConfig } from '../config/renderConfig';
import { STREET_LIGHT_EFFECTS_RENDER_LAYER } from '../rendering/layers/renderLayers';
import { applyRendererQuality } from '../systems/performance/QualityManager';
import type { WeatherPreset } from '../types/city';

// Distance (view depth, metres) over which everything fades fully into the fog
// colour. The sky dome's horizon uses the same colour, so the ground plane,
// distant hills and highways dissolve into the sky instead of ending at a hard
// edge.
const HORIZON_FADE_START = 900;
const HORIZON_FADE_END = 2500;
let horizonFogInstalled = false;

function installHorizonFog(): void {
  if (horizonFogInstalled) {
    return;
  }

  horizonFogInstalled = true;
  THREE.ShaderChunk.fog_fragment = /* glsl */ `
#ifdef USE_FOG
  #ifdef FOG_EXP2
    float fogFactor = 1.0 - exp( - fogDensity * fogDensity * vFogDepth * vFogDepth );
    // Aerial perspective: far terrain settles slightly darker and bluer than
    // the horizon sky so ridgelines stay readable as distant hills.
    float horizonFade = smoothstep( ${HORIZON_FADE_START.toFixed(1)}, ${HORIZON_FADE_END.toFixed(1)}, vFogDepth );
    gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );
    gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor * vec3( 0.86, 0.9, 0.97 ), horizonFade );
  #else
    float fogFactor = smoothstep( fogNear, fogFar, vFogDepth );
    gl_FragColor.rgb = mix( gl_FragColor.rgb, fogColor, fogFactor );
  #endif
#endif
`;
}

export class SceneBootstrap {
  readonly scene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;

  constructor(
    private readonly container: HTMLElement,
    config: RenderConfig,
    weatherPreset?: WeatherPreset
  ) {
    const weatherRendering = weatherPreset?.rendering;
    installHorizonFog();
    this.camera = new THREE.PerspectiveCamera(
      config.fov,
      container.clientWidth / Math.max(container.clientHeight, 1),
      config.near,
      config.far
    );
    this.camera.layers.enable(STREET_LIGHT_EFFECTS_RENDER_LAYER);

    this.renderer = new THREE.WebGLRenderer({
      antialias: config.antialias,
      powerPreference: 'high-performance'
    });
    this.renderer.setSize(container.clientWidth, container.clientHeight, false);
    this.renderer.outputColorSpace = THREE.SRGBColorSpace;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = weatherRendering?.exposure ?? 1.08;
    applyRendererQuality(this.renderer, config);
    this.renderer.shadowMap.type = THREE.PCFSoftShadowMap;
    // Stats are reset once per frame in RenderLoop instead of per render pass,
    // so post-processing passes don't wipe the scene's draw call counts.
    this.renderer.info.autoReset = false;

    this.scene.background = new THREE.Color(weatherRendering?.backgroundColor ?? config.background);
    this.scene.fog = new THREE.FogExp2(
      weatherRendering?.fogColor ?? config.fogColor,
      weatherRendering?.fogDensity ?? config.fogDensity
    );
    this.container.appendChild(this.renderer.domElement);
  }

  dispose(): void {
    this.renderer.dispose();
    this.renderer.domElement.remove();
  }
}
