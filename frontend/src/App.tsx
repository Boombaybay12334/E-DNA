import { useState, useMemo, useEffect, useRef } from 'react';
import type { AppView, ClassificationResult, SequenceRecord } from './types/contract';
import {
  fetchSyntheticFixture,
  fetchRunsList,
  fetchRunDetail,
  fetchRunSequences,
  fetchRunClassificationResult,
  reapplyThresholdToResult,
  deleteAnalysisRun,
  createUnclassifiedResultFromRun,
} from './lib/api';
import { AppHeader } from './components/layout/AppHeader';
import { AppSidebar } from './components/layout/AppSidebar';
import { OverviewDashboard } from './components/dashboard/OverviewDashboard';
import { ResultsTable } from './components/results/ResultsTable';
import { UploadView } from './components/upload/UploadView';
import { CommunityInsightsView } from './components/insights/CommunityInsightsView';
import { BiodiversityDashboard } from './components/insights/BiodiversityDashboard';
import { SequenceDetailDrawer } from './components/results/SequenceDetailDrawer';
import { RunMetadataModal } from './components/metadata/RunMetadataModal';
import { MethodGuideModal } from './components/common/MethodGuideModal';
import {
  IconAlertTriangle,
  IconDna,
  IconRefreshCw,
  IconSparkles,
  IconUploadCloud,
} from './components/common/icons';

