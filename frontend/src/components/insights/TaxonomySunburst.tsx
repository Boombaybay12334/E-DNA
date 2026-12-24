import React, { useMemo, useRef, useState } from 'react';
import { hierarchy, partition } from 'd3-hierarchy';
import type { ClassificationResult } from '../../types/contract';
import { buildTaxonomyHierarchy, type TaxonTreeNode } from '../../lib/taxonomyHierarchy';
import { ChartExportButtons } from './ChartExportButtons';

interface TaxonomySunburstProps {
  result: ClassificationResult;
  asvReadTotals?: Record<string, number>;
  isWeighted: boolean;
}

const RING_BASE_COLORS = [
  '#0d9488',
  '#0284c7',
  '#059669',
  '#d97706',
  '#4f46e5',
  '#db2777',
  '#ea580c',
  '#2563eb',
];

function polarToCartesian(cx: number, cy: number, r: number, angleRad: number) {
  // Rotate -90 deg so 0 rad is 12 o'clock
  const a = angleRad - Math.PI / 2;
  return {
    x: cx + r * Math.cos(a),
    y: cy + r * Math.sin(a),
  };
}

function describeAnnularArc(
  cx: number,
  cy: number,
  innerR: number,
  outerR: number,
  startAngle: number,
  endAngle: number
): string {
  const span = endAngle - startAngle;
  if (span >= Math.PI * 2 - 1e-4) {
    // Full circle ring using two 180-degree arcs
    const p1 = polarToCartesian(cx, cy, outerR, 0);
    const p2 = polarToCartesian(cx, cy, outerR, Math.PI);
    const p3 = polarToCartesian(cx, cy, innerR, Math.PI);
    const p4 = polarToCartesian(cx, cy, innerR, 0);
    return [
      `M ${p1.x} ${p1.y}`,
      `A ${outerR} ${outerR} 0 1 1 ${p2.x} ${p2.y}`,
      `A ${outerR} ${outerR} 0 1 1 ${p1.x} ${p1.y}`,
      `M ${p4.x} ${p4.y}`,
      `A ${innerR} ${innerR} 0 1 0 ${p3.x} ${p3.y}`,
      `A ${innerR} ${innerR} 0 1 0 ${p4.x} ${p4.y}`,
      'Z',
    ].join(' ');
  }

  const startOuter = polarToCartesian(cx, cy, outerR, startAngle);
  const endOuter = polarToCartesian(cx, cy, outerR, endAngle);
  const endInner = polarToCartesian(cx, cy, innerR, endAngle);
  const startInner = polarToCartesian(cx, cy, innerR, startAngle);
  const largeArc = span > Math.PI ? 1 : 0;

  return [
    `M ${startOuter.x} ${startOuter.y}`,
    `A ${outerR} ${outerR} 0 ${largeArc} 1 ${endOuter.x} ${endOuter.y}`,
    `L ${endInner.x} ${endInner.y}`,
    `A ${innerR} ${innerR} 0 ${largeArc} 0 ${startInner.x} ${startInner.y}`,
    'Z',
  ].join(' ');
}

function findPathById(node: TaxonTreeNode, targetId: string): TaxonTreeNode[] | null {
  if (node.id === targetId) return [node];
  for (const child of node.children) {
    const sub = findPathById(child, targetId);
    if (sub) return [node, ...sub];
  }
  return null;
}

