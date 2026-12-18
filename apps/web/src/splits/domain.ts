import {
  applyChanges,
  ChangeError,
  changeSnapshotGuard,
  currentOwnerGuard,
  type ChangeSnapshot,
  type Operation,
} from '../changes';
import { categoryFitsAmount, DIRECTION_MISMATCH } from '../category-direction';
import type { TenantScope } from '../tenancy';
import {
  applyTemplate,
  checkTemplateLines,
  kindFitsType,
  MAX_NOTE,
  MAX_PARTS,
  SplitError,
  type TemplateLine,
} from './template';

export { SplitError } from './template';

export const SPLIT_DESCRIPTIONS = {
  save: 'Rozdělení pohybu na části',
  clear: 'Zrušení rozdělení pohybu',
  templateCreate: 'Založení šablony rozdělení',
  templateEdit: 'Úprava šablony rozdělení',
  templateArchive: 'Archivace šablony rozdělení',
  templateRestore: 'Obnovení šablony rozdělení',
} as const;
export const UNDOABLE_SPLIT_SETS: string[] = Object.values(SPLIT_DESCRIPTIONS);

export const SPLIT_CONFLICT =
  'Pohyb, jeho rozdělení nebo použité kategorie se mezitím změnily. Obnovte stránku a zkuste to znovu; nic se neuložilo.';
export const SPLIT_LOCKED =
  'Pohyb je rozdělený na části, kategorii proto měňte v rozdělení (nebo rozdělení nejdřív zrušte). Vaše volba není uložená.';

export type SplitTx = {
  id: string;
  account_id: string;
  booked_at: string;
  amount: number;
  currency: string;
  amount_czk: number | null;
  type: string | null;
  category_id: string | null;
  counterparty_name: string | null;
  message: string | null;
  linked_cash: number;
};
export type Part = {
  id: string;
  transaction_id: string;
  position: number;
  amount: number;
  category_id: string;
  note: string | null;
};
export type PartInput = { categoryId: string; amount: number; note: string | null };

export async function loadSplitTx(scope: TenantScope, id: string): Promise<SplitTx | null> {
  return scope
    .prepare(
      `SELECT t.id, t.account_id, t.booked_at, t.amount, t.currency, t.amount_czk, t.type, t.category_id,
         t.counterparty_name, t.message,
         (SELECT count(*) FROM cash_entries c WHERE c.tenant_id = ?1 AND c.withdrawal_transaction_id = t.id) AS linked_cash
       FROM transactions t WHERE t.tenant_id = ?1 AND t.id = ?2`,
      id,
    )
    .first<SplitTx>();
}

/** Části pohybů po pozicích; prázdný seznam = bez rozdělení. */
export async function partsOf(scope: TenantScope, ids: string[]): Promise<Map<string, Part[]>> {
  const result = new Map<string, Part[]>();
  if (!ids.length) return result;
  const rows = await scope
    .prepare(
      `SELECT p.id, p.transaction_id, p.position, p.amount, p.category_id, p.note
       FROM json_each(?2) j CROSS JOIN transaction_splits p
       WHERE p.tenant_id = ?1 AND p.transaction_id = j.value ORDER BY p.transaction_id, p.position`,
      JSON.stringify([...new Set(ids)]),
    )
    .all<Part>();
  for (const r of rows.results)
    result.set(r.transaction_id, [...(result.get(r.transaction_id) ?? []), r]);
  return result;
}

/** Otisk stavu, nad kterým vlastník rozdělení upravoval (CAS proti souběžné změně). */
export function splitFingerprint(tx: SplitTx, parts: Part[]): string {
  return JSON.stringify([
    tx.amount,
    tx.currency,
    tx.type,
    tx.category_id,
    parts.map((p) => [p.position, p.amount, p.category_id, p.note]),
  ]);
}

export const splitSum = (parts: { amount: number }[]) =>
  parts.reduce((sum, p) => sum + p.amount, 0);

