import { applyChanges, MAX_OPERATIONS, type Operation } from './changes';
import { ownAccountIndex } from './account-identity';
import type { TenantScope } from './tenancy';
import { categoryFitsAmount } from './category-direction';

/** Největší rozdíl data dvou stran vlastního převodu ve dnech. */
export const PAIR_MAX_DAYS = 3;
/** Největší relativní rozdíl kurzu banky od ČNB u převodu mezi účty v různých měnách. */
export const PAIR_FX_TOLERANCE = 0.05;
export class PairingError extends Error {}

type Tx = {
  id: string;
  account_id: string;
  booked_at: string;
  amount: number;
  currency: string;
  amount_czk: number | null;
  counterparty_account: string | null;
  type: string | null;
  category_id: string | null;
  category_kind: string | null;
};

/** Typy, které párování nepřepisuje: převod do jiné rodiny a mimořádné pohyby mají vlastní význam. */
const KEEP_TYPES = new Set(['tenant_transfer', 'extraordinary']);

type OwnAccount = {
  id: string;
  number: string | null;
  bank_code: string | null;
  iban: string | null;
  currency: string;
  tracked: number;
};

export type PairingResult = { pairs: number; untrackedTransfers: number; changeSetIds: string[] };

function days(a: string, b: string): number {
  return Math.abs(Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) / 86_400_000;
}

function czk(tx: Tx): number | null {
  return tx.currency === 'CZK' ? tx.amount : tx.amount_czk;
}

/**
 * Relativní rozdíl protistran převodu mezi měnami přepočtených kurzem ČNB (amount_czk);
 * null, když nejde o opačné pohyby v různých měnách se známým přepočtem.
 */
function fxGap(a: Tx, b: Tx): number | null {
  if (a.currency === b.currency || Math.sign(a.amount) !== -Math.sign(b.amount)) return null;
  const x = czk(a);
  const y = czk(b);
  if (x === null || y === null || x === 0 || y === 0) return null;
  return Math.abs(Math.abs(x) - Math.abs(y)) / Math.max(Math.abs(x), Math.abs(y));
}

/** Kategorie pro vlastní převody: „interní“ pro sledované účty, „nesledovaný“ pro ostatní. */
export async function transferCategories(
  scope: TenantScope,
): Promise<{ tracked: string | null; untracked: string | null }> {
  const configured = await scope
    .prepare('SELECT id,category_id FROM category_roles WHERE tenant_id=?1 ORDER BY id')
    .all<{ id: string; category_id: string | null }>();
  if (configured.results.length)
    return {
      tracked: configured.results.find((r) => r.id === 'tracked')?.category_id ?? null,
      untracked: configured.results.find((r) => r.id === 'untracked')?.category_id ?? null,
    };
  const rows = (
    await scope
      .prepare(
        "SELECT id, name FROM categories WHERE tenant_id = ?1 AND kind = 'transfer' AND archived = 0 ORDER BY sort, name",
      )
      .all<{ id: string; name: string }>()
  ).results;
  return inferTransferRoles(rows);
}

/** Odhad rolí podle názvů pro rodinu bez category_roles; rows jsou aktivní převodové kategorie podle sort, name. */
export function inferTransferRoles(rows: { id: string; name: string }[]): {
  tracked: string | null;
  untracked: string | null;
} {
  const find = (re: RegExp) => rows.find((r) => re.test(r.name))?.id ?? null;
  const tracked = find(/intern/i) ?? rows[0]?.id ?? null;
  return { tracked, untracked: find(/nesledovan/i) ?? tracked };
}

/**
 * Označí převody mezi vlastními účty rodiny (účty všech osob v domácnosti) jako interní.
 * Pár = protiúčet je vlastní účet (i nesledovaný s nahranými pohyby), opačná částka, rozdíl data nejvýš 3 dny.
 * Mezi účty v různých měnách stačí opačné znaménko a přepočet kurzem ČNB do PAIR_FX_TOLERANCE, když je nejbližší shoda vzájemná.
 * Nulové pohyby se nepárují.
 * Převod na vlastní účet bez protějšku (nesledovaný účet, chybějící výpis) je interní bez páru.
 * Interní převod s jinou než převodovou kategorií dostane převodovou kategorii.
 */
