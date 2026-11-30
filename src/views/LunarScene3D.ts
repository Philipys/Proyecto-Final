import * as THREE from 'three';
import {
  LUNAR_RADIUS_KM,
  calculateEvaRouteMetrics,
  calculateHaversineLunarDistanceKm,
  validateLunarCoordinates,
} from '../domain/LunarGeometryService.js';
import type {
  HourlyTelemetry,
  LolaDemSample,
  LunarSite,
  LunarSiteId,
  Waypoint,
} from '../models/lunar.types.js';
import type { SceneViewMode } from '../viewmodels/NavigatorViewModel.js';
import {
  type DeepSpaceHandle,
  type LunarSurfaceMaterialHandle,
  type PhotorealisticEarthHandle,
  type PhotorealisticSunHandle,
  buildLolaScannerStage,
  buildSubdividedLolaGeometry,
  createDeepSpaceField,
  createLunarSurfaceMaterial,
  createPhotorealisticEarth,
  createPhotorealisticSun,
  createRegolithMicroTexture,
  createTelemetryReticleTexture,
  loadPlanetaryTexture,
  sampleLolaElevationSmooth,
} from './CelestialMaterials.js';

const DEG_TO_RAD = Math.PI / 180;
const RAD_TO_DEG = 180 / Math.PI;
const GLOBE_RADIUS = 1.65;
const LOLA_VERTICAL_EXAGGERATION = 1.6;

// Escala visual cinematográfica (~4x proporción Tierra-Luna fuera de la órbita de cámara)
const GLOBE_EARTH_DISTANCE = 18.5;
const GLOBE_EARTH_RADIUS = 5.9;
const GLOBE_SUN_DISTANCE = 26.0;
const GLOBE_SUN_RADIUS = 1.38;

const LOLA_EARTH_DISTANCE = 18.5;
const LOLA_EARTH_RADIUS = 5.9;
const LOLA_SUN_DISTANCE = 26.0;
const LOLA_SUN_RADIUS = 1.48;

const BASE_EARTH_RADIUS = 3.0;
const BASE_SUN_RADIUS = 0.75;
const MIN_CAMERA_DISTANCE = 1.71;
const MAX_CAMERA_DISTANCE = 8.2;
const EVA_TACTICAL_DISTANCE = 1.745;
const EVA_GLOBE_RADIUS = GLOBE_RADIUS + 0.026;
const X_AXIS = new THREE.Vector3(1, 0, 0);
const Y_AXIS = new THREE.Vector3(0, 1, 0);
const Z_AXIS = new THREE.Vector3(0, 0, 1);

/**
 * Construye un cuaternión de orientación orbital a partir de `yaw` y `pitch` (en radianes)
 * sin singularidad polar ni gimbal lock.
 */
export function quaternionFromOrbitAngles(yaw: number, pitch: number): THREE.Quaternion {
  const qYaw = new THREE.Quaternion().setFromAxisAngle(Y_AXIS, yaw);
  const qPitch = new THREE.Quaternion().setFromAxisAngle(X_AXIS, -pitch);
  return qYaw.multiply(qPitch).normalize();
}

/**
 * Aplica un desplazamiento orbital libre alrededor de los ejes locales actuales de cámara,
 * permitiendo cruzar libremente el Polo Norte y el Polo Sur sin restricción vertical.
 */
export function applyFreeOrbitDelta(
  current: THREE.Quaternion,
  deltaYaw: number,
  deltaPitch: number,
): THREE.Quaternion {
  const qYaw = new THREE.Quaternion().setFromAxisAngle(Y_AXIS, deltaYaw);
  const qPitch = new THREE.Quaternion().setFromAxisAngle(X_AXIS, -deltaPitch);
  return current.clone().multiply(qYaw).multiply(qPitch).normalize();
}

export interface LunarLibrationAngles {
  readonly deltaLonRad: number;
  readonly deltaLatRad: number;
  readonly axialSpinRad: number;
}

/**
 * Calcula ángulos sutiles de libración física/óptica lunar (±6.29° en longitud, ±5.15° en latitud)
 * en función de la marca temporal UTC para que la Luna responda orgánicamente al slider horario.
 */
export function computeLunarLibrationAngles(utcIso: string | undefined): LunarLibrationAngles {
  if (!utcIso) {
    return { deltaLonRad: 0, deltaLatRad: 0, axialSpinRad: 0 };
  }
  const ms = Date.parse(utcIso);
  if (Number.isNaN(ms)) {
    return { deltaLonRad: 0, deltaLatRad: 0, axialSpinRad: 0 };
  }

  const epochMs = Date.UTC(2027, 0, 1, 0, 0, 0);
  const days = (ms - epochMs) / 86_400_000;
  const deltaLonDeg = 6.29 * Math.sin((2 * Math.PI * days) / 27.55455 + 0.42);
  const deltaLatDeg = 5.15 * Math.sin((2 * Math.PI * days) / 27.21222 + 1.15);
  const axialSpinDeg = 1.54 * Math.cos((2 * Math.PI * days) / 27.32166);

  return {
    deltaLonRad: deltaLonDeg * DEG_TO_RAD,
    deltaLatRad: deltaLatDeg * DEG_TO_RAD,
    axialSpinRad: axialSpinDeg * DEG_TO_RAD,
  };
}

export interface Cartesian3 {
  readonly x: number;
  readonly y: number;
  readonly z: number;
}

export interface LatLonPoint {
  readonly latitudeDeg: number;
  readonly longitudeDeg: number;
}

export interface LolaWorldPoint extends Cartesian3, LatLonPoint {}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function wrapLongitudeDeg(lonDeg: number): number {
  let wrapped = (((lonDeg + 180) % 360) + 360) % 360 - 180;
  if (wrapped === -180 && lonDeg > 0) {
    wrapped = 180;
  }
  return wrapped;
}

/**
 * Convierte coordenadas selenográficas (latitud, longitud en grados)
 * a coordenadas cartesianas 3D en un sistema Y-up (Polo Norte +Y, Lon 0° en +Z, Lon 90°E en +X).
 */
export function latLonToLunarCartesian(
  latitudeDeg: number,
  longitudeDeg: number,
  radius = GLOBE_RADIUS,
): Cartesian3 {
  const latRad = latitudeDeg * DEG_TO_RAD;
  const lonRad = longitudeDeg * DEG_TO_RAD;
  const cosLat = Math.cos(latRad);

  return {
    x: radius * cosLat * Math.sin(lonRad),
    y: radius * Math.sin(latRad),
    z: radius * cosLat * Math.cos(lonRad),
  };
}

/** Convierte un punto cartesiano 3D sobre la esfera lunar a latitud y longitud geodésicas. */
export function cartesianToLatLon(x: number, y: number, z: number): LatLonPoint {
  const r = Math.sqrt(x * x + y * y + z * z);
  if (r === 0) {
    return { latitudeDeg: 0, longitudeDeg: 0 };
  }
  const latitudeDeg = Math.asin(clamp(y / r, -1, 1)) * RAD_TO_DEG;
  const longitudeDeg = Math.atan2(x, z) * RAD_TO_DEG;
  return {
    latitudeDeg: Number(latitudeDeg.toFixed(4)),
    longitudeDeg: Number(longitudeDeg.toFixed(4)),
  };
}

/**
 * Convierte azimut (desde el Norte hacia el Este) y elevación (sobre el horizonte)
 * medidos en un sitio lunar `(siteLatDeg, siteLonDeg)` a un vector unitario 3D en coordenadas del globo.
 */
export function azElToDirectionVector(
  azimuthDeg: number,
  elevationDeg: number,
  siteLatDeg: number,
  siteLonDeg: number,
): Cartesian3 {
  const lat = siteLatDeg * DEG_TO_RAD;
  const lon = siteLonDeg * DEG_TO_RAD;
  const az = azimuthDeg * DEG_TO_RAD;
  const el = elevationDeg * DEG_TO_RAD;

  const cosLat = Math.cos(lat);
  const sinLat = Math.sin(lat);
  const cosLon = Math.cos(lon);
  const sinLon = Math.sin(lon);

  const up: Cartesian3 = {
    x: cosLat * sinLon,
    y: sinLat,
    z: cosLat * cosLon,
  };
  const east: Cartesian3 = {
    x: cosLon,
    y: 0,
    z: -sinLon,
  };
  const north: Cartesian3 = {
    x: -sinLat * sinLon,
    y: cosLat,
    z: -sinLat * cosLon,
  };

  const cosEl = Math.cos(el);
  const sinEl = Math.sin(el);
  const cosAz = Math.cos(az);
  const sinAz = Math.sin(az);

  const horizX = cosAz * north.x + sinAz * east.x;
  const horizY = cosAz * north.y + sinAz * east.y;
  const horizZ = cosAz * north.z + sinAz * east.z;

  return {
    x: cosEl * horizX + sinEl * up.x,
    y: cosEl * horizY + sinEl * up.y,
    z: cosEl * horizZ + sinEl * up.z,
  };
}

/**
 * Mapea una celda `(row, col)` y su elevación LOLA real (en metros) a coordenadas 3D
 * de la escena local (`1 unidad = 1 km`, Norte en `-Z`, Este en `+X`, Arriba en `+Y`)
 * y sus coordenadas geodésicas aproximadas centradas en `(centerLatDeg, centerLonDeg)`.
 */
export function lolaGridPointToWorld(
  row: number,
  col: number,
  elevationM: number,
  sample: LolaDemSample,
  centerLatDeg: number,
  centerLonDeg: number,
): LolaWorldPoint {
  const cellKm = sample.cellSpacingM / 1000;
  const rowCenter = (sample.gridRows - 1) / 2;
  const colCenter = (sample.gridCols - 1) / 2;
  const meanElevM = (sample.minElevationM + sample.maxElevationM) / 2;

  const eastKm = (col - colCenter) * cellKm;
  const southKm = (row - rowCenter) * cellKm;
  const northKm = -southKm;

  const rhoKm = Math.hypot(eastKm, northKm);
  let latitudeDeg = centerLatDeg;
  let longitudeDeg = centerLonDeg;

  if (rhoKm > 1e-9) {
    const c = rhoKm / LUNAR_RADIUS_KM;
    const sinC = Math.sin(c);
    const cosC = Math.cos(c);
    const lat0 = centerLatDeg * DEG_TO_RAD;
    const lon0 = centerLonDeg * DEG_TO_RAD;
    const sinLat0 = Math.sin(lat0);
    const cosLat0 = Math.cos(lat0);

    const sinLat = clamp(cosC * sinLat0 + (northKm * sinC * cosLat0) / rhoKm, -1, 1);
    const lat = Math.asin(sinLat);
    const lon =
      lon0 +
      Math.atan2(eastKm * sinC, rhoKm * cosLat0 * cosC - northKm * sinLat0 * sinC);

    latitudeDeg = clamp(lat * RAD_TO_DEG, -90, 90);
    longitudeDeg = wrapLongitudeDeg(lon * RAD_TO_DEG);
  }

  return {
    x: eastKm,
    y: ((elevationM - meanElevM) / 1000) * LOLA_VERTICAL_EXAGGERATION,
    z: southKm,
    latitudeDeg: Number(latitudeDeg.toFixed(5)),
    longitudeDeg: Number(longitudeDeg.toFixed(5)),
  };
}

