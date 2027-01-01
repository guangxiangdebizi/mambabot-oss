// Plan usage is in percentage points, never in tokens. Rank by the tightest
// window after the forecast, with a separate class for uncalibrated plans.
const HOUR = 60;
const WEEK = 7 * 24 * HOUR;
const label = (mins) => mins === WEEK ? '周' : mins % HOUR ? mins + '分钟' : mins / HOUR + '小时';
const points = (n) => Number(n.toFixed(2)) + '%';

export function freshPlan(view, now, maxAgeMs) {
  if (!view?.available || view.failed || view.stale || !view.limits?.length) return false;
  const sizes = new Set();
  for (const w of view.limits) {
    const age = now - Date.parse(w.at);
    if (w.wasReset || !(age >= 0 && age <= maxAgeMs)
      || (w.resetsAt && !(Date.parse(w.resetsAt) > now))
      || !Number.isSafeInteger(w.windowMins) || w.windowMins <= 0 || sizes.has(w.windowMins)
      || !Number.isFinite(w.percent) || w.percent < 0 || w.percent > 100) return false;
    sizes.add(w.windowMins);
  }
  // A partial event is not proof of a single-window plan.
  return (sizes.has(5 * HOUR) && sizes.has(WEEK)) || view.limits.every(w => w.at === view.wholeAt);
}

export function assessPlan(view, budget) {
  const windows = view.limits.map(({ windowMins, percent, exhausted, resetsAt }) => {
    const forecast = budget.windows.find(w => w.windowMins === windowMins);
    const left = exhausted ? 0 : 100 - percent;
    return { windowMins, left, resetsAt, forecast };
  });
  const exhausted = windows.some(w => !w.left);
  const short = windows.some(w => w.forecast && w.left < w.forecast.percent);
  return {
    windows, exhausted, short,
    calibrated: windows.every(w => w.forecast),
    spare: Math.min(...windows.map(w => w.left - (w.forecast?.percent ?? 0))),
    totalLeft: windows.reduce((sum, w) => sum + w.left, 0) / windows.length,
  };
}

export const byRoom = (a, b) => Number(b.calibrated) - Number(a.calibrated)
  || b.spare - a.spare || b.totalLeft - a.totalLeft;

export function decisionText({ name, budget, windows }) {
  const tokenText = budget.tokens == null ? budget.incomplete?.tokens
    ? '仅供参考：需人工处理的 ' + budget.incomplete.samples + ' 次执行 P90 为 ' + budget.incomplete.tokens.toLocaleString('en-US') + ' tokens（含缓存）'
    : '暂无可比用量' : '历史 P90 约 ' + budget.tokens.toLocaleString('en-US')
    + ' tokens（含缓存，' + budget.samples + ' 次）';
  const windowText = windows.map(({ windowMins, left, forecast }) => label(windowMins) + '剩余 ' + points(left)
    + (forecast ? '，预计用 ' + points(forecast.percent) + '（' + forecast.samples + ' 次）' : ''));
  if (!windows.some(w => w.forecast)) windowText.push('按余量选择');
  return ['账号池选用 ' + name, ...windowText, tokenText].join('；') + '。';
}
