import React, { useMemo, useRef, useState } from 'react';
import type { ClassificationResult, SequenceRecord } from '../../types/contract';
import { getSequenceRankLabel, getSequenceWeight } from '../../lib/taxonomyHierarchy';
import { ChartExportButtons } from './ChartExportButtons';
import { IconInfo } from '../common/icons';

interface EmbeddingSpaceMapProps {
  result: ClassificationResult;
  tau: number;
  asvReadTotals?: Record<string, number>;
  isWeighted: boolean;
  onSelectSequence?: (seq: SequenceRecord) => void;
}

type ColorByMode = 'supergroup' | 'class' | 'novelty' | 'confidence';

const CATEGORY_PALETTE = [
  '#0d9488',
  '#0284c7',
  '#059669',
  '#d97706',
  '#4f46e5',
  '#db2777',
  '#ea580c',
  '#2563eb',
  '#16a34a',
];

interface EmbeddingPoint {
  id: string;
  x: number;
  y: number;
  reads: number;
  radius: number;
  supergroup: string;
  taxonClass: string;
  assignedTaxon: string;
  confidence: number | null;
  knnSim: number | null;
  putativeNovelGenus: string | null;
  isNovel: boolean;
  seq: SequenceRecord;
}

function getConfidenceBucket(conf: number | null, tau: number): { label: string; color: string } {
  if (conf === null || !Number.isFinite(conf)) {
    return { label: 'No Confidence', color: '#94a3b8' };
  }
  if (conf >= Math.max(0.85, tau)) {
    return { label: 'High (≥ 0.85)', color: '#059669' };
  }
  if (conf >= tau) {
    return { label: `Assigned (≥ ${tau.toFixed(2)})`, color: '#0d9488' };
  }
  if (conf >= 0.4) {
    return { label: 'Mid (0.40 – τ)', color: '#d97706' };
  }
  return { label: 'Low (< 0.40)', color: '#64748b' };
}

