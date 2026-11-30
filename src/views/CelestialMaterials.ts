import * as THREE from 'three';
import type { LolaDemSample } from '../models/lunar.types.js';

export type LolaPointMapper = (
  row: number,
  col: number,
  elevationM: number,
  sample: LolaDemSample,
  centerLatDeg: number,
  centerLonDeg: number,
) => { x: number; y: number; z: number };

export interface PhotorealisticEarthHandle {
  readonly group: THREE.Group;
  readonly cloudsMesh: THREE.Mesh;
  readonly cloudShadowMesh: THREE.Mesh;
  readonly atmosphereMat: THREE.ShaderMaterial;
}

export interface PhotorealisticSunHandle {
  readonly group: THREE.Group;
  readonly coreMesh: THREE.Mesh;
  readonly photosphereMat: THREE.ShaderMaterial;
  readonly coronaSprite: THREE.Sprite;
  readonly flareSprites: readonly THREE.Sprite[];
}

export interface DeepSpaceHandle {
  readonly group: THREE.Group;
  readonly skyboxMesh: THREE.Mesh;
}

export interface LunarSurfaceMaterialHandle {
  readonly material: THREE.MeshStandardMaterial;
  readonly setCameraDistance: (distance: number) => void;
  readonly setDimFactor: (factor: number) => void;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function createSeededRandom(initialSeed: number): () => number {
  let seed = initialSeed >>> 0;
  return (): number => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 4294967296;
  };
}

/** Carga una textura desde `/api/assets/` con suavizado anisotrópico máximo y colorSpace configurable. */
export function loadPlanetaryTexture(
  loader: THREE.TextureLoader,
  fileName: string,
  maxAnisotropy: number,
  srgb: boolean,
): THREE.Texture {
  const texture = loader.load(`/api/assets/${fileName}`);
  texture.colorSpace = srgb ? THREE.SRGBColorSpace : THREE.NoColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = Math.min(16, Math.max(1, maxAnisotropy));
  return texture;
}

/**
 * Genera una textura procedural repetible de micro-regolito lunar (celdas Voronoi,
 * grano mineral y ~650 micro-cráteres multiescala sin costuras) para Detail Mapping.
 */
export function createRegolithMicroTexture(size = 512): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.fillStyle = '#808080';
    ctx.fillRect(0, 0, size, size);

    const rand = createSeededRandom(90421);
    const cellGrid = 16;
    const cellPointsX = new Float32Array(cellGrid * cellGrid);
    const cellPointsY = new Float32Array(cellGrid * cellGrid);
    for (let cy = 0; cy < cellGrid; cy++) {
      for (let cx = 0; cx < cellGrid; cx++) {
        const idx = cy * cellGrid + cx;
        cellPointsX[idx] = cx + 0.15 + rand() * 0.7;
        cellPointsY[idx] = cy + 0.15 + rand() * 0.7;
      }
    }

    const imgData = ctx.getImageData(0, 0, size, size);
    const data = imgData.data;

    for (let y = 0; y < size; y++) {
      const gy = (y / size) * cellGrid;
      const baseCy = Math.floor(gy);
      for (let x = 0; x < size; x++) {
        const gx = (x / size) * cellGrid;
        const baseCx = Math.floor(gx);

        let d1 = 9.0;
        let d2 = 9.0;
        for (let oy = -1; oy <= 1; oy++) {
          const wy = (baseCy + oy + cellGrid) % cellGrid;
          const wrapOffsetY = baseCy + oy - wy;
          for (let ox = -1; ox <= 1; ox++) {
            const wx = (baseCx + ox + cellGrid) % cellGrid;
            const wrapOffsetX = baseCx + ox - wx;
            const cIdx = wy * cellGrid + wx;
            const px = cellPointsX[cIdx] + wrapOffsetX;
            const py = cellPointsY[cIdx] + wrapOffsetY;
            const dist = Math.hypot(px - gx, py - gy);
            if (dist < d1) {
              d2 = d1;
              d1 = dist;
            } else if (dist < d2) {
              d2 = dist;
            }
          }
        }

        const edge = clamp((d2 - d1) * 1.4, 0, 1);
        const fineGrain = (rand() - 0.5) * 32;
        const val = Math.round(clamp(108 + edge * 38 + fineGrain, 30, 235));
        const pIdx = (y * size + x) * 4;
        data[pIdx] = val;
        data[pIdx + 1] = val;
        data[pIdx + 2] = val;
        data[pIdx + 3] = 255;
      }
    }
    ctx.putImageData(imgData, 0, 0);

    // ~650 micro-cráteres de impacto multiescala sin costuras en bordes
    for (let i = 0; i < 650; i++) {
      const cx = rand() * size;
      const cy = rand() * size;
      const r = 1.0 + Math.pow(rand(), 1.8) * 10.5;

      for (const ox of [-size, 0, size]) {
        for (const oy of [-size, 0, size]) {
          const px = cx + ox;
          const py = cy + oy;
          if (px + r < 0 || px - r > size || py + r < 0 || py - r > size) {
            continue;
          }
          const grad = ctx.createRadialGradient(px, py, r * 0.08, px, py, r);
          grad.addColorStop(0, 'rgba(32, 32, 34, 0.56)');
          grad.addColorStop(0.72, 'rgba(92, 94, 98, 0.28)');
          grad.addColorStop(0.9, 'rgba(218, 220, 226, 0.42)');
          grad.addColorStop(1, 'rgba(128, 128, 128, 0)');
          ctx.fillStyle = grad;
          ctx.beginPath();
          ctx.arc(px, py, r, 0, Math.PI * 2);
          ctx.fill();
        }
      }
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.RepeatWrapping;
  texture.repeat.set(16, 16);
  texture.anisotropy = 16;
  return texture;
}

/**
 * Construye el material PBR lunar con corrección acromática real (mares gris carbón,
 * tierras altas gris plata nítido) y Detail Mapping procedural Voronoi multiescala que se
 * intensifica dinámicamente al acercar la cámara.
 */
