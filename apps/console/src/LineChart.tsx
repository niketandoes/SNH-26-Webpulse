export interface ChartSeries {
  id: string;
  label: string;
  color: string;
  points: Array<[number, number]>;
}

export interface ChartMarker {
  x: number;
  label: string;
  color: string;
}

export interface ChartHLine {
  y: number;
  label: string;
  color: string;
}

interface LineChartProps {
  title: string;
  series: ChartSeries[];
  xMax: number;
  yMax: number;
  yLog?: boolean;
  height?: number;
  markers?: ChartMarker[];
  hlines?: ChartHLine[];
  yUnit?: string;
}

const W = 640;
const PAD_L = 44;
const PAD_R = 10;
const PAD_T = 14;
const PAD_B = 18;

export function LineChart({
  title,
  series,
  xMax,
  yMax,
  yLog = false,
  height = 120,
  markers = [],
  hlines = [],
  yUnit = '',
}: LineChartProps) {
  const innerW = W - PAD_L - PAD_R;
  const innerH = height - PAD_T - PAD_B;
  const safeXMax = Math.max(1, xMax);

  const fy = (y: number) => {
    const clamped = Math.max(0, Math.min(yMax, y));
    return yLog ? Math.log10(1 + clamped) / Math.log10(1 + yMax) : clamped / yMax;
  };
  const px = (x: number) => PAD_L + (Math.min(x, safeXMax) / safeXMax) * innerW;
  const py = (y: number) => PAD_T + (1 - fy(y)) * innerH;

  const xTicks: number[] = [];
  const stepMs = safeXMax > 40_000 ? 10_000 : 5_000;
  for (let t = 0; t <= safeXMax; t += stepMs) xTicks.push(t);

  return (
    <figure className="rounded-lg border border-slate-800 bg-slate-900/60 p-2">
      <figcaption className="mb-1 flex flex-wrap items-center justify-between gap-2 px-1 text-[11px]">
        <span className="font-semibold uppercase tracking-wider text-slate-400">{title}</span>
        <span className="flex flex-wrap gap-3">
          {series.map((s) => (
            <span key={s.id} className="flex items-center gap-1 text-slate-400">
              <span className="inline-block h-0.5 w-3" style={{ backgroundColor: s.color }} />
              {s.label}
            </span>
          ))}
        </span>
      </figcaption>
      <svg
        viewBox={`0 0 ${W} ${height}`}
        role="img"
        aria-label={title}
        className="h-auto w-full"
        preserveAspectRatio="none"
      >
        <rect x={PAD_L} y={PAD_T} width={innerW} height={innerH} fill="rgb(15 23 42 / 0.6)" />
        {xTicks.map((t) => (
          <g key={t}>
            <line x1={px(t)} x2={px(t)} y1={PAD_T} y2={PAD_T + innerH} stroke="rgb(51 65 85 / 0.5)" strokeWidth={1} />
            <text x={px(t)} y={height - 4} textAnchor="middle" fontSize={9} fill="rgb(100 116 139)">
              {t / 1000}s
            </text>
          </g>
        ))}
        <text x={PAD_L - 4} y={PAD_T + 8} textAnchor="end" fontSize={9} fill="rgb(100 116 139)">
          {yMax >= 1000 ? `${yMax / 1000}k` : yMax}
          {yUnit}
        </text>
        <text x={PAD_L - 4} y={PAD_T + innerH} textAnchor="end" fontSize={9} fill="rgb(100 116 139)">
          0
        </text>

        {hlines.map((h) => (
          <g key={h.label}>
            <line
              x1={PAD_L}
              x2={PAD_L + innerW}
              y1={py(h.y)}
              y2={py(h.y)}
              stroke={h.color}
              strokeDasharray="4 3"
              strokeWidth={1}
              opacity={0.7}
            />
            <text x={PAD_L + innerW - 2} y={py(h.y) - 2} textAnchor="end" fontSize={8} fill={h.color}>
              {h.label}
            </text>
          </g>
        ))}

        {series.map((s) => {
          if (s.points.length === 0) return null;
          const d = s.points
            .map(([x, y], i) => `${i === 0 ? 'M' : 'L'}${px(x).toFixed(1)} ${py(y).toFixed(1)}`)
            .join(' ');
          return <path key={s.id} d={d} fill="none" stroke={s.color} strokeWidth={1.6} strokeLinejoin="round" />;
        })}

        {markers.map((m, i) => (
          <g key={`${m.label}-${m.x}-${i}`}>
            <line
              x1={px(m.x)}
              x2={px(m.x)}
              y1={PAD_T}
              y2={PAD_T + innerH}
              stroke={m.color}
              strokeDasharray="2 3"
              strokeWidth={1}
            />
            <text x={px(m.x) + 2} y={PAD_T + 8 + (i % 3) * 9} fontSize={8} fill={m.color}>
              {m.label}
            </text>
          </g>
        ))}
      </svg>
    </figure>
  );
}
