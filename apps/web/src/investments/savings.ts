import type { TenantScope } from '../tenancy';
import { escape, formatDate } from '../layout';
import { isStale, STALE_BALANCE_DAYS } from '../envelopes/compute';
import { money, unit } from './dashboard-view';
import { convertMinor, type FxRate } from '../networth/compute';

/*
 * Spořicí účty v přehledu investic: jedna položka se součtem zůstatků bankovních účtů druhu `savings`
 * z posledního výpisu (stejné pravidlo jako obálky a čisté jmění). Produkty s typem „spoření“ z tabulek
 * se v portfoliu nahrazují touto položkou; nejde o výnos ani o investiční tok.
 */

export type SavingsAccount = {
  id: string;
  name: string;
  currency: string;
  personName: string | null;
  balanceMinor: number | null;
  asOf: string | null;
  verification: 'verified' | 'unverified' | 'missing';
  stale: boolean;
};

export type SavingsTotal = {
  currency: string;
  knownMinor: number;
  accounts: number;
  missing: number;
  stale: number;
  oldestDate: string | null;
  newestDate: string | null;
};

const SAVINGS_SQL = `SELECT a.id, a.name, a.currency, p.name AS person_name,
    s.closing_balance AS balance, substr(s.period_to, 1, 10) AS as_of,
    CASE WHEN s.id IS NULL THEN 'missing'
      WHEN s.status = 'imported' AND s.opening_balance IS NOT NULL AND s.balance_difference = 0 THEN 'verified'
      ELSE 'unverified' END AS verification
  FROM accounts a
  LEFT JOIN persons p ON p.tenant_id = ?1 AND p.id = a.owner_person_id
  LEFT JOIN statements s ON s.tenant_id = ?1 AND s.id = (
    SELECT s2.id FROM statements s2 WHERE s2.tenant_id = ?1 AND s2.account_id = a.id
      AND s2.closing_balance IS NOT NULL AND s2.period_to IS NOT NULL AND s2.status IN ('imported', 'needs_review')
      AND substr(s2.period_to, 1, 10) <= ?2
    ORDER BY s2.period_to DESC, s2.processed_at DESC, s2.id LIMIT 1)
  WHERE a.tenant_id = ?1 AND a.kind = 'savings' AND (a.closed_at IS NULL OR a.closed_at > ?2)
  ORDER BY a.currency, a.name, a.id`;

/** Otevřené spořicí účty rodiny se zůstatkem posledního výpisu k `date`. Bankovní údaj, proto jen se čtením pohybů. */
export async function savingsAccounts(scope: TenantScope, date: string): Promise<SavingsAccount[]> {
  scope.require('transactions', 'read');
  const rows = await scope.prepare(SAVINGS_SQL, date).all<{
    id: string;
    name: string;
    currency: string;
    person_name: string | null;
    balance: number | null;
    as_of: string | null;
    verification: SavingsAccount['verification'];
  }>();
  return rows.results.map((r) => ({
    id: r.id,
    name: r.name,
    currency: r.currency,
    personName: r.person_name,
    balanceMinor: r.balance,
    asOf: r.as_of,
    verification: r.verification,
    stale: r.as_of !== null && isStale(r.as_of, date),
  }));
}

/** Součet po měnách jen ze známých zůstatků; účet bez výpisu je neznámý, ne nula. */
export function savingsTotals(accounts: SavingsAccount[]): SavingsTotal[] {
  const byCurrency = new Map<string, SavingsTotal>();
  for (const a of accounts) {
    const t = byCurrency.get(a.currency) ?? {
      currency: a.currency,
      knownMinor: 0,
      accounts: 0,
      missing: 0,
      stale: 0,
      oldestDate: null,
      newestDate: null,
    };
    t.accounts++;
    if (a.balanceMinor === null || a.asOf === null) t.missing++;
    else {
      t.knownMinor += a.balanceMinor;
      if (a.stale) t.stale++;
      if (t.oldestDate === null || a.asOf < t.oldestDate) t.oldestDate = a.asOf;
      if (t.newestDate === null || a.asOf > t.newestDate) t.newestDate = a.asOf;
    }
    byCurrency.set(a.currency, t);
  }
  return [...byCurrency.values()];
}

const VERIFICATION: Record<SavingsAccount['verification'], string> = {
  verified: 'ověřený výpis',
  unverified: 'neověřený výpis',
  missing: 'bez výpisu se zůstatkem',
};

