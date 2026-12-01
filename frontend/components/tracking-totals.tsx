export interface TrackingCounts {
  rawPixels: number;
  uniquePixels: number;
  automatedPixels: number;
  privacyProxyPixels?: number;
  scannerPixels?: number;
  imageProxyPixels?: number;
  filteredOpens?: number;
  estimatedOpens: number;
  rawClicks: number;
  uniqueLinks: number;
  automatedClicks: number;
  estimatedClicks: number;
}

export function TrackingTotals({ totals }: { totals?: TrackingCounts }) {
  if (!totals) return null;
  return (
    <div className="space-y-1 text-xs">
      <p title="Every tracking-pixel request, including automated ones">Opens · {totals.rawPixels} raw requests · {totals.filteredOpens ?? totals.rawPixels - totals.automatedPixels} after filtering · <strong>{totals.estimatedOpens} unique estimated opens</strong> (of {totals.uniquePixels} emails with any request)</p>
      <p className="text-slate-500">Excluded as automated: {totals.privacyProxyPixels ?? 0} Apple privacy pre-fetch · {totals.scannerPixels ?? totals.automatedPixels} scanner/prefetch{totals.imageProxyPixels ? ` · ${totals.imageProxyPixels} counted via Gmail/Yahoo image proxy` : ''}. Opens are estimates, not confirmed reads.</p>
      <p>Links · {totals.rawClicks} requests · {totals.uniqueLinks} tracked links · {totals.automatedClicks} suspected automated · {totals.estimatedClicks} estimated clicks</p>
    </div>
  );
}