export function createLunarSurfaceMaterial(
  colorTex: THREE.Texture,
  bumpTex: THREE.Texture,
  detailTex: THREE.Texture,
  withDisplacement: boolean,
): LunarSurfaceMaterialHandle {
  const detailUniforms = {
    uDetailMap: { value: detailTex },
    uDetailStrength: { value: 0.3 },
    uDimFactor: { value: 1.0 },
  };

  const material = new THREE.MeshStandardMaterial({
    map: colorTex,
    bumpMap: bumpTex,
    bumpScale: withDisplacement ? 0.052 : 0.032,
    displacementMap: withDisplacement ? bumpTex : null,
    displacementScale: withDisplacement ? 0.042 : 0,
    displacementBias: withDisplacement ? -0.02 : 0,
    roughness: 0.95,
    metalness: 0.0,
  });

  material.customProgramCacheKey = () =>
    withDisplacement ? 'lunar-surface-detail-v6-disp' : 'lunar-surface-detail-v6-nodisp';

  material.onBeforeCompile = (shader) => {
    shader.uniforms.uDetailMap = detailUniforms.uDetailMap;
    shader.uniforms.uDetailStrength = detailUniforms.uDetailStrength;
    shader.uniforms.uDimFactor = detailUniforms.uDimFactor;

    shader.fragmentShader = shader.fragmentShader
      .replace(
        '#include <map_pars_fragment>',
        `#include <map_pars_fragment>
        uniform sampler2D uDetailMap;
        uniform float uDetailStrength;
        uniform float uDimFactor;

        float lunarHash21( vec2 p ) {
          p = fract( p * vec2( 123.34, 456.21 ) );
          p += dot( p, p + 45.32 );
          return fract( p.x * p.y );
        }

        float lunarValueNoise( vec2 p ) {
          vec2 i = floor( p );
          vec2 f = fract( p );
          vec2 u = f * f * ( 3.0 - 2.0 * f );
          float a = lunarHash21( i );
          float b = lunarHash21( i + vec2( 1.0, 0.0 ) );
          float c = lunarHash21( i + vec2( 0.0, 1.0 ) );
          float d = lunarHash21( i + vec2( 1.0, 1.0 ) );
          return mix( mix( a, b, u.x ), mix( c, d, u.x ), u.y );
        }

        float lunarVoronoiCrater( vec2 p, vec2 period ) {
          vec2 n = floor( p );
          vec2 f = fract( p );
          float minDist = 1.0;
          for ( int y = -1; y <= 1; y++ ) {
            for ( int x = -1; x <= 1; x++ ) {
              vec2 neighbor = vec2( float( x ), float( y ) );
              vec2 cell = mod( mod( n + neighbor, period ) + period, period );
              float h1 = lunarHash21( cell );
              float h2 = lunarHash21( cell + vec2( 17.13, 31.71 ) );
              vec2 pt = neighbor + vec2( h1, h2 ) * 0.78 + 0.11 - f;
              minDist = min( minDist, length( pt ) );
            }
          }
          float bowl = smoothstep( 0.0, 0.38, minDist );
          float rim = smoothstep( 0.28, 0.44, minDist ) * ( 1.0 - smoothstep( 0.44, 0.64, minDist ) ) * 0.28;
          return clamp( bowl * 0.72 + rim, 0.0, 1.0 );
        }

        float lunarMicroRelief( vec2 uv, float strength ) {
          float tex1 = texture2D( uDetailMap, uv * vec2( 140.0, 70.0 ) ).r;
          float tex2 = texture2D( uDetailMap, uv * vec2( 420.0, 210.0 ) ).r;
          float vMed = lunarVoronoiCrater( uv * vec2( 480.0, 240.0 ), vec2( 480.0, 240.0 ) );
          float vFine = lunarVoronoiCrater( uv * vec2( 1440.0, 720.0 ), vec2( 1440.0, 720.0 ) );
          float grain = lunarValueNoise( uv * vec2( 3800.0, 1900.0 ) );

          float wClose = smoothstep( 0.25, 0.85, strength );
          float wUltra = smoothstep( 0.45, 0.98, strength );
          return tex1 * 0.35 + tex2 * 0.25 * wClose + vMed * 0.42 * wClose + vFine * 0.38 * wUltra + grain * 0.28 * wUltra;
        }`,
      )
      .replace(
        '#include <map_fragment>',
        `#include <map_fragment>
        #ifdef USE_MAP
          float rawLuma = dot( diffuseColor.rgb, vec3( 0.299, 0.587, 0.114 ) );
          float perceptualLuma = pow( clamp( rawLuma, 0.0001, 1.0 ), 1.0 / 2.2 );
          float macroElev = 0.5;
          #ifdef USE_BUMPMAP
            macroElev = texture2D( bumpMap, vBumpMapUv ).r;
          #endif
          float lunarContrast = smoothstep( 0.22, 0.82, perceptualLuma );
          lunarContrast = mix( lunarContrast, lunarContrast * lunarContrast * ( 3.0 - 2.0 * lunarContrast ), 0.65 );

          // Albedo acromático calibrado: mares carbón profundo -> tierras altas plata sin saturar blancos
          vec3 mareCharcoal = vec3( 0.018, 0.020, 0.024 );
          vec3 highlandSilver = vec3( 0.34, 0.36, 0.39 );
          vec3 baseAlbedo = mix( mareCharcoal, highlandSilver, lunarContrast );
          baseAlbedo *= ( 0.78 + 0.38 * macroElev );

          float microNorm = lunarMicroRelief( vMapUv, uDetailStrength );
          float wClose = smoothstep( 0.25, 0.85, uDetailStrength );
          float microCenter = 0.35 * 0.5 + 0.25 * wClose * 0.5 + 0.42 * wClose * 0.55;
          float microShade = ( microNorm - microCenter ) * ( 0.38 + 0.95 * uDetailStrength );
          diffuseColor.rgb = clamp( baseAlbedo * ( 1.0 + microShade ), 0.008, 0.78 );
        #endif`,
      )
      .replace(
        '#include <normal_fragment_maps>',
        `#ifdef USE_NORMALMAP_OBJECTSPACE
          normal = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;
          #ifdef FLIP_SIDED
            normal = - normal;
          #endif
          #ifdef DOUBLE_SIDED
            normal = normal * faceDirection;
          #endif
          normal = normalize( normalMatrix * normal );
        #elif defined( USE_NORMALMAP_TANGENTSPACE )
          vec3 mapN = texture2D( normalMap, vNormalMapUv ).xyz * 2.0 - 1.0;
          #if defined( USE_PACKED_NORMALMAP )
            mapN = vec3( mapN.xy, sqrt( saturate( 1.0 - dot( mapN.xy, mapN.xy ) ) ) );
          #endif
          mapN.xy *= normalScale;
          normal = normalize( tbn * mapN );
        #elif defined( USE_BUMPMAP )
          vec2 dHdxyBase = dHdxy_fwd();
          #ifdef USE_MAP
            vec2 dSTdxDet = dFdx( vBumpMapUv );
            vec2 dSTdyDet = dFdy( vBumpMapUv );
            float h0 = lunarMicroRelief( vBumpMapUv, uDetailStrength );
            float hx = lunarMicroRelief( vBumpMapUv + dSTdxDet, uDetailStrength );
            float hy = lunarMicroRelief( vBumpMapUv + dSTdyDet, uDetailStrength );
            float microBumpScale = 0.18 * ( 0.30 + 0.70 * uDetailStrength );
            dHdxyBase += vec2( hx - h0, hy - h0 ) * microBumpScale;
          #endif
          normal = perturbNormalArb( - vViewPosition, normal, dHdxyBase, faceDirection );
        #endif`,
      )
      .replace(
        '#include <lights_fragment_end>',
        `#include <lights_fragment_end>
        reflectedLight.directDiffuse *= uDimFactor;
        reflectedLight.indirectDiffuse *= ( 0.45 + 0.55 * uDimFactor );

        // Visibilidad sutil de cara oscura (Earthshine + Rim Light en el limbo nocturno)
        vec3 viewDirFrag = normalize( vViewPosition );
        float ndotvMoon = clamp( dot( normal, viewDirFrag ), 0.0, 1.0 );
        float rimFactor = pow( 1.0 - ndotvMoon, 2.8 );
        float directLum = dot( reflectedLight.directDiffuse, vec3( 0.333 ) );
        float nightMask = 1.0 - smoothstep( 0.002, 0.045, directLum );

        float earthBounceFacing = 0.55 + 0.45 * clamp( normal.z * 0.6 + normal.x * 0.4, -1.0, 1.0 );
        vec3 earthshineRadiance = diffuseColor.rgb * vec3( 0.11, 0.125, 0.155 ) * earthBounceFacing * nightMask;
        vec3 rimRadiance = vec3( 0.048, 0.058, 0.075 ) * rimFactor * ( 0.25 + 0.75 * nightMask );
        reflectedLight.indirectDiffuse += ( earthshineRadiance + rimRadiance ) * uDimFactor;`,
      );
  };

  return {
    material,
    setCameraDistance: (distance: number): void => {
      const closeness = clamp((4.2 - distance) / (4.2 - 1.72), 0, 1);
      detailUniforms.uDetailStrength.value = 0.25 + 0.75 * Math.pow(closeness, 0.85);
    },
    setDimFactor: (factor: number): void => {
      detailUniforms.uDimFactor.value = clamp(factor, 0.15, 1.0);
    },
  };
}

