import { minor } from '../mcp/read-common';
export function minorDigits(currency: string): number {
  return (
    new Intl.NumberFormat('cs-CZ', { style: 'currency', currency }).resolvedOptions()
      .maximumFractionDigits ?? 2
  );
}
export function investmentMoney(amount: number, currency: string): string {
  minor(amount);
  const digits = minorDigits(currency);
  const scale = 10n ** BigInt(digits),
    value = BigInt(amount),
    absolute = value < 0n ? -value : value;
  return `${value < 0n ? '−' : ''}${(absolute / scale).toLocaleString('cs-CZ')}${digits ? ',' + (absolute % scale).toString().padStart(digits, '0') : ''} ${currency}`;
}
