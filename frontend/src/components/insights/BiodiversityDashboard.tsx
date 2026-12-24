import React, { useEffect, useMemo, useState } from 'react';
import {
  Bar,
  BarChart,
  CartesianGrid,
  Legend,
  ResponsiveContainer,
  Scatter,
  ScatterChart,
  Tooltip,
  XAxis,
  YAxis,
  ZAxis,
} from 'recharts';
import type { ClassificationResult } from '../../types/contract';
import type { AlphaDiversityRow, BiodiversityPayload } from '../../types/biodiversity';
import { getRunBiodiversity } from '../../lib/api';
import {
  IconAlertTriangle,
  IconArrowUpDown,
  IconBarChart,
  IconFileSpreadsheet,
  IconInfo,
  IconRefreshCw,
  IconSliders,
  IconSparkles,
} from '../common/icons';

interface BiodiversityDashboardProps {
  result: ClassificationResult;
  tau: number;
  isReapplyingThreshold?: boolean;
  externalBiodiversity?: {
    data: BiodiversityPayload | null;
    loading: boolean;
    error: string | null;
  };
}

const TAXON_PALETTE = [
  '#0d9488', // teal-600
  '#0284c7', // sky-600
  '#059669', // emerald-600
  '#d97706', // amber-600
  '#4f46e5', // indigo-600
  '#db2777', // pink-600
  '#ea580c', // orange-600
  '#16a34a', // green-600
  '#2563eb', // blue-600
  '#ca8a04', // yellow-600
];

const GROUP_PALETTE = [
  '#0d9488',
  '#4f46e5',
  '#d97706',
  '#e11d48',
  '#0284c7',
  '#059669',
  '#7c3aed',
  '#ea580c',
];

function getTaxonColor(taxon: string, idx: number): string {
  if (taxon === 'Putative Novel Genus') return '#7c3aed'; // purple-600
  if (taxon === 'Unassigned') return '#475569'; // slate-600
  if (taxon === 'Other') return '#94a3b8'; // slate-400
  return TAXON_PALETTE[idx % TAXON_PALETTE.length];
}