/** Textura radial circular suave para estrellas espectrales sin artefactos cuadrados. */
export function createStarSpriteTexture(size = 64): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const c = size / 2;
    const grad = ctx.createRadialGradient(c, c, 0, c, c, c);
    grad.addColorStop(0, 'rgba(255, 255, 255, 1)');
    grad.addColorStop(0.18, 'rgba(255, 255, 255, 0.9)');
    grad.addColorStop(0.45, 'rgba(210, 228, 255, 0.25)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/**
 * Genera una textura limpia de retículo de telemetría aeroespacial con centro despejado
 * para marcar sitios de alunizaje sin tapar el relieve de cráteres subyacente.
 */
export function createTelemetryReticleTexture(size = 256): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const c = size / 2;
    ctx.clearRect(0, 0, size, size);
    ctx.strokeStyle = 'rgba(255, 255, 255, 0.95)';
    ctx.fillStyle = 'rgba(255, 255, 255, 0.95)';

    // Anillo principal fino con centro completamente abierto
    ctx.lineWidth = Math.max(2, size * 0.014);
    ctx.beginPath();
    ctx.arc(c, c, size * 0.34, 0, Math.PI * 2);
    ctx.stroke();

    // 4 arcos exteriores de precisión en cuadrantes
    ctx.lineWidth = Math.max(1.5, size * 0.01);
    const arcOffsets = [0, Math.PI * 0.5, Math.PI, Math.PI * 1.5];
    for (const a of arcOffsets) {
      ctx.beginPath();
      ctx.arc(c, c, size * 0.43, a + 0.18, a + Math.PI * 0.5 - 0.18);
      ctx.stroke();
    }

    // 4 marcas de mira telescópica dejando el núcleo visual despejado
    ctx.lineWidth = Math.max(2, size * 0.014);
    const inner = size * 0.18;
    const outer = size * 0.47;
    const ticks: Array<[number, number, number, number]> = [
      [c, c - outer, c, c - inner],
      [c, c + inner, c, c + outer],
      [c - outer, c, c - inner, c],
      [c + inner, c, c + outer, c],
    ];
    for (const [x1, y1, x2, y2] of ticks) {
      ctx.beginPath();
      ctx.moveTo(x1, y1);
      ctx.lineTo(x2, y2);
      ctx.stroke();
    }

    // Micro-punto central discreto (coordenada exacta)
    ctx.beginPath();
    ctx.arc(c, c, Math.max(2, size * 0.014), 0, Math.PI * 2);
    ctx.fill();
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.anisotropy = 8;
  return texture;
}

/**
 * Genera un mapa celeste nítido 2K (2048x1024) sin compresión JPEG:
 * fondo espacial profundo, banda sutil y oscura de la Vía Láctea con polvo interestelar
 * y 4,500 estrellas puntuales de alta precisión.
 */
