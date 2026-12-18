import type { TenantScope } from '../tenancy';
import type { PartInput, SplitTx } from './domain';
import { MAX_PARTS, SplitError } from './template';

/** Druhy položek mimo zboží, které dostanou vlastní kategorii (sleva se rozpočítá). */
export const EXTRA_KINDS = ['tip', 'delivery', 'fee', 'deposit'] as const;
export type ExtraKind = (typeof EXTRA_KINDS)[number];
export const EXTRA_LABELS: Record<ExtraKind, string> = {
  tip: 'Spropitné',
  delivery: 'Doprava',
  fee: 'Poplatky',
  deposit: 'Zálohy na obaly',
};

export type DocumentItemRow = {
  position: number;
  name: string;
  total: number;
  currency: string;
  kind: string;
};
export type DocumentSplitInput = {
  documentId: string;
  /** Kategorie zboží podle pořadí položky. */
  itemCategories: Map<number, string>;
  kindCategories: Partial<Record<ExtraKind, string>>;
};

/** Doklady s položkami aktivně vázané na pohyb, s položkami v pořadí. */
export async function linkedDocumentItems(scope: TenantScope, txId: string) {
  const rows = await scope
    .prepare(
      `SELECT d.id AS documentId,d.name AS documentName,i.position,i.name,i.total,i.currency,i.kind
       FROM document_links l JOIN documents d ON d.tenant_id=l.tenant_id AND d.id=l.document_id
       JOIN document_items i ON i.tenant_id=d.tenant_id AND i.document_id=d.id
       WHERE l.tenant_id=?1 AND l.transaction_id=?2 AND l.active=1 ORDER BY d.name,d.id,i.position`,
      txId,
    )
    .all<DocumentItemRow & { documentId: string; documentName: string }>();
  const docs = new Map<string, { id: string; name: string; items: DocumentItemRow[] }>();
  for (const r of rows.results) {
    const doc = docs.get(r.documentId) ?? { id: r.documentId, name: r.documentName, items: [] };
    doc.items.push({
      position: r.position,
      name: r.name,
      total: r.total,
      currency: r.currency,
      kind: r.kind,
    });
    docs.set(r.documentId, doc);
  }
  return [...docs.values()];
}

/**
 * Části rozpadu z položek dokladu: zboží podle kategorií zvolených vlastníkem, spropitné, doprava, poplatky
 * a zálohy na obaly do svých kategorií, sleva poměrně podle částek zboží v jednotlivých kategoriích (celé
 * nejmenší jednotky, zbytek po zaokrouhlení dolů dostanou největší zbytky, při shodě dřívější kategorie).
 * Součet položek musí přesně sedět na částku pohybu; nic se nedorovnává ani neodhaduje.
 */
export function partsFromItems(
  tx: Pick<SplitTx, 'amount' | 'currency'>,
  items: DocumentItemRow[],
  input: Omit<DocumentSplitInput, 'documentId'>,
): PartInput[] {
  if (!items.length) throw new SplitError('Doklad nemá položky.');
  if (items.some((i) => i.currency !== tx.currency))
    throw new SplitError(`Položky dokladu nejsou v měně pohybu (${tx.currency}).`);
  const sum = items.reduce((s, i) => s + i.total, 0);
  if (sum !== Math.abs(tx.amount))
    throw new SplitError(
      `Součet položek dokladu (${(sum / 100).toFixed(2)} ${tx.currency}) se neshoduje s částkou pohybu (${(Math.abs(tx.amount) / 100).toFixed(2)} ${tx.currency}); rozpad z dokladu nejde.`,
    );
  const goods = new Map<string, number>();
  const extras = new Map<string, number>();
  let discount = 0;
  for (const item of items) {
    if (item.kind === 'discount') discount += item.total;
    else if ((EXTRA_KINDS as readonly string[]).includes(item.kind)) {
      const category = input.kindCategories[item.kind as ExtraKind];
      if (!category)
        throw new SplitError(
          `Vyberte kategorii pro ${EXTRA_LABELS[item.kind as ExtraKind].toLowerCase()} (položka ${item.position}).`,
        );
      extras.set(category, (extras.get(category) ?? 0) + item.total);
    } else {
      const category = input.itemCategories.get(item.position);
      if (!category)
        throw new SplitError(`Vyberte kategorii položky ${item.position} („${item.name}“).`);
      goods.set(category, (goods.get(category) ?? 0) + item.total);
    }
  }
  const base = [...goods.values()].reduce((s, v) => s + v, 0);
  if (discount) {
    if (base <= 0 || -discount > base)
      throw new SplitError('Sleva je vyšší než zboží na dokladu; rozpad z dokladu nejde.');
    const whole = BigInt(-discount),
      total = BigInt(base);
    const shares = [...goods].map(([category, amount], index) => {
      const exact = whole * BigInt(amount);
      return { category, index, share: exact / total, rest: exact % total };
    });
    let left = whole - shares.reduce((s, x) => s + x.share, 0n);
    for (const x of [...shares].sort((a, b) =>
      a.rest === b.rest ? a.index - b.index : a.rest > b.rest ? -1 : 1,
    )) {
      if (left === 0n) break;
      x.share += 1n;
      left -= 1n;
    }
    for (const x of shares) goods.set(x.category, goods.get(x.category)! - Number(x.share));
  }
  const buckets = new Map(goods);
  for (const [category, amount] of extras)
    buckets.set(category, (buckets.get(category) ?? 0) + amount);
  for (const amount of buckets.values())
    if (amount <= 0)
      throw new SplitError('Některá kategorie by po slevě měla nulovou nebo zápornou částku.');
  if (buckets.size < 2)
    throw new SplitError(
      'Všechny položky jsou v jedné kategorii; rozpad není potřeba, stačí kategorie pohybu.',
    );
  if (buckets.size > MAX_PARTS)
    throw new SplitError(`Rozpad z dokladu by měl víc než ${MAX_PARTS} částí; slučte kategorie.`);
  const sign = tx.amount < 0 ? -1 : 1;
  return [...buckets].map(([categoryId, amount]) => ({
    categoryId,
    amount: sign * amount,
    note: 'Podle položek dokladu',
  }));
}

/** Části z dokladu, který je na pohyb aktivně vázaný. */
export async function documentParts(
  scope: TenantScope,
  tx: SplitTx,
  input: DocumentSplitInput,
): Promise<PartInput[]> {
  scope.require('documents', 'read');
  const doc = (await linkedDocumentItems(scope, tx.id)).find((d) => d.id === input.documentId);
  if (!doc) throw new SplitError('Doklad s položkami není na tento pohyb vázaný.');
  return partsFromItems(tx, doc.items, input);
}