/** Convierte coordenadas geodésicas de un waypoint al espacio local del terreno LOLA DEM. */
function latLonToLolaWorld(
  latitudeDeg: number,
  longitudeDeg: number,
  elevationM: number | undefined,
  sample: LolaDemSample,
  centerLatDeg: number,
  centerLonDeg: number,
): Cartesian3 {
  const meanElevM = (sample.minElevationM + sample.maxElevationM) / 2;
  const lat0 = centerLatDeg * DEG_TO_RAD;
  const lat = latitudeDeg * DEG_TO_RAD;
  const dLon = (longitudeDeg - centerLonDeg) * DEG_TO_RAD;

  const sinLat0 = Math.sin(lat0);
  const cosLat0 = Math.cos(lat0);
  const sinLat = Math.sin(lat);
  const cosLat = Math.cos(lat);

  const cosC = clamp(sinLat0 * sinLat + cosLat0 * cosLat * Math.cos(dLon), -1, 1);
  const c = Math.acos(cosC);
  const sinC = Math.sin(c);
  const k = c < 1e-7 || Math.abs(sinC) < 1e-9 ? 1 : c / sinC;

  const eastKm = LUNAR_RADIUS_KM * k * cosLat * Math.sin(dLon);
  const northKm =
    LUNAR_RADIUS_KM * k * (cosLat0 * sinLat - sinLat0 * cosLat * Math.cos(dLon));
  const elev = elevationM ?? meanElevM;

  return {
    x: eastKm,
    y: ((elev - meanElevM) / 1000) * LOLA_VERTICAL_EXAGGERATION + 0.035,
    z: -northKm,
  };
}

/**
 * Interpola un arco geodésico (Slerp esférico) entre dos waypoints lunares sobre la superficie
 * a un radio ligeramente superior al displacementMap para que la ruta EVA jamás corte la corteza lunar.
 */
export function interpolateLunarSurfaceArc(
  start: Pick<Waypoint, 'latitudeDeg' | 'longitudeDeg'>,
  end: Pick<Waypoint, 'latitudeDeg' | 'longitudeDeg'>,
  radius = GLOBE_RADIUS + 0.038,
  minSegments = 24,
): Cartesian3[] {
  const v0 = latLonToLunarCartesian(start.latitudeDeg, start.longitudeDeg, 1);
  const v1 = latLonToLunarCartesian(end.latitudeDeg, end.longitudeDeg, 1);
  const dot = clamp(v0.x * v1.x + v0.y * v1.y + v0.z * v1.z, -1, 1);
  const omega = Math.acos(dot);
  const segments = Math.max(minSegments, Math.ceil(omega * 48));
  const sinOmega = Math.sin(omega);

  const arc: Cartesian3[] = [];
  for (let i = 0; i <= segments; i++) {
    const t = i / segments;
    let x: number;
    let y: number;
    let z: number;

    if (sinOmega < 1e-5) {
      x = v0.x + (v1.x - v0.x) * t;
      y = v0.y + (v1.y - v0.y) * t;
      z = v0.z + (v1.z - v0.z) * t;
      const len = Math.hypot(x, y, z) || 1;
      x /= len;
      y /= len;
      z /= len;
    } else {
      const w0 = Math.sin((1 - t) * omega) / sinOmega;
      const w1 = Math.sin(t * omega) / sinOmega;
      x = w0 * v0.x + w1 * v1.x;
      y = w0 * v0.y + w1 * v1.y;
      z = w0 * v0.z + w1 * v1.z;
    }

    arc.push({ x: x * radius, y: y * radius, z: z * radius });
  }
  return arc;
}

/**
 * Construye un anillo geodésico cerrado de radio físico `radiusKm` sobre la esfera lunar
 * usando base ortonormal local (sin singularidad en los polos), útil para mostrar el alcance
 * máximo restante de caminata EVA en el globo 3D.
 */
export function buildGeodesicCircleOnSphere(
  center: Pick<Waypoint, 'latitudeDeg' | 'longitudeDeg'>,
  radiusKm: number,
  sphereRadius = EVA_GLOBE_RADIUS,
  segments = 64,
): Cartesian3[] {
  const safeRadiusKm = Math.max(0, radiusKm);
  const safeSegments = Math.max(12, Math.trunc(segments));
  const up = latLonToLunarCartesian(center.latitudeDeg, center.longitudeDeg, 1);

  const ref = Math.abs(up.y) < 0.9 ? { x: 0, y: 1, z: 0 } : { x: 1, y: 0, z: 0 };
  const rawEast = {
    x: ref.y * up.z - ref.z * up.y,
    y: ref.z * up.x - ref.x * up.z,
    z: ref.x * up.y - ref.y * up.x,
  };
  const eastLen = Math.hypot(rawEast.x, rawEast.y, rawEast.z) || 1;
  const east = { x: rawEast.x / eastLen, y: rawEast.y / eastLen, z: rawEast.z / eastLen };
  const north = {
    x: up.y * east.z - up.z * east.y,
    y: up.z * east.x - up.x * east.z,
    z: up.x * east.y - up.y * east.x,
  };

  const alpha = safeRadiusKm / LUNAR_RADIUS_KM;
  const cosA = Math.cos(alpha);
  const sinA = Math.sin(alpha);
  const ring: Cartesian3[] = [];

  for (let i = 0; i <= safeSegments; i++) {
    const theta = (i / safeSegments) * Math.PI * 2;
    const cosT = Math.cos(theta);
    const sinT = Math.sin(theta);
    const tx = east.x * cosT + north.x * sinT;
    const ty = east.y * cosT + north.y * sinT;
    const tz = east.z * cosT + north.z * sinT;

    const px = up.x * cosA + tx * sinA;
    const py = up.y * cosA + ty * sinA;
    const pz = up.z * cosA + tz * sinA;
    const len = Math.hypot(px, py, pz) || 1;
    ring.push({
      x: (px / len) * sphereRadius,
      y: (py / len) * sphereRadius,
      z: (pz / len) * sphereRadius,
    });
  }
  return ring;
}

export function disposeObjectTree(root: THREE.Object3D, textures?: Set<THREE.Texture>): void {
  const geometries = new Set<THREE.BufferGeometry>();
  const materials = new Set<THREE.Material>();
  root.traverse((obj) => {
    if (obj instanceof THREE.Mesh || obj instanceof THREE.Line || obj instanceof THREE.Points) {
      geometries.add(obj.geometry);
    } else if (!(obj instanceof THREE.Sprite)) {
      return;
    }
    for (const mat of Array.isArray(obj.material) ? obj.material : [obj.material]) {
      materials.add(mat);
    }
  });
  for (const geometry of geometries) geometry.dispose();
  for (const mat of materials) {
    if (textures) {
      for (const value of Object.values(mat)) {
        if (value instanceof THREE.Texture) textures.add(value);
      }
    }
    mat.dispose();
  }
}

export interface LunarSceneCallbacks {
  readonly onSelectSite: (siteId: LunarSiteId) => void;
  readonly onAddWaypoint: (waypoint: Waypoint) => void;
  readonly onHoverCoordinates?: (info: string | null) => void;
  readonly onEvaHoverStatus?: (status: 'in-range' | 'out-of-range' | null) => void;
}

export interface LunarSceneRenderState {
  readonly sites: readonly LunarSite[];
  readonly selectedSiteId: LunarSiteId;
  readonly viewMode3D: SceneViewMode;
  readonly evaDrawMode: boolean;
  readonly waypoints: readonly Waypoint[];
  readonly maxEvaRangeKm?: number;
  readonly currentHourTelemetry: HourlyTelemetry | null;
  readonly lolaDem: LolaDemSample | null;
}

/**
 * Visor Lunar 3D fotorrealista en Three.js (WebGL) con entorno celeste completo:
 * Luna LROC/LOLA con LOD, Tierra Blue Marble con reflejo oceánico/nubes/atmósfera Fresnel,
 * Sol volumétrico con corona y lens flare, y skybox de Vía Láctea con estrellas espectrales.
 */
export class LunarScene3D {
  private readonly container: HTMLElement;
  private readonly callbacks: LunarSceneCallbacks;
  private readonly scene = new THREE.Scene();
  private readonly camera: THREE.PerspectiveCamera;
  private renderer: THREE.WebGLRenderer | null = null;
  private readonly raycaster = new THREE.Raycaster();
  private readonly globeSurface = new THREE.Sphere(new THREE.Vector3(), GLOBE_RADIUS);
  private readonly surfaceHit = new THREE.Vector3();
  private readonly textureLoader = new THREE.TextureLoader();

  private readonly globeGroup = new THREE.Group();
  private readonly globeLod = new THREE.LOD();
  private readonly lolaGroup = new THREE.Group();
  private readonly lolaLod = new THREE.LOD();
  private readonly evaGroup = new THREE.Group();
  private readonly evaPreviewGroup = new THREE.Group();
  private readonly celestialGroup = new THREE.Group();
  private readonly flareGroup = new THREE.Group();

  private globeMesh: THREE.Mesh | null = null;
  private lolaMesh: THREE.Mesh | null = null;
  private regolithMicroTex: THREE.CanvasTexture | null = null;
  private reticleTex: THREE.CanvasTexture | null = null;
  private readonly lunarMaterials: LunarSurfaceMaterialHandle[] = [];
  private readonly siteMeshes = new Map<LunarSiteId, THREE.Mesh>();
  private readonly siteRings = new Map<LunarSiteId, THREE.Mesh>();
  private readonly evaPinMeshes: THREE.Mesh[] = [];

  private readonly sunLight = new THREE.DirectionalLight('#fffcf5', 3.8);
  private readonly earthLight = new THREE.DirectionalLight('#c8cdd6', 0.022);
  private readonly ambientLight = new THREE.AmbientLight('#b8bcc4', 0.012);

  private deepSpaceHandle: DeepSpaceHandle | null = null;
  private earthHandle: PhotorealisticEarthHandle | null = null;
  private sunHandle: PhotorealisticSunHandle | null = null;

  private orbitYaw = 0.45;
  private orbitPitch = -0.35;
  private orbitDistance = 4.3;
  private targetOrbitYaw = 0.45;
  private targetOrbitPitch = -0.35;
  private targetOrbitDistance = 4.3;
  private readonly orbitQuat = quaternionFromOrbitAngles(0.45, -0.35);
  private readonly targetOrbitQuat = quaternionFromOrbitAngles(0.45, -0.35);
  private entrance: { started: number; quat: THREE.Quaternion; distance: number } | null = null;
  private entrancePanels: readonly DOMRect[] | null = null;
  private welcomeIdleSpin = false;
  private welcomeFramed = false;
  private isDragging = false;
  private pointerDownPos = { x: 0, y: 0 };
  private lastPointerPos = { x: 0, y: 0 };
  private dragMoved = false;

  private animationFrameId: number | null = null;
  private lastFrameMs = 0;
  private resizeObserver: ResizeObserver | null = null;
  private currentState: LunarSceneRenderState | null = null;
  private terrainSource: LolaDemSample | null = null;
  private terrainSite: LunarSiteId | null = null;
  private pendingHover: PointerEvent | null = null;
  private lastHoverMs = 0;
  private readonly reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');