export function createHighResMilkyWayTexture(
  width = 2048,
  height = 1024,
  maxAnisotropy = 16,
): THREE.Texture {
  if (typeof document === 'undefined') {
    const fallback = new THREE.DataTexture(new Uint8Array([2, 3, 6, 255]), 1, 1);
    fallback.needsUpdate = true;
    return fallback;
  }

  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    ctx.fillStyle = '#010205';
    ctx.fillRect(0, 0, width, height);

    const rand = createSeededRandom(42027);
    const midY = height * 0.5;

    // Banda galáctica tenue y oscura (sin aspecto lechoso o pixelado)
    const bandGrad = ctx.createLinearGradient(0, midY - height * 0.22, 0, midY + height * 0.22);
    bandGrad.addColorStop(0, 'rgba(1, 2, 5, 0)');
    bandGrad.addColorStop(0.32, 'rgba(13, 19, 34, 0.26)');
    bandGrad.addColorStop(0.5, 'rgba(22, 30, 52, 0.34)');
    bandGrad.addColorStop(0.68, 'rgba(13, 19, 34, 0.26)');
    bandGrad.addColorStop(1, 'rgba(1, 2, 5, 0)');
    ctx.fillStyle = bandGrad;
    ctx.fillRect(0, midY - height * 0.24, width, height * 0.48);

    // Nubes estelares difusas sutiles y filamentos de polvo cósmico oscuro
    for (let i = 0; i < 64; i++) {
      const cx = rand() * width;
      const cy = midY + (rand() - 0.5) * height * 0.16;
      const rx = 60 + rand() * 190;
      const ry = 18 + rand() * 52;
      const isDustLane = i % 3 === 0;
      const grad = ctx.createRadialGradient(cx, cy, ry * 0.1, cx, cy, rx);
      if (isDustLane) {
        grad.addColorStop(0, 'rgba(1, 2, 4, 0.65)');
        grad.addColorStop(1, 'rgba(1, 2, 4, 0)');
      } else {
        grad.addColorStop(0, 'rgba(34, 46, 74, 0.14)');
        grad.addColorStop(1, 'rgba(10, 15, 28, 0)');
      }
      ctx.fillStyle = grad;
      ctx.save();
      ctx.translate(cx, cy);
      ctx.scale(1, ry / rx);
      ctx.beginPath();
      ctx.arc(0, 0, rx, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }

    // 4,500 estrellas puntuales nítidas concentradas suavemente hacia el plano galáctico
    const starColors = ['#a6c2ff', '#dde8ff', '#ffffff', '#fff3d8', '#ffd8ad'];
    for (let i = 0; i < 4500; i++) {
      const x = rand() * width;
      const inBand = rand() < 0.58;
      const gaussianY = ((rand() + rand() + rand()) / 3 - 0.5) * 0.34;
      const y = inBand ? clamp(midY + gaussianY * height, 4, height - 4) : rand() * height;
      const lum = 0.22 + Math.pow(rand(), 2.4) * 0.78;
      const radius = rand() < 0.08 ? 1.05 : rand() < 0.32 ? 0.75 : 0.48;
      ctx.globalAlpha = lum;
      ctx.fillStyle = starColors[Math.floor(rand() * starColors.length)];
      ctx.beginPath();
      ctx.arc(x, y, radius, 0, Math.PI * 2);
      ctx.fill();
    }
    ctx.globalAlpha = 1.0;
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  texture.wrapS = THREE.RepeatWrapping;
  texture.wrapT = THREE.ClampToEdgeWrapping;
  texture.anisotropy = Math.min(16, Math.max(1, maxAnisotropy));
  return texture;
}

/** Textura HDR procedural de corona solar con rayos de difracción suaves. */
export function createSolarCoronaTexture(size = 512): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const c = size / 2;
    const grad = ctx.createRadialGradient(c, c, size * 0.04, c, c, c);
    grad.addColorStop(0, 'rgba(255, 255, 250, 1.0)');
    grad.addColorStop(0.14, 'rgba(255, 240, 198, 0.9)');
    grad.addColorStop(0.32, 'rgba(255, 192, 92, 0.42)');
    grad.addColorStop(0.58, 'rgba(255, 134, 42, 0.12)');
    grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
    ctx.fillStyle = grad;
    ctx.fillRect(0, 0, size, size);

    // Rayos sutiles de difracción óptica de corona
    ctx.save();
    ctx.translate(c, c);
    const rayAngles = [0.08, 0.72, 1.54, 2.28, 3.22, 4.02, 4.78, 5.55];
    for (let i = 0; i < rayAngles.length; i++) {
      ctx.save();
      ctx.rotate(rayAngles[i]);
      const rayGrad = ctx.createLinearGradient(0, -size * 0.45, 0, size * 0.45);
      rayGrad.addColorStop(0, 'rgba(255, 210, 140, 0)');
      rayGrad.addColorStop(0.5, 'rgba(255, 236, 185, 0.18)');
      rayGrad.addColorStop(1, 'rgba(255, 210, 140, 0)');
      ctx.fillStyle = rayGrad;
      ctx.beginPath();
      ctx.ellipse(0, 0, i % 2 === 0 ? 5 : 3, size * 0.44, 0, 0, Math.PI * 2);
      ctx.fill();
      ctx.restore();
    }
    ctx.restore();
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/** Texturas sutiles de destello óptico (lens flare) anamórfico/hexagonal. */
export function createLensFlareTexture(
  kind: 'ring' | 'orb',
  size = 256,
): THREE.CanvasTexture {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  const ctx = canvas.getContext('2d');

  if (ctx) {
    const c = size / 2;
    if (kind === 'ring') {
      const grad = ctx.createRadialGradient(c, c, c * 0.48, c, c, c * 0.94);
      grad.addColorStop(0, 'rgba(120, 195, 255, 0)');
      grad.addColorStop(0.45, 'rgba(130, 200, 255, 0.22)');
      grad.addColorStop(0.75, 'rgba(255, 200, 140, 0.16)');
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, size, size);
    } else {
      const grad = ctx.createRadialGradient(c, c, 0, c, c, c * 0.9);
      grad.addColorStop(0, 'rgba(255, 238, 196, 0.72)');
      grad.addColorStop(0.42, 'rgba(255, 190, 110, 0.24)');
      grad.addColorStop(1, 'rgba(0, 0, 0, 0)');
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, size, size);
    }
  }

  const texture = new THREE.CanvasTexture(canvas);
  texture.colorSpace = THREE.SRGBColorSpace;
  return texture;
}

/**
 * Shader atmosférico de dispersión Rayleigh (efecto Fresnel en el limbo terrestre)
 * modulado por el terminador día/noche según la dirección real del Sol.
 */
export function createEarthFresnelMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uSunDir: { value: new THREE.Vector3(1, 0.2, 0.5).normalize() },
    },
    vertexShader: `
      varying vec3 vNormalWorld;
      varying vec3 vViewDirWorld;

      void main() {
        vec4 worldPos = modelMatrix * vec4(position, 1.0);
        vNormalWorld = normalize(mat3(modelMatrix) * normal);
        vViewDirWorld = normalize(cameraPosition - worldPos.xyz);
        gl_Position = projectionMatrix * viewMatrix * worldPos;
      }
    `,
    fragmentShader: `
      uniform vec3 uSunDir;
      varying vec3 vNormalWorld;
      varying vec3 vViewDirWorld;

      void main() {
        vec3 n = normalize(vNormalWorld);
        vec3 v = normalize(vViewDirWorld);
        float ndotv = clamp(dot(n, v), 0.0, 1.0);
        float fresnel = pow(1.0 - ndotv, 2.9);
        float sunFacing = smoothstep(-0.35, 0.55, dot(n, normalize(uSunDir)));

        vec3 dayGlow = vec3(0.32, 0.68, 1.0);
        vec3 twilightGlow = vec3(0.11, 0.28, 0.65);
        vec3 color = mix(twilightGlow, dayGlow, sunFacing);
        float alpha = fresnel * (0.24 + 0.76 * sunFacing);

        gl_FragColor = vec4(color, alpha);
      }
    `,
    transparent: true,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    side: THREE.FrontSide,
  });
}

