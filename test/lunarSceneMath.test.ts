import { BufferGeometry, Group, LineSegments, Mesh, MeshBasicMaterial, Points, PointsMaterial, Sprite, SpriteMaterial, Texture, Vector3 } from 'three';
import { describe, expect, it, vi } from 'vitest';
import {
  LUNAR_RADIUS_KM,
  calculateHaversineLunarDistanceKm,
} from '../src/domain/LunarGeometryService.js';
import type { LolaDemSample } from '../src/models/lunar.types.js';
import {
  buildLolaScannerStage,
  buildSubdividedLolaGeometry,
  sampleLolaElevationSmooth,
} from '../src/views/CelestialMaterials.js';
import {
  applyFreeOrbitDelta,
  azElToDirectionVector,
  buildGeodesicCircleOnSphere,
  cartesianToLatLon,
  computeLunarLibrationAngles,
  disposeObjectTree,
  interpolateLunarSurfaceArc,
  latLonToLunarCartesian,
  lolaGridPointToWorld,
  quaternionFromOrbitAngles,
} from '../src/views/LunarScene3D.js';

const SAMPLE_LOLA: LolaDemSample = {
  sourceLabel: 'ldem_80s_80m.lbl',
  sourceImage: 'ldem_80s_80m.img',
  projection: 'POLAR_STEREOGRAPHIC',
  gridRows: 48,
  gridCols: 48,
  cellSpacingM: 80,
  centerSampleIndex: { line: 3620, sample: 3920 },
  minElevationM: -766.5,
  maxElevationM: -238.5,
  meanSlopeDeg: 6.27,
  maxSlopeDeg: 16.75,
  elevationsM: Array.from({ length: 48 }, () => new Array<number>(48).fill(-500)),
};