export const TaxonomySunburst: React.FC<TaxonomySunburstProps> = ({
  result,
  asvReadTotals,
  isWeighted,
}) => {
  const chartRef = useRef<HTMLDivElement>(null);

  const { root, totalReads } = useMemo(
    () => buildTaxonomyHierarchy(result, asvReadTotals),
    [result, asvReadTotals]
  );

  const [focusId, setFocusId] = useState<string>('root');
  const [lastRunId, setLastRunId] = useState<string>(result.run.run_id);
  if (result.run.run_id !== lastRunId) {
    setLastRunId(result.run.run_id);
    setFocusId('root');
  }

  const [hoveredSlice, setHoveredSlice] = useState<{
    name: string;
    rank: string;
    reads: number;
    pctTotal: number;
    pctParent: number;
  } | null>(null);

  const breadcrumb = useMemo(() => {
    return findPathById(root, focusId) ?? [root];
  }, [root, focusId]);

  const focusedNode = breadcrumb[breadcrumb.length - 1];

  const { slices, maxDepth } = useMemo(() => {
    const hier = hierarchy<TaxonTreeNode>(focusedNode)
      .sum((d) => (d.children.length === 0 ? d.reads : 0))
      .sort((a, b) => (b.value ?? 0) - (a.value ?? 0));

    const maxD = Math.max(1, hier.height);
    const part = partition<TaxonTreeNode>().size([2 * Math.PI, maxD + 1])(hier);

    // Assign supergroup color inheritance
    const topColorMap = new Map<string, string>();
    root.children.forEach((child, idx) => {
      topColorMap.set(child.name, RING_BASE_COLORS[idx % RING_BASE_COLORS.length]);
    });

    const getColor = (d: typeof part): string => {
      if (d.data.isNovel) return '#7c3aed';
      if (d.data.isUnassigned) return '#64748b';
      // Walk ancestors in focused subtree or match top supergroup name
      let curr: typeof d | null = d;
      while (curr) {
        if (curr.data.rank === 'supergroup' && topColorMap.has(curr.data.name)) {
          return topColorMap.get(curr.data.name)!;
        }
        curr = curr.parent;
      }
      return '#0d9488';
    };

    const items = part
      .descendants()
      .filter((d) => d.depth > 0 && d.x1 - d.x0 > 0.002)
      .map((d) => ({
        id: d.data.id,
        name: d.data.name,
        rank: d.data.rank,
        reads: d.data.reads,
        parentReads: d.parent ? d.parent.data.reads : focusedNode.reads,
        x0: d.x0,
        x1: d.x1,
        y0: d.y0,
        y1: d.y1,
        depth: d.depth,
        hasChildren: d.data.children.length > 0,
        color: getColor(d),
        opacity: Math.max(0.45, 1 - (d.depth - 1) * 0.1),
      }));

    return { slices: items, maxDepth: maxD };
  }, [focusedNode, root]);

  if (totalReads === 0) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/90 p-8 text-center text-xs text-slate-500">
        No valid sequences available to construct the Sunburst chart.
      </div>
    );
  }

  const size = 500;
  const cx = size / 2;
  const cy = size / 2;
  const centerRadius = 64;
  const outerMaxRadius = 235;
  const ringWidth = (outerMaxRadius - centerRadius) / Math.max(1, maxDepth);

  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">
            Krona-Style Zoomable Taxonomy Sunburst
          </h3>
          <p className="text-xs text-slate-500">
            Click any ring slice to zoom into that clade; click the center circle or breadcrumb to zoom back out.
          </p>
        </div>
        <ChartExportButtons
          containerRef={chartRef}
          filenameBase={`${result.run.run_id}_taxonomy_sunburst`}
        />
      </div>

      {/* Clickable Breadcrumb Trail */}
      <div className="flex flex-wrap items-center gap-1.5 text-xs bg-slate-50 px-3 py-2 rounded-xl border border-slate-200">
        {breadcrumb.map((crumb, idx) => (
          <React.Fragment key={crumb.id}>
            {idx > 0 && <span className="text-slate-400">&gt;</span>}
            <button
              type="button"
              onClick={() => setFocusId(crumb.id)}
              className={`px-2 py-0.5 rounded-md transition-colors cursor-pointer ${
                idx === breadcrumb.length - 1
                  ? 'bg-teal-600 text-white font-semibold'
                  : 'text-slate-700 hover:bg-slate-200 font-medium'
              }`}
            >
              {idx === 0 ? 'All Taxa' : crumb.name}
            </button>
          </React.Fragment>
        ))}
      </div>

      <div className="grid grid-cols-1 lg:grid-cols-3 gap-6 items-center">
        <div ref={chartRef} className="lg:col-span-2 flex justify-center">
          <svg
            width={size}
            height={size}
            viewBox={`0 0 ${size} ${size}`}
            className="max-w-full h-auto"
          >
            {slices.map((s) => {
              const innerR = centerRadius + (s.depth - 1) * ringWidth;
              const outerR = centerRadius + s.depth * ringWidth - 1.5;
              const path = describeAnnularArc(cx, cy, innerR, outerR, s.x0, s.x1);
              const pctTotal = totalReads > 0 ? (s.reads / totalReads) * 100 : 0;
              const pctParent = s.parentReads > 0 ? (s.reads / s.parentReads) * 100 : 0;
              const midAngle = (s.x0 + s.x1) / 2;
              const midR = (innerR + outerR) / 2;
              const labelPos = polarToCartesian(cx, cy, midR, midAngle);
              const showLabel = s.x1 - s.x0 > 0.24 && ringWidth >= 22;

              return (
                <g
                  key={s.id}
                  onClick={() => {
                    if (s.hasChildren) setFocusId(s.id);
                  }}
                  onMouseEnter={() =>
                    setHoveredSlice({
                      name: s.name,
                      rank: s.rank,
                      reads: s.reads,
                      pctTotal,
                      pctParent,
                    })
                  }
                  onMouseLeave={() => setHoveredSlice(null)}
                  className={s.hasChildren ? 'cursor-pointer' : 'cursor-default'}
                >
                  <path
                    d={path}
                    fill={s.color}
                    fillOpacity={s.opacity}
                    stroke="#ffffff"
                    strokeWidth={1.2}
                  />
                  {showLabel && (
                    <text
                      x={labelPos.x}
                      y={labelPos.y}
                      dy="0.32em"
                      textAnchor="middle"
                      fontSize={9.5}
                      fontWeight={600}
                      fill="#ffffff"
                      pointerEvents="none"
                    >
                      {s.name.length > 12 ? `${s.name.slice(0, 11)}…` : s.name}
                    </text>
                  )}
                </g>
              );
            })}

            {/* Center Zoom-Out Circle */}
            <circle
              cx={cx}
              cy={cy}
              r={centerRadius - 2}
              fill="#f8fafc"
              stroke="#cbd5e1"
              strokeWidth={1.5}
              className={breadcrumb.length > 1 ? 'cursor-pointer' : 'cursor-default'}
              onClick={() => {
                if (breadcrumb.length > 1) {
                  setFocusId(breadcrumb[breadcrumb.length - 2].id);
                }
              }}
            />
            <text
              x={cx}
              y={cy - 10}
              textAnchor="middle"
              fontSize={11}
              fontWeight="bold"
              fill="#0f172a"
              pointerEvents="none"
            >
              {(hoveredSlice ? hoveredSlice.name : focusedNode.depth === 0 ? 'All Taxa' : focusedNode.name).slice(0, 16)}
            </text>
            <text
              x={cx}
              y={cy + 8}
              textAnchor="middle"
              fontSize={12}
              fontWeight="bold"
              fill="#0d9488"
              fontFamily="ui-monospace, monospace"
              pointerEvents="none"
            >
              {hoveredSlice
                ? `${hoveredSlice.pctTotal.toFixed(1)}%`
                : `${((focusedNode.reads / totalReads) * 100).toFixed(1)}%`}
            </text>
            <text
              x={cx}
              y={cy + 23}
              textAnchor="middle"
              fontSize={9.5}
              fill="#64748b"
              pointerEvents="none"
            >
              {breadcrumb.length > 1 && !hoveredSlice ? 'Click to zoom out' : `${focusedNode.reads.toLocaleString()} ${isWeighted ? 'reads' : 'ASVs'}`}
            </text>
          </svg>
        </div>

        {/* Readout & Clade Details Panel */}
        <div className="bg-slate-50 rounded-xl border border-slate-200 p-4 space-y-3 text-xs">
          <div className="text-[11px] font-bold uppercase tracking-wider text-slate-500">
            {hoveredSlice ? 'Hovered Clade' : 'Focused Clade'}
          </div>
          {hoveredSlice ? (
            <div className="space-y-1.5">
              <p className="text-sm font-bold text-slate-900">{hoveredSlice.name}</p>
              <p className="font-mono text-[11px] text-slate-500 uppercase">
                Rank: {hoveredSlice.rank}
              </p>
              <div className="pt-2 border-t border-slate-200 space-y-1 font-mono">
                <p>
                  {isWeighted ? 'Reads' : 'ASVs'}:{' '}
                  <strong className="text-slate-900">{hoveredSlice.reads.toLocaleString()}</strong>
                </p>
                <p>
                  % of Total:{' '}
                  <strong className="text-teal-700">{hoveredSlice.pctTotal.toFixed(2)}%</strong>
                </p>
                <p>
                  % of Parent:{' '}
                  <strong className="text-indigo-700">{hoveredSlice.pctParent.toFixed(2)}%</strong>
                </p>
              </div>
            </div>
          ) : (
            <div className="space-y-1.5">
              <p className="text-sm font-bold text-slate-900">
                {focusedNode.depth === 0 ? 'All Eukaryota' : focusedNode.name}
              </p>
              <p className="font-mono text-[11px] text-slate-500 uppercase">
                Rank: {focusedNode.rank}
              </p>
              <div className="pt-2 border-t border-slate-200 space-y-1 font-mono">
                <p>
                  {isWeighted ? 'Reads' : 'ASVs'}:{' '}
                  <strong className="text-slate-900">{focusedNode.reads.toLocaleString()}</strong>
                </p>
                <p>
                  % of Total:{' '}
                  <strong className="text-teal-700">
                    {((focusedNode.reads / totalReads) * 100).toFixed(2)}%
                  </strong>
                </p>
                <p>
                  Child Branches:{' '}
                  <strong className="text-slate-900">{focusedNode.children.length}</strong>
                </p>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
};