/** Rozdělení je platné, když sedí na pohyb (stejná pravidla jako `splitValidSql`). */
export function splitValid(tx: SplitTx, parts: { amount: number }[]): boolean {
  return (
    parts.length >= 2 &&
    tx.linked_cash === 0 &&
    splitSum(parts) === tx.amount &&
    parts.every((p) => p.amount !== 0 && p.amount > 0 === tx.amount > 0)
  );
}

type CategoryRow = { id: string; name: string; kind: string; direction: string; archived: number };

async function categories(scope: TenantScope, ids: string[]): Promise<Map<string, CategoryRow>> {
  if (!ids.length) return new Map();
  const rows = await scope
    .prepare(
      `SELECT c.id, c.name, c.kind, c.direction, c.archived FROM json_each(?2) j
       CROSS JOIN categories c WHERE c.tenant_id = ?1 AND c.id = j.value`,
      JSON.stringify([...new Set(ids)]),
    )
    .all<CategoryRow>();
  return new Map(rows.results.map((r) => [r.id, r]));
}

/** Sjednotí poznámku: oříznutá, prázdná = null. */
export function cleanNote(raw: string | null | undefined): string | null {
  const note = (raw ?? '').replace(/\s+/g, ' ').trim();
  if (Array.from(note).length > MAX_NOTE)
    throw new SplitError(`Poznámka části smí mít nejvýš ${MAX_NOTE} znaků.`);
  return note || null;
}

/**
 * Ověří nové části proti pohybu a vrátí operace (smazat staré, vložit nové) a CAS snapshoty. Prázdný seznam
 * rozdělení zruší. Nic se nepřepočítává: nesedící součet, znaménko, druh či směr kategorie je chyba.
 */
export async function planSplit(
  scope: TenantScope,
  tx: SplitTx,
  current: Part[],
  input: PartInput[],
): Promise<{ ops: Operation[]; expected: ChangeSnapshot[] } | null> {
  if (
    input.length === current.length &&
    input.every(
      (p, i) =>
        p.categoryId === current[i]!.category_id &&
        p.amount === current[i]!.amount &&
        p.note === current[i]!.note,
    )
  )
    return null;
  const expected: ChangeSnapshot[] = [
    {
      entity: 'transactions',
      id: tx.id,
      values: {
        amount: tx.amount,
        currency: tx.currency,
        type: tx.type,
        category_id: tx.category_id,
      },
    },
    ...current.map((p) => ({
      entity: 'transaction_splits',
      id: p.id,
      values: {
        transaction_id: p.transaction_id,
        position: p.position,
        amount: p.amount,
        category_id: p.category_id,
        note: p.note,
      },
    })),
  ];
  const ops: Operation[] = current.map((p) => ({
    action: 'delete',
    entity: 'transaction_splits',
    id: p.id,
  }));
  if (input.length) {
    if (input.length < 2 || input.length > MAX_PARTS)
      throw new SplitError(`Rozdělení potřebuje 2 až ${MAX_PARTS} částí.`);
    if (!Number.isSafeInteger(tx.amount) || tx.amount === 0)
      throw new SplitError('Pohyb s nulovou částkou nejde rozdělit.');
    if (tx.type === null)
      throw new SplitError('Pohyb nemá typ. Nejdřív mu přiřaďte kategorii, pak ho rozdělte.');
    if (tx.linked_cash)
      throw new SplitError(
        'Výběr z bankomatu se starší vazbou hotovostních útrat nejde rozdělit; útraty se od něj už odečítají.',
      );
    const found = await categories(
      scope,
      input.map((p) => p.categoryId),
    );
    const historic = new Set(current.map((p) => p.category_id));
    for (const p of input) {
      if (!Number.isSafeInteger(p.amount) || p.amount === 0)
        throw new SplitError('Každá část musí mít nenulovou částku.');
      if (p.amount > 0 !== tx.amount > 0)
        throw new SplitError(
          'Části musí mít stejný směr jako pohyb (výdaj se dělí jen na výdaje, příjem na příjmy).',
        );
      const category = found.get(p.categoryId);
      if (!category || (category.archived && !historic.has(category.id)))
        throw new SplitError('Vybraná kategorie části není dostupná.');
      if (!kindFitsType(category.kind, tx.type))
        throw new SplitError(
          `Kategorie „${category.name}“ je jiného druhu než pohyb; rozdělit jde jen do kategorií stejného druhu (typ pohybu se nemění).`,
        );
      if (!categoryFitsAmount(category.direction, p.amount))
        throw new SplitError(`${DIRECTION_MISMATCH} (část „${category.name}“)`);
    }
    const sum = splitSum(input);
    if (sum !== tx.amount)
      throw new SplitError(
        `Součet částí se neshoduje s částkou pohybu (rozdíl ${formatMinor(tx.amount - sum, tx.currency)}). Nic se neuložilo.`,
      );
    for (const category of found.values())
      expected.push({
        entity: 'categories',
        id: category.id,
        values: { name: category.name, kind: category.kind, archived: category.archived },
      });
    input.forEach((p, i) =>
      ops.push({
        action: 'insert',
        entity: 'transaction_splits',
        values: {
          id: crypto.randomUUID(),
          transaction_id: tx.id,
          position: i + 1,
          category_id: p.categoryId,
          amount: p.amount,
          note: p.note,
        },
      }),
    );
  }
  if (!ops.length) return null;
  return { ops, expected };
}

