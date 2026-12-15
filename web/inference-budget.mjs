export const MICROS_PER_FLOP = 1_000_000;
const RAW_PER_MICRO = 10n ** 12n;
const RAW_PER_FLOP = 10n ** 18n;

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

export function formatFlopRaw(raw) {
  const value = BigInt(raw);
  const fraction = String(value % RAW_PER_FLOP).padStart(18, '0').replace(/0+$/, '');
  return String(value / RAW_PER_FLOP) + (fraction ? '.' + fraction : '');
}

export async function availableEscrow(free, reserve, minimum, openingFee, recoveryFee) {
  if (free < reserve + minimum) return 0n;
  const available = free - reserve - recoveryFee;
  if (available < minimum) return 0n;
  let escrow = available - await openingFee(available);
  if (escrow >= minimum) {
    const verifiedFee = await openingFee(escrow);
    if (escrow + verifiedFee > available) escrow = available - verifiedFee;
    if (escrow >= minimum) return escrow;
  }
  return minimum + await openingFee(minimum) <= available ? minimum : 0n;
}

export function walletFloors(account, deposit) {
  // Match the SDK's balance rules for the entry fee and the escrow transfer.
  const free = BigInt(account.data.free.toString());
  const locked = BigInt(account.data.frozen.toString()) - BigInt(account.data.reserved.toString());
  const frozen = locked > 0n ? locked : 0n;
  const ed = BigInt(deposit.toString());
  const feeFloor = frozen > ed ? frozen : ed;
  const escrowFloor = account.consumers.isZero() || account.providers.gtn(1) ? frozen : feeFloor;
  return { free, feeFloor, escrowFloor };
}

export function describeEscrow(route, balance, minimum, escrow, fee) {
  return { route, balance: String(balance), minimum: String(minimum), escrow: String(escrow), fee: String(fee) };
}
