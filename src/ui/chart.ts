// Small dependency-free SVG line chart (works offline). Time runs left to
// right, the usual convention for charts even in Arabic interfaces.
import { downsample, escapeHtml, fmtNumber, type Point } from "./model";

export interface ChartOptions {
  width?: number;
  height?: number;
  unit: string;
  /** Fixed y range, e.g. [0, 100] for moisture. Otherwise padded data range. */
  yRange?: [number, number];
  /** Horizontal guide (e.g. watering threshold). */
  guide?: { value: number; label: string };
  /** Vertical markers (e.g. detected waterings). */
  marks?: number[];
  color?: string;
  title: string;
}

function niceTicks(lo: number, hi: number, count = 4): number[] {
  const span = hi - lo || 1;
  const step0 = span / count;
  const mag = 10 ** Math.floor(Math.log10(step0));
  const step = [1, 2, 2.5, 5, 10].map(m => m * mag).find(s => s >= step0) ?? step0;
  const out: number[] = [];
  for (let v = Math.ceil(lo / step) * step; v <= hi + 1e-9; v += step) out.push(+v.toFixed(6));
  return out;
}

function timeLabel(t: number, spanMs: number): string {
  const d = new Date(t);
  if (spanMs <= 36 * 3600e3) return d.toLocaleTimeString("ar-SA-u-nu-latn", { hour: "numeric" });
  return d.toLocaleDateString("ar-SA-u-nu-latn", { day: "numeric", month: "short" });
}

/** Returns an SVG string, or an empty-state block when there is nothing to draw. */
export function lineChart(points: Point[], o: ChartOptions): string {
  if (points.length < 2) {
    return `<div class="chart-empty" role="img" aria-label="${escapeHtml(o.title)}: لا توجد بيانات كافية">لا توجد قراءات كافية في هذه الفترة</div>`;
  }
  const W = o.width ?? 640, H = o.height ?? 220;
  const pad = { l: 44, r: 34, t: 12, b: 26 };
  const pts = downsample(points, 400);
  const t0 = pts[0]!.t, t1 = pts.at(-1)!.t;
  let [y0, y1] = o.yRange ?? [Math.min(...pts.map(p => p.v)), Math.max(...pts.map(p => p.v))];
  if (!o.yRange) { const m = (y1 - y0) * 0.1 || 1; y0 -= m; y1 += m; }
  const x = (t: number) => pad.l + ((t - t0) / (t1 - t0 || 1)) * (W - pad.l - pad.r);
  const y = (v: number) => pad.t + (1 - (v - y0) / (y1 - y0 || 1)) * (H - pad.t - pad.b);
  // Break the line where readings are missing for more than 2 hours.
  let d = "";
  pts.forEach((p, i) => {
    const gap = i > 0 && p.t - pts[i - 1]!.t > 2 * 3600e3;
    d += `${i === 0 || gap ? "M" : "L"}${x(p.t).toFixed(1)},${y(p.v).toFixed(1)}`;
  });
  const yt = niceTicks(y0, y1);
  const xt = [0, 0.25, 0.5, 0.75, 1].map(f => t0 + f * (t1 - t0));
  const color = o.color ?? "var(--water)";
  const last = pts.at(-1)!;
  return `<svg class="chart" viewBox="0 0 ${W} ${H}" role="img" aria-label="${escapeHtml(o.title)}" preserveAspectRatio="none" dir="ltr">
  ${yt.map(v => `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(v)}" y2="${y(v)}" class="grid"/><text x="${pad.l - 6}" y="${y(v) + 4}" class="tick" text-anchor="end">${fmtNumber(v)}</text>`).join("")}
  ${xt.map(t => `<text x="${x(t)}" y="${H - 6}" class="tick" text-anchor="middle">${escapeHtml(timeLabel(t, t1 - t0))}</text>`).join("")}
  ${(o.marks ?? []).filter(t => t >= t0 && t <= t1).map(t => `<line x1="${x(t)}" x2="${x(t)}" y1="${pad.t}" y2="${H - pad.b}" class="mark"><title>ريّة محتملة</title></line>`).join("")}
  ${o.guide ? `<line x1="${pad.l}" x2="${W - pad.r}" y1="${y(o.guide.value)}" y2="${y(o.guide.value)}" class="guide"/><text x="${W - pad.r - 4}" y="${y(o.guide.value) - 5}" class="guide-label" direction="rtl" text-anchor="start">${escapeHtml(o.guide.label)}</text>` : ""}
  <path d="${d}" fill="none" stroke="${color}" stroke-width="2.2" stroke-linejoin="round" stroke-linecap="round" vector-effect="non-scaling-stroke"/>
  <circle cx="${x(last.t)}" cy="${y(last.v)}" r="4" fill="${color}"><title>${fmtNumber(last.v, 1)} ${escapeHtml(o.unit)}</title></circle>
</svg>`;
}
