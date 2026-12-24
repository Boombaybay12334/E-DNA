import type { ClassificationResult, SequenceRecord } from '../types/contract';

export const HIERARCHY_RANKS = [
  'supergroup',
  'division',
  'class',
  'order',
  'family',
  'genus',
] as const;

export interface TaxonTreeNode {
  id: string;
  name: string;
  rank: string;
  depth: number; // 0 = Root, 1 = supergroup ... 6 = genus
  reads: number;
  asvCount: number;
  meanConfidence: number | null;
  isNovel: boolean;
  isUnassigned: boolean;
  children: TaxonTreeNode[];
}

export function getSequenceWeight(
  seq: SequenceRecord,
  asvReadTotals?: Record<string, number>
): number {
  if (asvReadTotals && asvReadTotals[seq.id] !== undefined) {
    return asvReadTotals[seq.id];
  }
  return 1;
}

export function getSequenceRankLabel(
  seq: SequenceRecord,
  rank: string
): { label: string; confidence: number | null; isNovel: boolean; isUnassigned: boolean } {
  const entry = seq.lineage?.find((l) => l.rank === rank);
  if (entry && entry.assigned && entry.taxon) {
    return {
      label: entry.taxon,
      confidence: entry.confidence,
      isNovel: false,
      isUnassigned: false,
    };
  }

  const novelCluster = seq.extras?.novelty?.putative_novel_genus;
  const hasNovel = novelCluster !== undefined && novelCluster !== null && String(novelCluster).trim() !== '';
  if (rank === 'genus' && hasNovel) {
    return {
      label: 'Putative Novel Genus',
      confidence: entry?.confidence ?? null,
      isNovel: true,
      isUnassigned: false,
    };
  }

  return {
    label: 'Unassigned',
    confidence: entry?.confidence ?? null,
    isNovel: false,
    isUnassigned: true,
  };
}

/**
 * Builds a hierarchical tree (Root -> Supergroup -> Division -> Class -> Order -> Family -> Genus)
 * weighted by per-ASV read counts (or 1 in unweighted mode), respecting active tau assignments.
 */
export function buildTaxonomyHierarchy(
  result: ClassificationResult,
  asvReadTotals?: Record<string, number>
): { root: TaxonTreeNode; totalReads: number } {
  const validSeqs = (result.sequences || []).filter((s) => s.status !== 'invalid_input');
  const ranks = HIERARCHY_RANKS.filter(
    (r) => result.run.ranks.length === 0 || result.run.ranks.includes(r)
  );

  interface MutableNode {
    id: string;
    name: string;
    rank: string;
    depth: number;
    reads: number;
    asvCount: number;
    confSum: number;
    confCount: number;
    isNovel: boolean;
    isUnassigned: boolean;
    childrenMap: Map<string, MutableNode>;
  }

  const rootMut: MutableNode = {
    id: 'root',
    name: 'All Eukaryota / Root',
    rank: 'root',
    depth: 0,
    reads: 0,
    asvCount: 0,
    confSum: 0,
    confCount: 0,
    isNovel: false,
    isUnassigned: false,
    childrenMap: new Map(),
  };

  for (const seq of validSeqs) {
    const weight = getSequenceWeight(seq, asvReadTotals);
    if (weight <= 0) continue;

    rootMut.reads += weight;
    rootMut.asvCount += 1;

    let current = rootMut;
    ranks.forEach((rank, idx) => {
      const info = getSequenceRankLabel(seq, rank);
      const childKey = `${rank}::${info.label}`;
      let child = current.childrenMap.get(childKey);
      if (!child) {
        child = {
          id: `${current.id}/${childKey}`,
          name: info.label,
          rank,
          depth: idx + 1,
          reads: 0,
          asvCount: 0,
          confSum: 0,
          confCount: 0,
          isNovel: info.isNovel,
          isUnassigned: info.isUnassigned,
          childrenMap: new Map(),
        };
        current.childrenMap.set(childKey, child);
      }

      child.reads += weight;
      child.asvCount += 1;
      if (info.confidence !== null && Number.isFinite(info.confidence)) {
        child.confSum += info.confidence * weight;
        child.confCount += weight;
      }
      current = child;
    });
  }

  function finalize(node: MutableNode): TaxonTreeNode {
    const children = Array.from(node.childrenMap.values())
      .map(finalize)
      .sort((a, b) => {
        if (a.isUnassigned !== b.isUnassigned) return a.isUnassigned ? 1 : -1;
        return b.reads - a.reads || a.name.localeCompare(b.name);
      });
    return {
      id: node.id,
      name: node.name,
      rank: node.rank,
      depth: node.depth,
      reads: node.reads,
      asvCount: node.asvCount,
      meanConfidence: node.confCount > 0 ? node.confSum / node.confCount : null,
      isNovel: node.isNovel,
      isUnassigned: node.isUnassigned,
      children,
    };
  }

  return {
    root: finalize(rootMut),
    totalReads: rootMut.reads,
  };
}