export async function pairInternalTransfers(
  scope: TenantScope,
  userId: string | null,
): Promise<PairingResult> {
  const accounts = await scope
    .prepare(
      `SELECT id, number, bank_code, iban, currency, tracked FROM accounts
       WHERE tenant_id = ?1 AND ((number IS NOT NULL AND bank_code IS NOT NULL) OR iban IS NOT NULL)`,
    )
    .all<OwnAccount>();
  if (accounts.results.length === 0) return { pairs: 0, untrackedTransfers: 0, changeSetIds: [] };
  /** Protiúčet může být číslo/kód banky i IBAN; IBAN s více měnovými účty dá přednost měně pohybu. */
  const index = ownAccountIndex(accounts.results);
  const ownOf = (tx: Tx) => index.find(tx.counterparty_account, tx.currency);

  const txs = await scope
    .prepare(
      `SELECT t.id, t.account_id, t.booked_at, t.amount, t.currency, t.amount_czk, t.counterparty_account, t.type,
         t.category_id, c.kind AS category_kind
       FROM transactions t LEFT JOIN categories c ON c.tenant_id = t.tenant_id AND c.id = t.category_id
       WHERE t.tenant_id = ?1 AND t.counterparty_account IS NOT NULL AND t.amount <> 0
         AND (t.classified_by IS NULL OR t.classified_by <> 'user')
         AND NOT EXISTS (SELECT 1 FROM guardianship_settlements g
           WHERE g.tenant_id = t.tenant_id AND g.transaction_id = t.id)
         AND NOT EXISTS (SELECT 1 FROM transaction_splits sp WHERE sp.tenant_id = ?1 AND sp.transaction_id = t.id)
       ORDER BY t.booked_at, t.id`,
    )
    .all<Tx>();

  const categories = await transferCategories(scope);
  const directions = new Map(
    (
      await scope
        .prepare(
          'SELECT id, direction FROM categories WHERE tenant_id = ?1 AND id IN (?2, ?3)',
          categories.tracked,
          categories.untracked,
        )
        .all<{ id: string; direction: string }>()
    ).results.map((c) => [c.id, c.direction]),
  );
  const candidates = txs.results
    .map((tx) => ({ tx, targets: ownOf(tx).filter((a) => a.id !== tx.account_id) }))
    .filter((c) => c.targets.length > 0 && !KEEP_TYPES.has(c.tx.type ?? ''));
  const paired = new Set(
    (
      await scope
        .prepare('SELECT id FROM transactions WHERE tenant_id = ?1 AND pair_id IS NOT NULL')
        .all<{ id: string }>()
    ).results.map((r) => r.id),
  );

  /** Nespárované kandidáty podle účtu, aby hledání protějšku nebylo kvadratické přes celou historii. */
  const open = new Map<string, typeof candidates>();
  for (const c of candidates) {
    if (paired.has(c.tx.id)) continue;
    const list = open.get(c.tx.account_id) ?? [];
    list.push(c);
    open.set(c.tx.account_id, list);
  }

  const ops: Operation[] = [];
  const used = new Set<string>(paired);
  let pairs = 0;
  let untracked = 0;
  /** Hodnoty, které z pohybu dělají interní převod; prázdné, když už jím je. */
  const transferValues = (tx: Tx, isTracked: boolean): Record<string, unknown> => {
    const values: Record<string, unknown> = {};
    if (tx.type !== 'internal_transfer') values.type = 'internal_transfer';
    const category = isTracked ? categories.tracked : categories.untracked;
    if (
      category &&
      tx.category_kind !== 'transfer' &&
      categoryFitsAmount(directions.get(category), tx.amount)
    ) {
      values.category_id = category;
      values.rule_id = null;
    }
    return values;
  };
  const markOnly = (tx: Tx, isTracked: boolean) => {
    const values = transferValues(tx, isTracked);
    if (Object.keys(values).length > 0) {
      ops.push({ action: 'update', entity: 'transactions', id: tx.id, values });
    }
  };

  const counterparts = (tx: Tx, targetId: string) =>
    (open.get(targetId) ?? []).filter(
      (o) =>
        !used.has(o.tx.id) &&
        o.tx.id !== tx.id &&
        ownOf(o.tx).some((a) => a.id === tx.account_id) &&
        days(o.tx.booked_at, tx.booked_at) <= PAIR_MAX_DAYS,
    );
  const findMatch = (tx: Tx, targetId: string) =>
    counterparts(tx, targetId)
      .filter((o) => o.tx.currency === tx.currency && o.tx.amount === -tx.amount)
      .sort((a, b) => days(a.tx.booked_at, tx.booked_at) - days(b.tx.booked_at, tx.booked_at))[0];
  /** Převod mezi měnami: nejbližší den, pak nejbližší přepočet; jen když je volba vzájemná. */
  const bestFx = (tx: Tx, targetId: string) =>
    counterparts(tx, targetId)
      .map((o) => ({ o, gap: fxGap(tx, o.tx) }))
      .filter(
        (c): c is { o: (typeof candidates)[number]; gap: number } =>
          c.gap !== null && c.gap <= PAIR_FX_TOLERANCE,
      )
      .sort(
        (a, b) =>
          days(a.o.tx.booked_at, tx.booked_at) - days(b.o.tx.booked_at, tx.booked_at) ||
          a.gap - b.gap,
      )[0]?.o;
  const findFxMatch = (tx: Tx, targetId: string) => {
    const match = bestFx(tx, targetId);
    return match && bestFx(match.tx, tx.account_id)?.tx.id === tx.id ? match : undefined;
  };

  for (const { tx, targets } of candidates) {
    if (paired.has(tx.id)) {
      markOnly(tx, true);
      continue;
    }
    if (used.has(tx.id)) continue;
    // Protějšek se hledá i na nesledovaném účtu: může mít nahranou historii (např. zrušený účet).
    const match =
      targets.map((a) => findMatch(tx, a.id)).find(Boolean) ??
      targets.map((a) => findFxMatch(tx, a.id)).find(Boolean);
    if (!match) {
      if (targets.some((a) => a.tracked)) {
        markOnly(tx, true);
        continue;
      }
      used.add(tx.id);
      // Nesledovaný „vlastní“ účet bývá i sběrný účet pojišťovny; věcná kategorie z pravidla má přednost.
      if (tx.category_kind && tx.category_kind !== 'transfer') continue;
      if (Object.keys(transferValues(tx, false)).length > 0) untracked++;
      markOnly(tx, false);
      continue;
    }
    const pairId = crypto.randomUUID();
    used.add(tx.id);
    used.add(match.tx.id);
    pairs++;
    for (const t of [tx, match.tx]) {
      ops.push({
        action: 'update',
        entity: 'transactions',
        id: t.id,
        values: { ...transferValues(t, true), type: 'internal_transfer', pair_id: pairId },
      });
    }
  }

  const changeSetIds: string[] = [];
  for (let i = 0; i < ops.length; i += MAX_OPERATIONS) {
    try {
      changeSetIds.push(
        await applyChanges(
          scope,
          { source: 'system', userId, description: 'Převody mezi vlastními účty' },
          ops.slice(i, i + MAX_OPERATIONS),
        ),
      );
    } catch (error) {
      if (error instanceof Error && /transaction has guardianship settlement/.test(error.message))
        throw new PairingError(
          'Párování převodů se nepovedlo: pohyb se mezitím stal dorovnáním opatrovnictví. Nic se nezměnilo; zkuste to znovu.',
        );
      throw error;
    }
  }
  return { pairs, untrackedTransfers: untracked, changeSetIds };
}
