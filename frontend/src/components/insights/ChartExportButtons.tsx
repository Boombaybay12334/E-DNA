import React, { useState } from 'react';
import { exportContainerPng, exportContainerSvg } from '../../lib/chartExport';
import { IconFileCode, IconFileSpreadsheet } from '../common/icons';

interface ChartExportButtonsProps {
  containerRef: React.RefObject<HTMLDivElement | null>;
  filenameBase: string;
}

export const ChartExportButtons: React.FC<ChartExportButtonsProps> = ({
  containerRef,
  filenameBase,
}) => {
  const [busy, setBusy] = useState(false);

  const handleSvg = () => {
    exportContainerSvg(containerRef.current, filenameBase);
  };

  const handlePng = async () => {
    setBusy(true);
    try {
      await exportContainerPng(containerRef.current, filenameBase, 2);
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="inline-flex items-center gap-1.5">
      <button
        type="button"
        onClick={handleSvg}
        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 transition-colors shadow-2xs cursor-pointer"
        title="Export chart as vector SVG"
      >
        <IconFileCode className="w-3 h-3 text-indigo-600" />
        <span>Export SVG</span>
      </button>
      <button
        type="button"
        onClick={handlePng}
        disabled={busy}
        className="inline-flex items-center gap-1 px-2.5 py-1 text-[11px] font-semibold text-slate-700 bg-white border border-slate-300 rounded-lg hover:bg-slate-50 disabled:opacity-50 transition-colors shadow-2xs cursor-pointer"
        title="Export chart as high-DPI (2x) PNG"
      >
        <IconFileSpreadsheet className="w-3 h-3 text-emerald-600" />
        <span>{busy ? 'Exporting...' : 'Export PNG'}</span>
      </button>
    </div>
  );
};