/** Shader de fotosfera solar con oscurecimiento de limbo (limb darkening) y granulación suave. */
export function createSunPhotosphereMaterial(): THREE.ShaderMaterial {
  return new THREE.ShaderMaterial({
    uniforms: {
      uTime: { value: 0 },
      uIntensity: { value: 1.0 },
    },
    vertexShader: `
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      varying vec3 vObjPos;

      void main() {
        vObjPos = position;
        vec4 mvPosition = modelViewMatrix * vec4(position, 1.0);
        vViewPos = -mvPosition.xyz;
        vNormalView = normalize(normalMatrix * normal);
        gl_Position = projectionMatrix * mvPosition;
      }
    `,
    fragmentShader: `
      uniform float uTime;
      uniform float uIntensity;
      varying vec3 vNormalView;
      varying vec3 vViewPos;
      varying vec3 vObjPos;

      void main() {
        vec3 n = normalize(vNormalView);
        vec3 v = normalize(vViewPos);
        float mu = clamp(dot(n, v), 0.0, 1.0);

        float wave = sin(vObjPos.x * 16.0 + uTime * 0.9) *
                     cos(vObjPos.y * 16.0 - uTime * 0.7) *
                     sin(vObjPos.z * 16.0 + uTime * 0.5);
        float limb = clamp(pow(mu, 0.48) + wave * 0.035, 0.0, 1.0);

        vec3 edgeColor = vec3(1.0, 0.42, 0.05);
        vec3 midColor = vec3(1.0, 0.82, 0.34);
        vec3 coreColor = vec3(1.0, 0.99, 0.94);

        vec3 base = mix(edgeColor, midColor, smoothstep(0.0, 0.55, limb));
        base = mix(base, coreColor, smoothstep(0.45, 1.0, limb));
        gl_FragColor = vec4(base * (1.05 + 0.45 * uIntensity), 1.0);
      }
    `,
  });
}

/** Construye la Tierra fotorrealista con Blue Marble, relieve, especular oceánico, nubes con sombra y atmósfera Fresnel. */
export function createPhotorealisticEarth(
  radius: number,
  loader: THREE.TextureLoader,
  maxAnisotropy: number,
): PhotorealisticEarthHandle {
  const group = new THREE.Group();

  const blueMarbleTex = loadPlanetaryTexture(loader, 'earth_bluemarble.jpg', maxAnisotropy, true);
  const normalTex = loadPlanetaryTexture(loader, 'earth_normal.jpg', maxAnisotropy, false);
  const specularTex = loadPlanetaryTexture(loader, 'earth_specular.jpg', maxAnisotropy, false);
  const cloudsTex = loadPlanetaryTexture(loader, 'earth_clouds.png', maxAnisotropy, false);

  const sphereGeo = new THREE.SphereGeometry(radius, 96, 64);
  const surfaceMat = new THREE.MeshPhongMaterial({
    map: blueMarbleTex,
    normalMap: normalTex,
    normalScale: new THREE.Vector2(1.05, 1.05),
    specularMap: specularTex,
    specular: new THREE.Color('#78c6ff'),
    shininess: 36,
  });
  const surfaceMesh = new THREE.Mesh(sphereGeo, surfaceMat);
  surfaceMesh.rotation.y = -Math.PI * 0.72;
  group.add(surfaceMesh);

  // Capa interna sutil que simula la sombra proyectada de las nubes sobre continentes y océanos
  const cloudShadowMat = new THREE.MeshBasicMaterial({
    color: '#020612',
    alphaMap: cloudsTex,
    transparent: true,
    opacity: 0.34,
    depthWrite: false,
  });
  const cloudShadowMesh = new THREE.Mesh(
    new THREE.SphereGeometry(radius * 1.005, 64, 48),
    cloudShadowMat,
  );
  cloudShadowMesh.rotation.y = -Math.PI * 0.72 - 0.018;
  group.add(cloudShadowMesh);

  // Capa de nubes separada
  const cloudsMat = new THREE.MeshPhongMaterial({
    color: '#ffffff',
    alphaMap: cloudsTex,
    transparent: true,
    opacity: 0.92,
    depthWrite: false,
    shininess: 4,
  });
  const cloudsMesh = new THREE.Mesh(
    new THREE.SphereGeometry(radius * 1.015, 64, 48),
    cloudsMat,
  );
  cloudsMesh.rotation.y = -Math.PI * 0.72;
  group.add(cloudsMesh);

  // Halo atmosférico azulado (Fresnel)
  const atmosphereMat = createEarthFresnelMaterial();
  const atmosphereMesh = new THREE.Mesh(
    new THREE.SphereGeometry(radius * 1.068, 64, 48),
    atmosphereMat,
  );
  group.add(atmosphereMesh);

  return { group, cloudsMesh, cloudShadowMesh, atmosphereMat };
}

/** Construye el Sol con fotosfera, corona radial y sprites de lens flare sutiles. */
export function createPhotorealisticSun(coreRadius: number): PhotorealisticSunHandle {
  const group = new THREE.Group();

  const photosphereMat = createSunPhotosphereMaterial();
  const coreMesh = new THREE.Mesh(
    new THREE.SphereGeometry(coreRadius, 40, 32),
    photosphereMat,
  );
  group.add(coreMesh);

  const coronaTex = createSolarCoronaTexture(512);
  const coronaMat = new THREE.SpriteMaterial({
    map: coronaTex,
    color: '#fff2d6',
    transparent: true,
    opacity: 0.95,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
    depthTest: true,
  });
  const coronaSprite = new THREE.Sprite(coronaMat);
  coronaSprite.scale.setScalar(coreRadius * 5.6);
  group.add(coronaSprite);

  const ringTex = createLensFlareTexture('ring', 256);
  const orbTex = createLensFlareTexture('orb', 256);

  const flareSpecs = [
    { tex: orbTex, scale: coreRadius * 2.2, opacity: 0.24, color: '#ffe4b5' },
    { tex: ringTex, scale: coreRadius * 3.1, opacity: 0.16, color: '#9ad0ff' },
    { tex: orbTex, scale: coreRadius * 1.25, opacity: 0.18, color: '#ffd08a' },
  ];

  const flareSprites = flareSpecs.map((spec) => {
    const sprite = new THREE.Sprite(
      new THREE.SpriteMaterial({
        map: spec.tex,
        color: spec.color,
        transparent: true,
        opacity: spec.opacity,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        depthTest: false,
      }),
    );
    sprite.scale.setScalar(spec.scale);
    return sprite;
  });

  return { group, coreMesh, photosphereMat, coronaSprite, flareSprites };
}