describe('LunarScene3D — Matemáticas Geométricas 3D y Proyección LOLA', () => {
  it('convierte latitud/longitud a cartesiano 3D y viceversa con precisión', () => {
    const cases = [
      { latitudeDeg: 0, longitudeDeg: 0 },
      { latitudeDeg: 0.674, longitudeDeg: 23.473 },
      { latitudeDeg: -45.445, longitudeDeg: 177.599 },
      { latitudeDeg: -89.45, longitudeDeg: 130.0 },
      { latitudeDeg: -69.373, longitudeDeg: -42.5 },
    ];

    for (const point of cases) {
      const cart = latLonToLunarCartesian(point.latitudeDeg, point.longitudeDeg, 1.65);
      const norm = Math.hypot(cart.x, cart.y, cart.z);
      expect(norm).toBeCloseTo(1.65, 6);

      const roundTrip = cartesianToLatLon(cart.x, cart.y, cart.z);
      expect(roundTrip.latitudeDeg).toBeCloseTo(point.latitudeDeg, 2);
      expect(roundTrip.longitudeDeg).toBeCloseTo(point.longitudeDeg, 2);
    }
  });

  it('transforma azimut y elevación astronómica local a vector unitario 3D consistente', () => {
    const siteLat = -89.45;
    const siteLon = 130.0;
    const up = latLonToLunarCartesian(siteLat, siteLon, 1);

    // En el cenit (El = 90°), el vector debe coincidir con la normal local (Up)
    const zenith = azElToDirectionVector(42, 90, siteLat, siteLon);
    expect(Math.hypot(zenith.x, zenith.y, zenith.z)).toBeCloseTo(1, 6);
    expect(zenith.x).toBeCloseTo(up.x, 5);
    expect(zenith.y).toBeCloseTo(up.y, 5);
    expect(zenith.z).toBeCloseTo(up.z, 5);

    // Para elevación arbitraria, el producto escalar con Up debe igualar sin(elevación)
    const sunDir = azElToDirectionVector(120, 12.5, 0.674, 23.473);
    const upEq = latLonToLunarCartesian(0.674, 23.473, 1);
    const dot = sunDir.x * upEq.x + sunDir.y * upEq.y + sunDir.z * upEq.z;
    expect(Math.hypot(sunDir.x, sunDir.y, sunDir.z)).toBeCloseTo(1, 6);
    expect(dot).toBeCloseTo(Math.sin((12.5 * Math.PI) / 180), 5);
  });

  it('mapea celdas de la grilla LOLA (80 m/px) a coordenadas 3D y geodésicas consistentes con Haversine', () => {
    const centerLat = -89.45;
    const centerLon = 130.0;

    const pA = lolaGridPointToWorld(10, 10, -502.5, SAMPLE_LOLA, centerLat, centerLon);
    const pB = lolaGridPointToWorld(10, 20, -502.5, SAMPLE_LOLA, centerLat, centerLon);

    // 10 columnas a 80 m/px = 0.80 km de separación horizontal
    expect(pB.x - pA.x).toBeCloseTo(0.8, 5);
    expect(pA.z).toBeCloseTo(pB.z, 5);

    const haversineKm = calculateHaversineLunarDistanceKm(
      { latitudeDeg: pA.latitudeDeg, longitudeDeg: pA.longitudeDeg },
      { latitudeDeg: pB.latitudeDeg, longitudeDeg: pB.longitudeDeg },
    );
    expect(haversineKm).toBeCloseTo(0.8, 2);
    expect(LUNAR_RADIUS_KM).toBe(1737.4);
  });

  it('subdivide suavemente la malla LOLA para niveles LOD preservando cotas físicas y sin NaNs', () => {
    const variedGrid = Array.from({ length: 48 }, (_, r) =>
      Array.from({ length: 48 }, (__, c) => -700 + Math.sin(r * 0.25) * 140 + c * 2),
    );
    const sample: LolaDemSample = {
      ...SAMPLE_LOLA,
      minElevationM: -850,
      maxElevationM: -450,
      elevationsM: variedGrid,
    };

    const mid = sampleLolaElevationSmooth(variedGrid, 10.5, 12.5);
    expect(Number.isFinite(mid)).toBe(true);
    expect(mid).toBeGreaterThanOrEqual(-850);
    expect(mid).toBeLessThanOrEqual(-450);

    const lod2Geo = buildSubdividedLolaGeometry(
      sample,
      -89.45,
      130.0,
      1,
      lolaGridPointToWorld,
    );
    const lod0Geo = buildSubdividedLolaGeometry(
      sample,
      -89.45,
      130.0,
      3,
      lolaGridPointToWorld,
    );

    expect(lod2Geo.getAttribute('position').count).toBe(48 * 48);
    expect(lod0Geo.getAttribute('position').count).toBe(142 * 142);
    expect(lod0Geo.getAttribute('uv').count).toBe(142 * 142);
    expect(lod0Geo.getAttribute('normal').count).toBe(142 * 142);

    lod2Geo.dispose();
    lod0Geo.dispose();
  });

  it('calcula libración lunar física acotada y variable al avanzar en la línea temporal 2027', () => {
    const empty = computeLunarLibrationAngles(undefined);
    expect(empty).toEqual({ deltaLonRad: 0, deltaLatRad: 0, axialSpinRad: 0 });

    const invalid = computeLunarLibrationAngles('no-es-fecha');
    expect(invalid).toEqual({ deltaLonRad: 0, deltaLatRad: 0, axialSpinRad: 0 });

    const t0 = computeLunarLibrationAngles('2027-01-15T00:00:00Z');
    const t72 = computeLunarLibrationAngles('2027-01-18T00:00:00Z');
    const t168 = computeLunarLibrationAngles('2027-01-22T00:00:00Z');

    const maxLonRad = (6.35 * Math.PI) / 180;
    const maxLatRad = (5.2 * Math.PI) / 180;
    const maxSpinRad = (1.6 * Math.PI) / 180;

    for (const lib of [t0, t72, t168]) {
      expect(Number.isFinite(lib.deltaLonRad)).toBe(true);
      expect(Math.abs(lib.deltaLonRad)).toBeLessThanOrEqual(maxLonRad);
      expect(Math.abs(lib.deltaLatRad)).toBeLessThanOrEqual(maxLatRad);
      expect(Math.abs(lib.axialSpinRad)).toBeLessThanOrEqual(maxSpinRad);
    }

    expect(t72.deltaLonRad).not.toBeCloseTo(t0.deltaLonRad, 5);
    expect(t168.deltaLatRad).not.toBeCloseTo(t0.deltaLatRad, 5);
  });

  it('construye la extracción LOLA 3D desde el Polo Sur con marco luminoso y líneas de proyección', () => {
    const variedGrid = Array.from({ length: 48 }, (_, r) =>
      Array.from({ length: 48 }, (__, c) => -650 + Math.cos(r * 0.2) * 90 + c * 1.5),
    );
    const sample: LolaDemSample = {
      ...SAMPLE_LOLA,
      minElevationM: -750,
      maxElevationM: -450,
      elevationsM: variedGrid,
    };

    const moonApexY = -1.92;
    const stage = buildLolaScannerStage(sample, -89.45, 130.0, 2, lolaGridPointToWorld, moonApexY);
    expect(stage.baseY).toBeLessThan(0);
    expect(stage.baseY).toBeGreaterThan(moonApexY);
    expect(stage.group.children.length).toBe(8);

    let meshCount = 0;
    let lineSegmentsCount = 0;
    let lowestOriginY = Infinity;
    stage.group.traverse((child) => {
      if (child instanceof Mesh) meshCount += 1;
      if (child instanceof LineSegments) {
        lineSegmentsCount += 1;
        const pos = child.geometry.getAttribute('position');
        for (let i = 1; i < pos.array.length; i += 3) {
          if (pos.array[i] < lowestOriginY) {
            lowestOriginY = pos.array[i];
          }
        }
      }
    });
    expect(meshCount).toBe(4);
    expect(lineSegmentsCount).toBe(4);
    expect(lowestOriginY).toBeCloseTo(moonApexY + 0.06, 2);
  });

  it('interpola arcos geodésicos EVA (Slerp) por encima de la superficie lunar sin atravesar la esfera', () => {
    const start = { latitudeDeg: -10, longitudeDeg: -20 };
    const end = { latitudeDeg: 30, longitudeDeg: 25 };
    const targetRadius = 1.688;
    const arc = interpolateLunarSurfaceArc(start, end, targetRadius, 24);

    expect(arc.length).toBeGreaterThanOrEqual(25);
    for (const pt of arc) {
      const r = Math.hypot(pt.x, pt.y, pt.z);
      expect(r).toBeCloseTo(targetRadius, 5);
      expect(r).toBeGreaterThanOrEqual(1.65 + 0.035);
    }

    const firstCoord = cartesianToLatLon(arc[0].x, arc[0].y, arc[0].z);
    const last = arc[arc.length - 1];
    const lastCoord = cartesianToLatLon(last.x, last.y, last.z);
    expect(firstCoord.latitudeDeg).toBeCloseTo(start.latitudeDeg, 2);
    expect(firstCoord.longitudeDeg).toBeCloseTo(start.longitudeDeg, 2);
    expect(lastCoord.latitudeDeg).toBeCloseTo(end.latitudeDeg, 2);
    expect(lastCoord.longitudeDeg).toBeCloseTo(end.longitudeDeg, 2);
  });

  it('posiciona la cámara en los polos exactos Norte y Sur sin singularidad ni gimbal lock', () => {
    const northQ = quaternionFromOrbitAngles(0.4, Math.PI / 2);
    const southQ = quaternionFromOrbitAngles(0.4, -Math.PI / 2);

    for (const [q, expectedY] of [
      [northQ, 1],
      [southQ, -1],
    ] as const) {
      const radial = new Vector3(0, 0, 1).applyQuaternion(q);
      const up = new Vector3(0, 1, 0).applyQuaternion(q);
      expect(radial.x).toBeCloseTo(0, 6);
      expect(radial.y).toBeCloseTo(expectedY, 6);
      expect(radial.z).toBeCloseTo(0, 6);
      expect(up.length()).toBeCloseTo(1, 6);
      expect(radial.dot(up)).toBeCloseTo(0, 6);
    }
  });

  it('permite rotación orbital vertical libre de 360° cruzando ambos polos sin bloqueos', () => {
    let q = quaternionFromOrbitAngles(0.25, 0);
    const steps = 40;
    const stepPitch = (Math.PI * 2) / steps;
    let maxY = -Infinity;
    let minY = Infinity;

    for (let i = 0; i < steps; i++) {
      q = applyFreeOrbitDelta(q, 0, stepPitch);
      const radial = new Vector3(0, 0, 1).applyQuaternion(q);
      const up = new Vector3(0, 1, 0).applyQuaternion(q);
      expect(radial.length()).toBeCloseTo(1, 5);
      expect(up.length()).toBeCloseTo(1, 5);
      expect(radial.dot(up)).toBeCloseTo(0, 5);
      if (radial.y > maxY) maxY = radial.y;
      if (radial.y < minY) minY = radial.y;
    }

    expect(maxY).toBeGreaterThan(0.99);
    expect(minY).toBeLessThan(-0.99);
  });

  it('genera un anillo geodésico EVA cerrado a 5.0 km de radio real en ecuador y Polo Sur sin singularidad', () => {
    const sphereRadius = 1.676;
    const segments = 48;
    const centers = [
      { latitudeDeg: 0.674, longitudeDeg: 23.473 }, // Apolo 11
      { latitudeDeg: -89.45, longitudeDeg: 130.0 }, // Cráter Shackleton
    ];

    for (const center of centers) {
      const ring = buildGeodesicCircleOnSphere(center, 5.0, sphereRadius, segments);
      expect(ring).toHaveLength(segments + 1);
      expect(ring[0].x).toBeCloseTo(ring[ring.length - 1].x, 6);
      expect(ring[0].y).toBeCloseTo(ring[ring.length - 1].y, 6);
      expect(ring[0].z).toBeCloseTo(ring[ring.length - 1].z, 6);

      for (const pt of ring) {
        expect(Math.hypot(pt.x, pt.y, pt.z)).toBeCloseTo(sphereRadius, 5);
        const coord = cartesianToLatLon(pt.x, pt.y, pt.z);
        const distKm = calculateHaversineLunarDistanceKm(center, coord);
        expect(distKm).toBeCloseTo(5.0, 1);
      }
    }
  });
});

