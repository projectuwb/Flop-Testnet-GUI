export const MICROS_PER_FLOP = 1_000_000;
const RAW_PER_MICRO = 10n ** 12n;

export function flopMicros(value) {
  if (typeof value === 'number') {
    if (!Number.isFinite(value) || Number(value.toFixed(6)) !== value) return NaN;
    value = value.toFixed(6);
  }
  if (typeof value !== 'string' || !/^\d{1,9}(\.\d{1,6})?$/.test(value)) return NaN;
  const [whole, fraction = ''] = value.split('.');
  return Number(whole) * MICROS_PER_FLOP + Number(fraction.padEnd(6, '0'));
}

export function flopRaw(value) {
  const micros = flopMicros(value);
  if (!Number.isSafeInteger(micros) || micros <= 0) throw new Error('Invalid test FLOP limit.');
  return BigInt(micros) * RAW_PER_MICRO;
}
