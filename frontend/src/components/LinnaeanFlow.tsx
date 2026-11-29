import { useMemo, useState } from 'react';
import { type AsvView, type Filters, type TreeNode, fmtCompact, fmtInt, fmtPct, buildTree } from '../lib/derive';

interface Props {
  rows: AsvView[];
  ranks: string[];
  onSelectTaxon: (patch: Partial<Filters>) => void;
}

interface SunburstArc {
  key: string;
  name: string;
  rankName: string;
  rankIdx: number;
  reads: number;
  haltedReads: number;
  haltedShare: number;
  path: string[];
  r0: number;
  r1: number;
  a0: number; // in radians
  a1: number;
}

export function LinnaeanFlow({ rows, ranks, onSelectTaxon }: Props) {
  const { roots } = useMemo(() => buildTree(rows), [rows]);
  const [hoveredArc, setHoveredArc] = useState<SunburstArc | null>(null);
  const [selectedPath, setSelectedPath] = useState<string[]>([]);

  // Calculate total active reads across roots
  const totalReads = useMemo(() => roots.reduce((s, r) => s + r.reads, 0), [roots]);

  // Generate radial arcs from Domain down to Species
  const arcs = useMemo(() => {
    if (totalReads === 0) return [];

    const result: SunburstArc[] = [];
    const maxDepth = Math.min(ranks.length, 6); // Up to Genus/Species rings
    const R_IN = 42;
    const RING_W = 26;

    const recurse = (nodes: TreeNode[], aStart: number, aEnd: number, depth: number) => {
      if (depth >= maxDepth || nodes.length === 0) return;

      const subtotal = nodes.reduce((s, n) => s + n.reads, 0);
      if (subtotal === 0) return;

      let currAngle = aStart;
      const span = aEnd - aStart;

      for (const node of nodes) {
        const nodeAngle = (node.reads / subtotal) * span;
        const a0 = currAngle;
        const a1 = currAngle + nodeAngle;
        currAngle = a1;

        // reads that halted at this node
        const haltedReads = node.stopsHere.reduce((s, v) => s + v.asv.reads, 0);
        const haltedShare = node.reads > 0 ? haltedReads / node.reads : 0;

        const r0 = R_IN + depth * RING_W;
        const r1 = r0 + RING_W - 2;

        result.push({
          key: node.key,
          name: node.name,
          rankName: ranks[node.rankIdx] || 'Rank',
          rankIdx: node.rankIdx,
          reads: node.reads,
          haltedReads,
          haltedShare,
          path: node.path,
          r0,
          r1,
          a0,
          a1,
        });

        if (node.children.length > 0) {
          recurse(node.children, a0, a1, depth + 1);
        }
      }
    };

    recurse(roots, 0, 2 * Math.PI, 0);
    return result;
  }, [roots, ranks, totalReads]);

  // Convert polar coordinates to SVG path arc
  const describeArc = (r0: number, r1: number, a0: number, a1: number) => {
    // Avoid full 360 circle SVG glitch with 2-point arc
    const eps = 1e-4;
    const diff = a1 - a0;
    const endAngle = diff >= 2 * Math.PI - eps ? a0 + 2 * Math.PI - eps : a1;

    const x0 = r0 * Math.sin(a0);
    const y0 = -r0 * Math.cos(a0);
    const x1 = r1 * Math.sin(a0);
    const y1 = -r1 * Math.cos(a0);

    const x2 = r1 * Math.sin(endAngle);
    const y2 = -r1 * Math.cos(endAngle);
    const x3 = r0 * Math.sin(endAngle);
    const y3 = -r0 * Math.cos(endAngle);

    const largeArc = endAngle - a0 > Math.PI ? 1 : 0;

    return `M ${x0.toFixed(2)} ${y0.toFixed(2)}
            L ${x1.toFixed(2)} ${y1.toFixed(2)}
            A ${r1} ${r1} 0 ${largeArc} 1 ${x2.toFixed(2)} ${y2.toFixed(2)}
            L ${x3.toFixed(2)} ${y3.toFixed(2)}
            A ${r0} ${r0} 0 ${largeArc} 0 ${x0.toFixed(2)} ${y0.toFixed(2)} Z`;
  };

  // Node color: if halted descent (graceful back-off), show amber/purple highlight
  const getArcFill = (arc: SunburstArc) => {
    const isSelected = selectedPath.join('|') === arc.path.join('|');
    if (isSelected) return 'var(--accent)';

    if (arc.haltedShare > 0.4 && arc.rankIdx < ranks.length - 1) {
      // Lineage halted early (high halted share)
      return arc.haltedShare > 0.8 ? '#f59e0b' : '#a855f7'; // amber / purple
    }

    // Default Linnaean tier coloration
    const rankColors = ['#0f766e', '#0284c7', '#2563eb', '#4f46e5', '#7c3aed', '#9333ea', '#c026d3'];
    return rankColors[arc.rankIdx % rankColors.length];
  };

  const handleArcClick = (arc: SunburstArc) => {
    setSelectedPath(arc.path);
    onSelectTaxon({ taxon: arc.path, taxonExact: false });
  };

  const W = 460;
  const H = 400;

  return (
    <div className="flow-container">
      <div className="flow-head">
        <div>
          <h4>Linnaean Descent Sunburst (Read Flow &amp; Graceful Back-Off)</h4>
          <p className="muted small">
            Radial lineage conservation: inner ring is Domain, radiating to Genus/Species.
            Nodes where classification halted early (W<sub>halted</sub>) are highlighted in{' '}
            <strong style={{ color: '#d97706' }}>amber</strong> and{' '}
            <strong style={{ color: '#9333ea' }}>purple</strong>.
          </p>
        </div>
      </div>

      <div className="flow-body">
        <div className="sunburst-svg-wrap">
          <svg
            viewBox={`${-W / 2} ${-H / 2} ${W} ${H}`}
            className="chart sunburst-chart"
            role="img"
            aria-label="Linnaean lineage flow sunburst"
          >
            {/* Center circle */}
            <circle
              r={38}
              fill="var(--surface-2)"
              stroke="var(--border-strong)"
              strokeWidth={1}
              onClick={() => {
                setSelectedPath([]);
                onSelectTaxon({ taxon: null });
              }}
              style={{ cursor: 'pointer' }}
            />
            <text
              textAnchor="middle"
              y={-4}
              fontSize={10}
              fontWeight={600}
              fill="var(--ink)"
              style={{ pointerEvents: 'none' }}
            >
              Root
            </text>
            <text
              textAnchor="middle"
              y={12}
              className="mono"
              fontSize={10}
              fill="var(--ink-3)"
              style={{ pointerEvents: 'none' }}
            >
              {fmtCompact(totalReads)} r
            </text>

            {/* Sunburst Rings */}
            {arcs.map((arc) => {
              const isHovered = hoveredArc?.key === arc.key;
              return (
                <path
                  key={arc.key}
                  d={describeArc(arc.r0, arc.r1, arc.a0, arc.a1)}
                  fill={getArcFill(arc)}
                  stroke="var(--surface)"
                  strokeWidth={1}
                  opacity={isHovered ? 0.95 : 0.8}
                  style={{ cursor: 'pointer', transition: 'opacity 0.15s ease' }}
                  onMouseEnter={() => setHoveredArc(arc)}
                  onMouseLeave={() => setHoveredArc(null)}
                  onClick={() => handleArcClick(arc)}
                >
                  <title>
                    {`${arc.rankName}: ${arc.name}\nReads: ${fmtInt(arc.reads)} (${fmtPct(
                      (arc.reads / totalReads) * 100
                    )})\nHalted early: ${fmtInt(arc.haltedReads)} reads (${Math.round(arc.haltedShare * 100)}%)`}
                  </title>
                </path>
              );
            })}
          </svg>
        </div>

        {/* Dynamic Detail Card */}
        <div className="flow-details">
          {hoveredArc ? (
            <div className="flow-card">
              <span className="eyebrow">{hoveredArc.rankName}</span>
              <h4 className="flow-taxon-title">{hoveredArc.name}</h4>
              <div className="kv" style={{ marginTop: 8 }}>
                <dt>Conserved Read Abundance</dt>
                <dd className="mono">
                  <strong>{fmtInt(hoveredArc.reads)}</strong> reads ({fmtPct((hoveredArc.reads / totalReads) * 100)})
                </dd>
                <dt>Graceful Back-off Halted Reads (W<sub>halted</sub>)</dt>
                <dd className="mono">
                  {fmtInt(hoveredArc.haltedReads)} reads ({Math.round(hoveredArc.haltedShare * 100)}% of branch)
                </dd>
                <dt>Lineage Path</dt>
                <dd className="small muted mono">{hoveredArc.path.join(' › ')}</dd>
              </div>
              <button
                type="button"
                className="button primary small"
                style={{ marginTop: 8 }}
                onClick={() => handleArcClick(hoveredArc)}
              >
                Filter table by {hoveredArc.name} →
              </button>
            </div>
          ) : (
            <div className="flow-card placeholder muted">
              <p>Hover or click any taxonomic ring segment to view descent conservation and early halt breakdown.</p>
              <div className="sunburst-legend small">
                <div className="legend-row">
                  <span className="swatch" style={{ background: '#2563eb' }} />
                  <span>Normal Linnaean Descent</span>
                </div>
                <div className="legend-row">
                  <span className="swatch" style={{ background: '#f59e0b' }} />
                  <span>&gt;80% Halted Descent (Back-off)</span>
                </div>
                <div className="legend-row">
                  <span className="swatch" style={{ background: '#a855f7' }} />
                  <span>40–80% Halted Descent</span>
                </div>
              </div>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
