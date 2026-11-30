import { validateLunarCoordinates } from '../domain/LunarGeometryService.js';
import { evaluateMissionWindow } from '../domain/MissionEvaluator.js';
import type {
  BestWindowsResponse,
  CreateMissionPayload,
  HourlyTelemetry,
  LolaDemSample,
  LunarSite,
  LunarSiteId,
  MissionConfig,
  MissionEvaluation,
  MissionPlan,
  OptimalWindowRecommendation,
  SiteComparisonResponse,
  TelemetryWindowResponse,
  UpdateMissionPayload,
  Waypoint,
} from '../models/lunar.types.js';
import { LUNAR_SITES, getLunarSiteById } from '../models/lunarSites.catalog.js';
import type { BestWindowsQueryParams } from '../services/MissionApiClient.js';

export type ViewModelStatus = 'idle' | 'loading' | 'ready' | 'error';
export type SceneViewMode = 'GLOBE' | 'LOLA_DEM';

export interface SolarWindowSearchResult {
  readonly startUtc: string;
  readonly solarElevationDeg: number;
  readonly metOptimalThreshold: boolean;
  readonly evaluation: MissionEvaluation;
}

/** Contrato mínimo del cliente REST requerido por el ViewModel (permite inyección/mocks en tests). */
export interface NavigatorApiGateway {
  getSites(): Promise<readonly LunarSite[]>;
  getTelemetryWindow(
    siteId: LunarSiteId,
    startUtc: string,
    hours: number,
  ): Promise<TelemetryWindowResponse>;
  getBestWindows(
    siteId: LunarSiteId,
    params: BestWindowsQueryParams,
  ): Promise<BestWindowsResponse>;
  compareSites(
    siteA: LunarSiteId,
    siteB: LunarSiteId,
  ): Promise<SiteComparisonResponse>;
  getLolaDemSample(): Promise<LolaDemSample>;
  listMissions(): Promise<readonly MissionPlan[]>;
  createMission(payload: CreateMissionPayload): Promise<MissionPlan>;
  updateMission(id: string, payload: UpdateMissionPayload): Promise<MissionPlan>;
  deleteMission(id: string): Promise<{ readonly deleted: boolean; readonly id: string }>;
}

export interface NavigatorState {
  readonly status: ViewModelStatus;
  readonly errorMessage: string | null;
  readonly statusBanner: string | null;
  readonly sites: readonly LunarSite[];
  readonly selectedSiteId: LunarSiteId;
  readonly missionConfig: MissionConfig;
  readonly activeHourOffset: number;
  readonly telemetryWindow: readonly HourlyTelemetry[];
  readonly currentHourTelemetry: HourlyTelemetry | null;
  readonly evaluation: MissionEvaluation | null;
  readonly bestWindows: readonly OptimalWindowRecommendation[];
  readonly lolaDem: LolaDemSample | null;
  readonly viewMode3D: SceneViewMode;
  readonly evaDrawMode: boolean;
  readonly missions: readonly MissionPlan[];
  readonly missionWritePending: boolean;
  readonly editingMissionId: string | null;
  readonly draftMissionName: string;
  readonly draftMissionNotes: string;
  readonly comparison: SiteComparisonResponse | null;
  readonly comparisonPending: boolean;
  readonly comparisonError: string | null;
  readonly comparisonSiteA: LunarSiteId;
  readonly comparisonSiteB: LunarSiteId;
}

export type StateListener = (state: NavigatorState) => void;

const MAX_WAYPOINTS = 50;
const DEFAULT_SITE_ID: LunarSiteId = 'shackleton-rim';
const DEFAULT_START_UTC = '2027-01-01T00:00:00Z';
const HOUR_MS = 3_600_000;
const FIRST_2027_MS = Date.UTC(2027, 0, 1, 0, 0, 0);
const LAST_2027_MS = Date.UTC(2027, 11, 31, 0, 0, 0);
const MAX_TELEMETRY_CHUNK_HOURS = 720;
const OPTIMAL_SOLAR_ELEVATION_DEG = 3.0;

function buildInitialConfig(): MissionConfig {
  const defaultSite = getLunarSiteById(DEFAULT_SITE_ID) ?? LUNAR_SITES[0];
  return {
    siteId: defaultSite.id,
    startUtc: DEFAULT_START_UTC,
    durationHours: 72,
    batteryCapacityKwh: 120,
    baseConsumptionKw: 1.5,
    solarPanelMaxKw: 3.5,
    hasRelaySatellite: false,
    terrainSlopeDeg: defaultSite.terrainSlopeDeg,
    waypoints: [],
    evaSpeedKmh: 3.0,
    maxEvaRangeKm: 10.0,
  };
}