const formatMinor = (minor: number, currency: string) =>
  `${(minor / 100).toLocaleString('cs-CZ', { minimumFractionDigits: 2, maximumFractionDigits: 2 })} ${currency}`;

function failure(error: unknown): never {
  if (error instanceof SplitError) throw error;
  if (
    error instanceof ChangeError ||
    (error instanceof Error && /constraint|split part sign/i.test(error.message))
  )
    throw new SplitError(SPLIT_CONFLICT);
  throw error;
}

/**
 * Uloží rozdělení pohybu jako jednu sadu s auditem a undo (jen aktuální vlastník). `base` je otisk stavu,
 * který vlastník viděl. Vrátí ID sady, nebo null beze změny.
 */
export async function saveSplit(
  scope: TenantScope,
  userId: string,
  txId: string,
  input: PartInput[],
  base: string,
): Promise<string | null> {
  scope.require('transactions', 'write');
  const tx = await loadSplitTx(scope, txId);
  if (!tx) throw new SplitError('Pohyb nebyl nalezen.');
  const current = (await partsOf(scope, [txId])).get(txId) ?? [];
  if (splitFingerprint(tx, current) !== base) throw new SplitError(SPLIT_CONFLICT);
  const planned = await planSplit(scope, tx, current, input);
  if (!planned) return null;
  return applyChanges(
    scope,
    {
      source: 'ui',
      userId,
      description: input.length ? SPLIT_DESCRIPTIONS.save : SPLIT_DESCRIPTIONS.clear,
    },
    planned.ops,
    [],
    [
      currentOwnerGuard(scope, userId),
      ...planned.expected.map((snapshot) => changeSnapshotGuard(scope, snapshot)),
    ],
  ).catch(failure);
}

// --- Šablony --------------------------------------------------------------------------------------

export type Template = {
  id: string;
  name: string;
  currency: string;
  valid_from: string | null;
  valid_to: string | null;
  archived: number;
  match_account: string | null;
  match_vs: string | null;
};
export type TemplateLineRow = TemplateLine & {
  id: string;
  template_id: string;
  position: number;
  category_id: string;
  note: string | null;
};
export type TemplateInput = {
  name: string;
  currency: string;
  validFrom: string | null;
  validTo: string | null;
  matchAccount?: string | null;
  matchVs?: string | null;
  lines: (TemplateLine & { categoryId: string; note: string | null })[];
};

export async function listTemplates(scope: TenantScope): Promise<Template[]> {
  return (
    await scope
      .prepare(
        `SELECT id, name, currency, valid_from, valid_to, archived, match_account, match_vs FROM split_templates
         WHERE tenant_id = ?1 ORDER BY archived, name, id`,
      )
      .all<Template>()
  ).results;
}

