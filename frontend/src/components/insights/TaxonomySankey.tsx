import React, { useMemo, useRef, useState } from 'react';
import { sankey as d3Sankey, sankeyLinkHorizontal } from 'd3-sankey';
import type { ClassificationResult } from '../../types/contract';
import { getSequenceRankLabel, getSequenceWeight } from '../../lib/taxonomyHierarchy';
import { ChartExportButtons } from './ChartExportButtons';

interface TaxonomySankeyProps {
  result: ClassificationResult;
  asvReadTotals?: Record<string, number>;
  isWeighted: boolean;
}

const SANKEY_RANKS = ['supergroup', 'class', 'family', 'genus'] as const;
const TOP_K_PER_RANK = 8;

interface SankeyNodeInput {
  id: string;
  label: string;
  rank: string;
  colIdx: number;
  isNovel: boolean;
  isUnassigned: boolean;
  isOther: boolean;
}

interface SankeyLinkInput {
  source: string;
  target: string;
  value: number;
}

function getSankeyNodeColor(node: SankeyNodeInput): string {
  if (node.isNovel) return '#7c3aed';
  if (node.isUnassigned) return '#64748b';
  if (node.isOther) return '#94a3b8';
  const colColors = ['#0d9488', '#0284c7', '#059669', '#4f46e5'];
  return colColors[node.colIdx % colColors.length];
}