function extractErrorMessage(error: unknown): string {
  if (error instanceof Error && error.message.trim().length > 0) {
    return error.message;
  }
  return 'Ocurrió un error inesperado al comunicarse con el servidor.';
}

/**
 * ViewModel central del patrón MVVM.
 * Orquesta de forma reactiva el estado de la misión, las llamadas asíncronas a la API REST
 * y el recálculo instantáneo con el motor puro del Dominio (`MissionEvaluator`).
 * Sin dependencias del DOM ni de Three.js.
 */
export class NavigatorViewModel {
  private readonly api: NavigatorApiGateway;
  private readonly listeners = new Set<StateListener>();
  private state: NavigatorState;
  private windowRequest = 0;
  private comparisonRequest = 0;
  private solarSearchRequest = 0;
  private windowsRevision = 0;
  private rankedConfig: MissionConfig | null = null;

  constructor(api: NavigatorApiGateway) {
    this.api = api;
    this.state = {
      status: 'idle',
      errorMessage: null,
      statusBanner: null,
      sites: LUNAR_SITES,
      selectedSiteId: DEFAULT_SITE_ID,
      missionConfig: buildInitialConfig(),
      activeHourOffset: 0,
      telemetryWindow: [],
      currentHourTelemetry: null,
      evaluation: null,
      bestWindows: [],
      lolaDem: null,
      viewMode3D: 'GLOBE',
      evaDrawMode: false,
      missions: [],
      missionWritePending: false,
      editingMissionId: null,
      draftMissionName: '',
      draftMissionNotes: '',
      comparison: null,
      comparisonPending: false,
      comparisonError: null,
      comparisonSiteA: 'apollo-11',
      comparisonSiteB: 'shackleton-rim',
    };
  }

  getState(): NavigatorState {
    return this.state;
  }

  subscribe(listener: StateListener): () => void {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  }

  private setState(partial: Partial<NavigatorState>): void {
    this.state = { ...this.state, ...partial };
    for (const listener of this.listeners) {
      listener(this.state);
    }
  }

  private resolveCurrentHourTelemetry(
    telemetryWindow: readonly HourlyTelemetry[],
    offset: number,
  ): { readonly clampedOffset: number; readonly currentHourTelemetry: HourlyTelemetry | null } {
    if (telemetryWindow.length === 0) {
      return { clampedOffset: 0, currentHourTelemetry: null };
    }
    const clampedOffset = Math.max(0, Math.min(offset, telemetryWindow.length - 1));
    return {
      clampedOffset,
      currentHourTelemetry: telemetryWindow[clampedOffset] ?? null,
    };
  }

  private evaluateLocally(
    telemetryWindow: readonly HourlyTelemetry[],
    config: MissionConfig,
  ): MissionEvaluation | null {
    if (telemetryWindow.length < config.durationHours) {
      return null;
    }
    return evaluateMissionWindow(telemetryWindow, config);
  }

