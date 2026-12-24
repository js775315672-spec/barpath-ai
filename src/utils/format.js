/**
 * Strict measurement formatting utilities.
 * Rule: unmeasured, null, undefined, NaN, or non-finite values MUST render as "—".
 */

export function isValidNumber(val) {
  return typeof val === 'number' && Number.isFinite(val);
}

export function fmtNum(val, digits = 2) {
  if (!isValidNumber(val)) return '—';
  return val.toFixed(digits);
}

export function fmtVel(val, withUnit = true) {
  if (!isValidNumber(val)) return '—';
  return withUnit ? `${val.toFixed(2)} m/s` : val.toFixed(2);
}

export function fmtDistCm(val, withUnit = true, digits = 1) {
  if (!isValidNumber(val)) return '—';
  return withUnit ? `${val.toFixed(digits)} cm` : val.toFixed(digits);
}

export function fmtDistMm(val, withUnit = true) {
  if (!isValidNumber(val)) return '—';
  return withUnit ? `${Math.round(val)} mm` : String(Math.round(val));
}

export function fmtPct(val, withUnit = true, digits = 1) {
  if (!isValidNumber(val)) return '—';
  return withUnit ? `${val.toFixed(digits)}%` : val.toFixed(digits);
}

export function fmtDeg(val, withUnit = true, digits = 1) {
  if (!isValidNumber(val)) return '—';
  return withUnit ? `${val.toFixed(digits)}°` : val.toFixed(digits);
}

export function fmtPower(val, withUnit = true) {
  if (!isValidNumber(val)) return '—';
  return withUnit ? `${Math.round(val)} W` : String(Math.round(val));
}

export function fmtTorque(val, withUnit = true) {
  if (!isValidNumber(val)) return '—';
  return withUnit ? `${Math.round(val)} N·m` : String(Math.round(val));
}

export function fmtTime(sec) {
  if (!isValidNumber(sec) || sec < 0) return '—';
  const mins = Math.floor(sec / 60);
  const rem = sec - mins * 60;
  const mm = String(mins).padStart(2, '0');
  const ss = String(Math.floor(rem)).padStart(2, '0');
  return `${mm}:${ss}`;
}

export function fmtTimePrecise(sec) {
  if (!isValidNumber(sec) || sec < 0) return '—';
  return `${sec.toFixed(2)}s`;
}

export function roundToStep(val, step = 2.5) {
  if (!isValidNumber(val)) return null;
  return Math.round(val / step) * step;
}

export function escapeHtml(str) {
  if (str === null || str === undefined) return '';
  return String(str)
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
