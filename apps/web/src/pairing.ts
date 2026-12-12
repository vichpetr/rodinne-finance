import { applyChanges, MAX_OPERATIONS, type Operation } from './changes';
import { normAccount } from './rules';
import type { TenantScope } from './tenancy';

const MAX_DAYS = 3;

type Tx = {
  id: string;
  account_id: string;
  booked_at: string;
  amount: number;
  counterparty_account: string | null;
};

type OwnAccount = { id: string; key: string; tracked: number };

export type PairingResult = { pairs: number; untrackedTransfers: number; changeSetIds: string[] };

function days(a: string, b: string): number {
  return Math.abs(Date.parse(a.slice(0, 10)) - Date.parse(b.slice(0, 10))) / 86_400_000;
}

/**
 * Spáruje převody mezi vlastními účty rodiny: protiúčet je vlastní účet, opačná částka,
 * rozdíl data nejvýš 3 dny. Převod na vlastní nesledovaný účet se označí jako interní bez páru.
 */
export async function pairInternalTransfers(
  scope: TenantScope,
  userId: string | null,
): Promise<PairingResult> {
  const accounts = await scope
    .prepare(
      'SELECT id, number, bank_code, tracked FROM accounts WHERE tenant_id = ?1 AND number IS NOT NULL AND bank_code IS NOT NULL',
    )
    .all<{ id: string; number: string; bank_code: string; tracked: number }>();
  const own = new Map<string, OwnAccount>(
    accounts.results.map((a) => {
      const key = normAccount(`${a.number}/${a.bank_code}`);
      return [key, { id: a.id, key, tracked: a.tracked }];
    }),
  );
  if (own.size === 0) return { pairs: 0, untrackedTransfers: 0, changeSetIds: [] };

  const txs = await scope
    .prepare(
      `SELECT id, account_id, booked_at, amount, counterparty_account FROM transactions
       WHERE tenant_id = ?1 AND pair_id IS NULL AND counterparty_account IS NOT NULL
         AND (classified_by IS NULL OR classified_by <> 'user')
       ORDER BY booked_at, id`,
    )
    .all<Tx>();

  const candidates = txs.results
    .map((tx) => ({ tx, target: own.get(normAccount(tx.counterparty_account)) }))
    .filter(
      (c): c is { tx: Tx; target: OwnAccount } =>
        c.target !== undefined && c.target.id !== c.tx.account_id,
    );

  const ops: Operation[] = [];
  const used = new Set<string>();
  let pairs = 0;
  let untracked = 0;
  for (const { tx, target } of candidates) {
    if (used.has(tx.id)) continue;
    if (!target.tracked) {
      used.add(tx.id);
      untracked++;
      ops.push({
        action: 'update',
        entity: 'transactions',
        id: tx.id,
        values: { type: 'internal_transfer' },
      });
      continue;
    }
    const match = candidates
      .filter(
        (o) =>
          !used.has(o.tx.id) &&
          o.tx.id !== tx.id &&
          o.tx.account_id === target.id &&
          own.get(normAccount(o.tx.counterparty_account))?.id === tx.account_id &&
          o.tx.amount === -tx.amount &&
          days(o.tx.booked_at, tx.booked_at) <= MAX_DAYS,
      )
      .sort((a, b) => days(a.tx.booked_at, tx.booked_at) - days(b.tx.booked_at, tx.booked_at))[0];
    if (!match) continue;
    const pairId = crypto.randomUUID();
    used.add(tx.id);
    used.add(match.tx.id);
    pairs++;
    for (const id of [tx.id, match.tx.id]) {
      ops.push({
        action: 'update',
        entity: 'transactions',
        id,
        values: { type: 'internal_transfer', pair_id: pairId },
      });
    }
  }

  const changeSetIds: string[] = [];
  for (let i = 0; i < ops.length; i += MAX_OPERATIONS) {
    changeSetIds.push(
      await applyChanges(
        scope,
        { source: 'system', userId, description: 'Párování interních převodů' },
        ops.slice(i, i + MAX_OPERATIONS),
      ),
    );
  }
  return { pairs, untrackedTransfers: untracked, changeSetIds };
}