  private async fetchTelemetryAndEvaluate(
    config: MissionConfig,
    onSuccess: Partial<NavigatorState>,
  ): Promise<MissionEvaluation | null> {
    const request = ++this.windowRequest;
    ++this.windowsRevision;
    const ranked = this.rankedConfig;
    const reuseRanking = ranked?.siteId === config.siteId &&
      ranked.durationHours === config.durationHours && ranked.hasRelaySatellite === config.hasRelaySatellite &&
      ranked.batteryCapacityKwh === config.batteryCapacityKwh && ranked.baseConsumptionKw === config.baseConsumptionKw &&
      ranked.solarPanelMaxKw === config.solarPanelMaxKw;
    try {
      const telemetryPromise = this.api.getTelemetryWindow(
        config.siteId,
        config.startUtc,
        config.durationHours,
      );
      const ranking = reuseRanking ? Promise.resolve(this.state.bestWindows) : this.api.getBestWindows(config.siteId, {
        durationHours: config.durationHours,
        hasRelaySatellite: config.hasRelaySatellite,
        batteryCapacityKwh: config.batteryCapacityKwh,
        baseConsumptionKw: config.baseConsumptionKw,
        solarPanelMaxKw: config.solarPanelMaxKw,
      }).then((response) => response.windows);
      const [telemetry, windows] = await Promise.allSettled([telemetryPromise, ranking]);

      if (request !== this.windowRequest) return null;
      if (telemetry.status === 'rejected') throw telemetry.reason;
      const telemetryRes = telemetry.value;
      if (telemetryRes.telemetry.length < config.durationHours) {
        throw new Error(
          `La ventana desde ${config.startUtc} solo dispone de ${telemetryRes.telemetry.length} horas en 2027 (se requieren ${config.durationHours} h).`,
        );
      }

      if (telemetryRes.site.id !== config.siteId ||
          Date.parse(telemetryRes.telemetry[0].utcIso) !== Date.parse(config.startUtc)) {
        throw new Error('La telemetría recibida no corresponde al sitio y al inicio UTC elegidos.');
      }
      const evaluation = this.evaluateLocally(telemetryRes.telemetry, config);
      const { clampedOffset, currentHourTelemetry } = this.resolveCurrentHourTelemetry(
        telemetryRes.telemetry,
        0,
      );

      this.rankedConfig = windows.status === 'fulfilled' ? config : null;
      this.setState({
        status: 'ready',
        errorMessage: windows.status === 'rejected'
          ? `No se pudieron calcular las ventanas recomendadas. ${extractErrorMessage(windows.reason)}`
          : null,
        missionConfig: config,
        telemetryWindow: telemetryRes.telemetry,
        activeHourOffset: clampedOffset,
        currentHourTelemetry,
        evaluation,
        bestWindows: windows.status === 'fulfilled' ? windows.value : [],
        ...onSuccess,
      });
      return evaluation;
    } catch (error) {
      if (request === this.windowRequest) {
        this.setState({ status: 'error', errorMessage: extractErrorMessage(error), statusBanner: null });
      }
      return null;
    }
  }

  /** Inicializa catálogo, relieve LOLA DEM, planes guardados y evaluación inicial. */
  async initialize(): Promise<void> {
    this.setState({
      status: 'loading',
      errorMessage: null,
      statusBanner: 'Cargando telemetría NASA JPL Horizons 2027 y modelo LOLA DEM...',
    });

    try {
      const [sites, lolaDem, missions] = await Promise.all([
        this.api.getSites(),
        this.api.getLolaDemSample(),
        this.api.listMissions(),
      ]);

      const selectedSite =
        sites.find((s) => s.id === this.state.selectedSiteId) ?? sites[0] ?? LUNAR_SITES[0];
      const config: MissionConfig = {
        ...this.state.missionConfig,
        siteId: selectedSite.id,
        terrainSlopeDeg: selectedSite.terrainSlopeDeg,
      };

      this.setState({
        sites,
        selectedSiteId: selectedSite.id,
        lolaDem,
        missions,
        missionConfig: config,
      });

      await this.fetchTelemetryAndEvaluate(config, {
        statusBanner: 'Consola sincronizada con efemérides NASA 2027 y BD SQLite.',
      });
    } catch (error) {
      this.setState({
        status: 'error',
        errorMessage: extractErrorMessage(error),
        statusBanner: null,
      });
    }
  }

  /** Cambia el sitio lunar activo, ajusta el modo 3D y recarga telemetría + ventanas óptimas. */
  async selectSite(siteId: LunarSiteId): Promise<void> {
    const site =
      this.state.sites.find((s) => s.id === siteId) ?? getLunarSiteById(siteId);
    if (!site) {
      this.setState({ errorMessage: `Sitio lunar desconocido: ${siteId}` });
      return;
    }

    const nextViewMode: SceneViewMode = site.latitudeDeg <= -80 ? 'LOLA_DEM' : 'GLOBE';
    this.solarSearchRequest++;
    const nextConfig: MissionConfig = {
      ...this.state.missionConfig,
      siteId: site.id,
      terrainSlopeDeg: site.terrainSlopeDeg,
      waypoints: [],
    };

    this.setState({
      status: 'loading',
      errorMessage: null,
      statusBanner: `Cargando efemérides 2027 para ${site.name}...`,
    });

    await this.fetchTelemetryAndEvaluate(nextConfig, {
      selectedSiteId: site.id,
      viewMode3D: nextViewMode,
      evaDrawMode: false,
      statusBanner: `Sitio activo: ${site.name}.`,
    });
  }

