// A snapshot for the settings page, never an admission rule. Keep headroom for
// the host and CLI subprocesses; increase it gradually as swap fills up.
export function runAdvice({ memAvailableMb, memTotalMb, swapTotalMb, swapFreeMb, load1, cpuCount }, activeRuns) {
  const perRunMb = 400;
  const swapUsed = swapTotalMb > 0 ? 1 - swapFreeMb / swapTotalMb : 0;
  const reserveMb = Math.round(memTotalMb * (1 + swapUsed) / 10);
  const memory = activeRuns + Math.floor((memAvailableMb - reserveMb) / perRunMb);
  const cpu = activeRuns + Math.max(0, Math.floor(cpuCount - (load1 ?? 0)));
  return { perRunMb, reserveMb, suggest: Math.max(1, Math.min(memory, cpu)), reason: memory <= cpu ? 'memory' : 'cpu' };
}
