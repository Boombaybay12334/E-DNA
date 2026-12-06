import React, { useMemo, useRef, useState } from 'react';
import { hierarchy, tree as d3Tree } from 'd3-hierarchy';
import type { ClassificationResult } from '../../types/contract';
import { buildTaxonomyHierarchy, type TaxonTreeNode } from '../../lib/taxonomyHierarchy';
import { ChartExportButtons } from './ChartExportButtons';

interface TaxonomyTreeProps {
  result: ClassificationResult;
  tau: number;
  asvReadTotals?: Record<string, number>;
  isWeighted: boolean;
}

interface VisibleTreeNode {
  id: string;
  name: string;
  rank: string;
  depth: number;
  reads: number;
  asvCount: number;
  meanConfidence: number | null;
  isNovel: boolean;
  isUnassigned: boolean;
  hasHiddenChildren: boolean;
  hasChildren: boolean;
  children?: VisibleTreeNode[];
}

function getNodeColor(node: VisibleTreeNode, tau: number): string {
  if (node.isNovel) return '#7c3aed'; // purple-600
  if (node.isUnassigned) return '#64748b'; // slate-500
  if (node.depth === 0) return '#0f766e'; // teal-700
  if (node.meanConfidence === null) return '#94a3b8';
  if (node.meanConfidence >= Math.max(0.8, tau)) return '#059669'; // emerald-600
  if (node.meanConfidence >= tau) return '#d97706'; // amber-600
  return '#64748b';
}