export function savingsSection(accounts: SavingsAccount[], accountLink: (id: string) => string) {
  if (!accounts.length) return '';
  const totals = savingsTotals(accounts);
  const tiles = totals
    .map((t) => {
      const known = t.accounts - t.missing;
      const notes = [
        t.oldestDate === null
          ? ''
          : t.oldestDate === t.newestDate
            ? `k ${escape(formatDate(t.oldestDate))}`
            : `poslední výpisy, nejstarší z ${escape(formatDate(t.oldestDate))}, nejnovější z ${escape(formatDate(t.newestDate!))}`,
        `${known} z ${t.accounts} účtů`,
        t.missing ? `${t.missing} bez výpisu (neznámý zůstatek, ne nula – známý mezisoučet)` : '',
        t.stale ? `${t.stale} s výpisem starším než ${STALE_BALANCE_DAYS} dní` : '',
      ].filter(Boolean);
      return `<div class="tile${t.missing || t.stale ? ' tile-warn' : ''}"><div class="tile-label">Spořicí účty (${escape(t.currency === 'CZK' ? 'Kč' : t.currency)})</div><div class="hero">${known ? escape(money(t.knownMinor, t.currency)) : '<span class="iv-unknown">Neznámé – žádný výpis se zůstatkem</span>'}</div><div class="muted small">${notes.join('; ')}</div></div>`;
    })
    .join('');
  const rows = accounts
    .map(
      (a) =>
        `<tr><td><a href="${escape(accountLink(a.id))}">${escape(a.name)}</a></td><td>${escape(a.personName ?? '')}</td><td class="num">${a.balanceMinor === null ? 'Neznámý (není nula)' : escape(money(a.balanceMinor, a.currency))}</td><td>${a.asOf ? escape(formatDate(a.asOf)) : '–'}</td><td>${escape(VERIFICATION[a.verification])}${a.stale ? `<br><span class="muted">starší než ${STALE_BALANCE_DAYS} dní</span>` : ''}</td></tr>`,
    )
    .join('');
  return `<h2>Spořicí účty</h2><p class="muted">Součet zůstatků spořicích účtů rodiny z posledního nahraného výpisu. Započtený je v souhrnu „Investice celkem“, ne v hodnotě portfolia ani ve výnosu; úroky jsou běžné bankovní pohyby.</p><div class="tiles iv-tiles">${tiles}</div><details class="iv-data"><summary>Zobrazit účty</summary><div class="table-wrap" tabindex="0" role="region" aria-label="Spořicí účty"><table><caption class="sr-only">Spořicí účty</caption><thead><tr><th scope="col">Účet</th><th scope="col">Majitel</th><th scope="col">Zůstatek</th><th scope="col">K datu</th><th scope="col">Doklad</th></tr></thead><tbody>${rows}</tbody></table></div></details>`;
}

export type SavingsInPrimary = {
  currency: string;
  knownMinor: number;
  accounts: number;
  missingBalance: number;
  missingRate: SavingsAccount[];
};

/** Zůstatky spořicích účtů v primární měně, každý kurzem ČNB ke dni svého výpisu; bez kurzu nebo výpisu neznámé. */
export function savingsInPrimary(
  accounts: SavingsAccount[],
  primary: string,
  rates: FxRate[],
): SavingsInPrimary {
  let known = 0n;
  let missingBalance = 0;
  const missingRate: SavingsAccount[] = [];
  for (const a of accounts) {
    if (a.balanceMinor === null || a.asOf === null) {
      missingBalance++;
      continue;
    }
    const c = convertMinor(BigInt(a.balanceMinor), a.currency, primary, a.asOf, rates);
    if (c) known += c.amount;
    else missingRate.push(a);
  }
  return {
    currency: primary,
    knownMinor: Number(known),
    accounts: accounts.length,
    missingBalance,
    missingRate,
  };
}

/**
 * Souhrn výše investic: hodnota portfolia v primární měně plus spořicí účty. Jen součet dvou známých
 * mezisoučtů; neúplnost kterékoli části se přizná, výnos ani vklady se tím nemění.
 */
export function investmentsTotalSection(
  portfolio: { valueMinor: number | null; incomplete: boolean },
  savings: SavingsInPrimary,
): string {
  if (!savings.accounts) return '';
  const cur = savings.currency;
  const knownSavings = savings.accounts - savings.missingBalance - savings.missingRate.length;
  const incomplete =
    portfolio.valueMinor === null || portfolio.incomplete || knownSavings < savings.accounts;
  const total = (portfolio.valueMinor ?? 0) + savings.knownMinor;
  const notes = [
    `portfolio ${portfolio.valueMinor === null ? 'neznámé' : escape(money(portfolio.valueMinor, cur))}${portfolio.incomplete ? ' (známý mezisoučet)' : ''}`,
    `spořicí účty ${escape(money(savings.knownMinor, cur))} (${knownSavings} z ${savings.accounts} účtů)`,
    savings.missingBalance ? `${savings.missingBalance} účtů bez výpisu se zůstatkem` : '',
    savings.missingRate.length
      ? `bez kurzu ČNB: ${savings.missingRate.map((a) => `${escape(a.name)} (${escape(a.currency)})`).join(', ')}`
      : '',
    incomplete ? '<strong>neúplné – známý mezisoučet</strong>' : '',
    'spořicí účty nevstupují do výnosu ani vkladů',
  ].filter(Boolean);
  return `<h3 class="iv-currency">Investice celkem včetně spořicích účtů</h3><div class="tiles iv-tiles"><div class="tile${incomplete ? ' tile-warn' : ''}"><div class="tile-label">Celkem (${escape(unit(cur))})</div><div class="hero">${escape(money(total, cur))}</div><div class="muted small">${notes.join('; ')}</div></div></div>`;
}