  /**
   * Actualiza parámetros de configuración de misión.
   * Recarga ventana del servidor solo si cambian `startUtc` o `durationHours`;
   * en caso contrario recalcula inmediatamente en memoria con el Dominio.
   */
  async updateConfig(
    patch: Partial<Omit<MissionConfig, 'siteId' | 'waypoints'>>,
  ): Promise<MissionEvaluation | null> {
    const prev = this.state.missionConfig;
    const nextConfig: MissionConfig = {
      ...prev,
      ...patch,
    };

    if (!Number.isInteger(nextConfig.durationHours) || nextConfig.durationHours < 1 || nextConfig.durationHours > 720) {
      this.setState({
        errorMessage: 'La duración de la misión debe ser un entero entre 1 y 720 horas.',
      });
      return null;
    }
    if (!Number.isFinite(nextConfig.batteryCapacityKwh) || nextConfig.batteryCapacityKwh <= 0) {
      this.setState({ errorMessage: 'La capacidad de batería debe ser mayor que 0 kWh.' });
      return null;
    }
    if (!Number.isFinite(nextConfig.baseConsumptionKw) || nextConfig.baseConsumptionKw <= 0) {
      this.setState({ errorMessage: 'El consumo base debe ser mayor que 0 kW.' });
      return null;
    }
    if (!Number.isFinite(nextConfig.solarPanelMaxKw) || nextConfig.solarPanelMaxKw < 0) {
      this.setState({ errorMessage: 'La potencia solar máxima no puede ser negativa.' });
      return null;
    }

    const windowChanged =
      nextConfig.startUtc !== prev.startUtc ||
      nextConfig.durationHours !== prev.durationHours;

    if (windowChanged || this.state.telemetryWindow.length === 0) {
      this.setState({
        status: 'loading',
        errorMessage: null,
        statusBanner: 'Sincronizando ventana horaria 2027...',
      });
      return this.fetchTelemetryAndEvaluate(nextConfig, {
        statusBanner: 'Ventana de misión actualizada.',
      });
    }

    const rankingChanged = prev.hasRelaySatellite !== nextConfig.hasRelaySatellite ||
      prev.batteryCapacityKwh !== nextConfig.batteryCapacityKwh || prev.baseConsumptionKw !== nextConfig.baseConsumptionKw ||
      prev.solarPanelMaxKw !== nextConfig.solarPanelMaxKw;
    if (rankingChanged) {
      ++this.windowsRevision;
      this.rankedConfig = null;
    }
    const evaluation = this.evaluateLocally(this.state.telemetryWindow, nextConfig);
    this.setState({
      ...(patch.startUtc !== undefined ? {
        activeHourOffset: 0,
        currentHourTelemetry: this.state.telemetryWindow[0],
      } : {}),
      ...(rankingChanged ? { bestWindows: [], status: 'ready', statusBanner: 'Parámetros actualizados. Recalcula las ventanas recomendadas.' } as const : {}),
      errorMessage: null,
      missionConfig: nextConfig,
      evaluation,
    });
    return evaluation;
  }

  confirmSimulation(evaluation: MissionEvaluation): void {
    if (this.state.evaluation === evaluation) {
      this.setState({ statusBanner: `Inicio ${this.state.missionConfig.startUtc.slice(0, 16).replace('T', ' ')} UTC · Puntaje ${evaluation.viabilityScore}/100` });
    }
  }

  /** Desplaza la hora activa de simulación (0..durationHours-1) para mover el vector solar 3D. */
  setActiveHourOffset(hourOffset: number): void {
    if (!Number.isFinite(hourOffset)) return;
    const rounded = Math.trunc(hourOffset);
    const { clampedOffset, currentHourTelemetry } = this.resolveCurrentHourTelemetry(
      this.state.telemetryWindow,
      rounded,
    );
    if (clampedOffset === this.state.activeHourOffset) return;
    this.setState({
      activeHourOffset: clampedOffset,
      currentHourTelemetry,
    });
  }

  setViewMode3D(mode: SceneViewMode): void {
    this.setState({ viewMode3D: mode });
  }

  toggleEvaDrawMode(enabled?: boolean): void {
    const next = enabled ?? !this.state.evaDrawMode;
    this.setState({
      evaDrawMode: next,
      statusBanner: next
        ? 'Modo trazado EVA activo: haz clic sobre la superficie lunar 3D para añadir waypoints.'
        : 'Modo trazado EVA desactivado.',
    });
  }