describe('Recursos compartidos de Three.js', () => {
  it('libera cada geometría y material una vez y conserva mapas compartidos al reemplazar el relieve', () => {
    const terrain = new Group();
    const geometry = new BufferGeometry();
    const texture = new Texture();
    const material = new MeshBasicMaterial({ map: texture });
    terrain.add(new Mesh(geometry, material), new Mesh(geometry, material));
    const releaseGeo = vi.spyOn(geometry, 'dispose');
    const releaseMat = vi.spyOn(material, 'dispose');
    const releaseTexture = vi.spyOn(texture, 'dispose');
    disposeObjectTree(terrain);
    expect(releaseGeo).toHaveBeenCalledTimes(1);
    expect(releaseMat).toHaveBeenCalledTimes(1);
    expect(releaseTexture).not.toHaveBeenCalled();
  });

  it('recoge el mapa de estrellas y destellos una sola vez al desmontar la escena', () => {
    const group = new Group();
    const texture = new Texture();
    const stars = new Points(new BufferGeometry(), new PointsMaterial({ map: texture }));
    const flare = new Sprite(new SpriteMaterial({ map: texture }));
    group.add(stars, flare);
    const releaseStars = vi.spyOn(stars.geometry, 'dispose');
    const releaseSprite = vi.spyOn(flare.material, 'dispose');
    const textures = new Set<Texture>();
    disposeObjectTree(group, textures);
    expect(textures).toEqual(new Set([texture]));
    expect(releaseStars).toHaveBeenCalledOnce();
    expect(releaseSprite).toHaveBeenCalledOnce();
  });
});