export async function loadTemplate(
  scope: TenantScope,
  id: string,
): Promise<{ template: Template; lines: TemplateLineRow[] } | null> {
  const [template, lines] = await scope.batch([
    scope.prepare(
      'SELECT id, name, currency, valid_from, valid_to, archived, match_account, match_vs FROM split_templates WHERE tenant_id = ?1 AND id = ?2',
      id,
    ),
    scope.prepare(
      `SELECT id, template_id, position, category_id, mode, amount, percent_bp, note FROM split_template_lines
       WHERE tenant_id = ?1 AND template_id = ?2 ORDER BY position`,
      id,
    ),
  ]);
  const row = template!.results[0] as Template | undefined;
  return row ? { template: row, lines: lines!.results as TemplateLineRow[] } : null;
}

/** Šablona platí pro pohyb, když sedí měna a den zaúčtování je v jejím období. */
export function templateFits(template: Template, tx: SplitTx): string | null {
  if (template.archived) return 'Šablona je archivovaná.';
  if (template.currency !== tx.currency)
    return `Šablona je pro měnu ${template.currency}, pohyb je v ${tx.currency}.`;
  const day = tx.booked_at.slice(0, 10);
  if (
    (template.valid_from && day < template.valid_from) ||
    (template.valid_to && day > template.valid_to)
  )
    return 'Pohyb je mimo období platnosti šablony.';
  return null;
}

/** Konkrétní části pohybu podle šablony; neukládá nic. */
export async function templateParts(
  scope: TenantScope,
  tx: SplitTx,
  templateId: string,
): Promise<PartInput[]> {
  const loaded = await loadTemplate(scope, templateId);
  if (!loaded) throw new SplitError('Šablona nebyla nalezena.');
  const problem = templateFits(loaded.template, tx);
  if (problem) throw new SplitError(problem);
  const amounts = applyTemplate(tx.amount, loaded.lines);
  return loaded.lines.map((l, i) => ({
    categoryId: l.category_id,
    amount: amounts[i]!,
    note: l.note,
  }));
}

const DAY = /^\d{4}-\d{2}-\d{2}$/;

async function checkTemplate(scope: TenantScope, input: TemplateInput, historic: Set<string>) {
  if (!input.name || input.name.length > 100)
    throw new SplitError('Název šablony je povinný (nejvýš 100 znaků).');
  if (!/^[A-Z]{3}$/.test(input.currency)) throw new SplitError('Měna musí být kód ISO, např. CZK.');
  for (const d of [input.validFrom, input.validTo])
    if (d !== null && (!DAY.test(d) || Number.isNaN(Date.parse(`${d}T00:00:00Z`))))
      throw new SplitError('Platnost musí být platné datum.');
  if (input.validFrom && input.validTo && input.validFrom > input.validTo)
    throw new SplitError('Začátek platnosti musí být před koncem.');
  if (input.matchVs != null && !/^[1-9]\d{0,9}$/.test(input.matchVs))
    throw new SplitError('Variabilní symbol pravidla může mít jen 1–10 číslic.');
  if (input.matchAccount != null && !/^(\d{1,6}-)?\d{2,10}\/\d{4}$/.test(input.matchAccount))
    throw new SplitError('Protiúčet pravidla zapište jako číslo účtu s kódem banky (číslo/kód).');
  checkTemplateLines(input.lines);
  const found = await categories(
    scope,
    input.lines.map((l) => l.categoryId),
  );
  const kinds = new Set<string>();
  for (const l of input.lines) {
    const category = found.get(l.categoryId);
    if (!category || (category.archived && !historic.has(category.id)))
      throw new SplitError('Vybraná kategorie řádku není dostupná.');
    kinds.add(category.kind);
  }
  if (kinds.size > 1)
    throw new SplitError('Všechny kategorie šablony musí být stejného druhu (např. jen výdaje).');
  return found;
}

function lineOps(templateId: string, input: TemplateInput): Operation[] {
  return input.lines.map((l, i) => ({
    action: 'insert',
    entity: 'split_template_lines',
    values: {
      id: crypto.randomUUID(),
      template_id: templateId,
      position: i + 1,
      category_id: l.categoryId,
      mode: l.mode,
      amount: l.mode === 'fixed' ? l.amount : null,
      percent_bp: l.mode === 'percent' ? l.percent_bp : null,
      note: l.note,
    },
  }));
}