export const TaxonomySankey: React.FC<TaxonomySankeyProps> = ({
  result,
  asvReadTotals,
  isWeighted,
}) => {
  const chartRef = useRef<HTMLDivElement>(null);
  const [hoveredLinkIdx, setHoveredLinkIdx] = useState<number | null>(null);
  const [hoveredNodeId, setHoveredNodeId] = useState<string | null>(null);

  const { layoutNodes, layoutLinks, totalReads, width, height } = useMemo(() => {
    const validSeqs = (result.sequences || []).filter((s) => s.status !== 'invalid_input');
    const availableRanks = SANKEY_RANKS.filter(
      (r) => result.run.ranks.length === 0 || result.run.ranks.includes(r)
    );

    if (validSeqs.length === 0 || availableRanks.length < 2) {
      return { layoutNodes: [], layoutLinks: [], totalReads: 0, width: 920, height: 420 };
    }

    // 1. Compute top-K assigned taxa at each rank (always keeping Putative Novel Genus & Unassigned)
    const topSets: Array<Set<string>> = [];
    let totReads = 0;

    availableRanks.forEach((rank, rIdx) => {
      const counts = new Map<string, number>();
      for (const seq of validSeqs) {
        const w = getSequenceWeight(seq, asvReadTotals);
        if (w <= 0) continue;
        if (rIdx === 0) totReads += w;
        const info = getSequenceRankLabel(seq, rank);
        if (!info.isNovel && !info.isUnassigned) {
          counts.set(info.label, (counts.get(info.label) ?? 0) + w);
        }
      }
      const sorted = Array.from(counts.entries())
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, TOP_K_PER_RANK)
        .map(([name]) => name);
      topSets.push(new Set(sorted));
    });

    if (totReads <= 0) {
      return { layoutNodes: [], layoutLinks: [], totalReads: 0, width: 920, height: 420 };
    }

    // 2. Build nodes and aggregated links across adjacent Sankey columns
    const nodeMap = new Map<string, SankeyNodeInput>();
    const linkTotals = new Map<string, number>();

    for (const seq of validSeqs) {
      const w = getSequenceWeight(seq, asvReadTotals);
      if (w <= 0) continue;

      const seqColNodeIds: string[] = [];
      availableRanks.forEach((rank, colIdx) => {
        const info = getSequenceRankLabel(seq, rank);
        let label = info.label;
        let isOther = false;
        if (!info.isNovel && !info.isUnassigned && !topSets[colIdx].has(label)) {
          label = 'Other';
          isOther = true;
        }
        const nodeId = `${colIdx}::${label}`;
        if (!nodeMap.has(nodeId)) {
          nodeMap.set(nodeId, {
            id: nodeId,
            label,
            rank,
            colIdx,
            isNovel: info.isNovel,
            isUnassigned: info.isUnassigned,
            isOther,
          });
        }
        seqColNodeIds.push(nodeId);
      });

      for (let i = 0; i < seqColNodeIds.length - 1; i++) {
        const key = `${seqColNodeIds[i]}|||${seqColNodeIds[i + 1]}`;
        linkTotals.set(key, (linkTotals.get(key) ?? 0) + w);
      }
    }

    const nodesArr: SankeyNodeInput[] = Array.from(nodeMap.values());
    const linksArr: SankeyLinkInput[] = Array.from(linkTotals.entries()).map(([key, value]) => {
      const [source, target] = key.split('|||');
      return { source, target, value };
    });

    const svgWidth = 920;
    const svgHeight = 460;
    const generator = d3Sankey<SankeyNodeInput, SankeyLinkInput>()
      .nodeId((d) => d.id)
      .nodeWidth(18)
      .nodePadding(12)
      .nodeAlign((d) => d.colIdx)
      .extent([
        [16, 28],
        [svgWidth - 16, svgHeight - 20],
      ]);

    const graph = generator({
      nodes: nodesArr.map((n) => ({ ...n })),
      links: linksArr.map((l) => ({ ...l })),
    });

    return {
      layoutNodes: graph.nodes,
      layoutLinks: graph.links,
      totalReads: totReads,
      width: svgWidth,
      height: svgHeight,
    };
  }, [result, asvReadTotals]);

  const pathBuilder = useMemo(() => sankeyLinkHorizontal(), []);

  if (totalReads === 0 || layoutNodes.length === 0) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/90 p-8 text-center text-xs text-slate-500">
        No valid sequences available to construct the Taxonomic Flow Sankey diagram.
      </div>
    );
  }

  const activeLink = hoveredLinkIdx !== null ? layoutLinks[hoveredLinkIdx] : null;

  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">
            Taxonomic Flow Sankey (Supergroup &rarr; Class &rarr; Family &rarr; Genus)
          </h3>
          <p className="text-xs text-slate-500">
            Top {TOP_K_PER_RANK} taxa per rank plus Other, Putative Novel Genus, and Unassigned. Hover links or nodes to inspect flow share.
          </p>
        </div>
        <ChartExportButtons
          containerRef={chartRef}
          filenameBase={`${result.run.run_id}_taxonomy_sankey`}
        />
      </div>

      {/* Status bar on hover */}
      <div className="min-h-[34px] px-3 py-1.5 rounded-xl bg-slate-50 border border-slate-200 text-xs flex items-center justify-between">
        {activeLink ? (
          <div className="flex flex-wrap items-center gap-2 font-mono text-slate-800">
            <span className="font-bold">
              {(activeLink.source as unknown as SankeyNodeInput).label}
            </span>
            <span className="text-slate-400">&rarr;</span>
            <span className="font-bold">
              {(activeLink.target as unknown as SankeyNodeInput).label}
            </span>
            <span className="text-teal-700 font-semibold">
              ({activeLink.value.toLocaleString()} {isWeighted ? 'reads' : 'ASVs'} •{' '}
              {((activeLink.value / totalReads) * 100).toFixed(1)}%)
            </span>
          </div>
        ) : (
          <span className="text-slate-400">
            Hover over any flow ribbon to inspect exact reads and percentage share.
          </span>
        )}
      </div>

      <div ref={chartRef} className="overflow-x-auto border border-slate-200 rounded-xl bg-white p-2">
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="block mx-auto"
        >
          {/* Column headers */}
          {SANKEY_RANKS.map((rank, idx) => {
            const x = 16 + (idx / (SANKEY_RANKS.length - 1)) * (width - 32 - 18) + 9;
            return (
              <text
                key={rank}
                x={x}
                y={15}
                textAnchor={idx === 0 ? 'start' : idx === SANKEY_RANKS.length - 1 ? 'end' : 'middle'}
                fontSize={11}
                fontWeight="bold"
                fill="#475569"
                fontFamily="ui-monospace, monospace"
              >
                {rank.toUpperCase()}
              </text>
            );
          })}

          {/* Links */}
          {layoutLinks.map((link, idx) => {
            const src = link.source as unknown as SankeyNodeInput;
            const tgt = link.target as unknown as SankeyNodeInput;
            const isHighlighted =
              hoveredLinkIdx === idx ||
              (hoveredNodeId !== null && (src.id === hoveredNodeId || tgt.id === hoveredNodeId));
            const dimmed =
              (hoveredLinkIdx !== null || hoveredNodeId !== null) && !isHighlighted;
            const d = pathBuilder(link) || '';
            const strokeColor = tgt.isNovel
              ? '#7c3aed'
              : tgt.isUnassigned
              ? '#94a3b8'
              : getSankeyNodeColor(src);

            return (
              <path
                key={`${src.id}->${tgt.id}`}
                d={d}
                fill="none"
                stroke={strokeColor}
                strokeWidth={Math.max(1.5, link.width ?? 1.5)}
                strokeOpacity={isHighlighted ? 0.8 : dimmed ? 0.12 : 0.38}
                onMouseEnter={() => setHoveredLinkIdx(idx)}
                onMouseLeave={() => setHoveredLinkIdx(null)}
                className="transition-opacity cursor-pointer"
              />
            );
          })}

          {/* Nodes */}
          {layoutNodes.map((node) => {
            const x0 = node.x0 ?? 0;
            const x1 = node.x1 ?? 0;
            const y0 = node.y0 ?? 0;
            const y1 = node.y1 ?? 0;
            const h = Math.max(4, y1 - y0);
            const isLeftHalf = x0 < width / 2;

            return (
              <g
                key={node.id}
                onMouseEnter={() => setHoveredNodeId(node.id)}
                onMouseLeave={() => setHoveredNodeId(null)}
                className="cursor-pointer"
              >
                <rect
                  x={x0}
                  y={y0}
                  width={x1 - x0}
                  height={h}
                  rx={3}
                  fill={getSankeyNodeColor(node)}
                  stroke="#ffffff"
                  strokeWidth={1}
                />
                <text
                  x={isLeftHalf ? x1 + 6 : x0 - 6}
                  y={y0 + h / 2}
                  dy="0.32em"
                  textAnchor={isLeftHalf ? 'start' : 'end'}
                  fontSize={10.5}
                  fontWeight={600}
                  fill="#0f172a"
                >
                  {node.label} ({(((node.value ?? 0) / totalReads) * 100).toFixed(1)}%)
                </text>
              </g>
            );
          })}
        </svg>
      </div>
    </div>
  );
};
