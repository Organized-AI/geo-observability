// Failed and skipped jobs are terminal too; neither should leave the UI polling forever.
export function passProgress(p) {
  const total = p.total || 0;
  const finished = (p.done || 0) + (p.failed || 0) + (p.skipped || 0);
  return {
    total,
    percent: total ? Math.min(100, Math.round(finished / total * 100)) : 0,
    complete: total > 0 && finished >= total && !p.running,
  };
}