  /** Agrega un waypoint EVA validando coordenadas y recalcula las 5 reglas al instante. */
  addWaypoint(wp: Waypoint): void {
    if (!validateLunarCoordinates(wp.latitudeDeg, wp.longitudeDeg)) {
      this.setState({
        errorMessage: 'Coordenadas lunares fuera de rango (lat [-90, 90], lon [-180, 180]).',
      });
      return;
    }

    const existing = this.state.missionConfig.waypoints ?? [];
    if (existing.length >= MAX_WAYPOINTS) {
      this.setState({
        errorMessage: `Máximo permitido de ${MAX_WAYPOINTS} waypoints EVA por misión.`,
      });
      return;
    }

    const cleanWaypoint: Waypoint = {
      latitudeDeg: Number(wp.latitudeDeg.toFixed(4)),
      longitudeDeg: Number(wp.longitudeDeg.toFixed(4)),
      ...(wp.elevationM !== undefined && Number.isFinite(wp.elevationM)
        ? { elevationM: Number(wp.elevationM.toFixed(1)) }
        : {}),
    };

    const nextConfig: MissionConfig = {
      ...this.state.missionConfig,
      waypoints: [...existing, cleanWaypoint],
    };
    const evaluation = this.evaluateLocally(this.state.telemetryWindow, nextConfig);

    this.setState({
      errorMessage: null,
      missionConfig: nextConfig,
      evaluation,
      statusBanner: `Waypoint EVA #${nextConfig.waypoints?.length ?? 0} añadido (${cleanWaypoint.latitudeDeg.toFixed(2)}°, ${cleanWaypoint.longitudeDeg.toFixed(2)}°).`,
    });
  }

  removeLastWaypoint(): void {
    const existing = this.state.missionConfig.waypoints ?? [];
    if (existing.length === 0) {
      return;
    }

    const nextConfig: MissionConfig = {
      ...this.state.missionConfig,
      waypoints: existing.slice(0, -1),
    };
    const evaluation = this.evaluateLocally(this.state.telemetryWindow, nextConfig);

    this.setState({
      errorMessage: null,
      missionConfig: nextConfig,
      evaluation,
      statusBanner: `Waypoint eliminado (${nextConfig.waypoints?.length ?? 0} restantes).`,
    });
  }

  clearWaypoints(): void {
    const nextConfig: MissionConfig = {
      ...this.state.missionConfig,
      waypoints: [],
    };
    const evaluation = this.evaluateLocally(this.state.telemetryWindow, nextConfig);

    this.setState({
      errorMessage: null,
      missionConfig: nextConfig,
      evaluation,
      statusBanner: 'Ruta EVA reiniciada.',
    });
  }

  /** Aplica una fecha óptima recomendada de 2027 sobre la simulación activa. */
  async applyOptimalWindow(startUtc: string): Promise<void> {
    await this.updateConfig({ startUtc });
    if (this.state.errorMessage === null && this.state.missionConfig.startUtc === startUtc) {
      this.setState({
        statusBanner: `Ventana óptima aplicada: ${startUtc}.`,
      });
    }
  }

