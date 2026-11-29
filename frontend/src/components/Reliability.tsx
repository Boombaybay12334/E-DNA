import type { CalibrationPoint, Report } from '../types';
import { fmtInt, fmtPct, type AsvView, type ConfidenceBand, type DivergenceBand, type Filters } from '../lib/derive';
import { BarRow, ConfidenceBadge, DivergenceBadge, Section } from './bits';

interface Props {
  report: Report;
  views: AsvView[];
  onDrill: (patch: Partial<Filters>) => void;
}

const STRONG: ConfidenceBand[] = ['high', 'moderate'];
const WEAK: ConfidenceBand[] = ['low'];
const CLOSE: DivergenceBand[] = ['low', 'medium'];
const FAR: DivergenceBand[] = ['high'];

export function Reliability({ report, views, onDrill }: Props) {
  const m = report.methods;
  const placed = views.filter((v) => v.resolution !== 'unresolved');
  const count = (conf: ConfidenceBand[], div: DivergenceBand[]) =>
    placed.filter((v) => conf.includes(v.band) && div.includes(v.divergence)).length;

  const cells = [
    { conf: STRONG, div: CLOSE, tone: 'good', title: 'Solid assignment', body: 'Supported placement, close to known references.' },
    { conf: STRONG, div: FAR, tone: 'div', title: 'Likely unrepresented', body: 'Confidently placed in a group, but far from any reference. Candidate for follow-up.' },
    { conf: WEAK, div: CLOSE, tone: 'mid', title: 'Ambiguous between relatives', body: 'Close to references that disagree. The marker can\'t separate them. Not a novelty signal.' },
    { conf: WEAK, div: FAR, tone: 'bad', title: 'Weak and distant', body: 'Little support and far from references. Treat with caution.' },
  ];
  const qcMax = report.qc[0].reads;
  const { high, moderate } = m.confidenceBands;
  const { lowMinIdentity: lo, mediumMinIdentity: med } = m.divergenceBands;

  return (
    <Section id="reliability" title="Reliability & methods">
      <div className="subsection">
        <h3>Confidence and reference divergence are different things</h3>
        <p className="muted small">
          <strong>Confidence</strong>: how sure the classifier is at the deepest supported rank.{' '}
          <strong>Reference divergence</strong>: how far the sequence is from its closest reference record.
          Counts below are ASVs placed at Domain or deeper ({fmtInt(placed.length)}). Click a cell to view them.
        </p>
        <div className="matrix" role="table" aria-label="Confidence by reference divergence">
          <div role="row" className="matrix-row">
            <span role="columnheader" />
            <span role="columnheader" className="matrix-col-h">Low / Medium divergence<br /><span className="muted small">best match ≥ {med}%</span></span>
            <span role="columnheader" className="matrix-col-h">High divergence<br /><span className="muted small">best match &lt; {med}%</span></span>
          </div>
          {[STRONG, WEAK].map((conf) => (
            <div role="row" className="matrix-row" key={conf.join()}>
              <span role="rowheader" className="matrix-row-h">
                {conf === STRONG ? 'High / Moderate confidence' : 'Low confidence'}
                <br /><span className="muted small">{conf === STRONG ? `≥ ${moderate.toFixed(2)}` : `${m.supportCutoff.toFixed(2)}–${moderate.toFixed(2)}`}</span>
              </span>
              {cells.filter((c) => c.conf === conf).map((c) => (
                <button role="cell" type="button" key={c.title} className={`matrix-cell tone-${c.tone}`}
                  onClick={() => onDrill({ conf: c.conf, div: c.div, minReads: 0 })}>
                  <strong>{c.title}</strong>
                  <span className="card-count mono">{fmtInt(count(c.conf, c.div))}</span>
                  <span className="small">{c.body}</span>
                </button>
              ))}
            </div>
          ))}
        </div>
      </div>

      <div className="two-col">
        <div className="subsection">
          <h3>How the bands are defined</h3>
          <table className="mini-table">
            <tbody>
              <tr><th scope="row"><ConfidenceBadge band="high" /></th><td>confidence ≥ {high.toFixed(2)}</td></tr>
              <tr><th scope="row"><ConfidenceBadge band="moderate" /></th><td>{moderate.toFixed(2)} – {high.toFixed(2)}</td></tr>
              <tr><th scope="row"><ConfidenceBadge band="low" /></th><td>{m.supportCutoff.toFixed(2)} – {moderate.toFixed(2)}</td></tr>
              <tr><th scope="row"><ConfidenceBadge band="unsupported" /></th><td>&lt; {m.supportCutoff.toFixed(2)}: the rank is not reported</td></tr>
              <tr><th scope="row"><DivergenceBadge band="low" /></th><td>best match ≥ {lo}% identity</td></tr>
              <tr><th scope="row"><DivergenceBadge band="medium" /></th><td>{med}% – {lo}%</td></tr>
              <tr><th scope="row"><DivergenceBadge band="high" /></th><td>&lt; {med}%</td></tr>
            </tbody>
          </table>
          <p className="muted small">
            A rank is reported only when confidence ≥ {m.supportCutoff.toFixed(2)}. Typical identity needed per rank:{' '}
            {m.ranks.map((r) => `${r} ${m.identityThresholds[r]}%`).join(' · ')}.
          </p>
        </div>

        <div className="subsection">
          <h3>Read QC</h3>
          <div className="bars">
            {report.qc.map((s) => (
              <BarRow key={s.label} label={s.label} value={s.reads} max={qcMax}
                display={`${fmtInt(s.reads)} · ${fmtPct((s.reads / qcMax) * 100, 0)}`} />
            ))}
          </div>

          <h3>Negative controls</h3>
          <table className="mini-table">
            <thead><tr><th scope="col">Control</th><th scope="col">Taxon detected</th><th scope="col" className="num">Reads</th></tr></thead>
            <tbody>
              {report.controls.map((c) => (
                <tr key={c.control + c.taxon}>
                  <td>{c.control}</td>
                  <td><button type="button" className="link" onClick={() => onDrill({ q: c.taxon, minReads: 0 })}><em>{c.taxon}</em></button></td>
                  <td className="num mono">{fmtInt(c.reads)}</td>
                </tr>
              ))}
            </tbody>
          </table>
          <p className="muted small">ASVs of these taxa carry the "CTRL" flag in results.</p>
        </div>
      </div>

      <div className="subsection">
        <h3>Methods & provenance</h3>
        <dl className="kv kv-grid">
          <div><dt>Marker</dt><dd>{m.marker}</dd></div>
          <div><dt>Primers</dt><dd>{m.primers}</dd></div>
          <div><dt>Reference DB</dt><dd>{m.referenceDb}</dd></div>
          <div><dt>Classifier</dt><dd>{m.classifier}</dd></div>
          <div><dt>Taxonomic ranks</dt><dd>{m.ranks.join(' › ')} <span className="muted small">(from the reference DB's taxonomy)</span></dd></div>
          <div><dt>Pipeline</dt><dd className="mono">{m.pipelineVersion}</dd></div>
        </dl>
      </div>

      {report.calibration && (
        <div className="subsection">
          <div className="subsection-head">
            <h3>Model Calibration &amp; ECE Evaluation</h3>
            <span className="muted small">
              Evaluated on {report.calibration.evaluationSamples} held-out validation amplicons &amp; novel clades
            </span>
          </div>

          <div className="two-col" style={{ marginTop: 12 }}>
            <div>
              <div className="calibration-kpis">
                <div className="calib-kpi-card tone-good">
                  <span className="kpi-title">Expected Calibration Error (ECE)</span>
                  <span className="kpi-val mono">{report.calibration.eceScore.toFixed(3)}</span>
                  <span className="kpi-sub muted small">Target: &lt; 0.050 (Well-calibrated probabilities)</span>
                </div>
                <div className="calib-kpi-card tone-mid">
                  <span className="kpi-title">Over-Classification (E<sub>over</sub>)</span>
                  <span className="kpi-val mono">{(report.calibration.overClassificationRate * 100).toFixed(1)}%</span>
                  <span className="kpi-sub muted small">
                    vs. closed-world baseline: {(report.calibration.baselineOverClassificationRate * 100).toFixed(0)}%
                  </span>
                </div>
              </div>

              <p className="muted small" style={{ marginTop: 12 }}>
                <strong>Reliability Diagram Interpretation:</strong> A perfectly calibrated classifier follows the
                dashed diagonal y = x (confidence matches observed accuracy). Points below the diagonal indicate
                overconfidence; points above indicate underconfidence.
              </p>
            </div>

            <div className="chart-wrap">
              <CalibrationDiagram points={report.calibration.curvePoints} />
            </div>
          </div>
        </div>
      )}
    </Section>
  );
}

function CalibrationDiagram({ points }: { points: CalibrationPoint[] }) {
  const W = 320;
  const H = 220;
  const pad = 36;

  const scale = (val: number) => pad + val * (W - 2 * pad);
  const scaleY = (val: number) => H - pad - val * (H - 2 * pad);

  return (
    <svg viewBox={`0 0 ${W} ${H}`} className="chart" role="img" aria-label="Reliability Calibration Curve">
      {/* Grid */}
      {[0, 0.25, 0.5, 0.75, 1.0].map((t) => (
        <g key={t}>
          <line x1={pad} x2={W - pad} y1={scaleY(t)} y2={scaleY(t)} stroke="var(--border)" strokeWidth={1} />
          <line x1={scale(t)} x2={scale(t)} y1={pad} y2={H - pad} stroke="var(--border)" strokeWidth={1} />
          <text x={pad - 6} y={scaleY(t) + 4} textAnchor="end" className="tick mono small" fill="var(--ink-3)">
            {t.toFixed(2)}
          </text>
          <text x={scale(t)} y={H - pad + 14} textAnchor="middle" className="tick mono small" fill="var(--ink-3)">
            {t.toFixed(2)}
          </text>
        </g>
      ))}

      {/* Ideal diagonal y = x */}
      <line
        x1={scale(0)}
        y1={scaleY(0)}
        x2={scale(1)}
        y2={scaleY(1)}
        stroke="var(--border-strong)"
        strokeDasharray="4 4"
        strokeWidth={1.5}
      />

      {/* Calibration binned bars / gaps */}
      {points.map((p: CalibrationPoint) => {
        const x = scale(p.binCenter);
        const yConf = scaleY(p.meanConfidence);
        const yAcc = scaleY(p.empiricalAccuracy);
        return (
          <g key={p.binRange}>
            <line x1={x} x2={x} y1={yConf} y2={yAcc} stroke="rgba(239, 68, 68, 0.6)" strokeWidth={3} />
            <circle cx={x} cy={yAcc} r={4.5} fill="var(--accent)" stroke="var(--surface)" strokeWidth={1.5}>
              <title>{`Bin: ${p.binRange}\nConf: ${(p.meanConfidence * 100).toFixed(1)}%\nAcc: ${(p.empiricalAccuracy * 100).toFixed(1)}%\nSamples: ${p.count}`}</title>
            </circle>
          </g>
        );
      })}

      {/* Axis titles */}
      <text x={W / 2} y={H - 4} textAnchor="middle" className="tick small" fill="var(--ink-2)">
        Mean Predicted Confidence
      </text>
      <text
        x={10}
        y={H / 2}
        textAnchor="middle"
        className="tick small"
        fill="var(--ink-2)"
        transform={`rotate(-90 10 ${H / 2})`}
      >
        Empirical Accuracy
      </text>
    </svg>
  );
}
