import { useState } from 'react';
import type { BetaOrdinationPayload } from '../types';
import { Section } from './bits';
import { fmtInt } from '../lib/derive';

interface Props {
  data: BetaOrdinationPayload;
}

export function SiteComparison({ data }: Props) {
  const [activeSite, setActiveSite] = useState<string | null>(null);
  const { sites, varianceExplained, dissimilarity } = data;

  // PCoA Scatter plot coordinates computation
  const W = 460;
  const H = 260;
  const pad = 44;

  const minX = Math.min(...sites.map((s) => s.pc1));
  const maxX = Math.max(...sites.map((s) => s.pc1));
  const minY = Math.min(...sites.map((s) => s.pc2));
  const maxY = Math.max(...sites.map((s) => s.pc2));

  const rangeX = Math.max(maxX - minX, 0.2);
  const rangeY = Math.max(maxY - minY, 0.2);

  const scaleX = (val: number) => pad + ((val - (minX - rangeX * 0.15)) / (rangeX * 1.3)) * (W - 2 * pad);
  const scaleY = (val: number) => H - pad - ((val - (minY - rangeY * 0.15)) / (rangeY * 1.3)) * (H - 2 * pad);

  // Heatmap color interpolation for Bray-Curtis [0.0 - 1.0]
  // 0.0 -> similar (teal/green), 1.0 -> dissimilar (purple/dark)
  const getCellColor = (d: number) => {
    // d in [0, 1]
    const r = Math.round(37 + d * (126 - 37));
    const g = Math.round(99 - d * (99 - 34));
    const b = Math.round(235 - d * (235 - 206));
    const alpha = 0.15 + d * 0.75;
    return `rgba(${r}, ${g}, ${b}, ${alpha.toFixed(2)})`;
  };

  return (
    <Section id="beta-diversity" title="Site Ordination (β-Diversity)">
      <p className="lede">
        Comparative community dissimilarity across benchmark sites computed via pairwise Bray-Curtis index and
        Principal Coordinates Analysis (PCoA / Classical MDS).
      </p>

      <div className="two-col">
        {/* PCoA Scatter Plot */}
        <div className="subsection">
          <div className="subsection-head">
            <h3>PCoA Ordination (Bray-Curtis)</h3>
            <span className="muted small">
              PC1: <strong>{varianceExplained.pc1}%</strong> · PC2: <strong>{varianceExplained.pc2}%</strong> variance
            </span>
          </div>
          <div className="chart-wrap">
            <svg
              viewBox={`0 0 ${W} ${H}`}
              className="chart"
              role="img"
              aria-label="PCoA Ordination Scatter Plot"
            >
              {/* Origin axes lines */}
              <line
                x1={pad}
                x2={W - pad}
                y1={scaleY(0)}
                y2={scaleY(0)}
                stroke="var(--border-strong)"
                strokeDasharray="3 3"
                strokeWidth={1}
              />
              <line
                x1={scaleX(0)}
                x2={scaleX(0)}
                y1={pad}
                y2={H - pad}
                stroke="var(--border-strong)"
                strokeDasharray="3 3"
                strokeWidth={1}
              />

              {/* Data points */}
              {sites.map((s) => {
                const cx = scaleX(s.pc1);
                const cy = scaleY(s.pc2);
                const isSelected = activeSite === s.site;

                return (
                  <g
                    key={s.site}
                    className="pcoa-point-group"
                    onClick={() => setActiveSite(isSelected ? null : s.site)}
                    style={{ cursor: 'pointer' }}
                  >
                    <circle
                      cx={cx}
                      cy={cy}
                      r={isSelected ? 9 : 7}
                      fill={isSelected ? 'var(--accent)' : 'var(--bar)'}
                      stroke="var(--surface)"
                      strokeWidth={2}
                      className="pcoa-point"
                    />
                    <text
                      x={cx}
                      y={cy - 12}
                      textAnchor="middle"
                      className="pcoa-label mono small"
                      fill="var(--ink)"
                      fontWeight={isSelected ? 700 : 500}
                    >
                      {s.site}
                    </text>
                  </g>
                );
              })}

              {/* Axis labels */}
              <text x={W / 2} y={H - 8} textAnchor="middle" className="tick" fill="var(--ink-3)">
                Axis 1 (PC1: {varianceExplained.pc1}%)
              </text>
              <text
                x={12}
                y={H / 2}
                textAnchor="middle"
                className="tick"
                fill="var(--ink-3)"
                transform={`rotate(-90 12 ${H / 2})`}
              >
                Axis 2 (PC2: {varianceExplained.pc2}%)
              </text>
            </svg>
            <div className="chart-readout mono small">
              {activeSite ? (
                <>
                  Selected site: <strong>{activeSite}</strong> (
                  {fmtInt(sites.find((s) => s.site === activeSite)?.totalReads ?? 0)} reads) · PC1:{' '}
                  {sites.find((s) => s.site === activeSite)?.pc1.toFixed(3)}, PC2:{' '}
                  {sites.find((s) => s.site === activeSite)?.pc2.toFixed(3)}
                </>
              ) : (
                'Click a site point or hover to inspect ordination distances'
              )}
            </div>
          </div>
        </div>

        {/* Pairwise Bray-Curtis Heatmap */}
        <div className="subsection">
          <div className="subsection-head">
            <h3>Pairwise Dissimilarity Matrix (BC)</h3>
            <span className="muted small">0.0 = identical · 1.0 = disjoint</span>
          </div>
          <div className="heatmap-wrap">
            <table className="mini-table heatmap-table">
              <thead>
                <tr>
                  <th className="small muted">Site</th>
                  {dissimilarity.sites.map((s) => (
                    <th key={s} className="small mono text-center" title={s}>
                      {s.split(' ')[0]}
                    </th>
                  ))}
                </tr>
              </thead>
              <tbody>
                {dissimilarity.sites.map((rowSite, i) => (
                  <tr
                    key={rowSite}
                    className={activeSite === rowSite ? 'row-active' : ''}
                    onClick={() => setActiveSite(activeSite === rowSite ? null : rowSite)}
                    style={{ cursor: 'pointer' }}
                  >
                    <th scope="row" className="small mono">
                      {rowSite}
                    </th>
                    {dissimilarity.matrix[i].map((dist, j) => {
                      const colSite = dissimilarity.sites[j];
                      const isSelf = i === j;
                      return (
                        <td
                          key={colSite}
                          className="num mono small text-center heatmap-cell"
                          style={{
                            backgroundColor: isSelf ? 'var(--surface-2)' : getCellColor(dist),
                            color: dist > 0.6 ? '#ffffff' : 'var(--ink)',
                            fontWeight: isSelf ? 400 : 600,
                          }}
                          title={`BC(${rowSite}, ${colSite}) = ${dist.toFixed(4)}`}
                        >
                          {dist.toFixed(2)}
                        </td>
                      );
                    })}
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
          <div className="heatmap-legend mono small muted">
            <span>Low Distance (0.0)</span>
            <div className="heatmap-gradient-bar" />
            <span>High Turnover (1.0)</span>
          </div>
        </div>
      </div>
    </Section>
  );
}