  /**
   * Busca y aplica la siguiente ventana horaria en 2027 con iluminación solar favorable (≥ 3°)
   * para el sitio activo usando únicamente consultas paginadas a `/api/sites/:id/telemetry`.
   * En sitios polares donde el Sol nunca alcanza 3°, aplica el mejor pico positivo disponible.
   */
  async findNextFavorableSolarWindow(
    fromStartUtc?: string,
    durationHoursOverride?: number,
  ): Promise<SolarWindowSearchResult | null> {
    const searchId = ++this.solarSearchRequest;
    const siteId = this.state.selectedSiteId;
    const durationHours =
      durationHoursOverride !== undefined &&
      Number.isInteger(durationHoursOverride) &&
      durationHoursOverride >= 1 &&
      durationHoursOverride <= MAX_TELEMETRY_CHUNK_HOURS
        ? durationHoursOverride
        : this.state.missionConfig.durationHours;

    const maxValidStartMs = LAST_2027_MS - (durationHours - 1) * HOUR_MS;
    if (maxValidStartMs < FIRST_2027_MS) {
      this.setState({ errorMessage: 'La duración excede el rango disponible de 2027.' });
      return null;
    }

    const rawAnchorMs = Date.parse(fromStartUtc ?? this.state.missionConfig.startUtc);
    const clampedAnchorMs = Number.isFinite(rawAnchorMs)
      ? Math.max(FIRST_2027_MS, Math.min(maxValidStartMs, Math.floor(rawAnchorMs / HOUR_MS) * HOUR_MS))
      : FIRST_2027_MS;

    const scanSegment = async (
      startMs: number,
      endInclusiveMs: number,
      initialSawBelowOptimal: boolean,
    ): Promise<{
      matched: HourlyTelemetry | null;
      sawBelowOptimal: boolean;
      anchorEl: number | null;
      bestOverall: { row: HourlyTelemetry; ms: number } | null;
      bestDistant: { row: HourlyTelemetry; ms: number } | null;
      firstOptimalOther: HourlyTelemetry | null;
      aborted: boolean;
    }> => {
      let sawBelowOptimal = initialSawBelowOptimal;
      let anchorEl: number | null = null;
      let bestOverall: { row: HourlyTelemetry; ms: number } | null = null;
      let bestDistant: { row: HourlyTelemetry; ms: number } | null = null;
      let firstOptimalOther: HourlyTelemetry | null = null;
      let cursorMs = startMs;

      while (cursorMs <= endInclusiveMs) {
        const remainingHours = Math.floor((LAST_2027_MS - cursorMs) / HOUR_MS) + 1;
        const chunkHours = Math.min(MAX_TELEMETRY_CHUNK_HOURS, remainingHours);
        const chunkStartIso = new Date(cursorMs).toISOString().replace('.000Z', 'Z');
        const res = await this.api.getTelemetryWindow(siteId, chunkStartIso, chunkHours);
        if (searchId !== this.solarSearchRequest || this.state.selectedSiteId !== siteId) {
          return {
            matched: null,
            sawBelowOptimal,
            anchorEl,
            bestOverall,
            bestDistant,
            firstOptimalOther,
            aborted: true,
          };
        }
        if (res.telemetry.length === 0) break;

        for (const row of res.telemetry) {
          const rowMs = Date.parse(row.utcIso);
          if (rowMs > endInclusiveMs) break;

          if (rowMs === clampedAnchorMs && anchorEl === null) {
            anchorEl = row.solarElevationDeg;
            if (row.solarElevationDeg < OPTIMAL_SOLAR_ELEVATION_DEG) {
              sawBelowOptimal = true;
            }
          } else {
            if (row.solarElevationDeg < OPTIMAL_SOLAR_ELEVATION_DEG) {
              sawBelowOptimal = true;
            } else if (rowMs <= maxValidStartMs) {
              if (!firstOptimalOther) {
                firstOptimalOther = row;
              }
              if (sawBelowOptimal) {
                return {
                  matched: row,
                  sawBelowOptimal,
                  anchorEl,
                  bestOverall,
                  bestDistant,
                  firstOptimalOther,
                  aborted: false,
                };
              }
            }
          }

          if (rowMs <= maxValidStartMs && rowMs !== clampedAnchorMs && row.solarElevationDeg > 0) {
            if (!bestOverall || row.solarElevationDeg > bestOverall.row.solarElevationDeg) {
              bestOverall = { row, ms: rowMs };
            }
            if (
              Math.abs(rowMs - clampedAnchorMs) > 7 * 24 * HOUR_MS &&
              (!bestDistant || row.solarElevationDeg > bestDistant.row.solarElevationDeg)
            ) {
              bestDistant = { row, ms: rowMs };
            }
          }
        }

        const lastRowMs = Date.parse(res.telemetry[res.telemetry.length - 1].utcIso);
        const nextCursor = lastRowMs + HOUR_MS;
        if (!Number.isFinite(nextCursor) || nextCursor <= cursorMs) break;
        cursorMs = nextCursor;
      }

      return {
        matched: null,
        sawBelowOptimal,
        anchorEl,
        bestOverall,
        bestDistant,
        firstOptimalOther,
        aborted: false,
      };
    };

    try {
      const tail = await scanSegment(clampedAnchorMs, LAST_2027_MS, false);
      if (tail.aborted) return null;

      let chosenRow = tail.matched;
      let metOptimalThreshold = chosenRow !== null;
      let bestOverall = tail.bestOverall;
      let bestDistant = tail.bestDistant;
      let firstOptimalOther = tail.firstOptimalOther;

      if (!chosenRow && clampedAnchorMs > FIRST_2027_MS) {
        const head = await scanSegment(FIRST_2027_MS, clampedAnchorMs - HOUR_MS, tail.sawBelowOptimal);
        if (head.aborted) return null;
        chosenRow = head.matched;
        metOptimalThreshold = chosenRow !== null;
        if (
          head.bestOverall &&
          (!bestOverall || head.bestOverall.row.solarElevationDeg > bestOverall.row.solarElevationDeg)
        ) {
          bestOverall = head.bestOverall;
        }
        if (
          head.bestDistant &&
          (!bestDistant || head.bestDistant.row.solarElevationDeg > bestDistant.row.solarElevationDeg)
        ) {
          bestDistant = head.bestDistant;
        }
        if (!firstOptimalOther) {
          firstOptimalOther = head.firstOptimalOther;
        }
      }

      if (!chosenRow && firstOptimalOther) {
        chosenRow = firstOptimalOther;
        metOptimalThreshold = true;
      }

      if (!chosenRow) {
        const anchorEl = tail.anchorEl;
        const fallback =
          anchorEl !== null && bestOverall && anchorEl >= bestOverall.row.solarElevationDeg - 0.02 && bestDistant
            ? bestDistant
            : bestOverall;
        if (!fallback) {
          this.setState({
            errorMessage: 'No se encontró ninguna ventana de luz solar en 2027 para este sitio.',
          });
          return null;
        }
        chosenRow = fallback.row;
        metOptimalThreshold = false;
      }

      const evaluation = await this.updateConfig({
        startUtc: chosenRow.utcIso,
        ...(durationHours !== this.state.missionConfig.durationHours ? { durationHours } : {}),
      });
      if (!evaluation || searchId !== this.solarSearchRequest || this.state.selectedSiteId !== siteId) {
        return null;
      }

      const formattedUtc = chosenRow.utcIso.slice(0, 16).replace('T', ' ');
      const statusBanner = metOptimalThreshold
        ? `Ventana solar favorable: ${formattedUtc} UTC (Sol ${chosenRow.solarElevationDeg.toFixed(2)}° ≥ 3°) · Puntaje ${evaluation.viabilityScore}/100`
        : `En este sitio polar el Sol no alcanza 3° en 2027 (máx ${chosenRow.solarElevationDeg.toFixed(2)}°): aplicada mejor ventana disponible (${formattedUtc} UTC) · Puntaje ${evaluation.viabilityScore}/100`;

      this.setState({ statusBanner });
      return {
        startUtc: chosenRow.utcIso,
        solarElevationDeg: chosenRow.solarElevationDeg,
        metOptimalThreshold,
        evaluation,
      };
    } catch (error) {
      if (searchId === this.solarSearchRequest) {
        this.setState({
          errorMessage: extractErrorMessage(error),
        });
      }
      return null;
    }
  }