/** Construye el entorno de espacio profundo: skybox procedural nítido 2K + 3,200 estrellas espectrales. */
export function createDeepSpaceField(
  _loader: THREE.TextureLoader,
  maxAnisotropy: number,
): DeepSpaceHandle {
  const group = new THREE.Group();

  const milkyWayTex = createHighResMilkyWayTexture(2048, 1024, maxAnisotropy);
  const skyboxMat = new THREE.MeshBasicMaterial({
    map: milkyWayTex,
    color: '#d8e2f0',
    side: THREE.BackSide,
    depthWrite: false,
  });
  const skyboxMesh = new THREE.Mesh(new THREE.SphereGeometry(72, 64, 40), skyboxMat);
  skyboxMesh.rotation.z = 0.42;
  group.add(skyboxMesh);

  const starCount = 3200;
  const positions = new Float32Array(starCount * 3);
  const colors = new Float32Array(starCount * 3);
  const rand = createSeededRandom(1337);

  const spectralPalette = [
    new THREE.Color('#9bb8ff'), // O/B azuladas
    new THREE.Color('#dbe8ff'), // A blanco-azulado
    new THREE.Color('#f8faff'), // F blanco
    new THREE.Color('#fff1cc'), // G solar
    new THREE.Color('#ffd09b'), // K/M cálidas
  ];

  for (let i = 0; i < starCount; i++) {
    const theta = rand() * Math.PI * 2;
    const phi = Math.acos(2 * rand() - 1);
    const r = 46 + rand() * 18;

    positions[i * 3] = r * Math.sin(phi) * Math.cos(theta);
    positions[i * 3 + 1] = r * Math.cos(phi);
    positions[i * 3 + 2] = r * Math.sin(phi) * Math.sin(theta);

    const tint = spectralPalette[Math.floor(rand() * spectralPalette.length)];
    const brightness = 0.48 + Math.pow(rand(), 1.5) * 0.52;
    colors[i * 3] = tint.r * brightness;
    colors[i * 3 + 1] = tint.g * brightness;
    colors[i * 3 + 2] = tint.b * brightness;
  }

  const starGeo = new THREE.BufferGeometry();
  starGeo.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  starGeo.setAttribute('color', new THREE.BufferAttribute(colors, 3));

  const starMat = new THREE.PointsMaterial({
    map: createStarSpriteTexture(64),
    size: 0.19,
    sizeAttenuation: true,
    vertexColors: true,
    transparent: true,
    opacity: 0.94,
    blending: THREE.AdditiveBlending,
    depthWrite: false,
  });

  group.add(new THREE.Points(starGeo, starMat));
  return { group, skyboxMesh };
}

