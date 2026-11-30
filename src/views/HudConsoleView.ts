import { renderComparisonCharts } from './ComparisonCharts.js';
import type {
  LunarSite,
  LunarSiteId,
  MissionEvaluation,
  MissionPlan,
  RuleVerdict,
  SiteComparisonResponse,
  Waypoint,
} from '../models/lunar.types.js';
import type {
  NavigatorState,
  NavigatorViewModel,
} from '../viewmodels/NavigatorViewModel.js';
import { LunarScene3D } from './LunarScene3D.js';

const EMPTY_ROUTE: readonly Waypoint[] = [];

type LeftTabKey = 'sites' | 'mission' | 'plans';

const MONTH_NAMES_ES = [
  'Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun',
  'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic',
];

function parseDatetimeLocalAsUtc(rawValue: string): {
  readonly utcIso: string;
  readonly ms: number;
  readonly normalizedLocal: string;
  readonly hadNonZeroMinutes: boolean;
} | null {
  const match = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::\d{2})?$/.exec(rawValue.trim());
  if (!match) return null;
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const hour = Number(match[4]);
  const minute = Number(match[5]);
  if (month < 1 || month > 12 || day < 1 || day > 31 || hour > 23 || minute > 59) {
    return null;
  }
  const ms = Date.UTC(year, month - 1, day, hour, 0, 0, 0);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== year ||
    check.getUTCMonth() !== month - 1 ||
    check.getUTCDate() !== day
  ) {
    return null;
  }
  const utcIso = check.toISOString().replace('.000Z', 'Z');
  return {
    utcIso,
    ms,
    normalizedLocal: utcIso.slice(0, 16),
    hadNonZeroMinutes: minute !== 0,
  };
}

function verdictSymbol(verdict: RuleVerdict): string {
  if (verdict === 'GO') return '● GO';
  if (verdict === 'CAUTION') return '▲ CAUTION';
  return '■ NO-GO';
}

function getEl<T extends Element>(id: string): T {
  const el = document.getElementById(id);
  if (!el) {
    throw new Error(`Elemento HUD requerido no encontrado en DOM: #${id}`);
  }
  return el as unknown as T;
}

let cachedSupportsDisplayTransition: boolean | undefined;

function canTransitionDisplay(): boolean {
  if (cachedSupportsDisplayTransition !== undefined) {
    return cachedSupportsDisplayTransition;
  }
  if (!window.CSS?.supports?.('transition-behavior', 'allow-discrete') || !document.body) {
    return false;
  }
  const probe = document.createElement('div');
  probe.style.cssText = 'transition: display 1s allow-discrete !important; display: block;';
  document.body.appendChild(probe);
  const initialDisplay = getComputedStyle(probe).display;
  probe.style.display = 'none';
  cachedSupportsDisplayTransition =
    initialDisplay === 'block' && getComputedStyle(probe).display === 'block';
  probe.remove();
  return cachedSupportsDisplayTransition;
}

function supportsTopLayerExit(): boolean {
  return Boolean(window.CSS?.supports?.('overlay', 'auto')) && canTransitionDisplay();
}

function showAnimated(el: HTMLElement): void {
  el.removeAttribute('data-closing');
  el.hidden = false;
}

async function hideAnimated(el: HTMLElement): Promise<void> {
  if (el.hidden && !el.hasAttribute('data-closing')) {
    return;
  }
  if (canTransitionDisplay()) {
    el.hidden = true;
    return;
  }

  el.setAttribute('data-closing', '');
  const animations = typeof el.getAnimations === 'function' ? el.getAnimations() : [];
  if (animations.length > 0) {
    await Promise.race([
      Promise.allSettled(animations.map((anim) => anim.finished)),
      new Promise<void>((resolve) => {
        window.setTimeout(resolve, 480);
      }),
    ]);
  }
  if (el.hasAttribute('data-closing')) {
    el.removeAttribute('data-closing');
    el.hidden = true;
  }
}

async function closeDialogAnimated(dialog: HTMLDialogElement): Promise<void> {
  if (!dialog.open) return;
  if (!supportsTopLayerExit()) {
    dialog.setAttribute('data-closing', '');
    const animations =
      typeof dialog.getAnimations === 'function'
        ? dialog.getAnimations({ subtree: true })
        : [];
    if (animations.length > 0) {
      await Promise.race([
        Promise.allSettled(animations.map((anim) => anim.finished)),
        new Promise<void>((resolve) => {
          window.setTimeout(resolve, 420);
        }),
      ]);
    }
    if (!dialog.hasAttribute('data-closing')) {
      return;
    }
    dialog.removeAttribute('data-closing');
  }
  dialog.close();
}

function installClosedByFallback(dialog: HTMLDialogElement, signal: AbortSignal): void {
  if ('closedBy' in HTMLDialogElement.prototype) {
    return;
  }

  const isOutside = (event: PointerEvent): boolean => {
    const rect = dialog.getBoundingClientRect();
    return (
      event.clientX < rect.left ||
      event.clientX > rect.right ||
      event.clientY < rect.top ||
      event.clientY > rect.bottom
    );
  };

  let pressedOutside = false;
  dialog.addEventListener('pointerdown', (event) => {
    pressedOutside = isOutside(event);
  }, { signal });
  dialog.addEventListener('pointerup', (event) => {
    if (pressedOutside && isOutside(event)) {
      void closeDialogAnimated(dialog);
    }
    pressedOutside = false;
  }, { signal });
}

/**
 * Vista principal de la consola HUD flotante (glassmorphism espacial).
 * Se suscribe a `NavigatorViewModel` y delega el render WebGL a `LunarScene3D`.
 */
export class HudConsoleView {
  private readonly viewModel: NavigatorViewModel;
  private readonly scene3D: LunarScene3D;
  private unsubscribe: (() => void) | null = null;
  private lastRenderedState: NavigatorState | null = null;
  private pendingDeleteMissionId: string | null = null;

