/**
 * TypeScript interfaces for eDNA Explorer Biodiversity Analysis payloads
 * returned by GET /api/runs/{run_id}/biodiversity.
 */

export type BiodiversityMode = 'abundance_weighted' | 'unweighted_asv';

export interface AlphaDiversityRow {
  sample_id: string;
  total_reads: number;
  observed_asvs: number;
  assigned_genera: number;
  shannon: number;
  simpson: number;
  pielou_evenness: number | null;
  novel_asv_count: number;
  novel_read_fraction: number;
  unassigned_read_fraction: number;
}

export interface RelativeAbundanceSample {
  sample_id: string;
  proportions: Record<string, number>;
}

export interface RelativeAbundanceRankData {
  taxa: string[];
  samples: RelativeAbundanceSample[];
}

export interface RelativeAbundanceData {
  ranks: string[];
  by_rank: Record<string, RelativeAbundanceRankData>;
}

export interface PcoaCoordinate {
  sample_id: string;
  pc1: number;
  pc2: number;
}

export interface PcoaData {
  pc1_pct: number;
  pc2_pct: number;
  coordinates: PcoaCoordinate[];
}

export interface BetaDiversityData {
  sample_ids: string[];
  bray_curtis: number[][];
  jaccard: number[][];
  pcoa: PcoaData;
}

export interface BiodiversityPayload {
  run_id: string;
  threshold_tau: number;
  mode: BiodiversityMode;
  sample_ids: string[];
  alpha_diversity: AlphaDiversityRow[];
  relative_abundance: RelativeAbundanceData;
  beta_diversity: BetaDiversityData | null;
  metadata_columns: string[];
  sample_metadata: Record<string, Record<string, string | number | boolean | null>>;
}