  async refreshBestWindows(): Promise<void> {
    const config = this.state.missionConfig;
    const revision = ++this.windowsRevision;
    this.setState({
      status: 'loading',
      errorMessage: null,
      statusBanner: 'Calculando las 3 mejores ventanas de alunizaje en 2027...',
    });

    try {
      const response = await this.api.getBestWindows(config.siteId, {
        durationHours: config.durationHours,
        hasRelaySatellite: config.hasRelaySatellite,
        batteryCapacityKwh: config.batteryCapacityKwh,
        baseConsumptionKw: config.baseConsumptionKw,
        solarPanelMaxKw: config.solarPanelMaxKw,
      });

      if (revision !== this.windowsRevision) return;
      this.rankedConfig = config;
      this.setState({
        status: 'ready',
        bestWindows: response.windows,
        statusBanner: `Ventanas óptimas actualizadas para ${response.site.name}.`,
      });
    } catch (error) {
      if (revision !== this.windowsRevision) return;
      this.setState({
        status: 'error',
        errorMessage: extractErrorMessage(error),
        statusBanner: null,
      });
    }
  }

  setDraftMetadata(name: string, notes: string): void {
    this.setState({
      draftMissionName: name,
      draftMissionNotes: notes,
    });
  }

  /** Crea y persiste un nuevo plan de misión en SQLite (`POST /api/missions`). */
  async saveNewMission(): Promise<MissionPlan | null> {
    if (this.state.missionWritePending) return null;
    const trimmedName = this.state.draftMissionName.trim();
    if (trimmedName.length === 0) {
      this.setState({
        errorMessage: 'Debes ingresar un nombre para guardar el plan de misión.',
      });
      return null;
    }

    this.setState({
      missionWritePending: true,
      status: 'loading',
      errorMessage: null,
      statusBanner: 'Guardando plan de misión en SQLite...',
    });

    try {
      const created = await this.api.createMission({
        name: trimmedName,
        notes: this.state.draftMissionNotes.trim(),
        config: this.state.missionConfig,
      });

      const missions = [created, ...this.state.missions];
      this.setState({
        missionWritePending: false,
        status: 'ready',
        missions,
        editingMissionId: null,
        draftMissionName: '',
        draftMissionNotes: '',
        statusBanner: `Plan "${created.name}" guardado con dictamen ${created.evaluation.verdict}.`,
      });
      return created;
    } catch (error) {
      this.setState({
        missionWritePending: false,
        status: 'error',
        errorMessage: extractErrorMessage(error),
        statusBanner: null,
      });
      return null;
    }
  }