  constructor(container: HTMLElement, callbacks: LunarSceneCallbacks) {
    this.container = container;
    this.callbacks = callbacks;

    const width = Math.max(container.clientWidth, 320);
    const height = Math.max(container.clientHeight, 240);
    this.camera = new THREE.PerspectiveCamera(48, width / height, 0.002, 180);

    this.scene.background = new THREE.Color('#010205');
    this.scene.add(this.ambientLight);

    this.sunLight.castShadow = true;
    this.sunLight.shadow.mapSize.set(2048, 2048);
    this.sunLight.shadow.camera.near = 0.5;
    this.sunLight.shadow.camera.far = 48;
    this.sunLight.shadow.bias = -0.00025;
    this.sunLight.shadow.normalBias = 0.015;
    this.sunLight.shadow.radius = 1.2;
    this.updateShadowFrustum(2.4);
    this.scene.add(this.sunLight);
    this.scene.add(this.earthLight);

    this.initRenderer(width, height);
    if (!this.renderer) return;
    const maxAnisotropy = this.renderer.capabilities.getMaxAnisotropy();

    if (typeof document !== 'undefined') {
      this.regolithMicroTex = createRegolithMicroTexture(512);
      this.reticleTex = createTelemetryReticleTexture(256);
    }

    this.deepSpaceHandle = createDeepSpaceField(this.textureLoader, maxAnisotropy);
    this.scene.add(this.deepSpaceHandle.group);

    this.earthHandle = createPhotorealisticEarth(
      BASE_EARTH_RADIUS,
      this.textureLoader,
      maxAnisotropy,
    );
    this.sunHandle = createPhotorealisticSun(BASE_SUN_RADIUS);
    this.celestialGroup.add(this.earthHandle.group, this.sunHandle.group);
    for (const flare of this.sunHandle.flareSprites) {
      this.flareGroup.add(flare);
    }

    this.globeGroup.add(this.globeLod);
    this.lolaGroup.add(this.lolaLod);

    this.scene.add(this.globeGroup);
    this.scene.add(this.lolaGroup);
    this.scene.add(this.evaGroup);
    this.scene.add(this.evaPreviewGroup);
    this.scene.add(this.celestialGroup);
    this.scene.add(this.flareGroup);

    this.buildGlobeBase(maxAnisotropy);
    this.bindEvents();
    this.updateCameraTransform();
    this.startLoop();
  }