export async function createTemplate(
  scope: TenantScope,
  userId: string,
  input: TemplateInput,
): Promise<{ id: string; changeSetId: string }> {
  scope.require('transactions', 'write');
  await checkTemplate(scope, input, new Set());
  const id = crypto.randomUUID();
  const changeSetId = await applyChanges(
    scope,
    { source: 'ui', userId, description: SPLIT_DESCRIPTIONS.templateCreate },
    [
      {
        action: 'insert',
        entity: 'split_templates',
        values: {
          id,
          name: input.name,
          currency: input.currency,
          valid_from: input.validFrom,
          valid_to: input.validTo,
          match_account: input.matchAccount ?? null,
          match_vs: input.matchVs ?? null,
        },
      },
      ...lineOps(id, input),
    ],
    [],
    [currentOwnerGuard(scope, userId)],
  ).catch(failure);
  return { id, changeSetId };
}

/** Úprava nahradí všechny řádky; `base` je otisk šablony, kterou vlastník upravoval. */
export async function updateTemplate(
  scope: TenantScope,
  userId: string,
  id: string,
  input: TemplateInput,
  base: string,
): Promise<string> {
  scope.require('transactions', 'write');
  const loaded = await loadTemplate(scope, id);
  if (!loaded) throw new SplitError('Šablona nebyla nalezena.');
  if (templateFingerprint(loaded.template, loaded.lines) !== base)
    throw new SplitError('Šablona se mezitím změnila. Obnovte stránku a zkuste to znovu.');
  await checkTemplate(scope, input, new Set(loaded.lines.map((l) => l.category_id)));
  const { template, lines } = loaded;
  return applyChanges(
    scope,
    { source: 'ui', userId, description: SPLIT_DESCRIPTIONS.templateEdit },
    [
      {
        action: 'update',
        entity: 'split_templates',
        id,
        values: {
          name: input.name,
          currency: input.currency,
          valid_from: input.validFrom,
          valid_to: input.validTo,
          match_account: input.matchAccount ?? null,
          match_vs: input.matchVs ?? null,
        },
      },
      ...lines.map((l): Operation => ({
        action: 'delete',
        entity: 'split_template_lines',
        id: l.id,
      })),
      ...lineOps(id, input),
    ],
    [],
    [
      currentOwnerGuard(scope, userId),
      changeSnapshotGuard(scope, {
        entity: 'split_templates',
        id,
        values: {
          name: template.name,
          currency: template.currency,
          valid_from: template.valid_from,
          valid_to: template.valid_to,
          archived: template.archived,
          match_account: template.match_account,
          match_vs: template.match_vs,
        },
      }),
    ],
  ).catch(failure);
}

export async function setTemplateArchived(
  scope: TenantScope,
  userId: string,
  id: string,
  archived: boolean,
): Promise<string | null> {
  scope.require('transactions', 'write');
  const loaded = await loadTemplate(scope, id);
  if (!loaded) throw new SplitError('Šablona nebyla nalezena.');
  if ((loaded.template.archived === 1) === archived) return null;
  return applyChanges(
    scope,
    {
      source: 'ui',
      userId,
      description: archived
        ? SPLIT_DESCRIPTIONS.templateArchive
        : SPLIT_DESCRIPTIONS.templateRestore,
    },
    [{ action: 'update', entity: 'split_templates', id, values: { archived: archived ? 1 : 0 } }],
    [],
    [
      currentOwnerGuard(scope, userId),
      changeSnapshotGuard(scope, {
        entity: 'split_templates',
        id,
        values: { archived: loaded.template.archived },
      }),
    ],
  ).catch(failure);
}

export function templateFingerprint(template: Template, lines: TemplateLineRow[]): string {
  return JSON.stringify([
    template.name,
    template.currency,
    template.valid_from,
    template.valid_to,
    template.archived,
    template.match_account,
    template.match_vs,
    lines.map((l) => [l.position, l.category_id, l.mode, l.amount, l.percent_bp, l.note]),
  ]);
}
