import React, { useMemo, useRef, useState } from 'react';
import {
  CartesianGrid,
  Legend,
  ReferenceLine,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from 'recharts';
import type { ClassificationResult, SequenceRecord } from '../../types/contract';
import { getSequenceRankLabel, getSequenceWeight } from '../../lib/taxonomyHierarchy';
import { ChartExportButtons } from './ChartExportButtons';

interface NoveltyQuadrantMapProps {
  result: ClassificationResult;
  tau: number;
  asvReadTotals?: Record<string, number>;
  isWeighted: boolean;
  onSelectSequence?: (seq: SequenceRecord) => void;
}

const SUPERGROUP_COLORS = [
  '#0d9488',
  '#0284c7',
  '#059669',
  '#d97706',
  '#4f46e5',
  '#db2777',
  '#ea580c',
  '#64748b',
];

interface QuadrantPoint {
  id: string;
  x: number; // knn_1nn_similarity
  y: number; // genus confidence
  z: number; // bubble size
  reads: number;
  supergroup: string;
  deepestTaxon: string | null;
  putativeNovelGenus: string | null;
  isNovel: boolean;
  seq: SequenceRecord;
}

export const NoveltyQuadrantMap: React.FC<NoveltyQuadrantMapProps> = ({
  result,
  tau,
  asvReadTotals,
  isWeighted,
  onSelectSequence,
}) => {
  const chartRef = useRef<HTMLDivElement>(null);
  const [noveltyCutoff, setNoveltyCutoff] = useState<number>(0.80);

  const { knownGroups, novelGroups, hasKnnData } = useMemo(() => {
    const validSeqs = (result.sequences || []).filter((s) => s.status !== 'invalid_input');
    const points: QuadrantPoint[] = [];

    for (const seq of validSeqs) {
      const knn = seq.extras?.novelty?.knn_1nn_similarity;
      if (typeof knn !== 'number' || !Number.isFinite(knn)) continue;

      const genusEntry = seq.lineage?.find((l) => l.rank === 'genus');
      const genusConf =
        typeof genusEntry?.confidence === 'number' && Number.isFinite(genusEntry.confidence)
          ? genusEntry.confidence
          : 0.0;

      const sg = getSequenceRankLabel(seq, 'supergroup').label;
      const reads = getSequenceWeight(seq, asvReadTotals);
      const rawNovel = seq.extras?.novelty?.putative_novel_genus;
      const putativeNovel =
        rawNovel !== undefined && rawNovel !== null && String(rawNovel).trim() !== ''
          ? String(rawNovel)
          : null;

      points.push({
        id: seq.id,
        x: Number(knn.toFixed(4)),
        y: Number(genusConf.toFixed(4)),
        z: isWeighted ? Math.max(40, Math.log10(reads + 1) * 90) : 75,
        reads,
        supergroup: sg,
        deepestTaxon: seq.deepest_taxon,
        putativeNovelGenus: putativeNovel,
        isNovel: putativeNovel !== null,
        seq,
      });
    }

    const sgNames = Array.from(new Set(points.map((p) => p.supergroup))).sort();
    const colorMap = new Map<string, string>();
    sgNames.forEach((name, idx) => {
      colorMap.set(name, SUPERGROUP_COLORS[idx % SUPERGROUP_COLORS.length]);
    });

    const knownBySg = new Map<string, QuadrantPoint[]>();
    const novelBySg = new Map<string, QuadrantPoint[]>();

    for (const pt of points) {
      const targetMap = pt.isNovel ? novelBySg : knownBySg;
      const arr = targetMap.get(pt.supergroup) ?? [];
      arr.push(pt);
      targetMap.set(pt.supergroup, arr);
    }

    return {
      hasKnnData: points.length > 0,
      knownGroups: Array.from(knownBySg.entries()).map(([sg, pts]) => ({
        name: sg,
        color: colorMap.get(sg) || '#0d9488',
        points: pts,
      })),
      novelGroups: Array.from(novelBySg.entries()).map(([sg, pts]) => ({
        name: `${sg} (Novel)`,
        color: '#7c3aed',
        points: pts,
      })),
    };
  }, [result.sequences, asvReadTotals, isWeighted]);

  if (!hasKnnData) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/90 p-8 shadow-[0_1px_3px_rgba(0,0,0,0.04)] text-center space-y-2">
        <h3 className="text-sm font-bold text-slate-900">Novelty vs. Confidence Quadrant Map</h3>
        <p className="text-xs text-slate-500 max-w-lg mx-auto">
          No <code className="font-mono">extras.novelty.knn_1nn_similarity</code> values are present on sequences in this run. Classify sequences with RiNALMo-HierAttn to inspect novelty vs. confidence diagnostics.
        </p>
      </div>
    );
  }

  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div>
          <h3 className="text-sm font-bold text-slate-900">
            Novelty vs. Confidence Quadrant Map
          </h3>
          <p className="text-xs text-slate-500">
            1-NN reference similarity vs. genus confidence. Diamond markers denote putative novel genera; click any point to inspect the ASV.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-3">
          <label className="flex items-center gap-2 text-xs text-slate-600 bg-slate-50 px-2.5 py-1 rounded-lg border border-slate-200">
            <span className="font-semibold">Novelty Cutoff:</span>
            <input
              type="range"
              min="0.50"
              max="0.95"
              step="0.01"
              value={noveltyCutoff}
              onChange={(e) => setNoveltyCutoff(parseFloat(e.target.value))}
              className="w-20 accent-purple-600 cursor-pointer"
            />
            <span className="font-mono font-bold text-purple-800">{noveltyCutoff.toFixed(2)}</span>
          </label>
          <ChartExportButtons
            containerRef={chartRef}
            filenameBase={`${result.run.run_id}_novelty_quadrant`}
          />
        </div>
      </div>

      {/* Quadrant Legend Tags */}
      <div className="grid grid-cols-2 sm:grid-cols-4 gap-2 text-[11px]">
        <div className="px-2.5 py-1.5 rounded-lg bg-purple-50 border border-purple-200 text-purple-900">
          <span className="font-bold">Top-Left:</span> Rare Novel
        </div>
        <div className="px-2.5 py-1.5 rounded-lg bg-emerald-50 border border-emerald-200 text-emerald-900">
          <span className="font-bold">Top-Right:</span> Confident Known
        </div>
        <div className="px-2.5 py-1.5 rounded-lg bg-rose-50 border border-rose-200 text-rose-900">
          <span className="font-bold">Bottom-Left:</span> High-Priority Novel
        </div>
        <div className="px-2.5 py-1.5 rounded-lg bg-amber-50 border border-amber-200 text-amber-900">
          <span className="font-bold">Bottom-Right:</span> Ambiguous Known
        </div>
      </div>

      <div ref={chartRef} className="relative h-96 w-full border border-slate-200 rounded-xl p-2 bg-white">
        {/* Subtle Corner Labels inside Plot */}
        <div className="pointer-events-none absolute top-4 left-16 text-[10px] font-semibold text-purple-700/80 uppercase tracking-wider z-10">
          Rare Novel
        </div>
        <div className="pointer-events-none absolute top-4 right-8 text-[10px] font-semibold text-emerald-700/80 uppercase tracking-wider z-10">
          Confident Known
        </div>
        <div className="pointer-events-none absolute bottom-14 left-16 text-[10px] font-semibold text-rose-700/80 uppercase tracking-wider z-10">
          High-Priority Novel
        </div>
        <div className="pointer-events-none absolute bottom-14 right-8 text-[10px] font-semibold text-amber-700/80 uppercase tracking-wider z-10">
          Ambiguous Known
        </div>

        <ResponsiveContainer width="100%" height="100%">
          <ScatterChart margin={{ top: 20, right: 24, bottom: 28, left: 12 }}>
            <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
            <XAxis
              type="number"
              dataKey="x"
              domain={[0, 1]}
              tick={{ fontSize: 11, fill: '#475569' }}
              label={{
                value: 'kNN 1-NN Reference Similarity',
                position: 'bottom',
                offset: 6,
                style: { fontSize: 11, fill: '#334155', fontWeight: 600 },
              }}
            />
            <YAxis
              type="number"
              dataKey="y"
              domain={[0, 1]}
              tick={{ fontSize: 11, fill: '#475569' }}
              label={{
                value: 'Genus Confidence Score',
                angle: -90,
                position: 'insideLeft',
                style: { fontSize: 11, fill: '#334155', fontWeight: 600 },
              }}
            />
            <ZAxis type="number" dataKey="z" range={[45, 320]} />
            <ReferenceLine
              y={tau}
              stroke="#0f766e"
              strokeDasharray="5 4"
              strokeWidth={1.5}
              label={{
                value: `τ=${tau.toFixed(2)}`,
                position: 'right',
                fill: '#0f766e',
                fontSize: 10,
              }}
            />
            <ReferenceLine
              x={noveltyCutoff}
              stroke="#7c3aed"
              strokeDasharray="5 4"
              strokeWidth={1.5}
            />
            <Tooltip
              cursor={{ strokeDasharray: '3 3' }}
              content={({ active, payload }) => {
                if (!active || !payload || !payload[0]) return null;
                const pt = payload[0].payload as QuadrantPoint;
                return (
                  <div className="bg-white border border-slate-200 rounded-xl p-3 shadow-lg text-xs space-y-1">
                    <div className="font-mono font-bold text-slate-900">{pt.id}</div>
                    <div className="text-slate-600">Supergroup: {pt.supergroup}</div>
                    <div className="font-mono text-[11px] text-slate-700">
                      1-NN Similarity: <strong>{pt.x.toFixed(4)}</strong>
                    </div>
                    <div className="font-mono text-[11px] text-slate-700">
                      Genus Confidence: <strong>{pt.y.toFixed(4)}</strong>
                    </div>
                    {isWeighted && (
                      <div className="font-mono text-[11px] text-slate-700">
                        Total Reads: <strong>{pt.reads.toLocaleString()}</strong>
                      </div>
                    )}
                    {pt.putativeNovelGenus && (
                      <div className="text-[11px] font-mono font-bold text-purple-700 pt-1 border-t border-slate-100">
                        Novel Cluster: {pt.putativeNovelGenus}
                      </div>
                    )}
                    {onSelectSequence && (
                      <div className="text-[10px] text-teal-600 font-semibold pt-0.5">
                        Click point to open sequence drawer
                      </div>
                    )}
                  </div>
                );
              }}
            />
            <Legend wrapperStyle={{ fontSize: '11px', paddingTop: '6px' }} />

            {knownGroups.map((grp) => (
              <Scatter
                key={grp.name}
                name={grp.name}
                data={grp.points}
                fill={grp.color}
                fillOpacity={0.75}
                className={onSelectSequence ? 'cursor-pointer' : undefined}
                onClick={(pointData) => {
                  const pt = pointData as unknown as QuadrantPoint;
                  if (pt?.seq && onSelectSequence) {
                    onSelectSequence(pt.seq);
                  }
                }}
              />
            ))}

            {novelGroups.map((grp) => (
              <Scatter
                key={grp.name}
                name={grp.name}
                data={grp.points}
                fill={grp.color}
                shape="diamond"
                fillOpacity={0.9}
                className={onSelectSequence ? 'cursor-pointer' : undefined}
                onClick={(pointData) => {
                  const pt = pointData as unknown as QuadrantPoint;
                  if (pt?.seq && onSelectSequence) {
                    onSelectSequence(pt.seq);
                  }
                }}
              />
            ))}
          </ScatterChart>
        </ResponsiveContainer>
      </div>
    </div>
  );
};