export const TaxonomyTree: React.FC<TaxonomyTreeProps> = ({
  result,
  tau,
  asvReadTotals,
  isWeighted,
}) => {
  const chartRef = useRef<HTMLDivElement>(null);

  const { root, totalReads } = useMemo(
    () => buildTaxonomyHierarchy(result, asvReadTotals),
    [result, asvReadTotals]
  );

  // Collect IDs at depth >= 3 ("class" and deeper) so initial view defaults to collapsed at Class
  const classCollapseIds = useMemo(() => {
    const ids = new Set<string>();
    const walk = (n: TaxonTreeNode) => {
      if (n.depth >= 3 && n.children.length > 0) {
        ids.add(n.id);
      }
      n.children.forEach(walk);
    };
    walk(root);
    return ids;
  }, [root]);

  const [collapsedIds, setCollapsedIds] = useState<Set<string>>(() => new Set(classCollapseIds));

  // Reset collapse state when run changes
  const runId = result.run.run_id;
  const [lastRunId, setLastRunId] = useState<string>(runId);
  if (runId !== lastRunId) {
    setLastRunId(runId);
    setCollapsedIds(new Set(classCollapseIds));
  }

  const [hoveredNode, setHoveredNode] = useState<{
    node: VisibleTreeNode;
    x: number;
    y: number;
  } | null>(null);

  const visibleRootData = useMemo(() => {
    const prune = (n: TaxonTreeNode): VisibleTreeNode => {
      const isCollapsed = collapsedIds.has(n.id);
      const hasChildren = n.children.length > 0;
      return {
        id: n.id,
        name: n.name,
        rank: n.rank,
        depth: n.depth,
        reads: n.reads,
        asvCount: n.asvCount,
        meanConfidence: n.meanConfidence,
        isNovel: n.isNovel,
        isUnassigned: n.isUnassigned,
        hasChildren,
        hasHiddenChildren: hasChildren && isCollapsed,
        children: hasChildren && !isCollapsed ? n.children.map(prune) : undefined,
      };
    };
    return prune(root);
  }, [root, collapsedIds]);

  const layout = useMemo(() => {
    const rootHier = hierarchy<VisibleTreeNode>(visibleRootData);
    const leafCount = Math.max(1, rootHier.leaves().length);
    const width = 980;
    const height = Math.max(420, leafCount * 28);
    const margin = { top: 24, right: 170, bottom: 24, left: 130 };
    const innerWidth = width - margin.left - margin.right;
    const innerHeight = height - margin.top - margin.bottom;

    const treeLayout = d3Tree<VisibleTreeNode>().size([innerHeight, innerWidth]);
    const laidOut = treeLayout(rootHier);
    return {
      width,
      height,
      margin,
      nodes: laidOut.descendants(),
      links: laidOut.links(),
    };
  }, [visibleRootData]);

  const toggleNode = (nodeId: string, hasChildren: boolean) => {
    if (!hasChildren) return;
    setCollapsedIds((prev) => {
      const next = new Set(prev);
      if (next.has(nodeId)) next.delete(nodeId);
      else next.add(nodeId);
      return next;
    });
  };

  if (totalReads === 0) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/90 p-8 text-center text-xs text-slate-500">
        No valid sequences available to construct the Taxonomy Tree.
      </div>
    );
  }

  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">
            Interactive Collapsible Taxonomy Tree
          </h3>
          <p className="text-xs text-slate-500">
            Click any internal node to expand/collapse its branch. Node size reflects{' '}
            {isWeighted ? 'read abundance' : 'ASV count'}; color reflects mean confidence.
          </p>
        </div>
        <div className="flex flex-wrap items-center gap-2">
          <button
            type="button"
            onClick={() => setCollapsedIds(new Set())}
            className="px-2.5 py-1 text-[11px] font-semibold text-slate-700 bg-slate-50 border border-slate-200 rounded-lg hover:bg-slate-100 cursor-pointer"
          >
            Expand All
          </button>
          <button
            type="button"
            onClick={() => setCollapsedIds(new Set(classCollapseIds))}
            className="px-2.5 py-1 text-[11px] font-semibold text-slate-700 bg-slate-50 border border-slate-200 rounded-lg hover:bg-slate-100 cursor-pointer"
          >
            Collapse to Class
          </button>
          <ChartExportButtons
            containerRef={chartRef}
            filenameBase={`${result.run.run_id}_taxonomy_tree`}
          />
        </div>
      </div>

      {/* Legend */}
      <div className="flex flex-wrap items-center gap-4 text-[11px] text-slate-600">
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-emerald-600" />
          High Confidence (&ge; 0.80)
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-amber-600" />
          Supported (&ge; &tau; {tau.toFixed(2)})
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-purple-600" />
          Putative Novel Genus
        </span>
        <span className="inline-flex items-center gap-1.5">
          <span className="w-2.5 h-2.5 rounded-full bg-slate-500" />
          Unassigned / Below &tau;
        </span>
      </div>

      <div
        ref={chartRef}
        className="relative border border-slate-200 rounded-xl bg-slate-50/40 overflow-auto max-h-[540px]"
      >
        <svg
          width={layout.width}
          height={layout.height}
          viewBox={`0 0 ${layout.width} ${layout.height}`}
          className="block mx-auto"
        >
          <g transform={`translate(${layout.margin.left},${layout.margin.top})`}>
            {/* Links */}
            {layout.links.map((link) => {
              const sy = link.source.x;
              const sx = link.source.y;
              const ty = link.target.x;
              const tx = link.target.y;
              const mx = (sx + tx) / 2;
              const d = `M${sx},${sy} C${mx},${sy} ${mx},${ty} ${tx},${ty}`;
              const ratio = totalReads > 0 ? link.target.data.reads / totalReads : 0;
              return (
                <path
                  key={`${link.source.data.id}->${link.target.data.id}`}
                  d={d}
                  fill="none"
                  stroke="#cbd5e1"
                  strokeWidth={Math.max(1.2, Math.min(7, ratio * 16))}
                  strokeOpacity={0.8}
                />
              );
            })}

            {/* Nodes */}
            {layout.nodes.map((dNode) => {
              const data = dNode.data;
              const ratio = totalReads > 0 ? data.reads / totalReads : 0;
              const radius = Math.max(4, Math.min(13, 4 + Math.sqrt(ratio) * 10));
              const fill = getNodeColor(data, tau);

              return (
                <g
                  key={data.id}
                  transform={`translate(${dNode.y},${dNode.x})`}
                  onClick={() => toggleNode(data.id, data.hasChildren)}
                  onMouseEnter={(e) => {
                    const rect = chartRef.current?.getBoundingClientRect();
                    setHoveredNode({
                      node: data,
                      x: rect ? e.clientX - rect.left : 20,
                      y: rect ? e.clientY - rect.top : 20,
                    });
                  }}
                  onMouseLeave={() => setHoveredNode(null)}
                  className={data.hasChildren ? 'cursor-pointer' : 'cursor-default'}
                >
                  <circle
                    r={radius}
                    fill={fill}
                    stroke={data.hasHiddenChildren ? '#0f172a' : '#ffffff'}
                    strokeWidth={data.hasHiddenChildren ? 2 : 1.5}
                  />
                  {data.hasHiddenChildren && (
                    <text
                      dy="0.32em"
                      textAnchor="middle"
                      fill="#ffffff"
                      fontSize={9}
                      fontWeight="bold"
                    >
                      +
                    </text>
                  )}
                  <text
                    x={data.children ? -(radius + 6) : radius + 6}
                    dy="0.32em"
                    textAnchor={data.children ? 'end' : 'start'}
                    fontSize={11}
                    fontWeight={data.depth <= 2 ? 600 : 500}
                    fill="#1e293b"
                    fontFamily="ui-sans-serif, system-ui, sans-serif"
                  >
                    {data.name}
                  </text>
                </g>
              );
            })}
          </g>
        </svg>

        {hoveredNode && (
          <div
            style={{
              left: Math.min(hoveredNode.x + 12, 680),
              top: Math.max(8, hoveredNode.y - 12),
            }}
            className="pointer-events-none absolute z-20 bg-white border border-slate-200 rounded-xl p-3 shadow-lg text-xs space-y-0.5 min-w-[200px]"
          >
            <div className="font-bold text-slate-900">{hoveredNode.node.name}</div>
            <div className="text-[11px] uppercase font-mono text-slate-500">
              Rank: {hoveredNode.node.rank}
            </div>
            <div className="text-[11px] font-mono text-slate-700 pt-1 border-t border-slate-100">
              {isWeighted ? 'Reads' : 'ASVs'}: {hoveredNode.node.reads.toLocaleString()} (
              {((hoveredNode.node.reads / totalReads) * 100).toFixed(1)}%)
            </div>
            <div className="text-[11px] font-mono text-slate-700">
              ASV Count: {hoveredNode.node.asvCount}
            </div>
            <div className="text-[11px] font-mono text-slate-700">
              Mean Conf:{' '}
              {hoveredNode.node.meanConfidence !== null
                ? hoveredNode.node.meanConfidence.toFixed(3)
                : '—'}
            </div>
          </div>
        )}
      </div>
    </div>
  );
};