export const EmbeddingSpaceMap: React.FC<EmbeddingSpaceMapProps> = ({
  result,
  tau,
  asvReadTotals,
  isWeighted,
  onSelectSequence,
}) => {
  const chartRef = useRef<HTMLDivElement>(null);
  const [colorBy, setColorBy] = useState<ColorByMode>('supergroup');
  const [showClusterCentroids, setShowClusterCentroids] = useState<boolean>(true);
  const [hoveredPoint, setHoveredPoint] = useState<{
    pt: EmbeddingPoint;
    px: number;
    py: number;
  } | null>(null);

  // Zoom & Pan state
  const [zoom, setZoom] = useState<number>(1);
  const [pan, setPan] = useState<{ x: number; y: number }>({ x: 0, y: 0 });
  const dragStateRef = useRef<{
    active: boolean;
    startX: number;
    startY: number;
    origPanX: number;
    origPanY: number;
    moved: boolean;
  }>({ active: false, startX: 0, startY: 0, origPanX: 0, origPanY: 0, moved: false });

  const points = useMemo<EmbeddingPoint[]>(() => {
    const validSeqs = (result.sequences || []).filter((s) => s.status !== 'invalid_input');
    const items: EmbeddingPoint[] = [];

    for (const seq of validSeqs) {
      const emb = seq.extras?.embedding_2d;
      if (
        !emb ||
        typeof emb.x !== 'number' ||
        !Number.isFinite(emb.x) ||
        typeof emb.y !== 'number' ||
        !Number.isFinite(emb.y)
      ) {
        continue;
      }

      const reads = getSequenceWeight(seq, asvReadTotals);
      const radius = isWeighted
        ? Math.max(4, Math.min(13, 3.5 + Math.log10(reads + 1) * 2.3))
        : 5.5;

      const sg = getSequenceRankLabel(seq, 'supergroup').label;
      const cls = getSequenceRankLabel(seq, 'class').label;
      const genusEntry = seq.lineage?.find((l) => l.rank === 'genus');
      const deepestAssigned = seq.deepest_taxon
        ? `${seq.deepest_rank ? `${seq.deepest_rank}: ` : ''}${seq.deepest_taxon}`
        : 'Unassigned';

      const rawNovel = seq.extras?.novelty?.putative_novel_genus;
      const putativeNovelGenus =
        rawNovel !== undefined && rawNovel !== null && String(rawNovel).trim() !== ''
          ? String(rawNovel)
          : null;

      const knnRaw = seq.extras?.novelty?.knn_1nn_similarity;
      const knnSim = typeof knnRaw === 'number' && Number.isFinite(knnRaw) ? knnRaw : null;

      const confRaw =
        genusEntry?.confidence ??
        seq.lineage?.find((l) => l.rank === seq.deepest_rank)?.confidence ??
        null;

      items.push({
        id: seq.id,
        x: emb.x,
        y: emb.y,
        reads,
        radius,
        supergroup: sg,
        taxonClass: cls,
        assignedTaxon: deepestAssigned,
        confidence: typeof confRaw === 'number' && Number.isFinite(confRaw) ? confRaw : null,
        knnSim,
        putativeNovelGenus,
        isNovel: putativeNovelGenus !== null,
        seq,
      });
    }
    return items;
  }, [result.sequences, asvReadTotals, isWeighted]);

  // Compute color mapping + legend
  const { colorForPoint, legendItems } = useMemo(() => {
    if (colorBy === 'novelty') {
      return {
        colorForPoint: (pt: EmbeddingPoint) => (pt.isNovel ? '#7c3aed' : '#0d9488'),
        legendItems: [
          { label: 'Known Reference Lineage', color: '#0d9488' },
          { label: 'Putative Novel Genus', color: '#7c3aed' },
        ],
      };
    }

    if (colorBy === 'confidence') {
      const buckets = [
        { label: 'High (≥ 0.85)', color: '#059669' },
        { label: `Assigned (≥ ${tau.toFixed(2)})`, color: '#0d9488' },
        { label: 'Mid (0.40 – τ)', color: '#d97706' },
        { label: 'Low (< 0.40)', color: '#64748b' },
        { label: 'No Confidence', color: '#94a3b8' },
      ];
      return {
        colorForPoint: (pt: EmbeddingPoint) => getConfidenceBucket(pt.confidence, tau).color,
        legendItems: buckets,
      };
    }

    // Supergroup or Class categorical palette (top 8 + Other + Unassigned)
    const freqMap = new Map<string, number>();
    for (const pt of points) {
      const key = colorBy === 'supergroup' ? pt.supergroup : pt.taxonClass;
      if (key !== 'Unassigned') {
        freqMap.set(key, (freqMap.get(key) ?? 0) + pt.reads);
      }
    }
    const topCategories = Array.from(freqMap.entries())
      .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
      .slice(0, 8)
      .map(([name]) => name);

    const catColors = new Map<string, string>();
    topCategories.forEach((name, idx) => {
      catColors.set(name, CATEGORY_PALETTE[idx % CATEGORY_PALETTE.length]);
    });

    const hasOther = points.some((pt) => {
      const key = colorBy === 'supergroup' ? pt.supergroup : pt.taxonClass;
      return key !== 'Unassigned' && !catColors.has(key);
    });
    const hasUnassigned = points.some((pt) => {
      const key = colorBy === 'supergroup' ? pt.supergroup : pt.taxonClass;
      return key === 'Unassigned';
    });

    const legend = topCategories.map((label) => ({ label, color: catColors.get(label)! }));
    if (hasOther) legend.push({ label: 'Other', color: '#94a3b8' });
    if (hasUnassigned) legend.push({ label: 'Unassigned', color: '#64748b' });

    return {
      colorForPoint: (pt: EmbeddingPoint) => {
        const key = colorBy === 'supergroup' ? pt.supergroup : pt.taxonClass;
        if (key === 'Unassigned') return '#64748b';
        return catColors.get(key) ?? '#94a3b8';
      },
      legendItems: legend,
    };
  }, [colorBy, points, tau]);

  // SVG coordinate framing & cluster centroids (>= 2 ASVs)
  const width = 880;
  const height = 460;
  const margin = { top: 28, right: 32, bottom: 48, left: 60 };
  const innerW = width - margin.left - margin.right;
  const innerH = height - margin.top - margin.bottom;

  const { minX, maxX, minY, maxY, clusterCentroids } = useMemo(() => {
    if (points.length === 0) {
      return { minX: -1, maxX: 1, minY: -1, maxY: 1, clusterCentroids: [] };
    }
    let loX = Infinity;
    let hiX = -Infinity;
    let loY = Infinity;
    let hiY = -Infinity;
    for (const pt of points) {
      if (pt.x < loX) loX = pt.x;
      if (pt.x > hiX) hiX = pt.x;
      if (pt.y < loY) loY = pt.y;
      if (pt.y > hiY) hiY = pt.y;
    }
    const spanX = Math.max(1e-3, hiX - loX);
    const spanY = Math.max(1e-3, hiY - loY);
    const padX = spanX * 0.1;
    const padY = spanY * 0.1;

    // Group putative novel genus clusters with >= 2 ASVs
    const byCluster = new Map<string, EmbeddingPoint[]>();
    for (const pt of points) {
      if (pt.putativeNovelGenus) {
        const arr = byCluster.get(pt.putativeNovelGenus) ?? [];
        arr.push(pt);
        byCluster.set(pt.putativeNovelGenus, arr);
      }
    }

    const centroids = Array.from(byCluster.entries())
      .filter(([, members]) => members.length >= 2)
      .map(([clusterId, members]) => {
        const cx = members.reduce((s, m) => s + m.x, 0) / members.length;
        const cy = members.reduce((s, m) => s + m.y, 0) / members.length;
        return { clusterId, cx, cy, members };
      });

    return {
      minX: loX - padX,
      maxX: hiX + padX,
      minY: loY - padY,
      maxY: hiY + padY,
      clusterCentroids: centroids,
    };
  }, [points]);

  if (points.length === 0) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/90 p-6 shadow-[0_1px_3px_rgba(0,0,0,0.04)] flex items-start gap-3 text-xs text-slate-600">
        <IconInfo className="w-4 h-4 text-indigo-600 shrink-0 mt-0.5" />
        <div>
          <p className="font-bold text-slate-900">2D Latent Embedding Space Map</p>
          <p className="mt-0.5 leading-relaxed">
            Re-run classification with the updated ML service to view the 2D RiNALMo embedding map.
          </p>
        </div>
      </div>
    );
  }

  const baseScaleX = (x: number) => margin.left + ((x - minX) / (maxX - minX)) * innerW;
  const baseScaleY = (y: number) => margin.top + innerH - ((y - minY) / (maxY - minY)) * innerH;

  const mapX = (x: number) => {
    const cx = margin.left + innerW / 2;
    return cx + (baseScaleX(x) - cx) * zoom + pan.x;
  };
  const mapY = (y: number) => {
    const cy = margin.top + innerH / 2;
    return cy + (baseScaleY(y) - cy) * zoom + pan.y;
  };

  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">
            2D Latent Embedding Space Map (RiNALMo-HierAttn)
          </h3>
          <p className="text-xs text-slate-500">
            2D embedding projection of {points.length} sequences. Diamonds with purple halos mark putative novel genera; click any point to inspect the ASV.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          <label className="flex items-center gap-1.5 text-xs text-slate-600 bg-slate-50 px-2.5 py-1 rounded-lg border border-slate-200">
            <span className="font-semibold">Color by:</span>
            <select
              value={colorBy}
              onChange={(e) => setColorBy(e.target.value as ColorByMode)}
              className="bg-transparent font-mono text-xs text-slate-900 focus:outline-none cursor-pointer"
            >
              <option value="supergroup">Supergroup</option>
              <option value="class">Class</option>
              <option value="novelty">Novelty Status</option>
              <option value="confidence">Confidence</option>
            </select>
          </label>

          {clusterCentroids.length > 0 && (
            <label className="flex items-center gap-1.5 text-xs text-slate-600 bg-slate-50 px-2.5 py-1 rounded-lg border border-slate-200 cursor-pointer select-none">
              <input
                type="checkbox"
                checked={showClusterCentroids}
                onChange={(e) => setShowClusterCentroids(e.target.checked)}
                className="accent-purple-600 cursor-pointer"
              />
              <span>Novel Cluster Labels</span>
            </label>
          )}

          <div className="inline-flex items-center rounded-lg border border-slate-200 bg-slate-50 text-xs overflow-hidden">
            <button
              type="button"
              onClick={() => setZoom((z) => Math.min(8, Number((z * 1.35).toFixed(2))))}
              className="px-2 py-1 font-bold text-slate-700 hover:bg-slate-200 cursor-pointer"
              title="Zoom in"
            >
              +
            </button>
            <button
              type="button"
              onClick={() => setZoom((z) => Math.max(0.5, Number((z / 1.35).toFixed(2))))}
              className="px-2 py-1 font-bold text-slate-700 hover:bg-slate-200 border-x border-slate-200 cursor-pointer"
              title="Zoom out"
            >
              &minus;
            </button>
            <button
              type="button"
              onClick={() => {
                setZoom(1);
                setPan({ x: 0, y: 0 });
              }}
              className="px-2 py-1 text-[11px] font-semibold text-slate-600 hover:bg-slate-200 cursor-pointer"
              title="Reset zoom & pan"
            >
              Reset
            </button>
          </div>

          <ChartExportButtons
            containerRef={chartRef}
            filenameBase={`${result.run.run_id}_embedding_2d`}
          />
        </div>
      </div>

      {/* Interactive SVG Canvas */}
      <div
        ref={chartRef}
        className="relative border border-slate-200 rounded-xl bg-white overflow-hidden select-none"
      >
        <svg
          width={width}
          height={height}
          viewBox={`0 0 ${width} ${height}`}
          className="block w-full h-auto cursor-grab active:cursor-grabbing"
          onWheel={(e) => {
            e.preventDefault();
            const factor = e.deltaY < 0 ? 1.15 : 1 / 1.15;
            setZoom((z) => Math.max(0.5, Math.min(8, Number((z * factor).toFixed(3)))));
          }}
          onMouseDown={(e) => {
            dragStateRef.current = {
              active: true,
              startX: e.clientX,
              startY: e.clientY,
              origPanX: pan.x,
              origPanY: pan.y,
              moved: false,
            };
          }}
          onMouseMove={(e) => {
            if (!dragStateRef.current.active) return;
            const dx = e.clientX - dragStateRef.current.startX;
            const dy = e.clientY - dragStateRef.current.startY;
            if (Math.hypot(dx, dy) > 4) {
              dragStateRef.current.moved = true;
            }
            const rect = e.currentTarget.getBoundingClientRect();
            const scaleToViewBox = rect.width > 0 ? width / rect.width : 1;
            setPan({
              x: dragStateRef.current.origPanX + dx * scaleToViewBox,
              y: dragStateRef.current.origPanY + dy * scaleToViewBox,
            });
          }}
          onMouseUp={() => {
            dragStateRef.current.active = false;
          }}
          onMouseLeave={() => {
            dragStateRef.current.active = false;
          }}
        >
          <defs>
            <clipPath id={`emb-clip-${result.run.run_id}`}>
              <rect x={margin.left} y={margin.top} width={innerW} height={innerH} />
            </clipPath>
          </defs>

          {/* Gridlines */}
          {[0.2, 0.4, 0.6, 0.8].map((frac) => {
            const gx = margin.left + innerW * frac;
            const gy = margin.top + innerH * frac;
            return (
              <g key={`grid-${frac}`}>
                <line
                  x1={gx}
                  y1={margin.top}
                  x2={gx}
                  y2={margin.top + innerH}
                  stroke="#f1f5f9"
                />
                <line
                  x1={margin.left}
                  y1={gy}
                  x2={margin.left + innerW}
                  y2={gy}
                  stroke="#f1f5f9"
                />
              </g>
            );
          })}

          {/* Axes Frame */}
          <rect
            x={margin.left}
            y={margin.top}
            width={innerW}
            height={innerH}
            fill="none"
            stroke="#cbd5e1"
          />
          <text
            x={margin.left + innerW / 2}
            y={height - 12}
            textAnchor="middle"
            fontSize={11.5}
            fontWeight={600}
            fill="#334155"
          >
            PC1 (Latent Embedding Dimension 1)
          </text>
          <text
            x={18}
            y={margin.top + innerH / 2}
            textAnchor="middle"
            fontSize={11.5}
            fontWeight={600}
            fill="#334155"
            transform={`rotate(-90, 18, ${margin.top + innerH / 2})`}
          >
            PC2 (Latent Embedding Dimension 2)
          </text>

          <g clipPath={`url(#emb-clip-${result.run.run_id})`}>
            {/* Optional Novel Cluster Hull Circles & Centroid Labels */}
            {showClusterCentroids &&
              clusterCentroids.map((cluster) => {
                const cxPx = mapX(cluster.cx);
                const cyPx = mapY(cluster.cy);
                const maxDistPx = Math.max(
                  18,
                  ...cluster.members.map(
                    (m) => Math.hypot(mapX(m.x) - cxPx, mapY(m.y) - cyPx) + m.radius + 6
                  )
                );
                return (
                  <g key={`hull-${cluster.clusterId}`}>
                    <circle
                      cx={cxPx}
                      cy={cyPx}
                      r={maxDistPx}
                      fill="#7c3aed"
                      fillOpacity={0.06}
                      stroke="#7c3aed"
                      strokeOpacity={0.45}
                      strokeDasharray="4 3"
                      strokeWidth={1.2}
                    />
                    <text
                      x={cxPx}
                      y={cyPx - maxDistPx - 4}
                      textAnchor="middle"
                      fontSize={9.5}
                      fontWeight="bold"
                      fill="#6d28d9"
                      fontFamily="ui-monospace, monospace"
                    >
                      {cluster.clusterId}
                    </text>
                  </g>
                );
              })}

            {/* Known points first, then novel diamonds on top */}
            {points
              .filter((p) => !p.isNovel)
              .map((pt) => {
                const cx = mapX(pt.x);
                const cy = mapY(pt.y);
                const fill = colorForPoint(pt);
                return (
                  <circle
                    key={pt.id}
                    cx={cx}
                    cy={cy}
                    r={pt.radius}
                    fill={fill}
                    fillOpacity={0.78}
                    stroke="#ffffff"
                    strokeWidth={1}
                    className={onSelectSequence ? 'cursor-pointer' : undefined}
                    onMouseEnter={(e) => {
                      const rect = chartRef.current?.getBoundingClientRect();
                      setHoveredPoint({
                        pt,
                        px: rect ? e.clientX - rect.left : 20,
                        py: rect ? e.clientY - rect.top : 20,
                      });
                    }}
                    onMouseLeave={() => setHoveredPoint(null)}
                    onClick={() => {
                      if (!dragStateRef.current.moved && onSelectSequence) {
                        onSelectSequence(pt.seq);
                      }
                    }}
                  />
                );
              })}

            {points
              .filter((p) => p.isNovel)
              .map((pt) => {
                const cx = mapX(pt.x);
                const cy = mapY(pt.y);
                const r = pt.radius + 1.5;
                const fill = colorForPoint(pt);
                const diamondPts = `${cx},${cy - r} ${cx + r},${cy} ${cx},${cy + r} ${cx - r},${cy}`;
                return (
                  <g
                    key={pt.id}
                    className={onSelectSequence ? 'cursor-pointer' : undefined}
                    onMouseEnter={(e) => {
                      const rect = chartRef.current?.getBoundingClientRect();
                      setHoveredPoint({
                        pt,
                        px: rect ? e.clientX - rect.left : 20,
                        py: rect ? e.clientY - rect.top : 20,
                      });
                    }}
                    onMouseLeave={() => setHoveredPoint(null)}
                    onClick={() => {
                      if (!dragStateRef.current.moved && onSelectSequence) {
                        onSelectSequence(pt.seq);
                      }
                    }}
                  >
                    <circle cx={cx} cy={cy} r={r + 4} fill="#7c3aed" fillOpacity={0.18} />
                    <polygon
                      points={diamondPts}
                      fill={fill}
                      stroke="#ffffff"
                      strokeWidth={1.2}
                    />
                  </g>
                );
              })}
          </g>
        </svg>

        {/* Hover Tooltip */}
        {hoveredPoint && (
          <div
            style={{
              left: Math.min(hoveredPoint.px + 14, 620),
              top: Math.max(8, hoveredPoint.py - 14),
            }}
            className="pointer-events-none absolute z-20 bg-white border border-slate-200 rounded-xl p-3 shadow-lg text-xs space-y-1 min-w-[210px]"
          >
            <div className="font-mono font-bold text-slate-900">{hoveredPoint.pt.id}</div>
            <div className="text-slate-700">
              Taxon: <span className="font-semibold">{hoveredPoint.pt.assignedTaxon}</span>
            </div>
            <div className="font-mono text-[11px] text-slate-600">
              1-NN Sim:{' '}
              <strong>
                {hoveredPoint.pt.knnSim !== null ? hoveredPoint.pt.knnSim.toFixed(4) : '—'}
              </strong>
            </div>
            {isWeighted && (
              <div className="font-mono text-[11px] text-slate-600">
                Total Reads: <strong>{hoveredPoint.pt.reads.toLocaleString()}</strong>
              </div>
            )}
            {hoveredPoint.pt.putativeNovelGenus && (
              <div className="text-[11px] font-mono font-bold text-purple-700 pt-1 border-t border-slate-100">
                Novel Cluster: {hoveredPoint.pt.putativeNovelGenus}
              </div>
            )}
            {onSelectSequence && (
              <div className="text-[10px] text-teal-600 font-semibold pt-0.5">
                Click point to open sequence drawer
              </div>
            )}
          </div>
        )}
      </div>

      {/* Legend */}
      <div className="flex flex-wrap items-center justify-between gap-3 text-[11px] text-slate-600">
        <div className="flex flex-wrap items-center gap-3">
          {legendItems.map((item) => (
            <span key={item.label} className="inline-flex items-center gap-1.5">
              <span
                className="w-2.5 h-2.5 rounded-full inline-block"
                style={{ backgroundColor: item.color }}
              />
              <span>{item.label}</span>
            </span>
          ))}
        </div>
        <div className="text-[11px] text-slate-500">
          Circle = Known • Diamond w/ Halo = Putative Novel Genus
        </div>
      </div>
    </div>
  );
};