function catmullRom1D(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

/** Muestrea suavemente la grilla LOLA mediante interpolación bicúbica Catmull-Rom acotada. */
export function sampleLolaElevationSmooth(
  elevationsM: readonly (readonly number[])[],
  rowFloat: number,
  colFloat: number,
): number {
  const maxR = elevationsM.length - 1;
  const maxC = (elevationsM[0]?.length ?? 1) - 1;
  const r1 = Math.floor(clamp(rowFloat, 0, maxR));
  const c1 = Math.floor(clamp(colFloat, 0, maxC));
  const tr = clamp(rowFloat - r1, 0, 1);
  const tc = clamp(colFloat - c1, 0, 1);

  const rowValues: number[] = [];
  let localMin = Infinity;
  let localMax = -Infinity;

  for (let dr = -1; dr <= 2; dr++) {
    const rr = clamp(r1 + dr, 0, maxR);
    const v0 = elevationsM[rr][clamp(c1 - 1, 0, maxC)];
    const v1 = elevationsM[rr][c1];
    const v2 = elevationsM[rr][clamp(c1 + 1, 0, maxC)];
    const v3 = elevationsM[rr][clamp(c1 + 2, 0, maxC)];
    if (dr === 0 || dr === 1) {
      localMin = Math.min(localMin, v1, v2);
      localMax = Math.max(localMax, v1, v2);
    }
    rowValues.push(catmullRom1D(v0, v1, v2, v3, tc));
  }

  const interpolated = catmullRom1D(
    rowValues[0],
    rowValues[1],
    rowValues[2],
    rowValues[3],
    tr,
  );
  return clamp(interpolated, localMin, localMax);
}

/**
 * Construye la malla topográfica LOLA DEM con subdivisión configurable para niveles LOD,
 * UVs normalizadas y paleta mineral realista de regolito lunar (sin rejillas artificiales).
 */
export function buildSubdividedLolaGeometry(
  sample: LolaDemSample,
  centerLatDeg: number,
  centerLonDeg: number,
  subdivision: number,
  mapPoint: LolaPointMapper,
): THREE.BufferGeometry {
  const baseRows = sample.gridRows;
  const baseCols = sample.gridCols;
  const rows = (baseRows - 1) * subdivision + 1;
  const cols = (baseCols - 1) * subdivision + 1;
  const vertexCount = rows * cols;

  const positions = new Float32Array(vertexCount * 3);
  const colors = new Float32Array(vertexCount * 3);
  const uvs = new Float32Array(vertexCount * 2);
  const elevSpan = Math.max(1, sample.maxElevationM - sample.minElevationM);

  const floorBasalt = new THREE.Color('#1d1f23');
  const dustMid = new THREE.Color('#6b7078');
  const rimAnorthosite = new THREE.Color('#e0e4ec');
  const tmpColor = new THREE.Color();

  for (let r = 0; r < rows; r++) {
    const rFloat = r / subdivision;
    for (let c = 0; c < cols; c++) {
      const cFloat = c / subdivision;
      const idx = r * cols + c;
      const elev = sampleLolaElevationSmooth(sample.elevationsM, rFloat, cFloat);
      const world = mapPoint(rFloat, cFloat, elev, sample, centerLatDeg, centerLonDeg);

      positions[idx * 3] = world.x;
      positions[idx * 3 + 1] = world.y;
      positions[idx * 3 + 2] = world.z;

      uvs[idx * 2] = c / Math.max(1, cols - 1);
      uvs[idx * 2 + 1] = 1 - r / Math.max(1, rows - 1);

      const t = clamp((elev - sample.minElevationM) / elevSpan, 0, 1);
      if (t < 0.5) {
        tmpColor.lerpColors(floorBasalt, dustMid, t * 2);
      } else {
        tmpColor.lerpColors(dustMid, rimAnorthosite, (t - 0.5) * 2);
      }
      colors[idx * 3] = tmpColor.r;
      colors[idx * 3 + 1] = tmpColor.g;
      colors[idx * 3 + 2] = tmpColor.b;
    }
  }

  const indices: number[] = [];
  for (let r = 0; r < rows - 1; r++) {
    for (let c = 0; c < cols - 1; c++) {
      const a = r * cols + c;
      const b = a + 1;
      const d = (r + 1) * cols + c;
      const e = d + 1;
      indices.push(a, d, b, b, d, e);
    }
  }

  const geometry = new THREE.BufferGeometry();
  geometry.setAttribute('position', new THREE.BufferAttribute(positions, 3));
  geometry.setAttribute('color', new THREE.BufferAttribute(colors, 3));
  geometry.setAttribute('uv', new THREE.BufferAttribute(uvs, 2));
  geometry.setIndex(indices);
  geometry.computeVertexNormals();
  return geometry;
}

export interface LolaScannerStageHandle {
  readonly group: THREE.Group;
  readonly baseY: number;
}

/**
 * Construye el bloque estratigráfico 3D de Relieve LOLA (80 m/px) conectado mediante un marco
 * de escaneo luminoso sobre el Polo Sur lunar y líneas de proyección/lupa holográfica.
 */
export function buildLolaScannerStage(
  sample: LolaDemSample,
  centerLatDeg: number,
  centerLonDeg: number,
  subdivision: number,
  mapPoint: LolaPointMapper,
  moonApexY = -1.92,
): LolaScannerStageHandle {
  const group = new THREE.Group();
  const baseRows = sample.gridRows;
  const baseCols = sample.gridCols;
  const rows = (baseRows - 1) * subdivision + 1;
  const cols = (baseCols - 1) * subdivision + 1;

  const sampleEdgePoint = (rIdx: number, cIdx: number): THREE.Vector3 => {
    const rFloat = rIdx / subdivision;
    const cFloat = cIdx / subdivision;
    const elev = sampleLolaElevationSmooth(sample.elevationsM, rFloat, cFloat);
    const pt = mapPoint(rFloat, cFloat, elev, sample, centerLatDeg, centerLonDeg);
    return new THREE.Vector3(pt.x, pt.y, pt.z);
  };

  const northEdge: THREE.Vector3[] = [];
  const eastEdge: THREE.Vector3[] = [];
  const southEdge: THREE.Vector3[] = [];
  const westEdge: THREE.Vector3[] = [];

  for (let c = 0; c < cols; c++) {
    northEdge.push(sampleEdgePoint(0, c));
  }
  for (let r = 0; r < rows; r++) {
    eastEdge.push(sampleEdgePoint(r, cols - 1));
  }
  for (let c = cols - 1; c >= 0; c--) {
    southEdge.push(sampleEdgePoint(rows - 1, c));
  }
  for (let r = rows - 1; r >= 0; r--) {
    westEdge.push(sampleEdgePoint(r, 0));
  }

  let minY = mapPoint(0, 0, sample.minElevationM, sample, centerLatDeg, centerLonDeg).y;
  for (const edge of [northEdge, eastEdge, southEdge, westEdge]) {
    for (const pt of edge) {
      if (pt.y < minY) {
        minY = pt.y;
      }
    }
  }
  const baseY = minY - 0.28;

  // 1. Bloque estratigráfico cerrado (paredes laterales de corte + tapa inferior)
  const wallPositions: number[] = [];
  const wallColors: number[] = [];
  const topRimColor = new THREE.Color('#2f3744');
  const bottomCutColor = new THREE.Color('#12161e');

  const pushTri = (
    a: THREE.Vector3,
    b: THREE.Vector3,
    c: THREE.Vector3,
    ca: THREE.Color,
    cb: THREE.Color,
    cc: THREE.Color,
  ): void => {
    wallPositions.push(a.x, a.y, a.z, b.x, b.y, b.z, c.x, c.y, c.z);
    wallColors.push(ca.r, ca.g, ca.b, cb.r, cb.g, cb.b, cc.r, cc.g, cc.b);
  };

  for (const edge of [northEdge, eastEdge, southEdge, westEdge]) {
    for (let i = 0; i < edge.length - 1; i++) {
      const topA = edge[i];
      const topB = edge[i + 1];
      const botA = new THREE.Vector3(topA.x, baseY, topA.z);
      const botB = new THREE.Vector3(topB.x, baseY, topB.z);
      pushTri(topA, botA, topB, topRimColor, bottomCutColor, topRimColor);
      pushTri(topB, botA, botB, topRimColor, bottomCutColor, bottomCutColor);
    }
  }

  const nw = northEdge[0];
  const ne = northEdge[northEdge.length - 1];
  const se = southEdge[0];
  const sw = southEdge[southEdge.length - 1];
  const capNW = new THREE.Vector3(nw.x, baseY, nw.z);
  const capNE = new THREE.Vector3(ne.x, baseY, ne.z);
  const capSE = new THREE.Vector3(se.x, baseY, se.z);
  const capSW = new THREE.Vector3(sw.x, baseY, sw.z);
  pushTri(capNW, capNE, capSE, bottomCutColor, bottomCutColor, bottomCutColor);
  pushTri(capNW, capSE, capSW, bottomCutColor, bottomCutColor, bottomCutColor);

  const skirtGeo = new THREE.BufferGeometry();
  skirtGeo.setAttribute('position', new THREE.Float32BufferAttribute(wallPositions, 3));
  skirtGeo.setAttribute('color', new THREE.Float32BufferAttribute(wallColors, 3));
  skirtGeo.computeVertexNormals();
  const skirtMat = new THREE.MeshStandardMaterial({
    vertexColors: true,
    roughness: 0.88,
    metalness: 0.08,
    side: THREE.DoubleSide,
  });
  const skirtMesh = new THREE.Mesh(skirtGeo, skirtMat);
  skirtMesh.receiveShadow = true;
  group.add(skirtMesh);

  // 2. Marco perimetral fino del bloque estratigráfico (topográfico + base + aristas)
  const framePts: number[] = [];
  const pushSegment = (p1: THREE.Vector3, p2: THREE.Vector3): void => {
    framePts.push(p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
  };

  for (const edge of [northEdge, eastEdge, southEdge, westEdge]) {
    for (let i = 0; i < edge.length - 1; i++) {
      framePts.push(
        edge[i].x,
        edge[i].y + 0.004,
        edge[i].z,
        edge[i + 1].x,
        edge[i + 1].y + 0.004,
        edge[i + 1].z,
      );
    }
  }

  const baseLoopLift = baseY + 0.002;
  const bNW = new THREE.Vector3(nw.x, baseLoopLift, nw.z);
  const bNE = new THREE.Vector3(ne.x, baseLoopLift, ne.z);
  const bSE = new THREE.Vector3(se.x, baseLoopLift, se.z);
  const bSW = new THREE.Vector3(sw.x, baseLoopLift, sw.z);
  pushSegment(bNW, bNE);
  pushSegment(bNE, bSE);
  pushSegment(bSE, bSW);
  pushSegment(bSW, bNW);
  for (const corner of [nw, ne, se, sw]) {
    framePts.push(
      corner.x,
      corner.y + 0.004,
      corner.z,
      corner.x,
      baseLoopLift,
      corner.z,
    );
  }

  const frameGeo = new THREE.BufferGeometry();
  frameGeo.setAttribute('position', new THREE.Float32BufferAttribute(framePts, 3));
  const frameMat = new THREE.LineBasicMaterial({
    color: '#38bdf8',
    transparent: true,
    opacity: 0.52,
  });
  group.add(new THREE.LineSegments(frameGeo, frameMat));

  // 3. Marco de escaneo luminoso en la zona de origen sobre la Luna + anillo perimetral
  const scanY = moonApexY + 0.06;
  const scanHalf = 0.42;
  const oNW = new THREE.Vector3(-scanHalf, scanY, -scanHalf);
  const oNE = new THREE.Vector3(scanHalf, scanY, -scanHalf);
  const oSE = new THREE.Vector3(scanHalf, scanY, scanHalf);
  const oSW = new THREE.Vector3(-scanHalf, scanY, scanHalf);

  const scanFillMesh = new THREE.Mesh(
    new THREE.PlaneGeometry(scanHalf * 2, scanHalf * 2),
    new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.22,
      blending: THREE.AdditiveBlending,
      depthWrite: false,
      side: THREE.DoubleSide,
    }),
  );
  scanFillMesh.rotation.x = -Math.PI / 2;
  scanFillMesh.position.y = scanY;
  group.add(scanFillMesh);

  const originBorderPts: number[] = [];
  const pushOriginSeg = (p1: THREE.Vector3, p2: THREE.Vector3): void => {
    originBorderPts.push(p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
  };
  pushOriginSeg(oNW, oNE);
  pushOriginSeg(oNE, oSE);
  pushOriginSeg(oSE, oSW);
  pushOriginSeg(oSW, oNW);

  const originBorderGeo = new THREE.BufferGeometry();
  originBorderGeo.setAttribute('position', new THREE.Float32BufferAttribute(originBorderPts, 3));
  group.add(
    new THREE.LineSegments(
      originBorderGeo,
      new THREE.LineBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.96 }),
    ),
  );

  // Escuadras de precisión verde telemetría en las 4 esquinas del origen
  const bracketLen = 0.13;
  const bracketPts: number[] = [];
  const originCorners = [
    { x: -scanHalf, z: -scanHalf, sx: 1, sz: 1 },
    { x: scanHalf, z: -scanHalf, sx: -1, sz: 1 },
    { x: scanHalf, z: scanHalf, sx: -1, sz: -1 },
    { x: -scanHalf, z: scanHalf, sx: 1, sz: -1 },
  ];
  for (const oc of originCorners) {
    const by = scanY + 0.004;
    bracketPts.push(oc.x, by, oc.z, oc.x + oc.sx * bracketLen, by, oc.z);
    bracketPts.push(oc.x, by, oc.z, oc.x, by, oc.z + oc.sz * bracketLen);
  }
  const bracketGeo = new THREE.BufferGeometry();
  bracketGeo.setAttribute('position', new THREE.Float32BufferAttribute(bracketPts, 3));
  group.add(
    new THREE.LineSegments(
      bracketGeo,
      new THREE.LineBasicMaterial({ color: '#22c55e', transparent: true, opacity: 0.96 }),
    ),
  );

  const originRing = new THREE.Mesh(
    new THREE.RingGeometry(0.6, 0.635, 48),
    new THREE.MeshBasicMaterial({
      color: '#38bdf8',
      transparent: true,
      opacity: 0.56,
      side: THREE.DoubleSide,
      depthWrite: false,
    }),
  );
  originRing.rotation.x = -Math.PI / 2;
  originRing.position.y = scanY;
  group.add(originRing);

  // 4. Líneas finas de proyección (lupa/extracción) + frustum holográfico translúcido
  const rayPts: number[] = [];
  const pushRay = (p1: THREE.Vector3, p2: THREE.Vector3): void => {
    rayPts.push(p1.x, p1.y, p1.z, p2.x, p2.y, p2.z);
  };
  pushRay(oNW, bNW);
  pushRay(oNE, bNE);
  pushRay(oSE, bSE);
  pushRay(oSW, bSW);

  const raysGeo = new THREE.BufferGeometry();
  raysGeo.setAttribute('position', new THREE.Float32BufferAttribute(rayPts, 3));
  group.add(
    new THREE.LineSegments(
      raysGeo,
      new THREE.LineBasicMaterial({ color: '#38bdf8', transparent: true, opacity: 0.68 }),
    ),
  );

  const beamVerts: number[] = [];
  const pushBeamQuad = (
    a0: THREE.Vector3,
    a1: THREE.Vector3,
    b0: THREE.Vector3,
    b1: THREE.Vector3,
  ): void => {
    beamVerts.push(
      a0.x,
      a0.y,
      a0.z,
      a1.x,
      a1.y,
      a1.z,
      b1.x,
      b1.y,
      b1.z,
      a0.x,
      a0.y,
      a0.z,
      b1.x,
      b1.y,
      b1.z,
      b0.x,
      b0.y,
      b0.z,
    );
  };
  pushBeamQuad(oNW, oNE, bNW, bNE);
  pushBeamQuad(oNE, oSE, bNE, bSE);
  pushBeamQuad(oSE, oSW, bSE, bSW);
  pushBeamQuad(oSW, oNW, bSW, bNW);

  const beamGeo = new THREE.BufferGeometry();
  beamGeo.setAttribute('position', new THREE.Float32BufferAttribute(beamVerts, 3));
  group.add(
    new THREE.Mesh(
      beamGeo,
      new THREE.MeshBasicMaterial({
        color: '#38bdf8',
        transparent: true,
        opacity: 0.05,
        blending: THREE.AdditiveBlending,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    ),
  );

  return { group, baseY };
}
