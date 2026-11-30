import type { SiteComparisonResponse } from '../models/lunar.types.js';

const months = ['Ene', 'Feb', 'Mar', 'Abr', 'May', 'Jun', 'Jul', 'Ago', 'Sep', 'Oct', 'Nov', 'Dic'];

function svgNode(tag: string, attributes: Record<string, string | number>) {
  const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attributes)) node.setAttribute(key, String(value));
  return node;
}

function buildLegendItem(name: string, swatchClass: string): HTMLSpanElement {
  const item = document.createElement('span');
  item.className = 'comparison-legend-item';

  const swatch = document.createElement('span');
  swatch.className = swatchClass;
  swatch.setAttribute('aria-hidden', 'true');

  const text = document.createElement('span');
  text.textContent = name;

  item.append(swatch, text);
  return item;
}

export function renderComparisonCharts(host: HTMLElement, comparison: SiteComparisonResponse): void {
  const legend = document.createElement('div');
  legend.className = 'comparison-legend';
  legend.append(
    buildLegendItem(comparison.siteA.site.name, 'comparison-legend-swatch'),
    buildLegendItem(comparison.siteB.site.name, 'comparison-legend-swatch comparison-legend-swatch-b'),
  );

  const figures = ['daylightHours', 'directEarthLinkPct'].map((metric) => {
    const light = metric === 'daylightHours';
    const figure = document.createElement('figure');
    const caption = document.createElement('figcaption');
    caption.textContent = light ? 'Horas de luz solar por mes' : 'Cobertura de enlace directo con la Tierra (DTE)';
    const svg = svgNode('svg', { viewBox: '0 0 540 114', 'aria-hidden': 'true' });
    const max = light ? 800 : 100;
    const x = (month: number) => 57 + month * 42;
    const y = (value: number) => 86 - 76 * value / max;
    function label(px: number, py: number, value: string): void {
      const text = svgNode('text', { x: px, y: py, 'text-anchor': 'middle' });
      text.textContent = value;
      svg.append(text);
    }
    for (const tick of [0, max / 2, max]) {
      svg.append(svgNode('line', { x1: 35, x2: 539, y1: y(tick), y2: y(tick), class: 'chart-grid' }));
      label(17, y(tick) + 3, String(tick) + (light ? '' : '%'));
    }
    months.forEach((month, i) => label(x(i), 105, month));
    [comparison.siteA, comparison.siteB].forEach((site, i) => {
      const color = i ? 'var(--site-b)' : 'var(--site-a)';
      const points: string[] = [];
      for (const row of site.monthly) {
        const px = x(Number(row.month.slice(-2)) - 1);
        const py = y(light ? row.daylightHours : row.directEarthLinkPct);
        if (light) svg.append(svgNode('rect', { x: px + (i ? 1 : -11), y: py, width: 10, height: 86 - py, fill: color }));
        else {
          points.push(px + ',' + py);
          svg.append(svgNode('circle', { cx: px, cy: py, r: i ? 2 : 3.5, fill: color }));
        }
      }
      if (!light) svg.append(svgNode('polyline', { points: points.join(' '), fill: 'none', stroke: color, 'stroke-width': 2, 'stroke-dasharray': i ? '4 3' : 'none' }));
    });
    figure.append(caption, svg);
    return figure;
  });
  const last = [comparison.siteA, comparison.siteB].map(
    (s) => s.monthly.find((m) => m.month.endsWith('-12'))?.totalHours,
  );
  const children: HTMLElement[] = [legend, ...figures];
  if (last.some((hours) => hours !== undefined && hours !== 744)) {
    const coverage = document.createElement('p');
    const hoursText =
      last[0] === last[1]
        ? `${last[0] ?? 0} de 744 h`
        : `Sitio A: ${last[0] ?? 0}/744 h · Sitio B: ${last[1] ?? 0}/744 h`;
    coverage.textContent = `Nota de diciembre: las efemérides 2027 llegan hasta el 31 dic a las 00:00 UTC (${hoursText}).`;
    children.push(coverage);
  }
  host.replaceChildren(...children);
}
