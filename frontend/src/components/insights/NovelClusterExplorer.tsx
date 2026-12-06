import React, { useMemo, useState } from 'react';
import type { SequenceRecord } from '../../types/contract';
import type { NovelClusterSummary } from '../../types/biodiversity';
import { IconSparkles } from '../common/icons';

interface NovelClusterExplorerProps {
  clusters: NovelClusterSummary[];
  sequences: SequenceRecord[];
  isWeighted: boolean;
  onSelectSequence?: (seq: SequenceRecord) => void;
}

export const NovelClusterExplorer: React.FC<NovelClusterExplorerProps> = ({
  clusters,
  sequences,
  isWeighted,
  onSelectSequence,
}) => {
  const [expandedClusterId, setExpandedClusterId] = useState<string | null>(null);

  const seqById = useMemo(() => {
    const map = new Map<string, SequenceRecord>();
    for (const s of sequences) {
      map.set(s.id, s);
    }
    return map;
  }, [sequences]);

  if (!clusters || clusters.length === 0) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/90 p-8 shadow-[0_1px_3px_rgba(0,0,0,0.04)] text-center space-y-2">
        <div className="w-10 h-10 rounded-xl bg-purple-50 text-purple-600 flex items-center justify-center mx-auto">
          <IconSparkles className="w-5 h-5" />
        </div>
        <h3 className="text-sm font-bold text-slate-900">
          No Putative Novel Genus Clusters Detected
        </h3>
        <p className="text-xs text-slate-500 max-w-md mx-auto">
          None of the evaluated sequences in this run carry a non-null <code className="font-mono">putative_novel_genus</code> cluster assignment.
        </p>
      </div>
    );
  }

  return (
    <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <div>
          <h3 className="text-sm font-bold text-slate-900 flex items-center gap-2">
            <IconSparkles className="w-4 h-4 text-purple-600" />
            <span>Putative Novel Genus Cluster Explorer ({clusters.length})</span>
          </h3>
          <p className="text-xs text-slate-500">
            ASVs grouped by <code className="font-mono">putative_novel_genus</code> sorted by{' '}
            {isWeighted ? 'total reads' : 'ASV count'}. Nearest lineage reflects active cutoff &tau;.
          </p>
        </div>
      </div>

      <div className="grid grid-cols-1 md:grid-cols-2 xl:grid-cols-3 gap-4">
        {clusters.map((cluster) => {
          const topSamples = Object.entries(cluster.sample_distribution || {})
            .sort((a, b) => b[1] - a[1])
            .slice(0, 5);
          const maxSampleReads = Math.max(1, ...topSamples.map(([, v]) => v));
          const isExpanded = expandedClusterId === cluster.cluster_id;

          return (
            <div
              key={cluster.cluster_id}
              className="rounded-xl border border-purple-200/90 bg-purple-50/25 p-4 flex flex-col justify-between space-y-3"
            >
              <div className="space-y-2.5">
                <div className="flex items-start justify-between gap-2">
                  <span className="font-mono text-xs font-bold text-purple-950 bg-purple-100 border border-purple-200 px-2.5 py-1 rounded-lg break-all">
                    {cluster.cluster_id}
                  </span>
                  <span className="text-[11px] font-mono font-semibold text-slate-600 shrink-0">
                    {cluster.asv_count} {cluster.asv_count === 1 ? 'ASV' : 'ASVs'}
                  </span>
                </div>

                <div className="grid grid-cols-2 gap-2 text-xs">
                  <div className="bg-white rounded-lg border border-slate-200 px-2.5 py-1.5">
                    <span className="text-[10px] uppercase text-slate-400 block">
                      {isWeighted ? 'Total Reads' : 'ASV Count'}
                    </span>
                    <span className="font-mono font-bold text-slate-900">
                      {cluster.total_reads.toLocaleString()}
                    </span>
                  </div>
                  <div className="bg-white rounded-lg border border-slate-200 px-2.5 py-1.5">
                    <span className="text-[10px] uppercase text-slate-400 block">
                      Mean 1-NN Sim
                    </span>
                    <span className="font-mono font-bold text-purple-800">
                      {cluster.mean_knn_similarity !== null
                        ? cluster.mean_knn_similarity.toFixed(4)
                        : '—'}
                    </span>
                  </div>
                </div>

                <div className="text-[11px] text-slate-600 bg-white rounded-lg border border-slate-200 px-2.5 py-2">
                  <span className="text-[10px] uppercase tracking-wider text-slate-400 block mb-0.5">
                    Nearest Known Lineage
                  </span>
                  <span className="font-medium text-slate-800 break-words">
                    {cluster.nearest_lineage}
                  </span>
                </div>

                {/* Horizontal Mini Sample Distribution Bars */}
                {topSamples.length > 0 && (
                  <div className="space-y-1 pt-1">
                    <span className="text-[10px] uppercase tracking-wider text-slate-400 block">
                      Top Sample Distribution
                    </span>
                    {topSamples.map(([sid, val]) => (
                      <div key={sid} className="flex items-center gap-2 text-[11px] font-mono">
                        <span className="w-24 truncate text-slate-600" title={sid}>
                          {sid}
                        </span>
                        <div className="flex-1 h-2 bg-slate-200/70 rounded-full overflow-hidden">
                          <div
                            className="h-full bg-purple-600 rounded-full"
                            style={{ width: `${Math.max(4, (val / maxSampleReads) * 100)}%` }}
                          />
                        </div>
                        <span className="w-12 text-right text-slate-700">{val}</span>
                      </div>
                    ))}
                  </div>
                )}
              </div>

              <div className="pt-2 border-t border-purple-200/60 space-y-2">
                <div className="flex items-center justify-between">
                  <button
                    type="button"
                    onClick={() => {
                      if (cluster.asv_ids.length === 1 && onSelectSequence) {
                        const seq = seqById.get(cluster.asv_ids[0]);
                        if (seq) onSelectSequence(seq);
                      } else {
                        setExpandedClusterId((prev) =>
                          prev === cluster.cluster_id ? null : cluster.cluster_id
                        );
                      }
                    }}
                    className="px-3 py-1.5 text-xs font-semibold text-purple-900 bg-white border border-purple-300 rounded-lg hover:bg-purple-100 transition-colors cursor-pointer"
                  >
                    {cluster.asv_ids.length === 1
                      ? 'View ASV in Drawer'
                      : isExpanded
                      ? 'Hide ASVs'
                      : `View ASVs (${cluster.asv_ids.length})`}
                  </button>
                </div>

                {isExpanded && (
                  <div className="flex flex-wrap gap-1.5 pt-1">
                    {cluster.asv_ids.map((id) => {
                      const seq = seqById.get(id);
                      return (
                        <button
                          key={id}
                          type="button"
                          onClick={() => {
                            if (seq && onSelectSequence) onSelectSequence(seq);
                          }}
                          disabled={!seq || !onSelectSequence}
                          className="px-2 py-0.5 text-[11px] font-mono font-semibold text-teal-800 bg-teal-50 border border-teal-200 rounded hover:bg-teal-100 cursor-pointer"
                        >
                          {id}
                        </button>
                      );
                    })}
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>
    </div>
  );
};