  /** Carga un plan existente en la consola y escena 3D para inspección o edición. */
  async startEditingMission(plan: MissionPlan): Promise<void> {
    const site =
      this.state.sites.find((s) => s.id === plan.config.siteId) ??
      getLunarSiteById(plan.config.siteId);
    const nextViewMode: SceneViewMode =
      site && site.latitudeDeg <= -80 ? 'LOLA_DEM' : 'GLOBE';

    this.setState({
      status: 'loading',
      errorMessage: null,
      statusBanner: `Cargando plan "${plan.name}" para edición...`,
    });

    await this.fetchTelemetryAndEvaluate(plan.config, {
      selectedSiteId: plan.config.siteId,
      viewMode3D: nextViewMode,
      editingMissionId: plan.id,
      draftMissionName: plan.name,
      draftMissionNotes: plan.notes,
      statusBanner: `Editando plan "${plan.name}".`,
    });
  }

  cancelEditingMission(): void {
    this.setState({
      editingMissionId: null,
      draftMissionName: '',
      draftMissionNotes: '',
      errorMessage: null,
      statusBanner: 'Edición cancelada.',
    });
  }

  /** Actualiza el plan en edición en SQLite con recálculo autoritativo (`PUT /api/missions/:id`). */
  async updateSelectedMission(): Promise<MissionPlan | null> {
    if (this.state.missionWritePending) return null;
    const editingId = this.state.editingMissionId;
    if (!editingId) {
      this.setState({ errorMessage: 'No hay ningún plan seleccionado para actualizar.' });
      return null;
    }

    const trimmedName = this.state.draftMissionName.trim();
    if (trimmedName.length === 0) {
      this.setState({
        errorMessage: 'El nombre del plan de misión no puede quedar vacío.',
      });
      return null;
    }

    this.setState({
      missionWritePending: true,
      status: 'loading',
      errorMessage: null,
      statusBanner: 'Actualizando plan de misión y recalculando reglas en servidor...',
    });

    try {
      const updated = await this.api.updateMission(editingId, {
        name: trimmedName,
        notes: this.state.draftMissionNotes.trim(),
        config: this.state.missionConfig,
      });

      const missions = [updated, ...this.state.missions.filter((plan) => plan.id !== updated.id)];
      this.setState({
        missionWritePending: false,
        status: 'ready',
        missions,
        editingMissionId: null,
        draftMissionName: '',
        draftMissionNotes: '',
        statusBanner: `Plan "${updated.name}" actualizado (${updated.evaluation.verdict}).`,
      });
      return updated;
    } catch (error) {
      this.setState({
        missionWritePending: false,
        status: 'error',
        errorMessage: extractErrorMessage(error),
        statusBanner: null,
      });
      return null;
    }
  }

  /** Elimina un plan de misión de SQLite (`DELETE /api/missions/:id`). */
  async deleteMission(id: string): Promise<boolean> {
    if (this.state.missionWritePending) return false;
    this.setState({
      missionWritePending: true,
      status: 'loading',
      errorMessage: null,
      statusBanner: 'Eliminando plan de misión...',
    });

    try {
      await this.api.deleteMission(id);
      const missions = this.state.missions.filter((plan) => plan.id !== id);
      const clearedEdit = this.state.editingMissionId === id;

      this.setState({
        missionWritePending: false,
        status: 'ready',
        missions,
        ...(clearedEdit
          ? {
              editingMissionId: null,
              draftMissionName: '',
              draftMissionNotes: '',
            }
          : {}),
        statusBanner: 'Plan de misión eliminado de SQLite.',
      });
      return true;
    } catch (error) {
      this.setState({
        missionWritePending: false,
        status: 'error',
        errorMessage: extractErrorMessage(error),
        statusBanner: null,
      });
      return false;
    }
  }

  /** Carga la comparativa mensual 2027 entre dos sitios lunares (`GET /api/sites/compare`). */
  async loadSiteComparison(
    siteA: LunarSiteId = this.state.comparisonSiteA,
    siteB: LunarSiteId = this.state.comparisonSiteB,
  ): Promise<void> {
    const request = ++this.comparisonRequest;
    this.setState({
      comparisonPending: true,
      comparisonError: null,
      comparison: null,
      comparisonSiteA: siteA,
      comparisonSiteB: siteB,
    });

    try {
      const comparison = await this.api.compareSites(siteA, siteB);
      if (request !== this.comparisonRequest) return;
      this.setState({
        comparisonPending: false,
        comparison,
      });
    } catch (error) {
      if (request !== this.comparisonRequest) return;
      this.setState({
        comparisonPending: false,
        comparisonError: extractErrorMessage(error),
      });
    }
  }
}