  private initRenderer(width: number, height: number): void {
    try {
      const renderer = new THREE.WebGLRenderer({
        antialias: true,
        powerPreference: 'high-performance',
      });
      renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, 2));
      renderer.setSize(width, height);
      renderer.shadowMap.enabled = true;
      renderer.shadowMap.type = THREE.PCFSoftShadowMap;
      renderer.toneMapping = THREE.ACESFilmicToneMapping;
      renderer.toneMappingExposure = 1.06;
      renderer.outputColorSpace = THREE.SRGBColorSpace;
      renderer.domElement.setAttribute(
        'aria-label',
        'Lienzo 3D WebGL del entorno lunar fotorrealista y relieve LOLA',
      );
      this.container.appendChild(renderer.domElement);
      this.renderer = renderer;
    } catch {
      const fallback = document.createElement('p');
      fallback.className = 'webgl-fallback';
      fallback.textContent =
        'Visor WebGL no disponible en este entorno; utiliza los controles del HUD para operar el simulador.';
      this.container.appendChild(fallback);
    }
  }

  private updateShadowFrustum(extent: number): void {
    this.sunLight.shadow.camera.left = -extent;
    this.sunLight.shadow.camera.right = extent;
    this.sunLight.shadow.camera.top = extent;
    this.sunLight.shadow.camera.bottom = -extent;
    this.sunLight.shadow.camera.updateProjectionMatrix();
  }

  private buildGlobeBase(maxAnisotropy: number): void {
    const moonColorTex = loadPlanetaryTexture(
      this.textureLoader,
      'moon_lroc_color.jpg',
      maxAnisotropy,
      true,
    );
    const moonBumpTex = loadPlanetaryTexture(
      this.textureLoader,
      'moon_lola_bump.jpg',
      maxAnisotropy,
      false,
    );
    const detailTex = this.regolithMicroTex ?? moonBumpTex;

    const highHandle = createLunarSurfaceMaterial(moonColorTex, moonBumpTex, detailTex, true);
    const farHandle = createLunarSurfaceMaterial(moonColorTex, moonBumpTex, detailTex, false);
    this.lunarMaterials.push(highHandle, farHandle);

    // Rotar -PI/2 en Y alinea lon 0° (centro del mosaico NASA u=0.5) con +Z y 90°E con +X
    const lodSpecs: Array<{
      wSeg: number;
      hSeg: number;
      dist: number;
      mat: THREE.MeshStandardMaterial;
    }> = [
      { wSeg: 256, hSeg: 192, dist: 0, mat: highHandle.material },
      { wSeg: 128, hSeg: 96, dist: 3.4, mat: highHandle.material },
      { wSeg: 64, hSeg: 48, dist: 6.2, mat: farHandle.material },
    ];

    lodSpecs.forEach((spec, index) => {
      const geo = new THREE.SphereGeometry(GLOBE_RADIUS, spec.wSeg, spec.hSeg);
      geo.rotateY(-Math.PI / 2);
      const mesh = new THREE.Mesh(geo, spec.mat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      if (index === 0) {
        this.globeMesh = mesh;
      }
      this.globeLod.addLevel(mesh, spec.dist);
    });

    // Delimitación discreta del Polo Sur LOLA (80°S)
    const polarPts: THREE.Vector3[] = [];
    for (let lon = -180; lon <= 180; lon += 4) {
      const p = latLonToLunarCartesian(-80, lon, GLOBE_RADIUS + 0.028);
      polarPts.push(new THREE.Vector3(p.x, p.y, p.z));
    }
    const polarGeo = new THREE.BufferGeometry().setFromPoints(polarPts);
    const polarMat = new THREE.LineBasicMaterial({
      color: '#64748b',
      transparent: true,
      opacity: 0.22,
    });
    this.globeGroup.add(new THREE.Line(polarGeo, polarMat));
  }

  private syncSiteMarkers(
    sites: readonly LunarSite[],
    selectedSiteId: LunarSiteId,
    visible = true,
  ): void {
    if (this.siteMeshes.size === 0) {
      for (const site of sites) {
        const pos = latLonToLunarCartesian(site.latitudeDeg, site.longitudeDeg, GLOBE_RADIUS + 0.034);
        const reticleGeo = new THREE.PlaneGeometry(0.18, 0.18);
        const reticleMat = new THREE.MeshBasicMaterial({
          map: this.reticleTex,
          color: site.isFarSide ? '#f59e0b' : '#38bdf8',
          transparent: true,
          opacity: 0.56,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const reticle = new THREE.Mesh(reticleGeo, reticleMat);
        reticle.position.set(pos.x, pos.y, pos.z);
        reticle.lookAt(pos.x * 2, pos.y * 2, pos.z * 2);
        reticle.userData = { siteId: site.id };

        const ringGeo = new THREE.RingGeometry(0.102, 0.109, 48);
        const ringMat = new THREE.MeshBasicMaterial({
          color: '#22c55e',
          transparent: true,
          opacity: 0.72,
          depthWrite: false,
          side: THREE.DoubleSide,
        });
        const ring = new THREE.Mesh(ringGeo, ringMat);
        ring.position.set(pos.x, pos.y, pos.z);
        ring.lookAt(pos.x * 2, pos.y * 2, pos.z * 2);

        this.siteMeshes.set(site.id, reticle);
        this.siteRings.set(site.id, ring);
        this.globeGroup.add(reticle, ring);
      }
    }

    const zoomFactor = clamp((this.orbitDistance - GLOBE_RADIUS) / (4.3 - GLOBE_RADIUS), 0.14, 1.0);
    for (const site of sites) {
      const reticle = this.siteMeshes.get(site.id);
      const ring = this.siteRings.get(site.id);
      const isSelected = site.id === selectedSiteId;
      if (reticle) {
        reticle.visible = visible;
        const mat = reticle.material as THREE.MeshBasicMaterial;
        mat.color.set(isSelected ? '#22c55e' : site.isFarSide ? '#f59e0b' : '#38bdf8');
        mat.opacity = isSelected ? 0.96 : 0.54;
        reticle.scale.setScalar((isSelected ? 1.15 : 0.72) * zoomFactor);
      }
      if (ring) {
        ring.visible = visible && isSelected;
        ring.scale.setScalar(zoomFactor);
      }
    }
  }

  private syncLolaTerrain(state: LunarSceneRenderState): void {
    if (!state.lolaDem) {
      return;
    }

    const activeSite =
      state.sites.find((s) => s.id === state.selectedSiteId) ?? state.sites[0];
    const centerLat = activeSite?.latitudeDeg ?? -89.45;
    const centerLon = activeSite?.longitudeDeg ?? 130.0;
    if (this.terrainSource === state.lolaDem && this.terrainSite === state.selectedSiteId) return;

    disposeObjectTree(this.lolaGroup);
    while (this.lolaLod.levels.length) {
      this.lolaLod.removeLevel(this.lolaLod.levels[0].distance);
    }
    this.lolaGroup.clear();
    this.lolaGroup.add(this.lolaLod);

    if (!this.regolithMicroTex && typeof document !== 'undefined') {
      this.regolithMicroTex = createRegolithMicroTexture(512);
    }

    const terrainMat = new THREE.MeshStandardMaterial({
      vertexColors: true,
      bumpMap: this.regolithMicroTex,
      bumpScale: 0.022,
      roughnessMap: this.regolithMicroTex,
      roughness: 0.95,
      metalness: 0.0,
      flatShading: false,
    });

    const terrainLodSpecs = [
      { subdivision: 3, dist: 0 },
      { subdivision: 2, dist: 3.6 },
      { subdivision: 1, dist: 6.4 },
    ];

    terrainLodSpecs.forEach((spec, idx) => {
      const geo = buildSubdividedLolaGeometry(
        state.lolaDem!,
        centerLat,
        centerLon,
        spec.subdivision,
        lolaGridPointToWorld,
      );
      const mesh = new THREE.Mesh(geo, terrainMat);
      mesh.castShadow = true;
      mesh.receiveShadow = true;
      if (idx === 0) {
        this.lolaMesh = mesh;
      }
      this.lolaLod.addLevel(mesh, spec.dist);
    });

    // Retículo central de alunizaje + mástil fino de telemetría sobre el DEM real
    const centerElev =
      state.lolaDem.elevationsM[Math.floor(state.lolaDem.gridRows / 2)]?.[
        Math.floor(state.lolaDem.gridCols / 2)
      ] ?? state.lolaDem.minElevationM;
    const landerPos = latLonToLolaWorld(
      centerLat,
      centerLon,
      centerElev,
      state.lolaDem,
      centerLat,
      centerLon,
    );
    const landerReticle = new THREE.Mesh(
      new THREE.PlaneGeometry(0.32, 0.32),
      new THREE.MeshBasicMaterial({
        map: this.reticleTex,
        color: '#22c55e',
        transparent: true,
        opacity: 0.94,
        depthWrite: false,
        side: THREE.DoubleSide,
      }),
    );
    landerReticle.rotation.x = -Math.PI / 2;
    landerReticle.position.set(landerPos.x, landerPos.y + 0.02, landerPos.z);

    const landerMast = new THREE.Mesh(
      new THREE.CylinderGeometry(0.004, 0.004, 0.16, 8),
      new THREE.MeshBasicMaterial({ color: '#22c55e', transparent: true, opacity: 0.85 }),
    );
    landerMast.position.set(landerPos.x, landerPos.y + 0.1, landerPos.z);

    // Extracción / lupa desde el Polo Sur lunar hacia el bloque estratigráfico 3D
    const scannerStage = buildLolaScannerStage(
      state.lolaDem,
      centerLat,
      centerLon,
      3,
      lolaGridPointToWorld,
      -3.19,
    );

    this.terrainSource = state.lolaDem;
    this.terrainSite = state.selectedSiteId;
    this.lolaGroup.add(scannerStage.group, landerReticle, landerMast);
  }

  private computeEvaPinScale(): number {
    if (this.currentState?.viewMode3D === 'LOLA_DEM') {
      return 0.032;
    }
    return clamp((this.orbitDistance - GLOBE_RADIUS) * 0.011, 0.0011, 0.022);
  }

  private clearEvaPreview(): void {
    while (this.evaPreviewGroup.children.length > 0) {
      const child = this.evaPreviewGroup.children[0];
      this.evaPreviewGroup.remove(child);
      disposeObjectTree(child);
    }
    this.callbacks.onEvaHoverStatus?.(null);
  }

  private syncEvaRoute(state: LunarSceneRenderState): void {
    this.evaPinMeshes.length = 0;
    while (this.evaGroup.children.length > 0) {
      const child = this.evaGroup.children[0];
      this.evaGroup.remove(child);
      disposeObjectTree(child);
    }

    const waypoints = state.waypoints;
    const activeSite =
      state.sites.find((s) => s.id === state.selectedSiteId) ?? state.sites[0];
    const centerLat = activeSite?.latitudeDeg ?? -89.45;
    const centerLon = activeSite?.longitudeDeg ?? 130.0;

    if (state.evaDrawMode) {
      const maxRangeKm = state.maxEvaRangeKm ?? 10;
      const usedOneWayKm =
        waypoints.length >= 2 ? calculateEvaRouteMetrics(waypoints).oneWayKm : 0;
      const remainingOneWayKm = Math.max(0, maxRangeKm / 2 - usedOneWayKm);
      const ringCenter =
        waypoints.length > 0
          ? waypoints[waypoints.length - 1]
          : { latitudeDeg: centerLat, longitudeDeg: centerLon };

      if (remainingOneWayKm > 0.05) {
        const ringPoints: THREE.Vector3[] = [];
        if (state.viewMode3D === 'LOLA_DEM' && state.lolaDem) {
          const sample = state.lolaDem;
          const cellKm = sample.cellSpacingM / 1000;
          const meanElevM = (sample.minElevationM + sample.maxElevationM) / 2;
          const halfXKm = ((sample.gridCols - 1) * cellKm) / 2;
          const halfZKm = ((sample.gridRows - 1) * cellKm) / 2;
          const centerLocal = latLonToLolaWorld(
            ringCenter.latitudeDeg,
            ringCenter.longitudeDeg,
            ringCenter.elevationM,
            sample,
            centerLat,
            centerLon,
          );
          const segments = 64;
          for (let i = 0; i <= segments; i++) {
            const theta = (i / segments) * Math.PI * 2;
            const x = clamp(centerLocal.x + Math.cos(theta) * remainingOneWayKm, -halfXKm, halfXKm);
            const z = clamp(centerLocal.z + Math.sin(theta) * remainingOneWayKm, -halfZKm, halfZKm);
            const colFloat = clamp(x / cellKm + (sample.gridCols - 1) / 2, 0, sample.gridCols - 1);
            const rowFloat = clamp(z / cellKm + (sample.gridRows - 1) / 2, 0, sample.gridRows - 1);
            const elevM = sampleLolaElevationSmooth(sample.elevationsM, rowFloat, colFloat);
            const y = ((elevM - meanElevM) / 1000) * LOLA_VERTICAL_EXAGGERATION + 0.026;
            ringPoints.push(new THREE.Vector3(x, y, z));
          }
        } else {
          const circlePts = buildGeodesicCircleOnSphere(
            ringCenter,
            remainingOneWayKm,
            EVA_GLOBE_RADIUS,
            72,
          );
          for (const pt of circlePts) {
            ringPoints.push(new THREE.Vector3(pt.x, pt.y, pt.z));
          }
        }
        const ringGeo = new THREE.BufferGeometry().setFromPoints(ringPoints);
        const ringMat = new THREE.LineBasicMaterial({
          color: '#22c55e',
          transparent: true,
          opacity: 0.72,
        });
        this.evaGroup.add(new THREE.Line(ringGeo, ringMat));
      }
    }

    if (waypoints.length === 0) {
      return;
    }

    const pinScale = this.computeEvaPinScale();
    const pinPoints: THREE.Vector3[] = [];
    for (let i = 0; i < waypoints.length; i++) {
      const wp = waypoints[i];
      let vec: THREE.Vector3;

      if (state.viewMode3D === 'LOLA_DEM' && state.lolaDem) {
        const p = latLonToLolaWorld(
          wp.latitudeDeg,
          wp.longitudeDeg,
          wp.elevationM,
          state.lolaDem,
          centerLat,
          centerLon,
        );
        vec = new THREE.Vector3(p.x, p.y, p.z);
      } else {
        const p = latLonToLunarCartesian(wp.latitudeDeg, wp.longitudeDeg, EVA_GLOBE_RADIUS);
        vec = new THREE.Vector3(p.x, p.y, p.z);
      }

      pinPoints.push(vec);
      const pin = new THREE.Mesh(
        new THREE.OctahedronGeometry(1, 0),
        new THREE.MeshBasicMaterial({ color: i === 0 ? '#22c55e' : '#f97316' }),
      );
      pin.scale.setScalar(pinScale);
      pin.position.copy(vec);
      this.evaPinMeshes.push(pin);
      this.evaGroup.add(pin);
    }

    if (waypoints.length >= 2) {
      const curvePoints: THREE.Vector3[] = [];
      if (state.viewMode3D === 'LOLA_DEM' && state.lolaDem) {
        const sample = state.lolaDem;
        const cellKm = sample.cellSpacingM / 1000;
        const meanElevM = (sample.minElevationM + sample.maxElevationM) / 2;
        const segments = 24;
        for (let i = 0; i < pinPoints.length - 1; i++) {
          const p0 = pinPoints[i];
          const p1 = pinPoints[i + 1];
          for (let s = i === 0 ? 0 : 1; s <= segments; s++) {
            const t = s / segments;
            const x = p0.x + (p1.x - p0.x) * t;
            const z = p0.z + (p1.z - p0.z) * t;
            const colFloat = clamp(x / cellKm + (sample.gridCols - 1) / 2, 0, sample.gridCols - 1);
            const rowFloat = clamp(z / cellKm + (sample.gridRows - 1) / 2, 0, sample.gridRows - 1);
            const elevM = sampleLolaElevationSmooth(sample.elevationsM, rowFloat, colFloat);
            const y = ((elevM - meanElevM) / 1000) * LOLA_VERTICAL_EXAGGERATION + 0.028;
            curvePoints.push(new THREE.Vector3(x, y, z));
          }
        }
      } else {
        for (let i = 0; i < waypoints.length - 1; i++) {
          const arcPts = interpolateLunarSurfaceArc(
            waypoints[i],
            waypoints[i + 1],
            EVA_GLOBE_RADIUS,
            24,
          );
          for (let s = i === 0 ? 0 : 1; s < arcPts.length; s++) {
            const p = arcPts[s];
            curvePoints.push(new THREE.Vector3(p.x, p.y, p.z));
          }
        }
      }

      const lineGeo = new THREE.BufferGeometry().setFromPoints(curvePoints);
      const lineMat = new THREE.LineBasicMaterial({ color: '#f97316' });
      this.evaGroup.add(new THREE.Line(lineGeo, lineMat));
    }
  }

  private syncCelestialVectors(state: LunarSceneRenderState): void {
    const telemetry = state.currentHourTelemetry;
    const activeSite =
      state.sites.find((s) => s.id === state.selectedSiteId) ?? state.sites[0];
    const siteLat = activeSite?.latitudeDeg ?? -89.45;
    const siteLon = activeSite?.longitudeDeg ?? 130.0;

    if (!telemetry) {
      const fallbackSun = new THREE.Vector3(18, 8, 22);
      const fallbackEarth = new THREE.Vector3(-12, 5.5, 16);
      this.sunLight.position.copy(fallbackSun);
      this.sunLight.intensity = 3.6;
      this.earthLight.position.copy(fallbackEarth);
      if (this.sunHandle) {
        this.sunHandle.group.visible = true;
        this.sunHandle.group.scale.setScalar(GLOBE_SUN_RADIUS / BASE_SUN_RADIUS);
        this.sunHandle.group.position.copy(fallbackSun);
      }
      if (this.earthHandle) {
        this.earthHandle.group.visible = true;
        this.earthHandle.group.scale.setScalar(GLOBE_EARTH_RADIUS / BASE_EARTH_RADIUS);
        this.earthHandle.group.position.copy(fallbackEarth);
        this.earthHandle.group.lookAt(0, 0, 0);
        this.earthHandle.atmosphereMat.uniforms.uSunDir.value
          .copy(fallbackSun)
          .sub(fallbackEarth)
          .normalize();
      }
      return;
    }

    const sunAz = telemetry.solarAzimuthDeg * DEG_TO_RAD;
    const sunEl = telemetry.solarElevationDeg * DEG_TO_RAD;

    const sunPos = new THREE.Vector3();
    const earthPos = new THREE.Vector3();
    const isLolaMode = state.viewMode3D === 'LOLA_DEM';
    const sunDist = isLolaMode ? LOLA_SUN_DISTANCE : GLOBE_SUN_DISTANCE;
    const earthDist = isLolaMode ? LOLA_EARTH_DISTANCE : GLOBE_EARTH_DISTANCE;
    const sunScale = (isLolaMode ? LOLA_SUN_RADIUS : GLOBE_SUN_RADIUS) / BASE_SUN_RADIUS;
    const earthScale =
      (isLolaMode ? LOLA_EARTH_RADIUS : GLOBE_EARTH_RADIUS) / BASE_EARTH_RADIUS;

    if (isLolaMode) {
      this.updateShadowFrustum(4.2);
      const effectiveSunEl = Math.max(sunEl, 34 * DEG_TO_RAD);
      sunPos.set(
        Math.cos(effectiveSunEl) * Math.sin(sunAz) * sunDist,
        Math.sin(effectiveSunEl) * sunDist,
        -Math.cos(effectiveSunEl) * Math.cos(sunAz) * sunDist,
      );
      earthPos.set(-0.64, 0.12, -0.74).normalize().multiplyScalar(earthDist);

      const fillPos = sunPos
        .clone()
        .negate()
        .setY(Math.abs(sunPos.y) + 6)
        .normalize()
        .multiplyScalar(earthDist);

      this.sunLight.position.copy(sunPos);
      this.sunLight.intensity = 3.1;
      this.sunLight.color.set('#ffffff');
      this.earthLight.position.copy(fillPos);
      this.earthLight.color.set('#cbd5e1');
      this.earthLight.intensity = 0.68;
      this.ambientLight.intensity = 0.26;

      if (this.sunHandle) {
        this.sunHandle.group.visible = false;
      }
      if (this.earthHandle) {
        this.earthHandle.group.visible = true;
        this.earthHandle.group.scale.setScalar(earthScale);
        this.earthHandle.group.position.copy(earthPos);
        this.earthHandle.group.lookAt(0, -4.15, 0);
        this.earthHandle.atmosphereMat.uniforms.uSunDir.value
          .copy(sunPos)
          .sub(earthPos)
          .normalize();
      }
      return;
    }

    this.updateShadowFrustum(2.4);
    const sunDir = azElToDirectionVector(
      telemetry.solarAzimuthDeg,
      telemetry.solarElevationDeg,
      siteLat,
      siteLon,
    );
    sunPos.set(sunDir.x * sunDist, sunDir.y * sunDist, sunDir.z * sunDist);

    const earthDir = azElToDirectionVector(
      telemetry.earthAzimuthDeg,
      telemetry.earthElevationDeg,
      siteLat,
      siteLon,
    );
    const scenicEarthBack = new THREE.Vector3(-0.64, 0.12, -0.74).normalize();
    const telemetryEarthVec = new THREE.Vector3(earthDir.x, earthDir.y, earthDir.z);
    const blendedEarthDir = scenicEarthBack.lerp(telemetryEarthVec, 0.2).normalize();
    earthPos.copy(blendedEarthDir).multiplyScalar(earthDist);

    // Luz de relleno en dirección opuesta al Sol para marcar relieve en la cara nocturna (Earthshine)
    const nightFillPos = sunPos
      .clone()
      .negate()
      .add(new THREE.Vector3(0, 0, sunDist * 0.35))
      .normalize()
      .multiplyScalar(earthDist);

    this.sunLight.position.copy(sunPos);
    this.earthLight.position.copy(nightFillPos);
    this.earthLight.color.set('#9fb4d4');

    if (this.sunHandle) {
      this.sunHandle.group.visible = true;
      this.sunHandle.group.scale.setScalar(sunScale);
      this.sunHandle.group.position.copy(sunPos);
    }
    if (this.earthHandle) {
      this.earthHandle.group.visible = true;
      this.earthHandle.group.scale.setScalar(earthScale);
      this.earthHandle.group.position.copy(earthPos);
      this.earthHandle.group.lookAt(0, 0, 0);
      this.earthHandle.atmosphereMat.uniforms.uSunDir.value
        .copy(sunPos)
        .sub(earthPos)
        .normalize();
    }

    // Iluminación física lunar: mares oscuros, cara nocturna legible por Earthshine y sombras nítidas
    if (telemetry.solarElevationDeg <= 0) {
      this.sunLight.intensity = 0.06;
      this.sunLight.color.set('#dfe4ee');
      this.ambientLight.intensity = 0.016;
      this.earthLight.intensity = 0.18;
      if (this.sunHandle) {
        this.sunHandle.photosphereMat.uniforms.uIntensity.value = 0.95;
        this.sunHandle.coronaSprite.material.opacity = 0.85;
      }
    } else if (telemetry.solarElevationDeg < 3) {
      this.sunLight.intensity = 2.7;
      this.sunLight.color.set('#fcfdff');
      this.ambientLight.intensity = 0.014;
      this.earthLight.intensity = 0.14;
      if (this.sunHandle) {
        this.sunHandle.photosphereMat.uniforms.uIntensity.value = 0.94;
        this.sunHandle.coronaSprite.material.opacity = 0.9;
      }
    } else {
      this.sunLight.intensity = 3.2;
      this.sunLight.color.set('#ffffff');
      this.ambientLight.intensity = 0.014;
      this.earthLight.intensity = 0.14;
      if (this.sunHandle) {
        this.sunHandle.photosphereMat.uniforms.uIntensity.value = 1.05;
        this.sunHandle.coronaSprite.material.opacity = 0.96;
      }
    }
  }

  /** Posiciona y atenúa los sprites de lens flare del Sol sin traspasar oclusiones lunares. */
  private updateSunFlares(): void {
    if (!this.sunHandle || this.currentState?.viewMode3D === 'LOLA_DEM') return;
    const flares = this.sunHandle.flareSprites;
    const sunPos = this.sunHandle.group.position;

    const toSun = sunPos.clone().sub(this.camera.position);
    const distToSun = toSun.length();
    const camForward = new THREE.Vector3(0, 0, -1).applyQuaternion(this.camera.quaternion);
    const sunAlignment = toSun.clone().normalize().dot(camForward);

    let occluded = sunAlignment <= 0.15;

    if (!occluded && this.currentState?.viewMode3D === 'GLOBE') {
      // Comprobar si la esfera lunar oculta el centro solar desde la cámara
      const rayDir = toSun.clone().normalize();
      const oc = this.camera.position.clone();
      const b = oc.dot(rayDir);
      const c = oc.dot(oc) - GLOBE_RADIUS * GLOBE_RADIUS;
      const disc = b * b - c;
      if (disc > 0) {
        const hitT = -b - Math.sqrt(disc);
        if (hitT > 0 && hitT < distToSun) {
          occluded = true;
        }
      }
    }

    if (occluded) {
      for (const flare of flares) {
        flare.visible = false;
      }
      return;
    }

    const focalPoint = this.camera.position.clone().addScaledVector(camForward, distToSun);
    const axis = focalPoint.sub(sunPos);
    const offsets = [0.22, 0.56, 0.88];
    const baseOpacities = [0.24, 0.16, 0.18];
    const strength = clamp((sunAlignment - 0.15) / 0.85, 0, 1);

    for (let i = 0; i < flares.length; i++) {
      const flare = flares[i];
      flare.visible = strength > 0.02;
      flare.position.copy(sunPos).addScaledVector(axis, offsets[i]);
      flare.material.opacity = baseOpacities[i] * strength;
    }
  }

  /** Actualiza la escena 3D completa a partir del estado reactivo del ViewModel. */
  renderState(state: LunarSceneRenderState): void {
    if (!this.renderer) return;
    const prev = this.currentState;
    const prevMode = prev?.viewMode3D;
    const prevSite = this.currentState?.selectedSiteId;
    this.currentState = state;

    const isLolaMode = state.viewMode3D === 'LOLA_DEM';
    this.globeGroup.visible = true;
    this.lolaGroup.visible = isLolaMode;
    this.celestialGroup.visible = true;
    this.flareGroup.visible = !isLolaMode;
    if (this.deepSpaceHandle) {
      this.deepSpaceHandle.group.visible = true;
    }
    if (this.scene.background instanceof THREE.Color) {
      this.scene.background.set('#010205');
    }

    for (const matHandle of this.lunarMaterials) {
      matHandle.setDimFactor(isLolaMode ? 0.46 : 1.0);
    }
    for (const lvl of this.globeLod.levels) {
      lvl.object.castShadow = !isLolaMode;
      lvl.object.receiveShadow = !isLolaMode;
    }

    if (isLolaMode) {
      // Elevar suavemente el bloque LOLA y posicionar la Luna debajo con el origen hacia +Y
      this.lolaGroup.position.set(0, 0.72, 0);
      this.lolaGroup.scale.setScalar(0.68);
      this.evaGroup.position.set(0, 0.72, 0);
      this.evaGroup.scale.setScalar(0.68);
      this.evaGroup.quaternion.identity();
      this.evaPreviewGroup.position.copy(this.evaGroup.position);
      this.evaPreviewGroup.scale.copy(this.evaGroup.scale);
      this.evaPreviewGroup.quaternion.copy(this.evaGroup.quaternion);

      this.globeGroup.position.set(0, -3.25, 0);
      this.globeGroup.scale.setScalar(1.09);

      const activeSite =
        state.sites.find((s) => s.id === state.selectedSiteId) ?? state.sites[0];
      const siteCart = latLonToLunarCartesian(
        activeSite?.latitudeDeg ?? -89.45,
        activeSite?.longitudeDeg ?? 130.0,
        1,
      );
      const siteUnit = new THREE.Vector3(siteCart.x, siteCart.y, siteCart.z).normalize();
      this.globeGroup.quaternion.setFromUnitVectors(siteUnit, new THREE.Vector3(0, 1, 0));
    } else {
      this.lolaGroup.position.set(0, 0, 0);
      this.lolaGroup.scale.setScalar(1.0);
      this.globeGroup.position.set(0, 0, 0);
      this.globeGroup.scale.setScalar(1.0);
      const libration = computeLunarLibrationAngles(state.currentHourTelemetry?.utcIso);
      this.globeGroup.rotation.set(
        libration.deltaLatRad,
        libration.deltaLonRad,
        libration.axialSpinRad,
        'YXZ',
      );
      this.evaGroup.position.set(0, 0, 0);
      this.evaGroup.scale.setScalar(1.0);
      this.evaGroup.quaternion.copy(this.globeGroup.quaternion);
      this.evaPreviewGroup.position.copy(this.evaGroup.position);
      this.evaPreviewGroup.scale.copy(this.evaGroup.scale);
      this.evaPreviewGroup.quaternion.copy(this.evaGroup.quaternion);
    }
    this.globeGroup.updateMatrixWorld();
    this.lolaGroup.updateMatrixWorld();

    const surfaceChanged = prevSite !== state.selectedSiteId || prevMode !== state.viewMode3D;
    const evaChanged =
      prev?.evaDrawMode !== state.evaDrawMode ||
      prev?.maxEvaRangeKm !== state.maxEvaRangeKm;
    if (surfaceChanged || evaChanged || prev?.sites !== state.sites) {
      this.syncSiteMarkers(
        state.sites,
        state.selectedSiteId,
        !isLolaMode && !this.welcomeIdleSpin && !state.evaDrawMode,
      );
    }
    if (isLolaMode) this.syncLolaTerrain(state);
    if (
      surfaceChanged ||
      evaChanged ||
      prev?.waypoints !== state.waypoints ||
      prev?.lolaDem !== state.lolaDem
    ) {
      this.syncEvaRoute(state);
    }
    if (!state.evaDrawMode) {
      this.clearEvaPreview();
    }
    if (surfaceChanged || prev?.currentHourTelemetry !== state.currentHourTelemetry) {
      this.syncCelestialVectors(state);
    }
    if (surfaceChanged) this.clearHover();
    if (this.welcomeIdleSpin && !this.welcomeFramed && state.currentHourTelemetry && !this.isDragging) {
      this.frameWelcomeHero();
    }
    if (this.entrancePanels && state.currentHourTelemetry && !surfaceChanged) this.startEntrance();

    if (
      !this.welcomeIdleSpin &&
      !this.entrance &&
      !this.entrancePanels &&
      (prevMode !== state.viewMode3D || prevSite !== state.selectedSiteId)
    ) {
      this.focusCameraForState(state, prevMode === undefined);
    } else if (
      !this.welcomeIdleSpin &&
      !this.entrance &&
      !this.entrancePanels &&
      !isLolaMode &&
      prev &&
      !prev.evaDrawMode &&
      state.evaDrawMode
    ) {
      this.focusEvaZone();
    }
  }

  /** Activa o detiene la rotación orbital automática de la pantalla de bienvenida. */
  setWelcomeIdleSpin(enabled: boolean): void {
    this.welcomeIdleSpin = enabled;
    if (enabled) {
      this.welcomeFramed = false;
      this.orbitYaw = 0.48;
      this.targetOrbitYaw = 0.48;
      this.orbitPitch = -0.14;
      this.targetOrbitPitch = -0.14;
      this.orbitDistance = 5.05;
      this.targetOrbitDistance = 5.05;
      this.orbitQuat.copy(quaternionFromOrbitAngles(this.orbitYaw, this.orbitPitch));
      this.targetOrbitQuat.copy(this.orbitQuat);
      this.updateCameraTransform();
      if (this.currentState?.currentHourTelemetry) {
        this.frameWelcomeHero();
      }
    }
    if (this.currentState) {
      this.syncSiteMarkers(
        this.currentState.sites,
        this.currentState.selectedSiteId,
        this.currentState.viewMode3D !== 'LOLA_DEM' && !this.welcomeIdleSpin,
      );
    }
  }

  private shortestAngleTarget(current: number, desired: number): number {
    const twoPi = Math.PI * 2;
    let delta = (desired - current) % twoPi;
    if (delta > Math.PI) delta -= twoPi;
    if (delta < -Math.PI) delta += twoPi;
    return current + delta;
  }

  private syncYawPitchFromCurrentQuat(): void {
    const radial = Z_AXIS.clone().applyQuaternion(this.orbitQuat).normalize();
    this.orbitPitch = Math.asin(clamp(radial.y, -1, 1));
    if (Math.hypot(radial.x, radial.z) > 1e-4) {
      this.orbitYaw = Math.atan2(radial.x, radial.z);
    }
    this.targetOrbitYaw = this.orbitYaw;
    this.targetOrbitPitch = this.orbitPitch;
  }

  private focusCameraForState(state: LunarSceneRenderState, immediate = false): void {
    this.cancelEntrance();
    this.syncYawPitchFromCurrentQuat();
    let nextYaw = this.orbitYaw;
    let nextPitch = this.orbitPitch;
    let nextDistance: number;

    if (state.viewMode3D === 'LOLA_DEM') {
      const sunAzRad = (state.currentHourTelemetry?.solarAzimuthDeg ?? 225) * DEG_TO_RAD;
      nextYaw = Math.PI - sunAzRad + 0.85;
      nextPitch = 0.44;
      nextDistance = 7.4;
    } else {
      const site = state.sites.find((s) => s.id === state.selectedSiteId);
      if (site) {
        if (site.latitudeDeg < -75 && !site.isFarSide) {
          nextYaw = site.longitudeDeg * DEG_TO_RAD + 0.35;
          nextPitch = -1.18;
        } else {
          nextYaw = site.longitudeDeg * DEG_TO_RAD + 0.65;
          nextPitch = clamp(site.latitudeDeg * DEG_TO_RAD * 0.65, -1.25, 1.25);
        }
      }
      nextDistance = 4.3;
    }

    this.targetOrbitYaw = this.shortestAngleTarget(this.orbitYaw, nextYaw);
    this.targetOrbitPitch = nextPitch;
    this.targetOrbitDistance = nextDistance;
    this.targetOrbitQuat.copy(quaternionFromOrbitAngles(this.targetOrbitYaw, this.targetOrbitPitch));

    if (immediate || this.reducedMotion.matches) {
      this.orbitYaw = this.targetOrbitYaw;
      this.orbitPitch = this.targetOrbitPitch;
      this.orbitDistance = this.targetOrbitDistance;
      this.orbitQuat.copy(this.targetOrbitQuat);
      this.updateCameraTransform();
    }
  }

  private frameWelcomeHero(): void {
    if (!this.earthHandle) return;
    this.welcomeFramed = true;
    const distance = 5.05;
    const sun = this.sunLight.position.clone().normalize();
    const earth = this.earthHandle.group.position;
    const rect = this.container.getBoundingClientRect();
    const focal =
      rect.height > 0
        ? rect.height / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)))
        : 600;
    const lunarRadius = (focal * GLOBE_RADIUS) / Math.sqrt(distance ** 2 - GLOBE_RADIUS ** 2);
    const up = new THREE.Vector3();
    const right = new THREE.Vector3();
    const radial = new THREE.Vector3();
    let best = Infinity;
    let bestYaw = this.orbitYaw;
    let bestPitch = this.orbitPitch;

    for (let lat = -48; lat <= 48; lat += 4) {
      const pitch = THREE.MathUtils.degToRad(lat);
      for (let lon = -180; lon < 180; lon += 4) {
        const yaw = THREE.MathUtils.degToRad(lon);
        radial.setFromSphericalCoords(1, Math.PI / 2 - pitch, yaw);
        const depth = distance - earth.dot(radial);
        if (depth <= distance) continue;
        right.set(Math.cos(yaw), 0, -Math.sin(yaw));
        up.crossVectors(radial, right);
        const x = (focal * earth.dot(right)) / depth;
        const y = (-focal * earth.dot(up)) / depth;
        const earthRadius = (focal * GLOBE_EARTH_RADIUS) / depth;
        const screenX = rect.left + rect.width / 2 + x;
        const screenY = rect.top + rect.height / 2 + y;
        const inSignatureZone = screenX < rect.left + 430 && screenY > rect.bottom - 230;
        const clipped =
          Math.max(
            0,
            Math.abs(x) + earthRadius * 0.55 - rect.width / 2,
            Math.abs(y) + earthRadius * 0.55 - rect.height / 2,
          ) / Math.max(1, lunarRadius);
        const phase = sun.dot(radial);
        const tilt = Math.abs(Math.abs(sun.dot(right)) - Math.abs(sun.dot(up)));
        const clearance = Math.hypot(x, y) - lunarRadius - earthRadius * 0.85;
        const separationPenalty =
          clearance < 0
            ? (Math.abs(clearance) / lunarRadius) * 2.5
            : Math.abs(clearance - lunarRadius * 0.55) / lunarRadius;
        const score =
          4.2 * Math.abs(phase - 0.34) +
          0.9 * tilt +
          separationPenalty +
          3 * clipped +
          (inSignatureZone ? 2.5 : 0);
        if (score < best) {
          best = score;
          bestYaw = yaw;
          bestPitch = pitch;
        }
      }
    }

    this.orbitYaw = bestYaw;
    this.orbitPitch = bestPitch;
    this.orbitDistance = distance;
    this.targetOrbitYaw = bestYaw;
    this.targetOrbitPitch = bestPitch;
    this.targetOrbitDistance = distance;
    this.orbitQuat.copy(quaternionFromOrbitAngles(bestYaw, bestPitch));
    this.targetOrbitQuat.copy(this.orbitQuat);
    this.updateCameraTransform();
  }

  enterGlobe(panels: readonly DOMRect[]): void {
    this.welcomeIdleSpin = false;
    this.entrancePanels = panels;
    if (this.currentState) {
      this.syncSiteMarkers(
        this.currentState.sites,
        this.currentState.selectedSiteId,
        this.currentState.viewMode3D !== 'LOLA_DEM',
      );
    }
    if (this.currentState?.currentHourTelemetry) this.startEntrance();
  }

  private startEntrance(): void {
    const panels = this.entrancePanels;
    this.entrancePanels = null;
    if (!panels || !this.earthHandle) return;
    const distance = 6;
    const sun = this.sunLight.position.clone().normalize();
    const earth = this.earthHandle.group.position;
    const rect = this.container.getBoundingClientRect();
    const focal = rect.height / (2 * Math.tan(THREE.MathUtils.degToRad(this.camera.fov / 2)));
    const lunarRadius = focal * GLOBE_RADIUS / Math.sqrt(distance ** 2 - GLOBE_RADIUS ** 2);
    const up = new THREE.Vector3();
    const right = new THREE.Vector3();
    const radial = new THREE.Vector3();
    let best = Infinity;
    let bestYaw = this.orbitYaw;
    let bestPitch = this.orbitPitch;
    for (let lat = -72; lat <= 72; lat += 4) {
      const pitch = THREE.MathUtils.degToRad(lat);
      for (let lon = -180; lon < 180; lon += 4) {
        const yaw = THREE.MathUtils.degToRad(lon);
        radial.setFromSphericalCoords(1, Math.PI / 2 - pitch, yaw);
        const depth = distance - earth.dot(radial);
        if (depth <= distance) continue;
        right.set(Math.cos(yaw), 0, -Math.sin(yaw));
        up.crossVectors(radial, right);
        const x = focal * earth.dot(right) / depth;
        const y = -focal * earth.dot(up) / depth;
        const earthRadius = focal * GLOBE_EARTH_RADIUS / depth;
        const screenX = rect.left + rect.width / 2 + x;
        const screenY = rect.top + rect.height / 2 + y;
        const blocked = panels.some(p => screenX >= p.left && screenX <= p.right && screenY >= p.top && screenY <= p.bottom);
        const clipped = Math.max(0, Math.abs(x) + earthRadius * 0.5 - rect.width / 2,
          Math.abs(y) + earthRadius * 0.5 - rect.height / 2) / Math.max(1, lunarRadius);
        const phase = sun.dot(radial);
        const diagonalBonus = Math.abs(Math.abs(sun.dot(right)) - Math.abs(sun.dot(up)));
        const verticalDiag = Math.abs(sun.dot(up)) < 0.3 ? 0.5 : 0;
        const clearance = Math.hypot(x, y) - lunarRadius - earthRadius;
        const score = 4 * Math.abs(phase - 0.2) + diagonalBonus + verticalDiag + Math.abs(clearance) / lunarRadius +
          3 * clipped + (blocked ? 2 : 0);
        if (score < best) {
          best = score;
          bestYaw = yaw;
          bestPitch = pitch;
        }
      }
    }
    this.targetOrbitYaw = this.shortestAngleTarget(this.orbitYaw, bestYaw);
    this.targetOrbitPitch = bestPitch;
    this.targetOrbitDistance = distance;
    this.targetOrbitQuat.copy(quaternionFromOrbitAngles(bestYaw, bestPitch));
    this.entrance = { started: performance.now(), quat: this.orbitQuat.clone(), distance: this.orbitDistance };
    this.advanceEntrance(this.entrance.started);
  }

  private advanceEntrance(now: number): void {
    const flight = this.entrance;
    if (!flight) return;
    const t = this.reducedMotion.matches ? 1 : clamp((now - flight.started) / 800, 0, 1);
    const eased = t * t * (3 - 2 * t);
    this.orbitQuat.slerpQuaternions(flight.quat, this.targetOrbitQuat, eased).normalize();
    this.orbitDistance = THREE.MathUtils.lerp(flight.distance, this.targetOrbitDistance, eased);
    this.syncYawPitchFromCurrentQuat();
    this.updateCameraTransform();
    if (t === 1) this.entrance = null;
  }

  private cancelEntrance(): void {
    this.entrancePanels = null;
    if (!this.entrance) return;
    this.entrance = null;
    this.syncYawPitchFromCurrentQuat();
    this.targetOrbitQuat.copy(this.orbitQuat);
    this.targetOrbitDistance = this.orbitDistance;
  }

  /** Acerca la cámara a altitud táctica cenital sobre la zona EVA activa (anillo de 10 km). */
  focusEvaZone(anchor?: Pick<Waypoint, 'latitudeDeg' | 'longitudeDeg'>): void {
    if (!this.currentState) return;
    if (this.currentState.viewMode3D === 'LOLA_DEM') {
      this.focusCameraForState(this.currentState, false);
      return;
    }

    this.cancelEntrance();
    this.welcomeIdleSpin = false;
    this.syncYawPitchFromCurrentQuat();

    const waypoints = this.currentState.waypoints;
    const activeSite =
      this.currentState.sites.find((s) => s.id === this.currentState?.selectedSiteId) ??
      this.currentState.sites[0];
    const target =
      anchor ??
      waypoints[waypoints.length - 1] ?? {
        latitudeDeg: activeSite?.latitudeDeg ?? 0.674,
        longitudeDeg: activeSite?.longitudeDeg ?? 23.473,
      };

    const localVec = latLonToLunarCartesian(target.latitudeDeg, target.longitudeDeg, 1);
    const worldDir = new THREE.Vector3(localVec.x, localVec.y, localVec.z)
      .applyQuaternion(this.globeGroup.quaternion)
      .normalize();

    const nextPitch = Math.asin(clamp(worldDir.y, -1, 1));
    const nextYaw =
      Math.hypot(worldDir.x, worldDir.z) > 1e-4 ? Math.atan2(worldDir.x, worldDir.z) : 0;

    this.targetOrbitYaw = this.shortestAngleTarget(this.orbitYaw, nextYaw);
    this.targetOrbitPitch = nextPitch;
    this.targetOrbitDistance = EVA_TACTICAL_DISTANCE;
    this.targetOrbitQuat.copy(quaternionFromOrbitAngles(this.targetOrbitYaw, this.targetOrbitPitch));

    if (this.reducedMotion.matches) {
      this.orbitYaw = this.targetOrbitYaw;
      this.orbitPitch = this.targetOrbitPitch;
      this.orbitDistance = this.targetOrbitDistance;
      this.orbitQuat.copy(this.targetOrbitQuat);
      this.updateCameraTransform();
    }
  }

  resetCamera(): void {
    this.cancelEntrance();
    this.welcomeIdleSpin = false;
    if (this.currentState) {
      this.focusCameraForState(this.currentState, false);
    } else {
      this.targetOrbitYaw = this.shortestAngleTarget(this.orbitYaw, 0.45);
      this.targetOrbitPitch = -0.35;
      this.targetOrbitDistance = 4.3;
      this.targetOrbitQuat.copy(quaternionFromOrbitAngles(this.targetOrbitYaw, this.targetOrbitPitch));
    }
  }

  private updateCameraTransform(): void {
    const radial = Z_AXIS.clone().applyQuaternion(this.orbitQuat).normalize();
    const northTangent = Y_AXIS.clone().applyQuaternion(this.orbitQuat).normalize();

    this.camera.position.copy(radial).multiplyScalar(this.orbitDistance);

    if (this.currentState?.viewMode3D === 'LOLA_DEM') {
      this.camera.up.copy(northTangent);
      this.camera.lookAt(0, -0.52, 0);
    } else {
      const grazingRaw = clamp(
        (2.65 - this.orbitDistance) / (2.65 - MIN_CAMERA_DISTANCE),
        0,
        1,
      );
      const grazingSmooth = grazingRaw * grazingRaw * (3 - 2 * grazingRaw);
      const horizonBlend = this.currentState?.evaDrawMode ? 0 : grazingSmooth * 0.62;

      if (horizonBlend > 0.001) {
        const lookDir = radial
          .clone()
          .multiplyScalar(-1)
          .lerp(northTangent, horizonBlend)
          .normalize();
        const upDir = northTangent.clone().lerp(radial, horizonBlend).normalize();
        const target = this.camera.position.clone().addScaledVector(lookDir, 2.0);
        this.camera.up.copy(upDir);
        this.camera.lookAt(target);
      } else {
        this.camera.up.copy(northTangent);
        this.camera.lookAt(0, 0, 0);
      }
    }

    if (this.currentState?.viewMode3D !== 'LOLA_DEM') {
      if (this.evaPinMeshes.length > 0) {
        const pinScale = this.computeEvaPinScale();
        for (const pin of this.evaPinMeshes) {
          pin.scale.setScalar(pinScale);
        }
      }
      const siteZoomFactor = clamp(
        (this.orbitDistance - GLOBE_RADIUS) / (4.3 - GLOBE_RADIUS),
        0.14,
        1.0,
      );
      for (const site of this.currentState?.sites ?? []) {
        const isSelected = site.id === this.currentState?.selectedSiteId;
        const reticle = this.siteMeshes.get(site.id);
        const ring = this.siteRings.get(site.id);
        if (reticle && reticle.visible) {
          reticle.scale.setScalar((isSelected ? 1.15 : 0.72) * siteZoomFactor);
        }
        if (ring && ring.visible) {
          ring.scale.setScalar(siteZoomFactor);
        }
      }
    }

    for (const matHandle of this.lunarMaterials) {
      matHandle.setCameraDistance(this.orbitDistance);
    }
  }

  private getNormalizedPointer(event: PointerEvent): THREE.Vector2 | null {
    const targetEl = this.renderer?.domElement ?? this.container;
    const rect = targetEl.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) {
      return null;
    }
    return new THREE.Vector2(
      ((event.clientX - rect.left) / rect.width) * 2 - 1,
      -((event.clientY - rect.top) / rect.height) * 2 + 1,
    );
  }

  private getActiveGlobeMesh(): THREE.Object3D | null {
    return this.globeLod.levels[this.globeLod.getCurrentLevel()]?.object ?? this.globeMesh;
  }

  private getActiveLolaMesh(): THREE.Object3D | null {
    return this.lolaLod.levels[this.lolaLod.getCurrentLevel()]?.object ?? this.lolaMesh;
  }

  private handlePointerClick(event: PointerEvent): void {
    if (!this.currentState) {
      return;
    }
    const ndc = this.getNormalizedPointer(event);
    if (!ndc) {
      return;
    }

    this.raycaster.setFromCamera(ndc, this.camera);

    if (this.currentState.viewMode3D === 'GLOBE') {
      if (!this.currentState.evaDrawMode) {
        const surface = this.raycaster.ray.intersectSphere(this.globeSurface, this.surfaceHit);
        const surfaceDistance = surface ? this.raycaster.ray.origin.distanceTo(surface) : Infinity;
        const markers = Array.from(this.siteMeshes.values());
        const siteHits = this.raycaster.intersectObjects(markers, false);
        if (siteHits.length > 0 && siteHits[0].distance <= surfaceDistance) {
          const siteId = siteHits[0].object.userData.siteId as LunarSiteId | undefined;
          if (siteId) {
            this.callbacks.onSelectSite(siteId);
            return;
          }
        }
      } else {
        const activeGlobe = this.getActiveGlobeMesh();
        if (activeGlobe) {
          const globeHits = this.raycaster.intersectObject(activeGlobe, false);
          if (globeHits.length > 0) {
            const wasEmpty = this.currentState.waypoints.length === 0;
            this.globeGroup.updateMatrixWorld();
            const pt = globeHits[0].point.clone();
            this.globeGroup.worldToLocal(pt);
            const coords = cartesianToLatLon(pt.x, pt.y, pt.z);
            if (validateLunarCoordinates(coords.latitudeDeg, coords.longitudeDeg)) {
              this.callbacks.onAddWaypoint(coords);
              if (wasEmpty && this.orbitDistance > 2.0) {
                this.focusEvaZone(coords);
              }
            }
          }
        }
      }
      return;
    }

    const activeLola = this.getActiveLolaMesh();
    if (
      this.currentState.viewMode3D === 'LOLA_DEM' &&
      this.currentState.evaDrawMode &&
      activeLola &&
      this.currentState.lolaDem
    ) {
      const hits = this.raycaster.intersectObject(activeLola, false);
      if (hits.length > 0) {
        this.lolaGroup.updateMatrixWorld();
        const localHit = hits[0].point.clone();
        this.lolaGroup.worldToLocal(localHit);
        const sample = this.currentState.lolaDem;
        const activeSite =
          this.currentState.sites.find((s) => s.id === this.currentState?.selectedSiteId) ??
          this.currentState.sites[0];
        const centerLat = activeSite?.latitudeDeg ?? -89.45;
        const centerLon = activeSite?.longitudeDeg ?? 130.0;
        const cellKm = sample.cellSpacingM / 1000;
        const col = clamp(
          Math.round(localHit.x / cellKm + (sample.gridCols - 1) / 2),
          0,
          sample.gridCols - 1,
        );
        const row = clamp(
          Math.round(localHit.z / cellKm + (sample.gridRows - 1) / 2),
          0,
          sample.gridRows - 1,
        );
        const elevM = sample.elevationsM[row]?.[col] ?? sample.minElevationM;
        const world = lolaGridPointToWorld(row, col, elevM, sample, centerLat, centerLon);
        if (validateLunarCoordinates(world.latitudeDeg, world.longitudeDeg)) {
          this.callbacks.onAddWaypoint({
            latitudeDeg: world.latitudeDeg,
            longitudeDeg: world.longitudeDeg,
            elevationM: elevM,
          });
        }
      }
    }
  }

  private applyOrbitRotationStep(deltaYaw: number, deltaPitch: number): void {
    const wasWelcome = this.welcomeIdleSpin;
    this.welcomeIdleSpin = false;
    if (wasWelcome && this.currentState) {
      this.syncSiteMarkers(
        this.currentState.sites,
        this.currentState.selectedSiteId,
        this.currentState.viewMode3D !== 'LOLA_DEM',
      );
    }
    if (this.currentState?.viewMode3D === 'LOLA_DEM') {
      this.orbitYaw += deltaYaw;
      this.orbitPitch = clamp(this.orbitPitch + deltaPitch, -Math.PI / 2, Math.PI / 2);
      this.targetOrbitYaw = this.orbitYaw;
      this.targetOrbitPitch = this.orbitPitch;
      this.orbitQuat.copy(quaternionFromOrbitAngles(this.orbitYaw, this.orbitPitch));
    } else {
      this.orbitQuat.copy(applyFreeOrbitDelta(this.orbitQuat, deltaYaw, deltaPitch));
    }
    this.targetOrbitQuat.copy(this.orbitQuat);
    this.updateCameraTransform();
  }

  private readonly onPointerDown = (event: PointerEvent): void => {
    if (!event.isPrimary || event.button !== 0) return;
    (event.currentTarget as Element).setPointerCapture(event.pointerId);
    this.clearHover();
    this.cancelEntrance();
    if (this.currentState?.viewMode3D === 'LOLA_DEM') {
      this.syncYawPitchFromCurrentQuat();
    }
    this.isDragging = true;
    this.dragMoved = false;
    this.pointerDownPos = { x: event.clientX, y: event.clientY };
    this.lastPointerPos = { x: event.clientX, y: event.clientY };
  };

  private readonly onPointerMove = (event: PointerEvent): void => {
    if (!event.isPrimary) return;
    if (this.isDragging) {
      const dx = event.clientX - this.lastPointerPos.x;
      const dy = event.clientY - this.lastPointerPos.y;
      if (
        Math.hypot(
          event.clientX - this.pointerDownPos.x,
          event.clientY - this.pointerDownPos.y,
        ) > 5
      ) {
        this.dragMoved = true;
      }

      const orbitSpeed =
        this.currentState?.viewMode3D === 'LOLA_DEM'
          ? 0.008
          : 0.008 * clamp((this.orbitDistance - GLOBE_RADIUS) / (4.3 - GLOBE_RADIUS), 0.07, 1.0);
      this.applyOrbitRotationStep(-dx * orbitSpeed, dy * orbitSpeed);
      this.lastPointerPos = { x: event.clientX, y: event.clientY };
      return;
    }

    if (event.pointerType !== 'touch') this.pendingHover = event;
  };

  private readonly clearHover = (): void => {
    this.pendingHover = null;
    this.clearEvaPreview();
    this.callbacks.onHoverCoordinates?.(null);
  };

  private readonly cancelDrag = (): void => {
    this.isDragging = false;
    this.clearHover();
  };

  private updateEvaHoverFeedback(cursorWp: Waypoint, fallbackInfo: string): void {
    const state = this.currentState;
    if (!state || !state.evaDrawMode) {
      this.clearEvaPreview();
      this.callbacks.onHoverCoordinates?.(fallbackInfo);
      return;
    }

    const maxRangeKm = state.maxEvaRangeKm ?? 10;
    const waypoints = state.waypoints;
    if (waypoints.length === 0) {
      this.clearEvaPreview();
      this.callbacks.onHoverCoordinates?.(
        `EVA WP1 · LAT ${cursorWp.latitudeDeg.toFixed(2)}° / LON ${cursorWp.longitudeDeg.toFixed(2)}° · Clic para fijar inicio (límite ${maxRangeKm.toFixed(0)} km ida/vuelta)`,
      );
      return;
    }

    const lastWp = waypoints[waypoints.length - 1];
    const segKm = calculateHaversineLunarDistanceKm(lastWp, cursorWp);
    const projected = calculateEvaRouteMetrics([...waypoints, cursorWp]);
    const inRange = projected.roundTripKm <= maxRangeKm;
    const previewColor = inRange ? '#22c55e' : '#ef4444';

    while (this.evaPreviewGroup.children.length > 0) {
      const child = this.evaPreviewGroup.children[0];
      this.evaPreviewGroup.remove(child);
      disposeObjectTree(child);
    }

    const linePoints: THREE.Vector3[] = [];
    let cursorPos: THREE.Vector3;

    if (state.viewMode3D === 'LOLA_DEM' && state.lolaDem) {
      const activeSite =
        state.sites.find((s) => s.id === state.selectedSiteId) ?? state.sites[0];
      const centerLat = activeSite?.latitudeDeg ?? -89.45;
      const centerLon = activeSite?.longitudeDeg ?? 130.0;
      const sample = state.lolaDem;
      const cellKm = sample.cellSpacingM / 1000;
      const meanElevM = (sample.minElevationM + sample.maxElevationM) / 2;

      const p0 = latLonToLolaWorld(
        lastWp.latitudeDeg,
        lastWp.longitudeDeg,
        lastWp.elevationM,
        sample,
        centerLat,
        centerLon,
      );
      const p1 = latLonToLolaWorld(
        cursorWp.latitudeDeg,
        cursorWp.longitudeDeg,
        cursorWp.elevationM,
        sample,
        centerLat,
        centerLon,
      );
      cursorPos = new THREE.Vector3(p1.x, p1.y, p1.z);

      const segments = 20;
      for (let s = 0; s <= segments; s++) {
        const t = s / segments;
        const x = p0.x + (p1.x - p0.x) * t;
        const z = p0.z + (p1.z - p0.z) * t;
        const colFloat = clamp(x / cellKm + (sample.gridCols - 1) / 2, 0, sample.gridCols - 1);
        const rowFloat = clamp(z / cellKm + (sample.gridRows - 1) / 2, 0, sample.gridRows - 1);
        const elevM = sampleLolaElevationSmooth(sample.elevationsM, rowFloat, colFloat);
        const y = ((elevM - meanElevM) / 1000) * LOLA_VERTICAL_EXAGGERATION + 0.03;
        linePoints.push(new THREE.Vector3(x, y, z));
      }
    } else {
      const arcPts = interpolateLunarSurfaceArc(lastWp, cursorWp, EVA_GLOBE_RADIUS, 20);
      for (const pt of arcPts) {
        linePoints.push(new THREE.Vector3(pt.x, pt.y, pt.z));
      }
      const endCart = latLonToLunarCartesian(
        cursorWp.latitudeDeg,
        cursorWp.longitudeDeg,
        EVA_GLOBE_RADIUS,
      );
      cursorPos = new THREE.Vector3(endCart.x, endCart.y, endCart.z);
    }

    const previewGeo = new THREE.BufferGeometry().setFromPoints(linePoints);
    const previewMat = new THREE.LineBasicMaterial({
      color: previewColor,
      transparent: true,
      opacity: 0.9,
    });
    const marker = new THREE.Mesh(
      new THREE.OctahedronGeometry(1, 0),
      new THREE.MeshBasicMaterial({ color: previewColor, transparent: true, opacity: 0.9 }),
    );
    marker.scale.setScalar(this.computeEvaPinScale() * 0.9);
    marker.position.copy(cursorPos);

    this.evaPreviewGroup.add(new THREE.Line(previewGeo, previewMat), marker);
    this.callbacks.onEvaHoverStatus?.(inRange ? 'in-range' : 'out-of-range');
    this.callbacks.onHoverCoordinates?.(
      `+${segKm.toFixed(2)} km · Ida/Vuelta ${projected.roundTripKm.toFixed(2)} / ${maxRangeKm.toFixed(0)} km · ${inRange ? 'EN RANGO' : 'FUERA DE RANGO'}`,
    );
  }

  private updateHover(event: PointerEvent): void {
    if (this.callbacks.onHoverCoordinates && this.currentState) {
      const ndc = this.getNormalizedPointer(event);
      if (!ndc) return;
      this.raycaster.setFromCamera(ndc, this.camera);
      if (this.currentState.viewMode3D === 'GLOBE') {
        const hit = this.raycaster.ray.intersectSphere(this.globeSurface, this.surfaceHit);
        if (hit) {
          const localPt = this.globeGroup.worldToLocal(hit);
          const c = cartesianToLatLon(localPt.x, localPt.y, localPt.z);
          this.updateEvaHoverFeedback(
            c,
            `LAT ${c.latitudeDeg.toFixed(2)}° / LON ${c.longitudeDeg.toFixed(2)}°`,
          );
          return;
        }
      } else if (this.currentState.lolaDem) {
        const activeLola = this.getActiveLolaMesh();
        if (!activeLola) return;
        const hits = this.raycaster.intersectObject(activeLola, false);
        if (hits.length > 0) {
          this.lolaGroup.updateMatrixWorld();
          const localHit = hits[0].point.clone();
          this.lolaGroup.worldToLocal(localHit);
          const sample = this.currentState.lolaDem;
          const cellKm = sample.cellSpacingM / 1000;
          const col = clamp(
            Math.round(localHit.x / cellKm + (sample.gridCols - 1) / 2),
            0,
            sample.gridCols - 1,
          );
          const row = clamp(
            Math.round(localHit.z / cellKm + (sample.gridRows - 1) / 2),
            0,
            sample.gridRows - 1,
          );
          const elevM = sample.elevationsM[row]?.[col] ?? sample.minElevationM;
          const site = this.currentState.sites.find((s) => s.id === this.currentState?.selectedSiteId);
          const point = lolaGridPointToWorld(row, col, elevM, sample, site?.latitudeDeg ?? -89.45, site?.longitudeDeg ?? 130);
          this.updateEvaHoverFeedback(
            {
              latitudeDeg: point.latitudeDeg,
              longitudeDeg: point.longitudeDeg,
              elevationM: elevM,
            },
            `LAT ${point.latitudeDeg.toFixed(3)}° / LON ${point.longitudeDeg.toFixed(3)}° · ${elevM.toFixed(0)} m`,
          );
          return;
        }
      }
      this.clearEvaPreview();
      this.callbacks.onHoverCoordinates(null);
    }
  }

  private readonly onPointerUp = (event: PointerEvent): void => {
    if (!event.isPrimary) return;
    const wasClick = this.isDragging && !this.dragMoved;
    this.isDragging = false;
    if (wasClick) {
      this.handlePointerClick(event);
    }
  };

  private readonly onWheel = (event: WheelEvent): void => {
    event.preventDefault();
    this.welcomeIdleSpin = false;
    this.cancelEntrance();
    const zoomStepScale = this.orbitDistance < 2.6 ? 0.0012 : 0.0024;
    this.orbitDistance = clamp(
      this.orbitDistance + event.deltaY * zoomStepScale,
      MIN_CAMERA_DISTANCE,
      MAX_CAMERA_DISTANCE,
    );
    this.targetOrbitDistance = this.orbitDistance;
    this.updateCameraTransform();
  };

  private readonly onKeyDown = (event: KeyboardEvent): void => {
    this.cancelEntrance();
    const step = 0.1;
    const zoomStep = this.orbitDistance < 2.6 ? 0.2 : 0.35;
    switch (event.key) {
      case 'ArrowLeft':
        event.preventDefault();
        this.applyOrbitRotationStep(-step, 0);
        break;
      case 'ArrowRight':
        event.preventDefault();
        this.applyOrbitRotationStep(step, 0);
        break;
      case 'ArrowUp':
        event.preventDefault();
        this.applyOrbitRotationStep(0, step);
        break;
      case 'ArrowDown':
        event.preventDefault();
        this.applyOrbitRotationStep(0, -step);
        break;
      case '+':
      case '=':
        this.welcomeIdleSpin = false;
        this.orbitDistance = clamp(
          this.orbitDistance - zoomStep,
          MIN_CAMERA_DISTANCE,
          MAX_CAMERA_DISTANCE,
        );
        this.targetOrbitDistance = this.orbitDistance;
        this.updateCameraTransform();
        break;
      case '-':
      case '_':
        this.welcomeIdleSpin = false;
        this.orbitDistance = clamp(
          this.orbitDistance + zoomStep,
          MIN_CAMERA_DISTANCE,
          MAX_CAMERA_DISTANCE,
        );
        this.targetOrbitDistance = this.orbitDistance;
        this.updateCameraTransform();
        break;
      case '0':
        this.resetCamera();
        break;
      default:
        break;
    }
  };

  private bindEvents(): void {
    const el = this.renderer?.domElement ?? this.container;
    el.addEventListener('pointerdown', this.onPointerDown);
    el.addEventListener('pointermove', this.onPointerMove);
    el.addEventListener('pointerleave', this.clearHover);
    el.addEventListener('pointercancel', this.cancelDrag);
    el.addEventListener('pointerup', this.onPointerUp);
    el.addEventListener('wheel', this.onWheel, { passive: false });
    this.container.addEventListener('keydown', this.onKeyDown);

    if (typeof ResizeObserver !== 'undefined') {
      this.resizeObserver = new ResizeObserver(() => {
        this.resize();
      });
      this.resizeObserver.observe(this.container);
    }
  }

  resize(): void {
    if (!this.renderer) return;
    const width = Math.max(this.container.clientWidth, 320);
    const height = Math.max(this.container.clientHeight, 240);
    this.camera.aspect = width / height;
    this.camera.updateProjectionMatrix();
    this.renderer.setSize(width, height);
  }

  private startLoop(): void {
    const tick = (nowMs: number): void => {
      const dtSec = this.lastFrameMs > 0 ? Math.min(0.1, (nowMs - this.lastFrameMs) / 1000) : 0.016;
      this.lastFrameMs = nowMs;

      if (this.pendingHover && nowMs - this.lastHoverMs >= 64) {
        this.updateHover(this.pendingHover);
        this.pendingHover = null;
        this.lastHoverMs = nowMs;
      }
      if (this.entrance) {
        this.advanceEntrance(nowMs);
      } else if (this.welcomeIdleSpin && !this.reducedMotion.matches && !this.isDragging && this.globeGroup.visible) {
        const spinQuat = new THREE.Quaternion().setFromAxisAngle(Y_AXIS, dtSec * 0.05);
        this.orbitQuat.premultiply(spinQuat).normalize();
        this.targetOrbitQuat.copy(this.orbitQuat);
        this.updateCameraTransform();
      } else if (!this.isDragging) {
        const angleDiff = this.orbitQuat.angleTo(this.targetOrbitQuat);
        const distDiff = this.targetOrbitDistance - this.orbitDistance;
        if (angleDiff > 1e-4 || Math.abs(distDiff) > 1e-4) {
          const lerpFactor = 1 - Math.exp(-dtSec * 6.5);
          this.orbitQuat.slerp(this.targetOrbitQuat, lerpFactor).normalize();
          this.orbitDistance += distDiff * lerpFactor;
          this.updateCameraTransform();
        } else if (angleDiff > 0 || distDiff !== 0) {
          this.orbitQuat.copy(this.targetOrbitQuat);
          this.orbitDistance = this.targetOrbitDistance;
          this.updateCameraTransform();
        }
      }

      if (this.earthHandle) {
        this.earthHandle.cloudsMesh.rotation.y += dtSec * 0.009;
        this.earthHandle.cloudShadowMesh.rotation.y += dtSec * 0.009;
      }
      if (this.sunHandle) {
        this.sunHandle.photosphereMat.uniforms.uTime.value = nowMs * 0.001;
      }

      this.updateSunFlares();

      if (this.renderer) {
        this.renderer.render(this.scene, this.camera);
      }
      this.animationFrameId = window.requestAnimationFrame(tick);
    };
    this.animationFrameId = window.requestAnimationFrame(tick);
  }

  dispose(): void {
    if (this.animationFrameId !== null) {
      window.cancelAnimationFrame(this.animationFrameId);
    }
    this.resizeObserver?.disconnect();
    const el = this.renderer?.domElement ?? this.container;
    el.removeEventListener('pointerdown', this.onPointerDown);
    el.removeEventListener('pointermove', this.onPointerMove);
    el.removeEventListener('pointerleave', this.clearHover);
    el.removeEventListener('pointercancel', this.cancelDrag);
    el.removeEventListener('pointerup', this.onPointerUp);
    el.removeEventListener('wheel', this.onWheel);
    this.container.removeEventListener('keydown', this.onKeyDown);
    const textures = new Set<THREE.Texture>();
    if (this.regolithMicroTex) textures.add(this.regolithMicroTex);
    if (this.reticleTex) textures.add(this.reticleTex);
    disposeObjectTree(this.scene, textures);
    for (const texture of textures) texture.dispose();
    this.sunLight.shadow.dispose();
    this.scene.clear();
    this.renderer?.dispose();
    this.container.replaceChildren();
    this.renderer = null;
  }
}