export function App() {
  // Available runs loaded from persistent backend database (Supabase / SQLite)
  const [runs, setRuns] = useState<ClassificationResult[]>([]);

  // Selected run ID
  const [activeRunId, setActiveRunId] = useState<string>('');

  // Active view state (defaults to upload when no persistent runs exist yet)
  const [currentView, setCurrentView] = useState<AppView>('upload');

  // Active threshold tau
  const [tau, setTau] = useState<number>(0.60);

  // Loading and error states
  const [isLoadingRuns, setIsLoadingRuns] = useState<boolean>(true);
  const [isReapplyingThreshold, setIsReapplyingThreshold] = useState<boolean>(false);
  const [apiError, setApiError] = useState<string | null>(null);

  // Selected sequence for detail drawer
  const [selectedSequence, setSelectedSequence] = useState<SequenceRecord | null>(null);

  // Modal states
  const [isMetadataOpen, setIsMetadataOpen] = useState<boolean>(false);
  const [isMethodGuideOpen, setIsMethodGuideOpen] = useState<boolean>(false);
  const [isMobileNavOpen, setIsMobileNavOpen] = useState<boolean>(false);

  // Load real persistent classification results and runs from backend on mount
  useEffect(() => {
    let isMounted = true;

    async function loadBackendData() {
      setIsLoadingRuns(true);
      setApiError(null);

      try {
        const loadedRuns: ClassificationResult[] = [];
        const runList = await fetchRunsList(50, 0);

        for (const item of runList.items) {
          if (item.classification_status === 'completed') {
            try {
              const attached = await fetchRunClassificationResult(item.run_id);
              loadedRuns.push(attached);
            } catch {
              // Skip runs whose results payload could not be retrieved
            }
          } else {
            try {
              const detail = await fetchRunDetail(item.run_id);
              const seqs = await fetchRunSequences(item.run_id, 200, 0);
              const unclassified = createUnclassifiedResultFromRun(
                detail,
                seqs.sequences || seqs.items || []
              );
              loadedRuns.push(unclassified);
            } catch (detailErr) {
              console.warn(`Could not load unclassified run '${item.run_id}':`, detailErr);
            }
          }
        }

        if (isMounted) {
          setRuns(loadedRuns);
          if (loadedRuns.length > 0) {
            setActiveRunId(loadedRuns[0].run.run_id);
            setTau(loadedRuns[0].run.threshold.tau);
            setCurrentView('results');
          } else {
            setActiveRunId('');
            setCurrentView('upload');
          }
        }
      } catch (err: unknown) {
        console.error('Failed to load runs from backend:', err);
        if (isMounted) {
          setRuns([]);
          setActiveRunId('');
          setCurrentView('upload');
          setApiError(
            err instanceof Error
              ? `Backend connection issue: ${err.message}`
              : 'Backend unreachable. Please verify the API server and ngrok tunnel are running.'
          );
        }
      } finally {
        if (isMounted) {
          setIsLoadingRuns(false);
        }
      }
    }

    loadBackendData();
    return () => {
      isMounted = false;
    };
  }, []);

  // Request sequence ref to prevent threshold race conditions / stale overwrites
  const thresholdReqSeqRef = useRef<number>(0);

  // Retrieve active run from runs array
  const activeRun = useMemo(() => {
    if (runs.length === 0) return null;
    return runs.find((r) => r.run.run_id === activeRunId) || runs[0];
  }, [runs, activeRunId]);

  // Keep selectedSequence in sync with current run
  const activeSelectedSequence = useMemo(() => {
    if (!selectedSequence || !activeRun) return null;
    return activeRun.sequences.find((s: SequenceRecord) => s.id === selectedSequence.id) || selectedSequence;
  }, [activeRun, selectedSequence]);

  const handleSelectRun = (runId: string) => {
    thresholdReqSeqRef.current++;
    setIsReapplyingThreshold(false);
    setActiveRunId(runId);
    setSelectedSequence(null);
    const chosen = runs.find((r) => r.run.run_id === runId);
    if (chosen) {
      setTau(chosen.run.threshold.tau);
    }
  };

  const handleRunCreated = (newRun: ClassificationResult) => {
    setRuns((prev) => [newRun, ...prev.filter((r) => r.run.run_id !== newRun.run.run_id)]);
    setActiveRunId(newRun.run.run_id);
    setTau(newRun.run.threshold.tau);
    setCurrentView('results');
  };

  // Optional on-demand synthetic fixture preview from backend GET /api/results/fixture
  const handleLoadExampleFixture = async () => {
    setApiError(null);
    try {
      const fixture = await fetchSyntheticFixture();
      setRuns((prev) => [fixture, ...prev.filter((r) => r.run.run_id !== fixture.run.run_id)]);
      setActiveRunId(fixture.run.run_id);
      setTau(fixture.run.threshold.tau);
      setCurrentView('results');
    } catch (err: unknown) {
      setApiError(err instanceof Error ? err.message : 'Failed to load synthetic fixture.');
    }
  };

  // Reapply threshold strictly through backend API with race condition protection
  const handleThresholdChange = async (newTau: number) => {
    setTau(newTau);
    if (!activeRun) return;

    const reqId = ++thresholdReqSeqRef.current;
    setIsReapplyingThreshold(true);
    setApiError(null);

    try {
      const updatedRun = await reapplyThresholdToResult(activeRun, newTau, activeRun.run.run_id);
      if (reqId === thresholdReqSeqRef.current) {
        setRuns((prev) =>
          prev.map((r) => (r.run.run_id === activeRun.run.run_id ? updatedRun : r))
        );
      }
    } catch (err: unknown) {
      if (reqId === thresholdReqSeqRef.current) {
        const msg = err instanceof Error ? err.message : String(err);
        setApiError(`Failed to reapply threshold via backend API: ${msg}`);
      }
    } finally {
      if (reqId === thresholdReqSeqRef.current) {
        setIsReapplyingThreshold(false);
      }
    }
  };

  // Delete persistent run and switch to remaining run
  const handleDeleteRun = async (runId: string) => {
    const target = runs.find((r) => r.run.run_id === runId);
    if (!target) return;
    if (target.is_synthetic || runId === '18s-example-run-001' || runId === 'example-run-0001') {
      setRuns((prev) => {
        const remaining = prev.filter((r) => r.run.run_id !== runId);
        if (activeRunId === runId) {
          setActiveRunId(remaining[0]?.run.run_id || '');
          if (remaining[0]) setTau(remaining[0].run.threshold.tau);
          setSelectedSequence(null);
        }
        return remaining;
      });
      return;
    }

    try {
      await deleteAnalysisRun(runId);
      setRuns((prev) => {
        const remaining = prev.filter((r) => r.run.run_id !== runId);
        if (activeRunId === runId) {
          if (remaining.length > 0) {
            setActiveRunId(remaining[0].run.run_id);
            setTau(remaining[0].run.threshold.tau);
          } else {
            setActiveRunId('');
            setCurrentView('upload');
          }
          setSelectedSequence(null);
        }
        return remaining;
      });
    } catch (err: unknown) {
      const msg = err instanceof Error ? err.message : String(err);
      setApiError(`Failed to delete run '${runId}': ${msg}`);
    }
  };

  const renderEmptyWorkspaceState = () => (
    <div className="bg-white rounded-2xl border border-slate-200/90 p-10 text-center max-w-2xl mx-auto my-8 shadow-[0_1px_3px_rgba(0,0,0,0.04)] space-y-4">
      <div className="w-12 h-12 rounded-2xl bg-teal-50 border border-teal-200 text-teal-600 flex items-center justify-center mx-auto">
        <IconDna className="w-6 h-6" />
      </div>
      <div className="space-y-1.5">
        <h2 className="text-lg font-bold text-slate-900">No Analysis Runs Yet</h2>
        <p className="text-xs text-slate-500 max-w-md mx-auto leading-relaxed">
          Upload an 18S V4 FASTA file to run RiNALMo-HierAttn classification and persist results in Supabase, or preview the Contract v1.0 example fixture.
        </p>
      </div>
      <div className="flex flex-wrap items-center justify-center gap-3 pt-2">
        <button
          onClick={() => setCurrentView('upload')}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-bold text-white bg-teal-600 hover:bg-teal-700 rounded-xl transition-colors shadow-xs cursor-pointer"
        >
          <IconUploadCloud className="w-4 h-4" />
          <span>Upload &amp; Analyze FASTA</span>
        </button>
        <button
          onClick={handleLoadExampleFixture}
          className="inline-flex items-center gap-2 px-4 py-2 text-xs font-semibold text-slate-700 bg-slate-50 hover:bg-slate-100 border border-slate-200 rounded-xl transition-colors cursor-pointer"
        >
          <IconSparkles className="w-4 h-4 text-amber-600" />
          <span>Preview Example Fixture</span>
        </button>
      </div>
    </div>
  );

  return (
    <div className="h-screen bg-slate-50 text-slate-800 flex flex-col font-sans antialiased overflow-hidden">
      {/* Top Application Header */}
      <AppHeader
        currentRun={activeRun}
        allRuns={runs}
        onSelectRun={handleSelectRun}
        onOpenMetadata={() => setIsMetadataOpen(true)}
        onOpenMethodGuide={() => setIsMethodGuideOpen(true)}
        tau={tau}
        onToggleMobileNav={() => setIsMobileNavOpen((prev) => !prev)}
      />

      {/* Main Layout Area */}
      <div className="flex-1 flex overflow-hidden relative">
        {/* Navigation Sidebar */}
        <AppSidebar
          currentView={currentView}
          onNavigate={(view) => {
            setCurrentView(view);
            setSelectedSequence(null);
            setIsMobileNavOpen(false);
          }}
          run={activeRun?.run ?? null}
          isOpenMobile={isMobileNavOpen}
          onCloseMobile={() => setIsMobileNavOpen(false)}
        />

        {/* Content View Container */}
        <main className="flex-1 overflow-y-auto p-6 md:p-8">
          <div className="max-w-7xl mx-auto space-y-4">
            {/* API Warning / Error banner if any */}
            {apiError && (
              <div
                role="alert"
                className="bg-amber-50 border border-amber-200 text-amber-900 rounded-xl p-3.5 text-xs flex items-center justify-between gap-3 shadow-2xs"
              >
                <div className="flex items-center gap-2">
                  <IconAlertTriangle className="w-4 h-4 text-amber-600 shrink-0" />
                  <span>{apiError}</span>
                </div>
                <button
                  onClick={() => setApiError(null)}
                  className="text-amber-700 hover:text-amber-900 font-semibold cursor-pointer"
                >
                  Dismiss
                </button>
              </div>
            )}

            {isLoadingRuns ? (
              <div className="py-24 text-center space-y-3">
                <IconRefreshCw className="w-8 h-8 text-teal-600 animate-spin mx-auto" />
                <p className="text-sm font-semibold text-slate-700">
                  Loading saved runs from backend...
                </p>
                <p className="text-xs text-slate-400">Connecting to eDNA Explorer FastAPI service</p>
              </div>
            ) : (
              <>
                {currentView === 'overview' &&
                  (activeRun ? (
                    <OverviewDashboard
                      result={activeRun}
                      allRuns={runs}
                      onSelectRun={handleSelectRun}
                      onNavigateToUpload={() => setCurrentView('upload')}
                      onNavigateToResults={() => setCurrentView('results')}
                      tau={tau}
                    />
                  ) : (
                    renderEmptyWorkspaceState()
                  ))}

                {currentView === 'results' &&
                  (activeRun ? (
                    <ResultsTable
                      result={activeRun}
                      tau={tau}
                      onThresholdChange={handleThresholdChange}
                      onSelectSequence={setSelectedSequence}
                      selectedSequenceId={activeSelectedSequence?.id}
                      isReapplyingThreshold={isReapplyingThreshold}
                    />
                  ) : (
                    renderEmptyWorkspaceState()
                  ))}

                {currentView === 'upload' && (
                  <UploadView
                    onRunCreated={handleRunCreated}
                    defaultTau={tau}
                  />
                )}

                {currentView === 'insights' &&
                  (activeRun ? (
                    <CommunityInsightsView
                      result={activeRun}
                      tau={tau}
                      isReapplyingThreshold={isReapplyingThreshold}
                      onSelectSequence={setSelectedSequence}
                    />
                  ) : (
                    renderEmptyWorkspaceState()
                  ))}

                {currentView === 'biodiversity' &&
                  (activeRun ? (
                    <BiodiversityDashboard
                      result={activeRun}
                      tau={tau}
                      isReapplyingThreshold={isReapplyingThreshold}
                    />
                  ) : (
                    renderEmptyWorkspaceState()
                  ))}
              </>
            )}
          </div>
        </main>
      </div>

      {/* Sequence Detail Slide-out Drawer */}
      {activeRun && (
        <SequenceDetailDrawer
          sequence={activeSelectedSequence}
          run={activeRun.run}
          tau={tau}
          onClose={() => setSelectedSequence(null)}
        />
      )}

      {/* Run Audit / Metadata Modal */}
      {activeRun && (
        <RunMetadataModal
          isOpen={isMetadataOpen}
          onClose={() => setIsMetadataOpen(false)}
          run={activeRun.run}
          isSynthetic={activeRun.is_synthetic}
          onDeleteRun={handleDeleteRun}
        />
      )}

      {/* Method & Scientific EIA Guide Modal */}
      <MethodGuideModal
        isOpen={isMethodGuideOpen}
        onClose={() => setIsMethodGuideOpen(false)}
      />
    </div>
  );
}

export default App;
