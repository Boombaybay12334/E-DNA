import React, { useMemo, useRef, useState } from 'react';
import type { RarefactionCurvesData } from '../../types/biodiversity';
import { ChartExportButtons } from './ChartExportButtons';
import { IconInfo } from '../common/icons';

interface RarefactionChartProps {
  runId: string;
  rarefaction: RarefactionCurvesData | null;
  metadataColumns: string[];
  sampleMetadata: Record<string, Record<string, string | number | boolean | null>>;
}

const LINE_PALETTE = [
  '#0d9488',
  '#4f46e5',
  '#d97706',
  '#e11d48',
  '#0284c7',
  '#059669',
  '#7c3aed',
  '#ea580c',
];

export const RarefactionChart: React.FC<RarefactionChartProps> = ({
  runId,
  rarefaction,
  metadataColumns,
  sampleMetadata,
}) => {
  const chartRef = useRef<HTMLDivElement>(null);
  const [colorByCol, setColorByCol] = useState<string>(metadataColumns[0] ?? '');
  const [hoveredCurve, setHoveredCurve] = useState<{
    sampleId: string;
    depth: number;
    expectedAsvs: number;
    group: string;
  } | null>(null);

  if (!rarefaction || rarefaction.curves.length === 0) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/90 p-6 shadow-[0_1px_3px_rgba(0,0,0,0.04)] flex items-start gap-3 text-xs text-slate-600">
        <IconInfo className="w-4 h-4 text-sky-600 shrink-0 mt-0.5" />
        <div>
          <p className="font-bold text-slate-900">Sample Rarefaction Curves (Unweighted Mode)</p>
          <p className="mt-0.5 leading-relaxed">
            Analytical Hurlbert rarefaction curves require per-sample read counts. Attach an ASV abundance table (<code className="font-mono">.csv</code> or <code className="font-mono">.tsv</code>) when creating a run to visualize sequencing depth saturation.
          </p>
        </div>
      </div>
    );
  }

  const width = 880;
  const height = 400;
  const margin = { top: 24, right: 28, bottom: 48, left: 62 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;

  const { maxDepth, maxAsvs, coloredCurves, groupLegend } = useMemo(() => {
    let mDepth = 1;
    let mAsvs = 1;
    const groupColorMap = new Map<string, string>();

    const curves = rarefaction.curves.map((curve, idx) => {
      mDepth = Math.max(mDepth, curve.total_reads);
      mAsvs = Math.max(mAsvs, curve.observed_asvs);

      const meta = sampleMetadata[curve.sample_id] || {};
      const groupVal =
        colorByCol && meta[colorByCol] !== undefined && meta[colorByCol] !== null
          ? String(meta[colorByCol])
          : colorByCol
          ? 'Missing'
          : curve.sample_id;

      if (!groupColorMap.has(groupVal)) {
        const cIdx = colorByCol ? groupColorMap.size : idx;
        groupColorMap.set(groupVal, LINE_PALETTE[cIdx % LINE_PALETTE.length]);
      }

      return {
        curve,
        groupVal,
        color: groupColorMap.get(groupVal)!,
      };
    });

    const legend = Array.from(groupColorMap.entries()).map(([label, color]) => ({
      label,
      color,
    }));

    return {
      maxDepth: mDepth,
      maxAsvs: Math.ceil(mAsvs * 1.08),
      coloredCurves: curves,
      groupLegend: legend,
    };
  }, [rarefaction, sampleMetadata, colorByCol]);

  const scaleX = (depth: number) => margin.left + (depth / maxDepth) * innerW;
  const scaleY = (asvs: number) => margin.top + innerH - (asvs / maxAsvs) * innerH;

  const xTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(maxDepth * f));
  const yTicks = [0, 0.25, 0.5, 0.75, 1].map((f) => Math.round(maxAsvs * f));
  const minDepthX = scaleX(rarefaction.min_sample_depth);

  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">
            Sample Rarefaction Curves (Analytical Hurlbert E[S&#8344;])
          </h3>
          <p className="text-xs text-slate-500">
            Expected ASV richness across subsampling depths; dashed vertical line marks minimum sample depth ({rarefaction.min_sample_depth.toLocaleString()} reads).
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {metadataColumns.length > 0 && (
            <div className="flex items-center gap-1.5 text-xs">
              <label htmlFor="rarefaction-color-by" className="font-semibold text-slate-600">
                Color by:
              </label>
              <select
                id="rarefaction-color-by"
                value={colorByCol}
                onChange={(e) => setColorByCol(e.target.value)}
                className="bg-slate-50 border border-slate-200 rounded-lg px-2 py-1 font-mono text-xs text-slate-800 cursor-pointer"
              >
                <option value="">Sample ID</option>
                {metadataColumns.map((col) => (
                  <option key={col} value={col}>
                    {col}
                  </option>
                ))}
              </select>
            </div>
          )}
          <ChartExportButtons
            containerRef={chartRef}
            filenameBase={`${runId}_rarefaction_curves`}
          />
        </div>
      </div>

      {/* Hover Status Readout */}
      <div className="min-h-[32px] px-3 py-1.5 bg-slate-50 border border-slate-200 rounded-xl text-xs flex items-center justify-between">
        {hoveredCurve ? (
          <span className="font-mono text-slate-800">
            <strong>{hoveredCurve.sampleId}</strong>
            {colorByCol ? ` (${hoveredCurve.group})` : ''} • Depth:{' '}
            <strong>{hoveredCurve.depth.toLocaleString()}</strong> reads • E[S]:{' '}
            <strong className="text-teal-700">{hoveredCurve.expectedAsvs.toFixed(2)}</strong> ASVs
          </span>
        ) : (
          <span className="text-slate-400">
            Hover any rarefaction point or curve to inspect expected richness at that sequencing depth.
          </span>
        )}
      </div>

      <div ref={chartRef} className="overflow-x-auto border border-slate-200 rounded-xl bg-white p-2">
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="block mx-auto max-w-full h-auto"
        >
          {/* Grid & Axes */}
          {yTicks.map((tick) => {
            const y = scaleY(tick);
            return (
              <g key={`y-${tick}`}>
                <line
                  x1={margin.left}
                  y1={y}
                  x2={width - margin.right}
                  y2={y}
                  stroke="#e2e8f0"
                  strokeDasharray="3 3"
                />
                <text
                  x={margin.left - 8}
                  y={y}
                  dy="0.32em"
                  textAnchor="end"
                  fontSize={10.5}
                  fill="#475569"
                  fontFamily="ui-monospace, monospace"
                >
                  {tick}
                </text>
              </g>
            );
          })}

          {xTicks.map((tick) => {
            const x = scaleX(tick);
            return (
              <g key={`x-${tick}`}>
                <line
                  x1={x}
                  y1={margin.top}
                  x2={x}
                  y2={height - margin.bottom}
                  stroke="#e2e8f0"
                  strokeDasharray="3 3"
                />
                <text
                  x={x}
                  y={height - margin.bottom + 16}
                  textAnchor="middle"
                  fontSize={10.5}
                  fill="#475569"
                  fontFamily="ui-monospace, monospace"
                >
                  {tick.toLocaleString()}
                </text>
              </g>
            );
          })}

          <line
            x1={margin.left}
            y1={height - margin.bottom}
            x2={width - margin.right}
            y2={height - margin.bottom}
            stroke="#94a3b8"
          />
          <line
            x1={margin.left}
            y1={margin.top}
            x2={margin.left}
            y2={height - margin.bottom}
            stroke="#94a3b8"
          />

          {/* Axis Labels */}
          <text
            x={margin.left + innerW / 2}
            y={height - 10}
            textAnchor="middle"
            fontSize={11.5}
            fontWeight={600}
            fill="#334155"
          >
            Reads Sampled (m)
          </text>
          <text
            x={16}
            y={margin.top + innerH / 2}
            textAnchor="middle"
            fontSize={11.5}
            fontWeight={600}
            fill="#334155"
            transform={`rotate(-90, 16, ${margin.top + innerH / 2})`}
          >
            Expected Observed ASVs E[S]
          </text>

          {/* Min Sample Depth Vertical Reference */}
          <line
            x1={minDepthX}
            y1={margin.top}
            x2={minDepthX}
            y2={height - margin.bottom}
            stroke="#dc2626"
            strokeDasharray="5 4"
            strokeWidth={1.5}
          />
          <text
            x={Math.min(minDepthX + 6, width - margin.right - 95)}
            y={margin.top + 14}
            fontSize={10}
            fontWeight="bold"
            fill="#dc2626"
            fontFamily="ui-monospace, monospace"
          >
            min={rarefaction.min_sample_depth.toLocaleString()}
          </text>

          {/* Curves */}
          {coloredCurves.map(({ curve, groupVal, color }) => {
            const pathD = curve.points
              .map((pt, idx) => `${idx === 0 ? 'M' : 'L'}${scaleX(pt.depth)},${scaleY(pt.expected_asvs)}`)
              .join(' ');
            const isActive = hoveredCurve?.sampleId === curve.sample_id;

            return (
              <g key={curve.sample_id}>
                <path
                  d={pathD}
                  fill="none"
                  stroke={color}
                  strokeWidth={isActive ? 3 : 2}
                  strokeOpacity={hoveredCurve && !isActive ? 0.35 : 0.9}
                />
                {curve.points.map((pt) => (
                  <circle
                    key={`${curve.sample_id}-${pt.depth}`}
                    cx={scaleX(pt.depth)}
                    cy={scaleY(pt.expected_asvs)}
                    r={isActive ? 3.5 : 2.5}
                    fill={color}
                    fillOpacity={hoveredCurve && !isActive ? 0.35 : 0.9}
                    className="cursor-pointer"
                    onMouseEnter={() =>
                      setHoveredCurve({
                        sampleId: curve.sample_id,
                        depth: pt.depth,
                        expectedAsvs: pt.expected_asvs,
                        group: groupVal,
                      })
                    }
                    onMouseLeave={() => setHoveredCurve(null)}
                  />
                ))}
              </g>
            );
          })}
        </svg>
      </div>

      {/* Color Legend */}
      <div className="flex flex-wrap items-center gap-3 text-[11px] text-slate-600">
        {groupLegend.slice(0, 16).map((item) => (
          <span key={item.label} className="inline-flex items-center gap-1.5 font-mono">
            <span
              className="w-3 h-0.5 inline-block rounded"
              style={{ backgroundColor: item.color, height: '3px' }}
            />
            <span>{item.label}</span>
          </span>
        ))}
        {groupLegend.length > 16 && (
          <span className="text-slate-400">+{groupLegend.length - 16} more</span>
        )}
      </div>
    </div>
  );
};