  private readonly events = new AbortController();
  private readonly reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)');
  private readonly panelBounds = new ResizeObserver(() => {
    const top = getEl('hud-zone-topbar').getBoundingClientRect().bottom + 10;
    const dock = getEl<HTMLElement>('hud-bottom-dock').offsetHeight + 22;
    this.hudShell.style.setProperty('--panels-top', `${top}px`);
    this.hudShell.style.setProperty('--dock-space', `${dock}px`);
  });
  private chartEvaluation: MissionEvaluation | null = null;
  private chartCursor: { line: SVGLineElement; dot: SVGCircleElement } | null = null;

  private leftDrawerCollapsed = false;
  private viabilityCollapsed = false;
  private helpOpen = false;
  private lastEvaDrawVisible = false;

  private timelinePlayIntervalId: number | null = null;
  private isPlayingTimeline = false;

  private readonly prevRuleFlashKeys = new Map<string, string>();
  private readonly applyButton = getEl<HTMLButtonElement>('apply-simulation');
  private readonly findSolarWindowBtn = getEl<HTMLButtonElement>('find-solar-window-btn');
  private resetApplyTimer = 0;
  private applySimulationPending = false;
  private solarSearchPending = false;

  // Lobby & Shell principal
  private readonly welcomeLobby = getEl<HTMLElement>('welcome-lobby');
  private readonly startSimulationBtn = getEl<HTMLButtonElement>('start-simulation-btn');
  private readonly hudShell = getEl<HTMLDivElement>('hud-shell');

  // Topbar y chips flotantes
  private readonly activeSiteLabel = getEl<HTMLSpanElement>('active-site-label');
  private readonly modeGlobeBtn = getEl<HTMLButtonElement>('mode-globe-btn');
  private readonly modeLolaBtn = getEl<HTMLButtonElement>('mode-lola-btn');
  private readonly resetCameraBtn = getEl<HTMLButtonElement>('reset-camera-btn');
  private readonly openComparatorBtn = getEl<HTMLButtonElement>('open-comparator-btn');
  private readonly toggleHelpBtn = getEl<HTMLButtonElement>('toggle-help-btn');
  private readonly viewportModeTag = getEl<HTMLSpanElement>('viewport-mode-tag');
  private readonly viewportHoverCoords = getEl<HTMLSpanElement>('viewport-hover-coords');
  private readonly statusBanner = getEl<HTMLParagraphElement>('status-banner');
  private readonly errorBanner = getEl<HTMLParagraphElement>('error-banner');

  // Panel izquierdo con pestañas
  private readonly hudLeftDrawer = getEl<HTMLElement>('hud-left-drawer');
  private readonly toggleLeftDrawerBtn = getEl<HTMLButtonElement>('toggle-left-drawer-btn');
  private readonly leftDrawerBody = getEl<HTMLDivElement>('left-drawer-body');
  private readonly tabSites = getEl<HTMLButtonElement>('tab-sites');
  private readonly tabMission = getEl<HTMLButtonElement>('tab-mission');
  private readonly tabPlans = getEl<HTMLButtonElement>('tab-plans');
  private readonly panelSites = getEl<HTMLDivElement>('panel-sites');
  private readonly panelMission = getEl<HTMLDivElement>('panel-mission');
  private readonly panelPlans = getEl<HTMLDivElement>('panel-plans');

  // Tab 1: Sitios y Ventanas
  private readonly sitesList = getEl<HTMLUListElement>('sites-list');
  private readonly bestWindowsList = getEl<HTMLUListElement>('best-windows-list');
  private readonly refreshWindowsBtn = getEl<HTMLButtonElement>('refresh-windows-btn');

  // Tab 2: Misión & EVA
  private readonly paramsForm = getEl<HTMLFormElement>('mission-params-form');
  private readonly inputStartUtc = getEl<HTMLInputElement>('input-start-utc');
  private readonly inputDurationHours = getEl<HTMLInputElement>('input-duration-hours');
  private readonly inputBatteryKwh = getEl<HTMLInputElement>('input-battery-kwh');
  private readonly inputConsumptionKw = getEl<HTMLInputElement>('input-consumption-kw');
  private readonly inputSolarKw = getEl<HTMLInputElement>('input-solar-kw');
  private readonly inputRelay = getEl<HTMLInputElement>('input-relay-satellite');
  private readonly paramsValidationError = getEl<HTMLParagraphElement>('params-validation-error');
  private readonly evaDrawBtn = getEl<HTMLButtonElement>('eva-draw-btn');
  private readonly evaBtnBadge = getEl<HTMLSpanElement>('eva-btn-badge');
  private readonly evaActiveControls = getEl<HTMLDivElement>('eva-active-controls');
  private readonly evaFocusBtn = getEl<HTMLButtonElement>('eva-focus-btn');
  private readonly evaScaleHint = getEl<HTMLParagraphElement>('eva-scale-hint');
  private readonly evaUndoBtn = getEl<HTMLButtonElement>('eva-undo-btn');
  private readonly evaClearBtn = getEl<HTMLButtonElement>('eva-clear-btn');
  private readonly wpCount = getEl<HTMLSpanElement>('wp-count');
  private readonly waypointsList = getEl<HTMLOListElement>('waypoints-list');

  // Tab 3: Planes SQLite CRUD
  private readonly crudForm = getEl<HTMLFormElement>('mission-crud-form');
  private readonly inputMissionName = getEl<HTMLInputElement>('input-mission-name');
  private readonly inputMissionNotes = getEl<HTMLTextAreaElement>('input-mission-notes');
  private readonly crudValidationError = getEl<HTMLParagraphElement>('crud-validation-error');
  private readonly saveMissionBtn = getEl<HTMLButtonElement>('save-mission-btn');
  private readonly cancelEditBtn = getEl<HTMLButtonElement>('cancel-edit-btn');
  private readonly savedMissionsList = getEl<HTMLUListElement>('saved-missions-list');

  // Panel derecho: Viabilidad plegable
  private readonly hudRightDrawer = getEl<HTMLElement>('hud-right-drawer');
  private readonly toggleViabilityBtn = getEl<HTMLButtonElement>('toggle-viability-btn');
  private readonly viabilityPanelBody = getEl<HTMLDivElement>('viability-panel-body');
  private readonly globalVerdictBadge = getEl<HTMLDivElement>('global-verdict-badge');
  private readonly globalVerdictIcon = getEl<HTMLSpanElement>('global-verdict-icon');
  private readonly globalVerdictText = getEl<HTMLSpanElement>('global-verdict-text');
  private readonly globalScoreText = getEl<HTMLSpanElement>('global-score-text');
  private readonly globalScoreFill = getEl<HTMLDivElement>('global-score-fill');
  private readonly rulesList = getEl<HTMLUListElement>('rules-list');
  private readonly telMinBattery = getEl<HTMLElement>('tel-min-battery');
  private readonly telSolarAz = getEl<HTMLElement>('tel-solar-az');
  private readonly energyChartSvg = getEl<SVGSVGElement>('energy-chart-svg');

  // Dock inferior temporal + 4 métricas
  private readonly timelinePlayBtn = getEl<HTMLButtonElement>('timeline-play-btn');
  private readonly hourOffsetSlider = getEl<HTMLInputElement>('hour-offset-slider');
  private readonly timelineHourDisplay = getEl<HTMLSpanElement>('timeline-hour-display');
  private readonly timelineUtcDisplay = getEl<HTMLTimeElement>('timeline-utc-display');
  private readonly telSolarEl = getEl<HTMLElement>('tel-solar-el');
  private readonly telEarthEl = getEl<HTMLElement>('tel-earth-el');
  private readonly telTerrainSlope = getEl<HTMLElement>('tel-terrain-slope');
  private readonly telEvaDistance = getEl<HTMLElement>('tel-eva-distance');

  // Capa de ayuda contextual (?)
  private readonly hudHelpLayer = getEl<HTMLDivElement>('hud-help-layer');
  private readonly closeHelpBtn = getEl<HTMLButtonElement>('close-help-btn');

  // Escena 3D y diálogos nativos
  private readonly canvasHost = getEl<HTMLDivElement>('lunar-canvas-host');
  private readonly comparatorDialog = getEl<HTMLDialogElement>('comparator-dialog');
  private readonly closeComparatorBtn = getEl<HTMLButtonElement>('close-comparator-btn');
  private readonly comparatorForm = getEl<HTMLElement>('comparator-form');
  private readonly selectCompareA = getEl<HTMLSelectElement>('select-compare-a');
  private readonly selectCompareB = getEl<HTMLSelectElement>('select-compare-b');
  private readonly comparatorSummary = getEl<HTMLDivElement>('comparator-summary');
  private readonly comparisonTable = getEl<HTMLTableElement>('comparison-table');
  private readonly comparisonTableBody = getEl<HTMLTableSectionElement>('comparison-table-body');
  private readonly comparisonTableFootnote = getEl<HTMLParagraphElement>('comparison-table-footnote');
  private readonly deleteConfirmDialog = getEl<HTMLDialogElement>('delete-confirm-dialog');
  private readonly deleteConfirmMessage = getEl<HTMLParagraphElement>('delete-confirm-message');

  private readonly onGlobalKeyDown = (event: KeyboardEvent): void => {
    if (event.key === 'Escape' && this.helpOpen) {
      event.preventDefault();
      this.setHelpOpen(false, true);
    }
  };

  constructor(viewModel: NavigatorViewModel) {
    this.viewModel = viewModel;
    this.scene3D = new LunarScene3D(this.canvasHost, {
      onSelectSite: (siteId) => {
        this.stopTimelinePlayback();
        window.clearTimeout(this.resetApplyTimer);
        this.setApplyState('idle');
        void this.viewModel.selectSite(siteId);
      },
      onAddWaypoint: (waypoint) => {
        this.viewModel.addWaypoint(waypoint);
      },
      onHoverCoordinates: (info) => {
        const label = info ?? 'Coordenadas · apunta a la Luna';
        if (this.viewportHoverCoords.textContent !== label) this.viewportHoverCoords.textContent = label;
      },
      onEvaHoverStatus: (status) => {
        if (status) {
          this.viewportHoverCoords.dataset.evaRange = status;
        } else {
          delete this.viewportHoverCoords.dataset.evaRange;
        }
      },
    });
  }

  mount(): void {
    this.bindEvents();
    this.panelBounds.observe(getEl('hud-zone-topbar'));
    this.panelBounds.observe(getEl('hud-bottom-dock'));
    this.activateTab('sites', false);
    this.unsubscribe = this.viewModel.subscribe((state) => {
      this.render(state);
    });
    this.render(this.viewModel.getState());

    // Iniciar lobby orbital con rotación suave de Luna + Tierra en fondo 100vw x 100dvh
    this.scene3D.setWelcomeIdleSpin(true);
    this.hudShell.inert = true;
    this.hudShell.dataset.visible = 'false';
    this.welcomeLobby.hidden = false;
    this.startSimulationBtn.focus();
  }

  dispose(): void {
    window.clearTimeout(this.resetApplyTimer);
    this.stopTimelinePlayback();
    this.events.abort();
    this.panelBounds.disconnect();
    this.comparatorDialog.close();
    this.deleteConfirmDialog.close();
    this.sitesList.replaceChildren();
    this.bestWindowsList.replaceChildren();
    this.savedMissionsList.replaceChildren();
    this.unsubscribe?.();
    this.scene3D.dispose();
  }

  private enterSimulation(): void {
    this.scene3D.setWelcomeIdleSpin(false);
    this.scene3D.enterGlobe([
      this.hudLeftDrawer, this.hudRightDrawer, getEl('hud-bottom-dock'), getEl('hud-zone-topbar'),
    ].map(panel => panel.getBoundingClientRect()));
    this.hudShell.inert = false;
    this.hudShell.dataset.visible = 'true';
    void hideAnimated(this.welcomeLobby);
    this.tabSites.focus();
  }

  private getTabEntries(): { key: LeftTabKey; tab: HTMLButtonElement; panel: HTMLDivElement }[] {
    return [
      { key: 'sites', tab: this.tabSites, panel: this.panelSites },
      { key: 'mission', tab: this.tabMission, panel: this.panelMission },
      { key: 'plans', tab: this.tabPlans, panel: this.panelPlans },
    ];
  }

  private activateTab(nextKey: LeftTabKey, moveFocus: boolean): void {
    const entries = this.getTabEntries();

    for (const entry of entries) {
      const selected = entry.key === nextKey;
      entry.tab.setAttribute('aria-selected', String(selected));
      entry.tab.tabIndex = selected ? 0 : -1;

      if (selected) {
        entry.panel.removeAttribute('hidden');
      } else {
        entry.panel.setAttribute('hidden', 'until-found');
      }
    }

    if (moveFocus) {
      const target = entries.find((e) => e.key === nextKey)?.tab;
      target?.focus();
    }
  }

  private setLeftDrawerCollapsed(collapsed: boolean): void {
    this.leftDrawerCollapsed = collapsed;
    this.hudLeftDrawer.dataset.collapsed = String(collapsed);
    this.toggleLeftDrawerBtn.setAttribute('aria-expanded', String(!collapsed));
    this.toggleLeftDrawerBtn.textContent = collapsed ? 'Abrir' : 'Ocultar';
    this.toggleLeftDrawerBtn.setAttribute(
      'aria-label',
      collapsed ? 'Abrir panel de planificación' : 'Minimizar panel de planificación',
    );
    if (collapsed) void hideAnimated(this.leftDrawerBody);
    else showAnimated(this.leftDrawerBody);
  }

  private setViabilityCollapsed(collapsed: boolean): void {
    this.viabilityCollapsed = collapsed;
    this.hudRightDrawer.dataset.collapsed = String(collapsed);
    this.toggleViabilityBtn.setAttribute('aria-expanded', String(!collapsed));
    this.toggleViabilityBtn.textContent = collapsed ? 'Expandir' : 'Minimizar';
    this.toggleViabilityBtn.setAttribute(
      'aria-label',
      collapsed ? 'Expandir panel de viabilidad' : 'Minimizar panel de viabilidad',
    );
    if (collapsed) {
      void hideAnimated(this.viabilityPanelBody);
    } else {
      showAnimated(this.viabilityPanelBody);
    }
  }

  private setHelpOpen(open: boolean, returnFocus = false): void {
    this.helpOpen = open;
    this.toggleHelpBtn.setAttribute('aria-expanded', String(open));
    this.toggleHelpBtn.setAttribute('aria-pressed', String(open));

    if (open) {
      if (this.leftDrawerCollapsed) {
        this.setLeftDrawerCollapsed(false);
      }
      if (this.viabilityCollapsed) {
        this.setViabilityCollapsed(false);
      }
      showAnimated(this.hudHelpLayer);
      this.closeHelpBtn.focus();
    } else {
      void hideAnimated(this.hudHelpLayer);
      if (returnFocus) {
        this.toggleHelpBtn.focus();
      }
    }
  }

  private startTimelinePlayback(): void {
    const windowLength = this.viewModel.getState().telemetryWindow.length;
    if (windowLength <= 1 || this.isPlayingTimeline) {
      return;
    }

    this.isPlayingTimeline = true;
    this.syncPlayButtonUi();

    this.timelinePlayIntervalId = window.setInterval(() => {
      const current = this.viewModel.getState();
      const total = current.telemetryWindow.length;
      if (total <= 1) {
        this.stopTimelinePlayback();
        return;
      }
      const nextOffset = (current.activeHourOffset + 1) % total;
      this.viewModel.setActiveHourOffset(nextOffset);
    }, 420);
  }

  private stopTimelinePlayback(): void {
    if (this.timelinePlayIntervalId !== null) {
      window.clearInterval(this.timelinePlayIntervalId);
      this.timelinePlayIntervalId = null;
    }
    if (this.isPlayingTimeline) {
      this.isPlayingTimeline = false;
      this.syncPlayButtonUi();
    }
  }

  private syncPlayButtonUi(): void {
    this.timelinePlayBtn.dataset.playing = String(this.isPlayingTimeline);
    this.timelinePlayBtn.textContent = this.isPlayingTimeline ? '❚❚ Pausa' : '▶ Play';
    this.timelinePlayBtn.setAttribute(
      'aria-label',
      this.isPlayingTimeline
        ? 'Pausar reproducción horaria'
        : 'Reproducir avance horario de simulación',
    );
  }

  private bindEvents(): void {
    const { signal } = this.events;
    installClosedByFallback(this.comparatorDialog, signal);
    installClosedByFallback(this.deleteConfirmDialog, signal);
    window.addEventListener('keydown', this.onGlobalKeyDown, { signal });

    // Cancelación animada top-layer para diálogos modales
    this.comparatorDialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      void closeDialogAnimated(this.comparatorDialog);
    }, { signal });
    this.deleteConfirmDialog.addEventListener('cancel', (event) => {
      event.preventDefault();
      void closeDialogAnimated(this.deleteConfirmDialog);
    }, { signal });

    // Lobby espacial
    this.startSimulationBtn.addEventListener('click', () => {
      this.enterSimulation();
    }, { signal });

    // Drawers colapsables
    this.toggleLeftDrawerBtn.addEventListener('click', () => {
      this.setLeftDrawerCollapsed(!this.leftDrawerCollapsed);
    }, { signal });
    this.toggleViabilityBtn.addEventListener('click', () => {
      this.setViabilityCollapsed(!this.viabilityCollapsed);
    }, { signal });

    // Ayuda contextual (?)
    this.toggleHelpBtn.addEventListener('click', () => {
      this.setHelpOpen(!this.helpOpen, false);
    }, { signal });
    this.closeHelpBtn.addEventListener('click', () => {
      this.setHelpOpen(false, true);
    }, { signal });

    // Navegación por pestañas WAI-ARIA (selection follows focus + find-in-page beforematch)
    const entries = this.getTabEntries();
    for (let i = 0; i < entries.length; i++) {
      const entry = entries[i];
      entry.tab.addEventListener('click', () => {
        this.activateTab(entry.key, false);
      }, { signal });
      entry.tab.addEventListener('keydown', (event) => {
        let nextIdx: number | null = null;
        if (event.key === 'ArrowRight') {
          nextIdx = (i + 1) % entries.length;
        } else if (event.key === 'ArrowLeft') {
          nextIdx = (i - 1 + entries.length) % entries.length;
        } else if (event.key === 'Home') {
          nextIdx = 0;
        } else if (event.key === 'End') {
          nextIdx = entries.length - 1;
        }
        if (nextIdx !== null) {
          event.preventDefault();
          this.activateTab(entries[nextIdx].key, true);
        }
      }, { signal });
      entry.panel.addEventListener('beforematch', () => {
        if (this.leftDrawerCollapsed) {
          this.setLeftDrawerCollapsed(false);
        }
        this.activateTab(entry.key, false);
      }, { signal });
    }

    // Validación de parámetros de misión
    const paramInputs = [
      this.inputStartUtc,
      this.inputDurationHours,
      this.inputBatteryKwh,
      this.inputConsumptionKw,
      this.inputSolarKw,
    ];
    for (const input of paramInputs) {
      input.addEventListener('input', () => {
        input.removeAttribute('aria-invalid');
        this.paramsValidationError.hidden = true;
      }, { signal });
      input.addEventListener('blur', () => {
        this.validateMissionParamsForm(false);
      }, { signal });
    }

    this.inputStartUtc.addEventListener('change', () => {
      const parsed = parseDatetimeLocalAsUtc(this.inputStartUtc.value);
      if (parsed?.hadNonZeroMinutes) {
        this.inputStartUtc.value = parsed.normalizedLocal;
      }
      this.inputStartUtc.removeAttribute('aria-invalid');
      this.paramsValidationError.hidden = true;
    }, { signal });

    this.paramsForm.addEventListener('submit', async (event) => {
      event.preventDefault();
      if (this.applyButton.disabled || this.solarSearchPending) return;
      window.clearTimeout(this.resetApplyTimer);
      this.setApplyState('idle');
      if (!this.validateMissionParamsForm(true)) {
        return;
      }
      this.stopTimelinePlayback();
      const parsedStart = parseDatetimeLocalAsUtc(this.inputStartUtc.value);
      if (!parsedStart) return;
      const startUtc = parsedStart.utcIso;
      this.applySimulationPending = true;
      this.setApplyState('pending');
      this.statusBanner.textContent = 'Simulando ventana...';
      const [result] = await Promise.all([
        this.viewModel.updateConfig({
          startUtc,
          durationHours: Number.parseInt(this.inputDurationHours.value, 10),
          batteryCapacityKwh: Number.parseFloat(this.inputBatteryKwh.value),
          baseConsumptionKw: Number.parseFloat(this.inputConsumptionKw.value),
          solarPanelMaxKw: Number.parseFloat(this.inputSolarKw.value),
          hasRelaySatellite: this.inputRelay.checked,
        }),
        new Promise<void>((resolve) => window.setTimeout(resolve, 250)),
      ]);
      this.applySimulationPending = false;
      if (signal.aborted) return;
      const current = this.viewModel.getState();
      if (!result || current.evaluation !== result || current.status === 'loading') {
        this.setApplyState('idle');
        this.renderHeaderAndBanners(current);
        return;
      }
      this.viewModel.confirmSimulation(result);
      this.renderHeaderAndBanners(this.viewModel.getState());
      this.setApplyState('success');
      this.pulseBorder(this.statusBanner);
      this.pulseBorder(this.hudRightDrawer);
      this.resetApplyTimer = window.setTimeout(() => this.setApplyState('idle'), 1500);
    }, { signal });

    this.findSolarWindowBtn.addEventListener('click', async () => {
      if (this.solarSearchPending || this.applySimulationPending) return;
      window.clearTimeout(this.resetApplyTimer);
      this.setApplyState('idle');
      this.stopTimelinePlayback();

      const parsedStart = parseDatetimeLocalAsUtc(this.inputStartUtc.value);
      if (parsedStart?.hadNonZeroMinutes) {
        this.inputStartUtc.value = parsedStart.normalizedLocal;
      }
      const rawDuration = Number(this.inputDurationHours.value);
      const durationOverride =
        Number.isInteger(rawDuration) && rawDuration >= 1 && rawDuration <= 720
          ? rawDuration
          : undefined;

      this.solarSearchPending = true;
      this.findSolarWindowBtn.disabled = true;
      this.findSolarWindowBtn.setAttribute('aria-busy', 'true');
      this.findSolarWindowBtn.textContent = 'Buscando Sol...';
      this.statusBanner.textContent = 'Buscando próxima ventana con iluminación solar favorable en 2027...';

      try {
        const found = await this.viewModel.findNextFavorableSolarWindow(
          parsedStart?.utcIso,
          durationOverride,
        );
        if (signal.aborted) return;
        if (found) {
          this.inputStartUtc.value = found.startUtc.slice(0, 16);
          this.inputStartUtc.removeAttribute('aria-invalid');
          this.paramsValidationError.hidden = true;
          this.pulseBorder(this.statusBanner);
          this.pulseBorder(this.hudRightDrawer);
        }
      } finally {
        this.solarSearchPending = false;
        this.findSolarWindowBtn.disabled = false;
        this.findSolarWindowBtn.removeAttribute('aria-busy');
        this.findSolarWindowBtn.textContent = 'Buscar ventana con Sol (≥ 3°)';
      }
    }, { signal });

    this.inputRelay.addEventListener('change', () => {
      void this.viewModel.updateConfig({
        hasRelaySatellite: this.inputRelay.checked,
      });
    }, { signal });

    this.refreshWindowsBtn.addEventListener('click', () => {
      void this.viewModel.refreshBestWindows();
    }, { signal });

    // Controles 3D y EVA
    this.modeGlobeBtn.addEventListener('click', () => {
      this.viewModel.setViewMode3D('GLOBE');
    }, { signal });

    this.modeLolaBtn.addEventListener('click', () => {
      this.viewModel.setViewMode3D('LOLA_DEM');
    }, { signal });

    this.resetCameraBtn.addEventListener('click', () => {
      this.scene3D.resetCamera();
    }, { signal });

    this.evaDrawBtn.addEventListener('click', () => {
      this.viewModel.toggleEvaDrawMode();
    }, { signal });

    this.evaFocusBtn.addEventListener('click', () => {
      this.scene3D.focusEvaZone();
    }, { signal });

    this.evaUndoBtn.addEventListener('click', () => {
      this.viewModel.removeLastWaypoint();
    }, { signal });

    this.evaClearBtn.addEventListener('click', () => {
      this.viewModel.clearWaypoints();
    }, { signal });

    // Dock Temporal + Play/Pausa
    this.timelinePlayBtn.addEventListener('click', () => {
      if (this.isPlayingTimeline) {
        this.stopTimelinePlayback();
      } else {
        this.startTimelinePlayback();
      }
    }, { signal });

    this.hourOffsetSlider.addEventListener('input', () => {
      this.stopTimelinePlayback();
      this.viewModel.setActiveHourOffset(Number.parseInt(this.hourOffsetSlider.value, 10));
    }, { signal });

    // Formulario CRUD (SQLite)
    this.inputMissionName.addEventListener('input', () => {
      this.inputMissionName.removeAttribute('aria-invalid');
      this.crudValidationError.hidden = true;
      this.viewModel.setDraftMetadata(
        this.inputMissionName.value,
        this.inputMissionNotes.value,
      );
    }, { signal });
    this.inputMissionName.addEventListener('blur', () => {
      this.validateCrudForm(false);
    }, { signal });
    this.inputMissionNotes.addEventListener('input', () => {
      this.viewModel.setDraftMetadata(
        this.inputMissionName.value,
        this.inputMissionNotes.value,
      );
    }, { signal });

    this.crudForm.addEventListener('submit', (event) => {
      event.preventDefault();
      if (this.saveMissionBtn.disabled || !this.validateCrudForm(true)) {
        return;
      }
      this.viewModel.setDraftMetadata(
        this.inputMissionName.value,
        this.inputMissionNotes.value,
      );
      void (async () => {
        const saved = this.viewModel.getState().editingMissionId
          ? await this.viewModel.updateSelectedMission()
          : await this.viewModel.saveNewMission();
        if (saved) {
          this.crudForm.reset();
          this.inputMissionName.removeAttribute('aria-invalid');
          this.crudValidationError.hidden = true;
        }
      })();
    }, { signal });

    this.cancelEditBtn.addEventListener('click', () => {
      this.crudValidationError.hidden = true;
      this.inputMissionName.removeAttribute('aria-invalid');
      this.viewModel.cancelEditingMission();
    }, { signal });

    // Comparador anual 2027 (<dialog>)
    this.openComparatorBtn.addEventListener('click', () => {
      this.stopTimelinePlayback();
      this.comparatorDialog.removeAttribute('data-closing');
      this.comparatorDialog.showModal();
      getEl('comparison-feedback').textContent = '';
      const { comparison, comparisonPending } = this.viewModel.getState();
      if (comparisonPending) getEl('comparison-feedback').textContent = 'Consultando efemérides…';
      if (!comparison && !comparisonPending) {
        void this.viewModel.loadSiteComparison();
      }
    }, { signal });

    this.closeComparatorBtn.addEventListener('click', () => {
      void closeDialogAnimated(this.comparatorDialog);
    }, { signal });

    this.comparatorDialog.addEventListener('close', () => {
      this.comparatorDialog.returnValue = '';
      this.comparatorDialog.removeAttribute('data-closing');
    }, { signal });

    this.comparatorForm.addEventListener('change', (event) => {
      let siteA = this.selectCompareA.value as LunarSiteId;
      let siteB = this.selectCompareB.value as LunarSiteId;
      if (siteA === siteB) {
        const previous = this.viewModel.getState();
        if (event.target === this.selectCompareA) siteB = previous.comparisonSiteA;
        else siteA = previous.comparisonSiteB;
      }
      void this.viewModel.loadSiteComparison(siteA, siteB);
    }, { signal });

    // Confirmación destructiva (<dialog>)
    this.deleteConfirmDialog.addEventListener('close', () => {
      const choice = this.deleteConfirmDialog.returnValue;
      this.deleteConfirmDialog.returnValue = '';
      this.deleteConfirmDialog.removeAttribute('data-closing');
      const targetId = this.pendingDeleteMissionId;
      this.pendingDeleteMissionId = null;

      if (choice === 'confirm' && targetId) {
        void this.viewModel.deleteMission(targetId);
      }
    }, { signal });
  }

  private setApplyState(state: 'idle' | 'pending' | 'success'): void {
    this.applyButton.dataset.state = state;
    this.applyButton.disabled = state === 'pending';
    this.applyButton.setAttribute('aria-busy', String(state === 'pending'));
    this.applyButton.textContent =
      state === 'pending'
        ? 'Simulando...'
        : state === 'success'
          ? '✓ Ventana Aplicada'
          : 'Aplicar Ventana y Simular';
  }

  private pulseBorder(element: HTMLElement): void {
    if (this.reducedMotion.matches) return;
    element.getAnimations().find(a => a.id === 'simulation-pulse')?.cancel();
    element.animate([{ borderColor: '#76e2df' }, { borderColor: getComputedStyle(element).borderTopColor }],
      { id: 'simulation-pulse', duration: 680, easing: 'ease-out' });
  }

  private validateMissionParamsForm(focusFirstInvalid: boolean): boolean {
    const parsedStart = parseDatetimeLocalAsUtc(this.inputStartUtc.value);
    if (parsedStart?.hadNonZeroMinutes) {
      this.inputStartUtc.value = parsedStart.normalizedLocal;
    }
    const duration = Number(this.inputDurationHours.value);
    const battery = Number(this.inputBatteryKwh.value);
    const consumption = Number(this.inputConsumptionKw.value);
    const solar = this.inputSolarKw.valueAsNumber;

    let firstInvalid: HTMLInputElement | null = null;
    let message = '';

    const firstSampleMs = Date.UTC(2027, 0, 1, 0, 0, 0);
    const lastSampleMs = Date.UTC(2027, 11, 31, 0, 0, 0);
    if (!parsedStart) {
      firstInvalid = this.inputStartUtc;
      message = 'Selecciona una fecha y hora UTC válidas dentro de 2027.';
    } else if (parsedStart.ms > lastSampleMs) {
      firstInvalid = this.inputStartUtc;
      message = 'El catálogo termina el 31 de diciembre a las 00:00 UTC. Elige un inicio anterior o esa última hora.';
    } else if (parsedStart.ms < firstSampleMs) {
      firstInvalid = this.inputStartUtc;
      message = 'El catálogo comienza el 1 de enero de 2027 a las 00:00 UTC.';
    } else if (!Number.isInteger(duration) || duration < 1 || duration > 720) {
      firstInvalid = this.inputDurationHours;
      message = 'La duración debe ser un entero entre 1 y 720 horas.';
    } else if (parsedStart.ms + (duration - 1) * 3600000 > lastSampleMs) {
      firstInvalid = this.inputDurationHours;
      const available = 1 + (lastSampleMs - parsedStart.ms) / 3600000;
      message = `Desde ese inicio quedan ${available} h de telemetría. Reduce la duración o adelanta el inicio.`;
    } else if (!Number.isFinite(battery) || battery <= 0 || battery > 10000) {
      firstInvalid = this.inputBatteryKwh;
      message = 'La capacidad de batería debe estar entre 1 y 10000 kWh.';
    } else if (!Number.isFinite(consumption) || consumption <= 0 || consumption > 1000) {
      firstInvalid = this.inputConsumptionKw;
      message = 'El consumo base debe ser mayor a 0 y hasta 1000 kW.';
    } else if (!Number.isFinite(solar) || solar < 0 || solar > 1000) {
      firstInvalid = this.inputSolarKw;
      message = 'La potencia solar máxima debe estar entre 0 y 1000 kW.';
    }

    if (firstInvalid) {
      firstInvalid.setAttribute('aria-invalid', 'true');
      this.paramsValidationError.textContent = message;
      this.paramsValidationError.hidden = false;
      if (focusFirstInvalid) {
        firstInvalid.focus();
      }
      return false;
    }

    this.paramsValidationError.hidden = true;
    return true;
  }

  private validateCrudForm(focusInvalid: boolean): boolean {
    const name = this.inputMissionName.value.trim();
    const notes = this.inputMissionNotes;
    const invalid = !name || name.length > this.inputMissionName.maxLength
      ? this.inputMissionName
      : notes.value.length > notes.maxLength ? notes : null;
    notes.removeAttribute('aria-invalid');
    if (invalid) {
      invalid.setAttribute('aria-invalid', 'true');
      this.crudValidationError.textContent = !name
        ? 'Ingresa un nombre para identificar el plan de misión.'
        : `Máximo ${invalid.maxLength} caracteres en este campo.`;
      this.crudValidationError.hidden = false;
      if (focusInvalid) {
        invalid.focus();
      }
      return false;
    }

    this.inputMissionName.removeAttribute('aria-invalid');
    this.crudValidationError.hidden = true;
    return true;
  }

  private render(state: NavigatorState): void {
    const prev = this.lastRenderedState;
    this.lastRenderedState = state;

    const siteChanged = !prev || prev.sites !== state.sites || prev.selectedSiteId !== state.selectedSiteId;
    const hourChanged = prev?.currentHourTelemetry !== state.currentHourTelemetry;
    const evaluationChanged = prev?.evaluation !== state.evaluation;
    const routeChanged = !prev || prev.missionConfig.waypoints !== state.missionConfig.waypoints;
    const modeChanged = !prev || prev.viewMode3D !== state.viewMode3D || prev.evaDrawMode !== state.evaDrawMode;

    if (evaluationChanged || prev?.statusBanner !== state.statusBanner || prev?.errorMessage !== state.errorMessage) {
      this.renderHeaderAndBanners(state);
    }
    if (siteChanged) this.renderSitesList(state.sites, state.selectedSiteId);
    this.syncParamsInputs(state, prev);
    if (prev?.bestWindows !== state.bestWindows) this.renderBestWindows(state);
    if (hourChanged || prev?.activeHourOffset !== state.activeHourOffset || evaluationChanged || siteChanged || modeChanged || routeChanged) {
      this.renderViewportControlsAndTelemetry(state);
    }
    if (evaluationChanged || hourChanged) this.renderRules(state);
    if (routeChanged) this.renderWaypoints(state);
    this.renderCrudSection(state, prev);
    if (siteChanged || prev?.comparisonSiteA !== state.comparisonSiteA || prev?.comparisonSiteB !== state.comparisonSiteB) {
      this.syncComparatorSelects(state.sites, state.comparisonSiteA, state.comparisonSiteB);
    }
    if (state.comparison !== prev?.comparison) {
      getEl<HTMLElement>('comparison-results').hidden = !state.comparison;
      if (state.comparison) this.renderComparisonData(state.comparison);
      else {
        this.comparatorSummary.replaceChildren();
        this.comparisonTableBody.replaceChildren();
        this.comparisonTableFootnote.hidden = true;
      }
    }
    if (this.comparatorDialog.open) {
      getEl('comparison-feedback').textContent = state.comparisonError ?? (state.comparisonPending ? 'Consultando efemérides…' : '');
    }

    const rangeChanged =
      prev?.missionConfig.maxEvaRangeKm !== state.missionConfig.maxEvaRangeKm;
    if (!(siteChanged || modeChanged || routeChanged || rangeChanged || hourChanged || prev?.lolaDem !== state.lolaDem)) return;
    this.scene3D.renderState({
      sites: state.sites,
      selectedSiteId: state.selectedSiteId,
      viewMode3D: state.viewMode3D,
      evaDrawMode: state.evaDrawMode,
      waypoints: state.missionConfig.waypoints ?? EMPTY_ROUTE,
      maxEvaRangeKm: state.missionConfig.maxEvaRangeKm ?? 10,
      currentHourTelemetry: state.currentHourTelemetry,
      lolaDem: state.lolaDem,
    });
  }

  private renderHeaderAndBanners(state: NavigatorState): void {
    if (state.evaluation) {
      this.globalVerdictBadge.dataset.verdict = state.evaluation.verdict;
      const parts = verdictSymbol(state.evaluation.verdict).split(' ');
      this.globalVerdictIcon.textContent = parts[0] ?? '◆';
      const verdictLabels = { GO: 'Viable', CAUTION: 'Con reservas', 'NO-GO': 'No viable' };
      this.globalVerdictText.textContent = `${state.evaluation.verdict} · ${verdictLabels[state.evaluation.verdict]}`;
      this.setReading(this.globalScoreText, `${state.evaluation.viabilityScore}/100`);
      this.globalScoreFill.style.inlineSize = `${Math.max(0, Math.min(100, state.evaluation.viabilityScore))}%`;
    } else {
      this.globalVerdictBadge.dataset.verdict = 'PENDING';
      this.globalVerdictIcon.textContent = '◆';
      this.globalVerdictText.textContent = 'EVALUANDO';
      this.globalScoreText.textContent = '--/100';
      this.globalScoreFill.style.inlineSize = '0%';
    }

    this.statusBanner.textContent = this.applySimulationPending
      ? 'Simulando ventana...'
      : (state.statusBanner ?? 'Consola operativa.');
    if (state.errorMessage) {
      this.errorBanner.textContent = state.errorMessage;
      this.errorBanner.hidden = false;
    } else {
      this.errorBanner.textContent = '';
      this.errorBanner.hidden = true;
    }
  }

  private renderSitesList(sites: readonly LunarSite[], selectedId: LunarSiteId): void {
    const items: HTMLLIElement[] = [];

    for (const site of sites) {
      const li = document.createElement('li');
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'site-card-btn';
      btn.setAttribute('aria-pressed', String(site.id === selectedId));
      btn.addEventListener('click', () => {
        this.stopTimelinePlayback();
        window.clearTimeout(this.resetApplyTimer);
        this.setApplyState('idle');
        void this.viewModel.selectSite(site.id);
      });

      const top = document.createElement('div');
      top.className = 'site-card-top';

      const nameSpan = document.createElement('span');
      nameSpan.textContent = site.name;

      const sideTag = document.createElement('span');
      sideTag.className = site.isFarSide ? 'tag-chip tag-chip-farside' : 'tag-chip';
      sideTag.textContent = site.isFarSide ? 'Cara oculta' : 'Visible desde la Tierra';

      top.append(nameSpan, sideTag);

      const meta = document.createElement('div');
      meta.className = 'site-card-meta';
      meta.textContent = `LAT ${site.latitudeDeg.toFixed(2)}° · LON ${site.longitudeDeg.toFixed(2)}° · PEND ${site.terrainSlopeDeg.toFixed(1)}°`;

      btn.append(top, meta);
      li.appendChild(btn);
      items.push(li);
    }

    this.sitesList.replaceChildren(...items);
  }

  private syncParamsInputs(state: NavigatorState, prev: NavigatorState | null): void {
    const cfg = state.missionConfig;
    const old = prev?.missionConfig;
    if (old === cfg) return;
    // Un waypoint o un cambio de relay no debe borrar parámetros que el usuario está escribiendo.
    if (old && old.siteId === cfg.siteId && old.startUtc === cfg.startUtc &&
        old.durationHours === cfg.durationHours && old.batteryCapacityKwh === cfg.batteryCapacityKwh &&
        old.baseConsumptionKw === cfg.baseConsumptionKw && old.solarPanelMaxKw === cfg.solarPanelMaxKw &&
        prev?.editingMissionId === state.editingMissionId) {
      this.inputRelay.checked = cfg.hasRelaySatellite;
      return;
    }
    const expectedLocalDt = cfg.startUtc.slice(0, 16);
    if (this.inputStartUtc.value !== expectedLocalDt) {
      this.inputStartUtc.value = expectedLocalDt;
    }
    this.inputDurationHours.value = String(cfg.durationHours);
    this.inputBatteryKwh.value = String(cfg.batteryCapacityKwh);
    this.inputConsumptionKw.value = String(cfg.baseConsumptionKw);
    this.inputSolarKw.value = String(cfg.solarPanelMaxKw);
    this.inputRelay.checked = cfg.hasRelaySatellite;
  }

  private renderBestWindows(state: NavigatorState): void {
    if (state.bestWindows.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'window-item';
      empty.textContent = 'Sin ventanas calculadas todavía.';
      this.bestWindowsList.replaceChildren(empty);
      return;
    }

    const items: HTMLLIElement[] = [];
    for (const win of state.bestWindows) {
      const li = document.createElement('li');
      li.className = 'window-item';

      const meta = document.createElement('div');
      meta.className = 'window-meta';

      const dateEl = document.createElement('span');
      dateEl.className = 'window-date';
      dateEl.textContent = `${win.startUtc.replace(':00:00Z', ':00Z')} (${verdictSymbol(win.verdict)})`;

      const statsEl = document.createElement('span');
      statsEl.className = 'window-stats';
      statsEl.textContent = `Score ${win.viabilityScore} · Sol ${win.daylightHours}h · Bat mín ${win.minBatteryPct.toFixed(0)}%`;

      meta.append(dateEl, statsEl);

      const applyBtn = document.createElement('button');
      applyBtn.type = 'button';
      applyBtn.className = 'btn btn-secondary btn-compact';
      applyBtn.textContent = 'Aplicar';
      applyBtn.setAttribute('aria-label', `Aplicar ventana óptima ${win.startUtc}`);
      applyBtn.addEventListener('click', () => {
        this.stopTimelinePlayback();
        void this.viewModel.applyOptimalWindow(win.startUtc);
      });

      li.append(meta, applyBtn);
      items.push(li);
    }

    this.bestWindowsList.replaceChildren(...items);
  }

  private renderViewportControlsAndTelemetry(state: NavigatorState): void {
    const activeSite = state.sites.find((s) => s.id === state.selectedSiteId);
    this.activeSiteLabel.textContent = activeSite ? activeSite.name : state.selectedSiteId;

    this.modeGlobeBtn.setAttribute('aria-pressed', String(state.viewMode3D === 'GLOBE'));
    this.modeLolaBtn.setAttribute('aria-pressed', String(state.viewMode3D === 'LOLA_DEM'));

    const wpCount = state.missionConfig.waypoints?.length ?? 0;
    this.evaDrawBtn.setAttribute('aria-pressed', String(state.evaDrawMode));
    if (wpCount > 0) {
      this.evaBtnBadge.textContent = `${wpCount} WP`;
      this.evaBtnBadge.hidden = false;
    } else {
      this.evaBtnBadge.hidden = true;
    }

    // Mostrar controles secundarios y lista de waypoints solo cuando Trazar Ruta EVA está activo
    if (state.evaDrawMode !== this.lastEvaDrawVisible) {
      this.lastEvaDrawVisible = state.evaDrawMode;
      if (state.evaDrawMode) {
        showAnimated(this.evaActiveControls);
        window.requestAnimationFrame(() => {
          this.evaActiveControls.scrollIntoView({
            block: 'nearest',
            behavior: this.reducedMotion.matches ? 'auto' : 'smooth',
          });
        });
      } else {
        void hideAnimated(this.evaActiveControls);
      }
    }
    this.evaUndoBtn.disabled = wpCount === 0;
    this.evaClearBtn.disabled = wpCount === 0;
    this.evaScaleHint.textContent =
      state.viewMode3D === 'LOLA_DEM'
        ? 'Escala táctica LOLA (80 m/px · 3.8×3.8 km): haz clic sobre el relieve dentro del anillo verde de autonomía (10 km ida/vuelta).'
        : 'Escala lunar real (Ø 3,475 km): apunta dentro del anillo verde de alcance (10 km ida/vuelta) o pulsa "Enfocar zona EVA".';

    this.viewportModeTag.textContent =
      state.viewMode3D === 'LOLA_DEM'
        ? 'MODO: RELIEVE LOLA DEM POLO SUR (80 m/px)'
        : 'MODO: GLOBO SELENOGRÁFICO 3D';

    const maxOffset = Math.max(0, state.telemetryWindow.length - 1);
    this.hourOffsetSlider.max = String(maxOffset);
    this.hourOffsetSlider.value = String(state.activeHourOffset);
    this.timelinePlayBtn.disabled = state.telemetryWindow.length <= 1;

    const paddedOffset = String(state.activeHourOffset).padStart(3, '0');
    this.timelineHourDisplay.textContent = `T+${paddedOffset}h`;

    const hourTel = state.currentHourTelemetry;
    if (hourTel) {
      this.timelineUtcDisplay.textContent = hourTel.utcIso;
      this.timelineUtcDisplay.setAttribute('datetime', hourTel.utcIso);
      this.setReading(this.telSolarEl, `${hourTel.solarElevationDeg.toFixed(2)}°`);
      this.telSolarAz.textContent = `${hourTel.solarAzimuthDeg.toFixed(1)}°`;
      this.telEarthEl.textContent = `${hourTel.earthElevationDeg.toFixed(2)}°`;
    } else {
      this.timelineUtcDisplay.textContent = state.missionConfig.startUtc;
      this.telSolarEl.textContent = '--°';
      this.telSolarAz.textContent = '--°';
      this.telEarthEl.textContent = '--°';
    }

    const slope =
      state.evaluation?.rules.terrain.slopeDeg ??
      activeSite?.terrainSlopeDeg ??
      0;
    this.setReading(this.telTerrainSlope, `${slope.toFixed(1)}°`);
    this.telEvaDistance.textContent = `${(state.evaluation?.rules.eva.roundTripKm ?? 0).toFixed(2)} km`;
    this.telMinBattery.textContent =
      state.evaluation !== null
        ? `${state.evaluation.rules.energy.minBatteryPct.toFixed(1)}%`
        : '--%';

    this.renderBatteryChart(state.evaluation, state.activeHourOffset);
  }

  private setReading(element: HTMLElement, text: string): void {
    if (element.textContent === text) return;
    element.textContent = text;
    if (!this.reducedMotion.matches) {
      element.getAnimations().forEach((animation) => animation.cancel());
      element.animate([{ opacity: 0.72 }, { opacity: 1 }], { duration: 180, easing: 'ease-out' });
    }
  }

  private renderBatteryChart(
    evaluation: MissionEvaluation | null,
    activeHourOffset: number,
  ): void {
    const svgNs = 'http://www.w3.org/2000/svg';
    const width = 640;
    const height = 130;
    const padX = 28;
    const padY = 14;
    const plotW = width - padX * 2;
    const plotH = height - padY * 2;

    const socSeries = evaluation?.rules.energy.hourlySocPct ?? [];
    const clampedIdx = Math.max(0, Math.min(activeHourOffset, socSeries.length - 1));
    const markerX = padX + (clampedIdx / Math.max(1, socSeries.length - 1)) * plotW;
    const markerPct = socSeries[clampedIdx] ?? 100;
    const markerY = padY + plotH * (1 - Math.max(0, Math.min(100, markerPct)) / 100);

    if (evaluation === this.chartEvaluation && this.chartCursor) {
      this.chartCursor.line.setAttribute('x1', markerX.toFixed(1));
      this.chartCursor.line.setAttribute('x2', markerX.toFixed(1));
      this.chartCursor.dot.setAttribute('cx', markerX.toFixed(1));
      this.chartCursor.dot.setAttribute('cy', markerY.toFixed(1));
      return;
    }
    this.chartEvaluation = evaluation;
    this.chartCursor = null;
    const nodes: SVGElement[] = [];
    const title = document.createElementNS(svgNs, 'title');

    if (!evaluation || evaluation.rules.energy.hourlySocPct.length === 0) {
      title.textContent = 'Sin datos de estado de carga de batería.';
      this.energyChartSvg.replaceChildren(title);
      return;
    }

    title.textContent = `Batería mínima ${evaluation.rules.energy.minBatteryPct.toFixed(1)}%, final ${evaluation.rules.energy.finalBatteryPct.toFixed(1)}% durante ${socSeries.length} horas.`;
    nodes.push(title);

    const criticalY = padY + plotH * (1 - 0.2);
    const critLine = document.createElementNS(svgNs, 'line');
    critLine.setAttribute('x1', String(padX));
    critLine.setAttribute('x2', String(width - padX));
    critLine.setAttribute('y1', criticalY.toFixed(1));
    critLine.setAttribute('y2', criticalY.toFixed(1));
    critLine.setAttribute('stroke', '#ef4444');
    critLine.setAttribute('stroke-width', '1.2');
    critLine.setAttribute('stroke-dasharray', '4 4');
    nodes.push(critLine);

    const critLabel = document.createElementNS(svgNs, 'text');
    critLabel.setAttribute('x', '4');
    critLabel.setAttribute('y', String(criticalY + 4));
    critLabel.setAttribute('fill', '#ef4444');
    critLabel.setAttribute('font-size', '10');
    critLabel.textContent = '20%';
    nodes.push(critLabel);

    const denom = Math.max(1, socSeries.length - 1);
    const pts = socSeries
      .map((pct, idx) => {
        const x = padX + (idx / denom) * plotW;
        const y = padY + plotH * (1 - Math.max(0, Math.min(100, pct)) / 100);
        return `${x.toFixed(1)},${y.toFixed(1)}`;
      })
      .join(' ');

    const polyline = document.createElementNS(svgNs, 'polyline');
    polyline.setAttribute('fill', 'none');
    polyline.setAttribute('stroke', '#38bdf8');
    polyline.setAttribute('stroke-width', '2');
    polyline.setAttribute('points', pts);
    nodes.push(polyline);

    const cursorLine = document.createElementNS(svgNs, 'line');
    cursorLine.setAttribute('x1', markerX.toFixed(1));
    cursorLine.setAttribute('x2', markerX.toFixed(1));
    cursorLine.setAttribute('y1', String(padY));
    cursorLine.setAttribute('y2', String(height - padY));
    cursorLine.setAttribute('stroke', '#fde047');
    cursorLine.setAttribute('stroke-width', '1');
    nodes.push(cursorLine);

    const cursorDot = document.createElementNS(svgNs, 'circle');
    cursorDot.setAttribute('cx', markerX.toFixed(1));
    cursorDot.setAttribute('cy', markerY.toFixed(1));
    cursorDot.setAttribute('r', '4');
    cursorDot.setAttribute('fill', '#fde047');
    nodes.push(cursorDot);
    this.chartCursor = { line: cursorLine, dot: cursorDot };

    this.energyChartSvg.replaceChildren(...nodes);
  }

  private renderRules(state: NavigatorState): void {
    const evalResult = state.evaluation;
    if (!evalResult) {
      this.prevRuleFlashKeys.clear();
      this.rulesList.replaceChildren();
    } else {
      const hourTel = state.currentHourTelemetry;
      const socSeries = evalResult.rules.energy.hourlySocPct;
      const clampedOffset = Math.max(0, Math.min(state.activeHourOffset, Math.max(0, socSeries.length - 1)));
      const instantSoc = socSeries[clampedOffset];

      const lightBand = hourTel
        ? hourTel.solarElevationDeg <= 0
          ? 'NIGHT'
          : hourTel.solarElevationDeg < 3
            ? 'LOW'
            : 'OPT'
        : 'NONE';
      const socBand =
        instantSoc !== undefined
          ? instantSoc < 20
            ? 'CRIT'
            : instantSoc < 35
              ? 'WARN'
              : 'OK'
          : 'NONE';
      const commBand = state.missionConfig.hasRelaySatellite
        ? 'RELAY'
        : hourTel
          ? hourTel.earthElevationDeg >= 5
            ? 'DTE'
            : 'OFF'
          : 'NONE';

      const ruleEntries: {
        id: string;
        title: string;
        status: RuleVerdict;
        reason: string;
        advice: string;
        liveChip?: string;
        flashKey: string;
      }[] = [
        {
          id: 'lighting',
          advice: 'Cambia el inicio a una hora con elevación solar ≥ 3°.',
          title: '1. Iluminación y Sombras',
          status: evalResult.rules.lighting.status,
          reason: evalResult.rules.lighting.reason,
          liveChip: hourTel ? `${hourTel.solarElevationDeg.toFixed(1)}°` : undefined,
          flashKey: `${evalResult.rules.lighting.status}|${lightBand}`,
        },
        {
          id: 'energy',
          advice: 'Aumenta la batería (kWh) o reduce el consumo base (kW).',
          title: '2. Balance Energético',
          status: evalResult.rules.energy.status,
          reason: evalResult.rules.energy.reason,
          liveChip: instantSoc !== undefined ? `SoC ${instantSoc.toFixed(0)}%` : undefined,
          flashKey: `${evalResult.rules.energy.status}|${socBand}`,
        },
        {
          id: 'communications',
          advice: 'Activa Satélite Relay en los parámetros de misión.',
          title: '3. Enlace DTE / Relay',
          status: evalResult.rules.communications.status,
          reason: evalResult.rules.communications.reason,
          liveChip: state.missionConfig.hasRelaySatellite
            ? 'Relay ON'
            : hourTel
              ? `DTE ${hourTel.earthElevationDeg.toFixed(1)}°`
              : undefined,
          flashKey: `${evalResult.rules.communications.status}|${commBand}`,
        },
        {
          id: 'terrain',
          advice: 'Elige un sitio con menor pendiente en el catálogo.',
          title: '4. Pendiente LOLA',
          status: evalResult.rules.terrain.status,
          reason: evalResult.rules.terrain.reason,
          flashKey: evalResult.rules.terrain.status,
        },
        {
          id: 'eva',
          advice: 'Acorta el recorrido EVA acercando el último punto al sitio de alunizaje.',
          title: '5. Ruta EVA (Haversine)',
          status: evalResult.rules.eva.status,
          reason: evalResult.rules.eva.reason,
          flashKey: evalResult.rules.eva.status,
        },
      ];

      ruleEntries.forEach((entry, index) => {
        const existing = this.rulesList.children[index] as HTMLLIElement | undefined;
        const li = existing ?? document.createElement('li');
        if (!existing) {
          li.className = 'rule-card';
        }
        li.dataset.status = entry.status;

        const prevKey = this.prevRuleFlashKeys.get(entry.id);
        const key = entry.flashKey + '|' + entry.reason;
        if (existing && prevKey !== key) this.pulseBorder(li);
        this.prevRuleFlashKeys.set(entry.id, key);
        const advice = existing?.querySelector<HTMLElement>('.rule-advice') ?? document.createElement('p');
        advice.className = 'rule-advice';
        advice.hidden = entry.status === 'GO';
        if (!advice.hidden && advice.textContent !== entry.advice) advice.textContent = entry.advice;

        if (existing) {
          const reason = li.querySelector('.rule-reason')!;
          const status = li.querySelector<HTMLElement>('.rule-status-tag')!;
          const chip = li.querySelector<HTMLElement>('.rule-live-chip')!;
          if (reason.textContent !== entry.reason) reason.textContent = entry.reason;
          if (status.dataset.status !== entry.status) {
            status.dataset.status = entry.status;
            status.textContent = verdictSymbol(entry.status);
          }
          chip.hidden = !entry.liveChip;
          if (entry.liveChip && chip.textContent !== entry.liveChip) chip.textContent = entry.liveChip;
          return;
        }

        const header = document.createElement('div');
        header.className = 'rule-card-header';

        const titleSpan = document.createElement('span');
        titleSpan.className = 'rule-title';
        titleSpan.textContent = entry.title;

        const badgesWrap = document.createElement('div');
        badgesWrap.className = 'rule-status-badges';

        const liveSpan = document.createElement('span');
        liveSpan.className = 'rule-live-chip';
        liveSpan.hidden = !entry.liveChip;
        liveSpan.textContent = entry.liveChip ?? '';
        badgesWrap.appendChild(liveSpan);

        const statusSpan = document.createElement('span');
        statusSpan.className = 'rule-status-tag';
        statusSpan.dataset.status = entry.status;
        statusSpan.textContent = verdictSymbol(entry.status);

        badgesWrap.appendChild(statusSpan);
        header.append(titleSpan, badgesWrap);

        const reasonP = document.createElement('p');
        reasonP.className = 'rule-reason';
        reasonP.textContent = entry.reason;

        li.append(header, reasonP, advice);
        this.rulesList.appendChild(li);
      });

    }
  }

  private renderWaypoints(state: NavigatorState): void {
    const waypoints = state.missionConfig.waypoints ?? [];
    this.wpCount.textContent = String(waypoints.length);

    if (waypoints.length === 0) {
      const li = document.createElement('li');
      li.textContent = 'Haz clic en la superficie lunar 3D para fijar puntos EVA.';
      this.waypointsList.replaceChildren(li);
      return;
    }

    const wpNodes = waypoints.map((wp, idx) => {
      const li = document.createElement('li');
      const elevStr = wp.elevationM !== undefined ? ` · ${wp.elevationM.toFixed(0)} m` : '';
      li.textContent = `WP${idx + 1}: ${wp.latitudeDeg.toFixed(3)}°, ${wp.longitudeDeg.toFixed(3)}°${elevStr}`;
      return li;
    });
    this.waypointsList.replaceChildren(...wpNodes);
  }

  private renderCrudSection(state: NavigatorState, prev: NavigatorState | null): void {
    if (!prev || prev.status !== state.status || prev.missionWritePending !== state.missionWritePending || prev.evaluation !== state.evaluation) {
      this.saveMissionBtn.disabled = state.missionWritePending || state.status === 'loading' || !state.evaluation;
      this.inputMissionName.readOnly = state.missionWritePending;
      this.inputMissionNotes.readOnly = state.missionWritePending;
      this.cancelEditBtn.disabled = state.missionWritePending;
      this.savedMissionsList.inert = state.missionWritePending;
    }
    if (prev && prev.missions === state.missions && prev.editingMissionId === state.editingMissionId &&
        prev.draftMissionName === state.draftMissionName && prev.draftMissionNotes === state.draftMissionNotes) return;
    if (this.inputMissionName.value !== state.draftMissionName) {
      this.inputMissionName.value = state.draftMissionName;
    }
    if (this.inputMissionNotes.value !== state.draftMissionNotes) {
      this.inputMissionNotes.value = state.draftMissionNotes;
    }

    const isEditing = state.editingMissionId !== null;
    this.saveMissionBtn.textContent = isEditing
      ? 'Actualizar Plan en SQLite'
      : 'Guardar Plan en SQLite';
    this.cancelEditBtn.hidden = !isEditing;

    if (prev?.missions === state.missions) return;
    if (state.missions.length === 0) {
      const empty = document.createElement('li');
      empty.className = 'mission-card';
      empty.textContent = 'Aún no hay planes de misión persistidos en SQLite.';
      this.savedMissionsList.replaceChildren(empty);
      return;
    }

    const nodes = state.missions.map((plan) => this.buildMissionCard(plan));
    this.savedMissionsList.replaceChildren(...nodes);
  }

  private buildMissionCard(plan: MissionPlan): HTMLLIElement {
    const li = document.createElement('li');
    li.className = 'mission-card';

    const header = document.createElement('div');
    header.className = 'mission-card-header';

    const title = document.createElement('span');
    title.className = 'mission-card-title';
    title.textContent = plan.name;

    const status = document.createElement('span');
    status.className = 'rule-status-tag';
    status.dataset.status = plan.evaluation.verdict;
    status.textContent = `${verdictSymbol(plan.evaluation.verdict)} (${plan.evaluation.viabilityScore})`;

    header.append(title, status);

    const meta = document.createElement('div');
    meta.className = 'mission-card-meta';
    const wpCount = plan.config.waypoints?.length ?? 0;
    meta.textContent = `${plan.config.siteId} · ${plan.config.startUtc.slice(0, 16)}Z · ${plan.config.durationHours}h · ${wpCount} WP`;

    li.append(header, meta);

    if (plan.notes.trim().length > 0) {
      const notes = document.createElement('p');
      notes.className = 'mission-card-notes';
      notes.textContent = plan.notes;
      li.appendChild(notes);
    }

    const actions = document.createElement('div');
    actions.className = 'mission-card-actions';

    const editBtn = document.createElement('button');
    editBtn.type = 'button';
    editBtn.className = 'btn btn-secondary btn-compact';
    editBtn.textContent = 'Editar';
    editBtn.setAttribute('aria-label', `Editar plan ${plan.name}`);
    editBtn.addEventListener('click', () => {
      this.stopTimelinePlayback();
      this.activateTab('plans', false);
      void this.viewModel.startEditingMission(plan);
      this.inputMissionName.focus();
    });

    const deleteBtn = document.createElement('button');
    deleteBtn.type = 'button';
    deleteBtn.className = 'btn btn-danger btn-compact';
    deleteBtn.textContent = 'Eliminar';
    deleteBtn.setAttribute('aria-label', `Eliminar plan ${plan.name}`);
    deleteBtn.addEventListener('click', () => {
      this.pendingDeleteMissionId = plan.id;
      this.deleteConfirmMessage.textContent = `¿Confirmas eliminar el plan "${plan.name}" y sus waypoints EVA de SQLite?`;
      this.deleteConfirmDialog.removeAttribute('data-closing');
      this.deleteConfirmDialog.showModal();
    });

    actions.append(editBtn, deleteBtn);
    li.appendChild(actions);

    return li;
  }

  private syncComparatorSelects(
    sites: readonly LunarSite[],
    siteA: LunarSiteId,
    siteB: LunarSiteId,
  ): void {
    if (this.selectCompareA.options.length !== sites.length) {
      const buildOptions = (): HTMLOptionElement[] =>
        sites.map((site) => {
          const opt = document.createElement('option');
          opt.value = site.id;
          opt.textContent = site.name;
          return opt;
        });
      this.selectCompareA.replaceChildren(...buildOptions());
      this.selectCompareB.replaceChildren(...buildOptions());
    }
    this.selectCompareA.value = siteA;
    this.selectCompareB.value = siteB;
  }

  private renderComparisonData(comparison: SiteComparisonResponse): void {
    const buildSummaryCard = (
      label: string,
      summary: SiteComparisonResponse['siteA'],
      explainDte: boolean,
    ): HTMLDivElement => {
      const card = document.createElement('div');
      card.className = 'compare-summary-card';

      const heading = document.createElement('h3');
      heading.textContent = `${label}: ${summary.site.name}`;

      const p1 = document.createElement('p');
      p1.textContent = `Luz solar 2027: ${summary.daylightHours} h / ${summary.totalHours} h (${summary.optimalLightingHours} h óptimas ≥ 3°)`;

      const p2 = document.createElement('p');
      p2.textContent = explainDte
        ? `Enlace directo con la Tierra (DTE ≥ 5°): ${summary.directEarthLinkHours} h (${summary.directEarthLinkPct}%) · Pendiente ${summary.site.terrainSlopeDeg}°`
        : `Cobertura DTE (≥ 5°): ${summary.directEarthLinkHours} h (${summary.directEarthLinkPct}%) · Pendiente ${summary.site.terrainSlopeDeg}°`;

      card.append(heading, p1, p2);
      const other = summary === comparison.siteA ? comparison.siteB : comparison.siteA;
      const awards: [number, string, string][] = [
        [summary.daylightHours - other.daylightHours, 'Más horas de luz', 'Empate en luz'],
        [summary.directEarthLinkHours * other.totalHours - other.directEarthLinkHours * summary.totalHours, 'Mayor cobertura DTE', 'Empate en DTE'],
      ];
      const awardsRow = document.createElement('div');
      awardsRow.className = 'comparison-awards-row';
      for (const [difference, winner, tie] of awards) {
        if (difference < 0) continue;
        const badge = document.createElement('span');
        badge.className = 'comparison-award';
        badge.textContent = difference === 0 ? tie : winner;
        awardsRow.append(badge);
      }
      if (awardsRow.childElementCount > 0) {
        card.append(awardsRow);
      }
      return card;
    };

    this.comparatorSummary.replaceChildren(
      buildSummaryCard('Sitio A', comparison.siteA, true),
      buildSummaryCard('Sitio B', comparison.siteB, false),
    );

    const aSunLabel = `${comparison.siteA.site.name} Luz (h)`;
    const aDteLabel = `${comparison.siteA.site.name} DTE (%)`;
    const bSunLabel = `${comparison.siteB.site.name} Luz (h)`;
    const bDteLabel = `${comparison.siteB.site.name} DTE (%)`;

    getEl('compare-heading-a').textContent = comparison.siteA.site.name;
    getEl('compare-heading-b').textContent = comparison.siteB.site.name;
    renderComparisonCharts(getEl('comparison-charts'), comparison);

    this.comparisonTable.style.setProperty('--label-2', `"${aSunLabel}"`);
    this.comparisonTable.style.setProperty('--label-3', `"${aDteLabel}"`);
    this.comparisonTable.style.setProperty('--label-4', `"${bSunLabel}"`);
    this.comparisonTable.style.setProperty('--label-5', `"${bDteLabel}"`);

    let decNoteHours: string | null = null;
    const rows = comparison.siteA.monthly.map((monthA, idx) => {
      const monthB = comparison.siteB.monthly[idx];
      const tr = document.createElement('tr');

      const monthIdx = Number(monthA.month.slice(-2)) - 1;
      const monthLabel = MONTH_NAMES_ES[monthIdx]
        ? `${MONTH_NAMES_ES[monthIdx]} ${monthA.month.slice(0, 4)}`
        : monthA.month;
      const isPartialDec =
        monthA.month.endsWith('-12') &&
        (monthA.totalHours < 744 || (monthB?.totalHours ?? 744) < 744);

      const th = document.createElement('th');
      th.scope = 'row';
      if (isPartialDec) {
        th.textContent = `${monthLabel} *`;
        const partial = document.createElement('span');
        partial.className = 'month-partial-note';
        partial.textContent = 'hasta 31 dic 00:00 UTC';
        th.append(partial);
        const hA = monthA.totalHours;
        const hB = monthB?.totalHours ?? hA;
        decNoteHours = hA === hB ? `${hA} de 744 h` : `Sitio A: ${hA}/744 h · Sitio B: ${hB}/744 h`;
      } else {
        th.textContent = monthLabel;
      }

      const td1 = document.createElement('td');
      td1.textContent = String(monthA.daylightHours);

      const td2 = document.createElement('td');
      td2.textContent = `${monthA.directEarthLinkPct.toFixed(1)}%`;

      const td3 = document.createElement('td');
      td3.textContent = String(monthB?.daylightHours ?? 0);

      const td4 = document.createElement('td');
      td4.textContent = `${(monthB?.directEarthLinkPct ?? 0).toFixed(1)}%`;

      for (const [cell, value] of [[td2, monthA.directEarthLinkPct], [td4, monthB?.directEarthLinkPct]] as const) {
        if (value === undefined) continue;
        const bar = document.createElement('span');
        bar.className = 'comparison-meter';
        bar.setAttribute('aria-hidden', 'true');
        bar.style.inlineSize = value + '%';
        cell.append(bar);
      }
      tr.append(th, td1, td2, td3, td4);
      return tr;
    });

    this.comparisonTableBody.replaceChildren(...rows);
    if (decNoteHours) {
      this.comparisonTableFootnote.textContent = `* Diciembre incluye datos hasta el 31 de diciembre de 2027 a las 00:00 UTC (${decNoteHours}).`;
      this.comparisonTableFootnote.hidden = false;
    } else {
      this.comparisonTableFootnote.textContent = '';
      this.comparisonTableFootnote.hidden = true;
    }
  }
}