function escapeCsvCell(val: unknown): string {
  if (val === null || val === undefined) return '';
  let str = String(val);
  if (/^[=+\-@\t\r]/.test(str)) {
    str = `'${str}`;
  }
  if (/[",\n\r]/.test(str)) {
    return `"${str.replace(/"/g, '""')}"`;
  }
  return str;
}

function downloadCsvFile(filename: string, lines: string[]): void {
  const bom = '\uFEFF';
  const blob = new Blob([bom + lines.join('\n')], { type: 'text/csv;charset=utf-8;' });
  const url = URL.createObjectURL(blob);
  const link = document.createElement('a');
  link.href = url;
  link.download = filename;
  document.body.appendChild(link);
  link.click();
  document.body.removeChild(link);
  URL.revokeObjectURL(url);
}

type AlphaSortKey = keyof AlphaDiversityRow;

export const BiodiversityDashboard: React.FC<BiodiversityDashboardProps> = ({
  result,
  tau,
  isReapplyingThreshold = false,
  externalBiodiversity,
}) => {
  const runId = result.run.run_id;

  const [internalBiodiversity, setInternalBiodiversity] = useState<BiodiversityPayload | null>(null);
  const [internalLoading, setInternalLoading] = useState<boolean>(!externalBiodiversity);
  const [internalError, setInternalError] = useState<string | null>(null);

  const biodiversity = externalBiodiversity ? externalBiodiversity.data : internalBiodiversity;
  const isLoading = externalBiodiversity ? externalBiodiversity.loading : internalLoading;
  const error = externalBiodiversity ? externalBiodiversity.error : internalError;

  // Alpha table sorting
  const [sortKey, setSortKey] = useState<AlphaSortKey>('sample_id');
  const [sortAsc, setSortAsc] = useState<boolean>(true);

  // Relative abundance rank selector
  const [selectedRank, setSelectedRank] = useState<string>('genus');

  // Beta diversity controls
  const [betaMetric, setBetaMetric] = useState<'bray_curtis' | 'jaccard'>('bray_curtis');
  const [colorByCol, setColorByCol] = useState<string>('');

  useEffect(() => {
    if (externalBiodiversity || isReapplyingThreshold) return;
    let isMounted = true;

    async function load() {
      setInternalLoading(true);
      setInternalError(null);
      try {
        const data = await getRunBiodiversity(runId);
        if (!isMounted) return;
        setInternalBiodiversity(data);
        const ranks = data.relative_abundance?.ranks || [];
        if (ranks.length > 0 && !ranks.includes(selectedRank)) {
          setSelectedRank(ranks[ranks.length - 1]);
        }
        const mdCols = data.metadata_columns || [];
        if (colorByCol && !mdCols.includes(colorByCol)) {
          setColorByCol('');
        } else if (!colorByCol && mdCols.length > 0) {
          setColorByCol(mdCols[0]);
        }
      } catch (err: unknown) {
        if (!isMounted) return;
        setInternalBiodiversity(null);
        setInternalError(err instanceof Error ? err.message : 'Failed to load biodiversity metrics.');
      } finally {
        if (isMounted) setInternalLoading(false);
      }
    }

    load();
    return () => {
      isMounted = false;
    };
  }, [runId, tau, isReapplyingThreshold, externalBiodiversity]);

  useEffect(() => {
    if (!biodiversity) return;
    const ranks = biodiversity.relative_abundance?.ranks || [];
    if (ranks.length > 0 && !ranks.includes(selectedRank)) {
      setSelectedRank(ranks[ranks.length - 1]);
    }
    const mdCols = biodiversity.metadata_columns || [];
    if (colorByCol && !mdCols.includes(colorByCol)) {
      setColorByCol('');
    } else if (!colorByCol && mdCols.length > 0) {
      setColorByCol(mdCols[0]);
    }
  }, [biodiversity]);

  // Alpha summary KPIs
  const alphaSummary = useMemo(() => {
    const rows = biodiversity?.alpha_diversity || [];
    if (rows.length === 0) {
      return { meanShannon: 0, meanSimpson: 0, totalReads: 0, meanNovelPct: 0 };
    }
    const totalReads = rows.reduce((acc, r) => acc + (r.total_reads || 0), 0);
    const meanShannon = rows.reduce((acc, r) => acc + (r.shannon || 0), 0) / rows.length;
    const meanSimpson = rows.reduce((acc, r) => acc + (r.simpson || 0), 0) / rows.length;
    const meanNovelPct =
      (rows.reduce((acc, r) => acc + (r.novel_read_fraction || 0), 0) / rows.length) * 100;
    return { meanShannon, meanSimpson, totalReads, meanNovelPct };
  }, [biodiversity]);

  // Sorted alpha rows
  const sortedAlphaRows = useMemo(() => {
    const rows = [...(biodiversity?.alpha_diversity || [])];
    rows.sort((a, b) => {
      const av = a[sortKey];
      const bv = b[sortKey];
      if (av === null && bv === null) return 0;
      if (av === null) return 1;
      if (bv === null) return -1;
      if (typeof av === 'number' && typeof bv === 'number') {
        return sortAsc ? av - bv : bv - av;
      }
      return sortAsc
        ? String(av).localeCompare(String(bv))
        : String(bv).localeCompare(String(av));
    });
    return rows;
  }, [biodiversity, sortKey, sortAsc]);

  const handleSort = (key: AlphaSortKey) => {
    if (sortKey === key) {
      setSortAsc((prev) => !prev);
    } else {
      setSortKey(key);
      setSortAsc(key === 'sample_id');
    }
  };

  // Relative abundance chart rows for Recharts
  const activeRankData = biodiversity?.relative_abundance?.by_rank?.[selectedRank];
  const stackedChartRows = useMemo(() => {
    if (!activeRankData) return [];
    return activeRankData.samples.map((s) => {
      const row: Record<string, string | number> = { sample_id: s.sample_id };
      for (const taxon of activeRankData.taxa) {
        row[taxon] = Number(((s.proportions[taxon] ?? 0) * 100).toFixed(2));
      }
      return row;
    });
  }, [activeRankData]);

  // Grouped PCoA scatter series colored by metadata
  const pcoaSeries = useMemo(() => {
    const beta = biodiversity?.beta_diversity;
    if (!beta?.pcoa) return [];
    const md = biodiversity?.sample_metadata || {};

    const groups = new Map<
      string,
      Array<{
        sample_id: string;
        pc1: number;
        pc2: number;
        metadata: Record<string, string | number | boolean | null>;
      }>
    >();

    for (const pt of beta.pcoa.coordinates) {
      const sampleMeta = md[pt.sample_id] || {};
      const groupVal =
        colorByCol && sampleMeta[colorByCol] !== undefined && sampleMeta[colorByCol] !== null
          ? String(sampleMeta[colorByCol])
          : colorByCol
          ? 'Missing'
          : 'All Samples';

      const list = groups.get(groupVal) || [];
      list.push({
        sample_id: pt.sample_id,
        pc1: pt.pc1,
        pc2: pt.pc2,
        metadata: sampleMeta,
      });
      groups.set(groupVal, list);
    }

    return Array.from(groups.entries()).map(([groupName, points], idx) => ({
      groupName,
      color: GROUP_PALETTE[idx % GROUP_PALETTE.length],
      points,
    }));
  }, [biodiversity, colorByCol]);

  const handleExportAlphaCsv = () => {
    if (!biodiversity) return;
    const headers = [
      'sample_id',
      'total_reads',
      'observed_asvs',
      'assigned_genera',
      'shannon',
      'simpson',
      'pielou_evenness',
      'novel_asv_count',
      'novel_read_fraction',
      'unassigned_read_fraction',
    ];
    const lines = [
      headers.join(','),
      ...sortedAlphaRows.map((row) =>
        headers.map((h) => escapeCsvCell(row[h as keyof AlphaDiversityRow])).join(',')
      ),
    ];
    downloadCsvFile(`${runId}_alpha_diversity.csv`, lines);
  };

  const handleExportMatrixCsv = () => {
    const beta = biodiversity?.beta_diversity;
    if (!beta) return;
    const mat = betaMetric === 'bray_curtis' ? beta.bray_curtis : beta.jaccard;
    const lines = [
      ['sample_id', ...beta.sample_ids].map(escapeCsvCell).join(','),
      ...beta.sample_ids.map((sid, i) =>
        [sid, ...mat[i].map((v) => v.toFixed(6))].map(escapeCsvCell).join(',')
      ),
    ];
    downloadCsvFile(`${runId}_${betaMetric}_matrix.csv`, lines);
  };

  if (isLoading || isReapplyingThreshold) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/90 p-16 text-center space-y-3 shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
        <IconRefreshCw className="w-7 h-7 text-teal-600 animate-spin mx-auto" />
        <p className="text-sm font-semibold text-slate-800">
          {isReapplyingThreshold
            ? `Recomputing biodiversity metrics at τ = ${tau.toFixed(2)}...`
            : 'Loading biodiversity analysis...'}
        </p>
      </div>
    );
  }

  if (error || !biodiversity) {
    return (
      <div className="bg-white rounded-2xl border border-slate-200/90 p-8 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-3">
        <div className="flex items-center gap-2 text-amber-800 font-bold text-sm">
          <IconAlertTriangle className="w-5 h-5 text-amber-600 shrink-0" />
          <span>Biodiversity Analysis Unavailable</span>
        </div>
        <p className="text-xs text-slate-600 leading-relaxed">
          {error ||
            'No biodiversity payload is available for this run yet. Upload a classified FASTA (optionally with ASV abundance and sample metadata tables) to compute Alpha and Beta diversity.'}
        </p>
      </div>
    );
  }

  const isWeighted = biodiversity.mode === 'abundance_weighted';
  const beta = biodiversity.beta_diversity;
  const activeBetaMatrix = beta
    ? betaMetric === 'bray_curtis'
      ? beta.bray_curtis
      : beta.jaccard
    : [];

  return (
    <div className="space-y-6">
      {/* Header & Mode Indicator */}
      <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] flex flex-wrap items-center justify-between gap-4">
        <div className="space-y-1">
          <div className="flex flex-wrap items-center gap-2">
            <h1 className="text-lg font-bold text-slate-900">Biodiversity Analysis</h1>
            <span
              className={`text-[11px] font-mono font-bold px-2.5 py-0.5 rounded-full border ${
                isWeighted
                  ? 'bg-emerald-50 text-emerald-800 border-emerald-200'
                  : 'bg-sky-50 text-sky-800 border-sky-200'
              }`}
            >
              {isWeighted ? 'Abundance-Weighted' : 'Unweighted (FASTA-only)'}
            </span>
            <span className="font-mono text-[11px] font-semibold bg-slate-100 text-slate-700 px-2.5 py-0.5 rounded-full border border-slate-200">
              {biodiversity.sample_ids.length}{' '}
              {biodiversity.sample_ids.length === 1 ? 'Sample' : 'Samples'}
            </span>
          </div>
          <p className="text-xs text-slate-500">
            Alpha diversity, rank-level relative abundance, and Beta ordination synchronized with operating cutoff{' '}
            <span className="font-mono font-semibold text-slate-700">&tau; = {tau.toFixed(2)}</span>.
          </p>
        </div>

        <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 bg-slate-50 px-3 py-2 rounded-xl border border-slate-200">
          <IconSliders className="w-4 h-4 text-teal-600" />
          <span>Active &tau; =</span>
          <span className="font-mono text-teal-800 font-bold">{tau.toFixed(2)}</span>
        </div>
      </div>

      {!isWeighted && (
        <div className="p-4 bg-sky-50/70 border border-sky-200 rounded-xl flex items-start gap-3 text-xs text-sky-950">
          <IconInfo className="w-4 h-4 text-sky-700 shrink-0 mt-0.5" />
          <p className="leading-relaxed">
            <strong>Unweighted Mode:</strong> No ASV abundance table was attached to this run, so each valid ASV contributes an equal count of <code className="font-mono">1</code> in <code className="font-mono">all_sequences</code>. Upload a CSV/TSV abundance table alongside your FASTA to unlock multi-sample Alpha comparisons, Beta dissimilarity heatmaps, and PCoA ordination.
          </p>
        </div>
      )}

      {/* Alpha Diversity Section */}
      <div className="space-y-4">
        <div className="grid grid-cols-2 lg:grid-cols-4 gap-4">
          <div className="bg-white p-4 rounded-2xl border border-slate-200/90 shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
            <span className="text-xs text-slate-500 font-medium block">Mean Shannon (H&prime;)</span>
            <span className="text-2xl font-bold text-slate-900 font-mono mt-1 block">
              {alphaSummary.meanShannon.toFixed(3)}
            </span>
          </div>
          <div className="bg-white p-4 rounded-2xl border border-slate-200/90 shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
            <span className="text-xs text-slate-500 font-medium block">Mean Simpson (1 &minus; D)</span>
            <span className="text-2xl font-bold text-teal-700 font-mono mt-1 block">
              {alphaSummary.meanSimpson.toFixed(3)}
            </span>
          </div>
          <div className="bg-white p-4 rounded-2xl border border-slate-200/90 shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
            <span className="text-xs text-slate-500 font-medium block">
              {isWeighted ? 'Total Reads' : 'Evaluated ASVs'}
            </span>
            <span className="text-2xl font-bold text-slate-900 font-mono mt-1 block">
              {alphaSummary.totalReads.toLocaleString()}
            </span>
          </div>
          <div className="bg-white p-4 rounded-2xl border border-slate-200/90 shadow-[0_1px_3px_rgba(0,0,0,0.04)]">
            <span className="text-xs text-slate-500 font-medium flex items-center gap-1">
              <IconSparkles className="w-3.5 h-3.5 text-purple-600" />
              <span>Mean Novel Read %</span>
            </span>
            <span className="text-2xl font-bold text-purple-700 font-mono mt-1 block">
              {alphaSummary.meanNovelPct.toFixed(1)}%
            </span>
          </div>
        </div>

        {/* Alpha Per-Sample Table */}
        <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-3">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-sm font-bold text-slate-900">Per-Sample Alpha Diversity</h2>
              <p className="text-xs text-slate-500">
                Click any column header to sort samples by richness, evenness, or novelty share.
              </p>
            </div>
            <button
              onClick={handleExportAlphaCsv}
              className="inline-flex items-center gap-1.5 px-3 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-xl hover:bg-slate-50 transition-colors shadow-2xs cursor-pointer"
            >
              <IconFileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
              <span>Export Alpha CSV</span>
            </button>
          </div>

          <div className="border border-slate-200 rounded-xl overflow-x-auto">
            <table className="w-full text-left text-xs border-collapse">
              <thead className="bg-slate-50 border-b border-slate-200 text-slate-600">
                <tr>
                  {(
                    [
                      ['sample_id', 'Sample ID'],
                      ['total_reads', isWeighted ? 'Reads' : 'ASVs'],
                      ['observed_asvs', 'Observed ASVs'],
                      ['assigned_genera', 'Assigned Genera'],
                      ['shannon', 'Shannon H′'],
                      ['simpson', 'Simpson 1−D'],
                      ['pielou_evenness', 'Pielou J′'],
                      ['novel_asv_count', 'Novel ASVs'],
                      ['novel_read_fraction', 'Novel Read %'],
                      ['unassigned_read_fraction', 'Unassigned %'],
                    ] as Array<[AlphaSortKey, string]>
                  ).map(([key, label]) => (
                    <th
                      key={key}
                      onClick={() => handleSort(key)}
                      className="py-2.5 px-3 font-semibold cursor-pointer hover:bg-slate-100 select-none whitespace-nowrap"
                    >
                      <span className="inline-flex items-center gap-1">
                        <span>{label}</span>
                        <IconArrowUpDown className="w-3 h-3 text-slate-400" />
                      </span>
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody className="divide-y divide-slate-100 font-mono text-slate-700">
                {sortedAlphaRows.map((row) => (
                  <tr key={row.sample_id} className="hover:bg-slate-50/70">
                    <td className="py-2 px-3 font-bold text-slate-900">{row.sample_id}</td>
                    <td className="py-2 px-3">{row.total_reads.toLocaleString()}</td>
                    <td className="py-2 px-3">{row.observed_asvs}</td>
                    <td className="py-2 px-3 text-emerald-700 font-semibold">{row.assigned_genera}</td>
                    <td className="py-2 px-3">{row.shannon.toFixed(3)}</td>
                    <td className="py-2 px-3">{row.simpson.toFixed(3)}</td>
                    <td className="py-2 px-3">
                      {row.pielou_evenness !== null ? row.pielou_evenness.toFixed(3) : '—'}
                    </td>
                    <td className="py-2 px-3 text-purple-700 font-semibold">{row.novel_asv_count}</td>
                    <td className="py-2 px-3">{(row.novel_read_fraction * 100).toFixed(1)}%</td>
                    <td className="py-2 px-3">{(row.unassigned_read_fraction * 100).toFixed(1)}%</td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        </div>
      </div>

      {/* Relative Abundance Stacked Bar Chart */}
      <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div>
            <h2 className="text-sm font-bold text-slate-900 flex items-center gap-2">
              <IconBarChart className="w-4 h-4 text-teal-600" />
              <span>Taxonomic Relative Abundance by Sample</span>
            </h2>
            <p className="text-xs text-slate-500">
              Top 10 assigned taxa at the selected rank plus Other, Putative Novel Genus, and Unassigned proportions.
            </p>
          </div>
          <div className="flex items-center gap-2 text-xs">
            <label htmlFor="bio-rank-select" className="font-semibold text-slate-600">
              Rank:
            </label>
            <select
              id="bio-rank-select"
              value={selectedRank}
              onChange={(e) => setSelectedRank(e.target.value)}
              className="bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 font-mono text-xs text-slate-800 cursor-pointer"
            >
              {biodiversity.relative_abundance.ranks.map((r) => (
                <option key={r} value={r}>
                  {r}
                </option>
              ))}
            </select>
          </div>
        </div>

        {activeRankData && stackedChartRows.length > 0 ? (
          <div className="h-80 w-full">
            <ResponsiveContainer width="100%" height="100%">
              <BarChart data={stackedChartRows} margin={{ top: 10, right: 16, left: 0, bottom: 24 }}>
                <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                <XAxis
                  dataKey="sample_id"
                  tick={{ fontSize: 11, fill: '#475569' }}
                  interval={0}
                  angle={stackedChartRows.length > 8 ? -25 : 0}
                  textAnchor={stackedChartRows.length > 8 ? 'end' : 'middle'}
                />
                <YAxis
                  domain={[0, 100]}
                  tickFormatter={(v) => `${v}%`}
                  tick={{ fontSize: 11, fill: '#475569' }}
                />
                <Tooltip
                  formatter={(value: unknown, name: unknown) => [
                    `${Number(value ?? 0).toFixed(1)}%`,
                    String(name ?? ''),
                  ]}
                />
                <Legend wrapperStyle={{ fontSize: '11px', paddingTop: '8px' }} />
                {activeRankData.taxa.map((taxon, idx) => (
                  <Bar
                    key={taxon}
                    dataKey={taxon}
                    stackId="abundance"
                    fill={getTaxonColor(taxon, idx)}
                  />
                ))}
              </BarChart>
            </ResponsiveContainer>
          </div>
        ) : (
          <p className="text-xs text-slate-400 py-8 text-center">
            No relative abundance data available at rank &ldquo;{selectedRank}&rdquo;.
          </p>
        )}
      </div>

      {/* Beta Diversity & PCoA Section (when >= 2 non-empty samples) */}
      {beta && (
        <div className="grid grid-cols-1 xl:grid-cols-2 gap-6">
          {/* 2D PCoA Ordination Scatter Plot */}
          <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  2D PCoA Ordination (Bray-Curtis)
                </h2>
                <p className="text-xs text-slate-500">
                  Classical MDS projection across {beta.sample_ids.length} non-empty samples
                </p>
              </div>
              {biodiversity.metadata_columns.length > 0 && (
                <div className="flex items-center gap-2 text-xs">
                  <label htmlFor="pcoa-color-by" className="font-semibold text-slate-600">
                    Color by:
                  </label>
                  <select
                    id="pcoa-color-by"
                    value={colorByCol}
                    onChange={(e) => setColorByCol(e.target.value)}
                    className="bg-slate-50 border border-slate-200 rounded-lg px-2.5 py-1.5 font-mono text-xs text-slate-800 cursor-pointer"
                  >
                    <option value="">None</option>
                    {biodiversity.metadata_columns.map((col) => (
                      <option key={col} value={col}>
                        {col}
                      </option>
                    ))}
                  </select>
                </div>
              )}
            </div>

            <div className="h-80 w-full">
              <ResponsiveContainer width="100%" height="100%">
                <ScatterChart margin={{ top: 12, right: 18, bottom: 24, left: 6 }}>
                  <CartesianGrid strokeDasharray="3 3" stroke="#e2e8f0" />
                  <XAxis
                    type="number"
                    dataKey="pc1"
                    name="PC1"
                    tick={{ fontSize: 11, fill: '#475569' }}
                    label={{
                      value: `PC1 (${beta.pcoa.pc1_pct.toFixed(1)}%)`,
                      position: 'bottom',
                      offset: 4,
                      style: { fontSize: 11, fill: '#334155', fontWeight: 600 },
                    }}
                  />
                  <YAxis
                    type="number"
                    dataKey="pc2"
                    name="PC2"
                    tick={{ fontSize: 11, fill: '#475569' }}
                    label={{
                      value: `PC2 (${beta.pcoa.pc2_pct.toFixed(1)}%)`,
                      angle: -90,
                      position: 'insideLeft',
                      style: { fontSize: 11, fill: '#334155', fontWeight: 600 },
                    }}
                  />
                  <ZAxis range={[90, 90]} />
                  <Tooltip
                    cursor={{ strokeDasharray: '3 3' }}
                    content={({ active, payload }) => {
                      if (!active || !payload || !payload[0]) return null;
                      const pt = payload[0].payload as {
                        sample_id: string;
                        pc1: number;
                        pc2: number;
                        metadata: Record<string, string | number | boolean | null>;
                      };
                      const metaEntries = Object.entries(pt.metadata || {});
                      return (
                        <div className="bg-white border border-slate-200 rounded-xl p-3 shadow-lg text-xs space-y-1">
                          <p className="font-mono font-bold text-slate-900">{pt.sample_id}</p>
                          <p className="font-mono text-slate-600">
                            PC1: {pt.pc1.toFixed(3)} • PC2: {pt.pc2.toFixed(3)}
                          </p>
                          {metaEntries.length > 0 && (
                            <div className="pt-1 border-t border-slate-100 space-y-0.5">
                              {metaEntries.map(([k, v]) => (
                                <p key={k} className="text-[11px] text-slate-600">
                                  <span className="font-semibold">{k}:</span>{' '}
                                  <span className="font-mono">{v !== null ? String(v) : 'null'}</span>
                                </p>
                              ))}
                            </div>
                          )}
                        </div>
                      );
                    }}
                  />
                  <Legend wrapperStyle={{ fontSize: '11px', paddingTop: '8px' }} />
                  {pcoaSeries.map((series) => (
                    <Scatter
                      key={series.groupName}
                      name={series.groupName}
                      data={series.points}
                      fill={series.color}
                    />
                  ))}
                </ScatterChart>
              </ResponsiveContainer>
            </div>
          </div>

          {/* Bray-Curtis / Jaccard Dissimilarity Heatmap */}
          <div className="bg-white rounded-2xl border border-slate-200/90 p-5 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
            <div className="flex flex-wrap items-center justify-between gap-2">
              <div>
                <h2 className="text-sm font-bold text-slate-900">
                  Pairwise Dissimilarity Heatmap
                </h2>
                <p className="text-xs text-slate-500">
                  0.00 = identical composition; 1.00 = completely distinct
                </p>
              </div>
              <div className="flex items-center gap-2">
                <div className="inline-flex rounded-lg border border-slate-200 bg-slate-50 p-0.5 text-xs">
                  <button
                    type="button"
                    onClick={() => setBetaMetric('bray_curtis')}
                    className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer transition-colors ${
                      betaMetric === 'bray_curtis'
                        ? 'bg-teal-600 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Bray-Curtis
                  </button>
                  <button
                    type="button"
                    onClick={() => setBetaMetric('jaccard')}
                    className={`px-2.5 py-1 rounded-md font-semibold cursor-pointer transition-colors ${
                      betaMetric === 'jaccard'
                        ? 'bg-teal-600 text-white'
                        : 'text-slate-600 hover:text-slate-900'
                    }`}
                  >
                    Jaccard
                  </button>
                </div>
                <button
                  type="button"
                  onClick={handleExportMatrixCsv}
                  className="inline-flex items-center gap-1.5 px-2.5 py-1.5 text-xs font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 cursor-pointer"
                >
                  <IconFileSpreadsheet className="w-3.5 h-3.5 text-emerald-600" />
                  <span>Export Matrix CSV</span>
                </button>
              </div>
            </div>

            <div className="overflow-x-auto border border-slate-200 rounded-xl">
              <table className="w-full text-[11px] font-mono border-collapse">
                <thead className="bg-slate-50 border-b border-slate-200">
                  <tr>
                    <th className="p-2 text-left text-slate-500">Sample</th>
                    {beta.sample_ids.map((sid) => (
                      <th key={sid} className="p-2 text-center text-slate-700 font-semibold">
                        {sid}
                      </th>
                    ))}
                  </tr>
                </thead>
                <tbody>
                  {beta.sample_ids.map((rowId, i) => (
                    <tr key={rowId} className="border-b border-slate-100 last:border-none">
                      <td className="p-2 font-bold text-slate-800 bg-slate-50/70 whitespace-nowrap">
                        {rowId}
                      </td>
                      {activeBetaMatrix[i].map((val, j) => {
                        const alpha = Math.min(0.85, Math.max(0.05, val * 0.85));
                        const textLight = val >= 0.55;
                        return (
                          <td
                            key={`${rowId}-${beta.sample_ids[j]}`}
                            title={`${rowId} vs ${beta.sample_ids[j]}: ${val.toFixed(4)}`}
                            style={{
                              backgroundColor: `rgba(13, 148, 136, ${alpha.toFixed(2)})`,
                            }}
                            className={`p-2 text-center font-semibold border border-white/60 ${
                              textLight ? 'text-white' : 'text-slate-900'
                            }`}
                          >
                            {beta.sample_ids.length <= 16 ? val.toFixed(2) : ''}
                          </td>
                        );
                      })}
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          </div>
        </div>
      )}
    </div>
  );
};
