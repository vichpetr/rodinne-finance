import { escape } from '../layout';
import type { CatalogTotal } from './policy';

export const kinds: Record<string, string> = {
  income: 'Příjmová',
  expense: 'Výdajová',
  transfer: 'Převodová',
  investment: 'Investiční',
};
export const types: Record<string, string> = {
  income: 'Příjem',
  expense: 'Výdaj',
  internal_transfer: 'Vlastní převod',
  tenant_transfer: 'Převod mezi rodinami',
  investment: 'Investice',
  extraordinary: 'Mimořádný pohyb',
};
export const states: Record<string, string> = {
  proposed: 'K potvrzení',
  applied: 'Provedeno',
  rejected: 'Odmítnuto',
  reverted: 'Vráceno',
};
export const scroll = (value: string, label: string) =>
  `<div class="catalog-cell" role="region" tabindex="0" aria-label="${escape(label)}">${escape(value)}</div>`;
export const table = (label: string, header: string, rows: string) =>
  `<p class="muted">Tabulku lze posouvat vodorovně, také klávesnicí po zaměření; dlouhý obsah buněk má vlastní posuv.</p><div class="table-wrap" role="region" tabindex="0" aria-label="${escape(label)}"><table><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>`;
export function money(value: string, currency: string) {
  const n = BigInt(value),
    abs = n < 0n ? -n : n;
  return `${n < 0n ? '−' : ''}${(abs / 100n).toLocaleString('cs-CZ')},${(abs % 100n).toString().padStart(2, '0')} ${currency}`;
}
export function grouped(rows: CatalogTotal[]) {
  const result = new Map<string, CatalogTotal>();
  for (const row of rows) {
    const key = JSON.stringify([row.entity, row.currency, row.type]),
      old = result.get(key);
    result.set(key, {
      ...row,
      categoryId: null,
      count: (old?.count ?? 0) + row.count,
      amountMinorText: (
        BigInt(old?.amountMinorText ?? '0') + BigInt(row.amountMinorText)
      ).toString(),
    });
  }
  return result;
}
