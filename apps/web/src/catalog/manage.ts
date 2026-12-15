import {
  applyChanges,
  applyProposed,
  currentOwnerGuard,
  rejectProposed,
  revertChangeSet,
  type Operation,
  type Row,
} from '../changes';
import { escape } from '../layout';
import { errorSummary } from '../log';
import { inferTransferRoles, transferCategories } from '../pairing';
import { ToolError } from '../mcp/tools';
import { button, iconLink, linkButton } from '../ui';
import type { TenantScope } from '../tenancy';
import {
  MAX_CATEGORY_DEPTH,
  catalogOwner,
  catalogRows,
  keyName,
  normalizeCategoryName,
  proposeCatalog,
  type Definition,
} from './domain';
import { CATALOG_POLICY } from './policy';
import { proposeCatalogUndo } from './undo';

export const KINDS: Record<string, string> = {
  expense: 'Výdaje',
  income: 'Příjmy',
  transfer: 'Převody',
  investment: 'Investice',
};

export type Node = {
  id: string;
  name: string;
  kind: string;
  sort: number;
  parentId: string | null;
  archived: boolean;
  count: number;
  sum: number;
  rules: number;
};

export type QuickAction =
  | { action: 'rename'; id: string; name: string }
  | { action: 'move'; id: string; parentId: string | null }
  | { action: 'create'; name: string; kind: string; parentId: string | null }
  | { action: 'delete'; id: string; targetId: string | null };

export async function loadTree(scope: TenantScope): Promise<Map<string, Node>> {
  catalogOwner(scope);
  const [rows, usage, rules] = await Promise.all([
    catalogRows(scope, 'categories'),
    scope
      .prepare(
        `SELECT category_id AS id, count(*) AS n,
           sum(CASE WHEN day >= date('now','-12 months') THEN czk ELSE 0 END) AS czk
         FROM (
           SELECT category_id, booked_at AS day,
             coalesce(amount_czk, CASE WHEN currency='CZK' THEN amount END, 0) AS czk
           FROM transactions WHERE tenant_id=?1 AND category_id IS NOT NULL
           UNION ALL
           SELECT category_id, occurred_at, CASE WHEN currency='CZK' THEN amount ELSE 0 END
           FROM cash_entries WHERE tenant_id=?1 AND category_id IS NOT NULL
         ) GROUP BY category_id`,
      )
      .all<{ id: string; n: number; czk: number | null }>(),
    scope
      .prepare(
        "SELECT json_extract(actions,'$.categoryId') AS id, count(*) AS n FROM rules WHERE tenant_id=?1 AND json_valid(actions) AND json_extract(actions,'$.categoryId') IS NOT NULL GROUP BY 1",
      )
      .all<{ id: string; n: number }>(),
  ]);
  const used = new Map(usage.results.map((u) => [u.id, u]));
  const ruleCount = new Map(rules.results.map((r) => [r.id, r.n]));
  return new Map(
    rows.map((r: Row) => {
      const id = String(r.id);
      return [
        id,
        {
          id,
          name: String(r.name),
          kind: String(r.kind),
          sort: Number(r.sort ?? 0),
          parentId: typeof r.parent_id === 'string' ? r.parent_id : null,
          archived: r.archived === 1,
          count: used.get(id)?.n ?? 0,
          sum: used.get(id)?.czk ?? 0,
          rules: ruleCount.get(id) ?? 0,
        },
      ];
    }),
  );
}

export const childrenOf = (tree: Map<string, Node>, id: string | null) =>
  [...tree.values()]
    .filter((n) => !n.archived && n.parentId === id)
    .sort((a, b) => a.sort - b.sort || a.name.localeCompare(b.name, 'cs'));

export function descendants(tree: Map<string, Node>, id: string): Node[] {
  return childrenOf(tree, id).flatMap((c) => [c, ...descendants(tree, c.id)]);
}

export function pathOf(tree: Map<string, Node>, id: string): string {
  const parts: string[] = [];
  for (
    let at = tree.get(id);
    at && parts.length < 10;
    at = at.parentId ? tree.get(at.parentId) : undefined
  )
    parts.unshift(at.name);
  return parts.join(' › ');
}

export const pohyby = (n: number) =>
  n === 1 ? '1 pohyb' : n >= 2 && n <= 4 ? `${n} pohyby` : `${n.toLocaleString('cs-CZ')} pohybů`;
export const pravidla = (n: number) =>
  n === 1 ? '1 pravidlo' : n >= 2 && n <= 4 ? `${n} pravidla` : `${n} pravidel`;

function active(tree: Map<string, Node>, id: string): Node {
  const node = tree.get(id);
  if (!node || node.archived) throw new ToolError('Kategorie neexistuje nebo už byla smazána.');
  return node;
}

/** Celý aktuální katalog jako vstup pro proposeCatalog; každá kategorie mapuje sama na sebe. */
function currentPlan(tree: Map<string, Node>) {
  const categories = new Map<string, Definition>(
    [...tree.values()]
      .filter((n) => !n.archived)
      .map((n) => [
        n.id,
        { id: n.id, name: n.name, kind: n.kind, sort: n.sort, parentId: n.parentId },
      ]),
  );
  const mapping = new Map<string, string | null>([...tree.keys()].map((id) => [id, id]));
  return { categories, mapping };
}

function describe(tree: Map<string, Node>, a: QuickAction): string {
  const name = (id: string | null) => (id ? `„${pathOf(tree, id)}“` : 'hlavní kategorie');
  switch (a.action) {
    case 'rename':
      return `Přejmenování kategorie ${name(a.id)} na „${normalizeCategoryName(a.name)}“`;
    case 'move':
      return `Přesun kategorie ${name(a.id)} pod ${name(a.parentId)}`;
    case 'create':
      return `Nová kategorie „${normalizeCategoryName(a.name)}“${a.parentId ? ` pod ${name(a.parentId)}` : ''}`;
    case 'delete':
      return `Smazání kategorie ${name(a.id)}${a.targetId ? `, pohyby převedeny do ${name(a.targetId)}` : ', pohyby bez kategorie'}`;
  }
}

type DirectAction = Extract<QuickAction, { action: 'rename' | 'move' }>;

const PENDING_BLOCK =
  'Čeká rozpracovaná hromadná přestavba katalogu. Dokud ji nepotvrdíte nebo neodmítnete, nejde kategorie upravovat.';
const STUCK =
  'Úpravu kategorie se nepodařilo provést a její návrh zůstal v „Ke schválení“. Otevřete ho tam a odmítněte, jinak blokuje další úpravy kategorií.';
const UNCONFIRMED =
  'Úpravu kategorie se nepodařilo potvrdit. Obnovte stránku, zkontrolujte strom kategorií a případně to zkuste znovu.';

/**
 * Jedna úprava kategorií z vlastnického UI; odeslání formuláře je výslovné potvrzení.
 * Přejmenování a přesun mění jediný řádek `categories` přímou auditovanou sadou.
 * Nová kategorie a smazání (přemapuje pohyby a pravidla) jdou přes katalogový návrh,
 * který se hned provede; selhání apply návrh odmítne, aby neblokoval další úpravy.
 */
export async function quickChange(
  scope: TenantScope,
  userId: string,
  a: QuickAction,
): Promise<{ changeSetId: string | null; kind: string; message: string }> {
  if (a.action === 'rename' || a.action === 'move') {
    catalogOwner(scope);
    if (await pendingCatalog(scope)) throw new ToolError(PENDING_BLOCK);
    return updateCategory(scope, userId, a);
  }
  const tree = await loadTree(scope);
  const { categories, mapping } = currentPlan(tree);
  let kind: string;
  let message: string;
  if (a.action === 'create') {
    const name = normalizeCategoryName(a.name);
    if (!name) throw new ToolError('Název kategorie nesmí být prázdný.');
    if (!KINDS[a.kind]) throw new ToolError('Neznámý druh kategorie.');
    if (a.parentId !== null && active(tree, a.parentId).kind !== a.kind)
      throw new ToolError('Nadřazená kategorie musí být stejného druhu.');
    const sort = Math.max(0, ...[...tree.values()].map((n) => n.sort)) + 1;
    const id = 'cat-' + crypto.randomUUID();
    categories.set(id, { id, name, kind: a.kind, sort, parentId: a.parentId });
    kind = a.kind;
    message = `Kategorie „${name}“ vytvořena.`;
  } else {
    const node = active(tree, a.id);
    if (a.targetId !== null) {
      const target = active(tree, a.targetId);
      if (target.id === node.id || target.kind !== node.kind)
        throw new ToolError('Pohyby lze převést jen do jiné kategorie stejného druhu.');
    }
    categories.delete(node.id);
    for (const child of childrenOf(tree, node.id))
      categories.set(child.id, { ...categories.get(child.id)!, parentId: node.parentId });
    mapping.set(node.id, a.targetId);
    kind = node.kind;
    message =
      node.count === 0
        ? `Kategorie „${node.name}“ smazána.`
        : `Kategorie „${node.name}“ smazána, ${pohyby(node.count)} ${a.targetId ? `převedeno do „${pathOf(tree, a.targetId)}“` : 'je teď bez kategorie'}.`;
  }
  const changeSetId = await proposeCatalog(
    scope,
    userId,
    {
      reason: describe(tree, a),
      categories: [...categories.values()],
      mapping: [...mapping].map(([sourceId, targetId]) => ({ sourceId, targetId })),
    },
    'ui',
  );
  await applyOrReject(scope, changeSetId, userId);
  return { changeSetId, kind, message };
}

/** Otisk struktury celého katalogu; guard s ním odmítne souběžnou změnu názvů, rodičů či archivace. */
const STRUCTURE_SQL =
  "SELECT coalesce(json_group_array(json_array(id,parent_id,name,kind,archived)),'[]') FROM (SELECT id,parent_id,name,kind,archived FROM categories WHERE tenant_id=?1 ORDER BY id)";

async function structure(scope: TenantScope): Promise<string> {
  const row = await scope.prepare(`SELECT (${STRUCTURE_SQL}) AS fp`).first<{ fp: string }>();
  return row!.fp;
}

function structureGuard(scope: TenantScope, fingerprint: string) {
  return scope.prepare(
    `INSERT INTO change_sets(tenant_id,id,source) SELECT ?1,?2,NULL WHERE (${STRUCTURE_SQL}) IS NOT ?3`,
    crypto.randomUUID(),
    fingerprint,
  );
}

async function structureTree(scope: TenantScope): Promise<Map<string, Node>> {
  const rows = await catalogRows(scope, 'categories');
  return new Map(
    rows.map((r) => {
      const id = String(r.id);
      return [
        id,
        {
          id,
          name: String(r.name),
          kind: String(r.kind),
          sort: Number(r.sort ?? 0),
          parentId: typeof r.parent_id === 'string' ? r.parent_id : null,
          archived: r.archived === 1,
          count: 0,
          sum: 0,
          rules: 0,
        },
      ];
    }),
  );
}

function assertFreeName(
  tree: Map<string, Node>,
  node: Node,
  parentId: string | null,
  name: string,
) {
  const key = keyName(name);
  for (const other of tree.values()) {
    if (other.id === node.id || other.parentId !== parentId) continue;
    if (!other.archived && keyName(other.name) === key)
      throw new ToolError(
        `Pod ${parentId ? `„${pathOf(tree, parentId)}“` : 'hlavními kategoriemi'} už je kategorie „${other.name}“. Zvolte jiný název.`,
      );
    // UNIQUE(tenant_id,parent_id,name) platí i pro archivované řádky, NULL rodiče ale ignoruje.
    if (other.archived && parentId !== null && other.name === name)
      throw new ToolError(
        'Pod stejnou nadřazenou kategorií je smazaná kategorie se stejným názvem. Zvolte jiný název.',
      );
  }
}

const levelOf = (tree: Map<string, Node>, id: string) => {
  let level = 0;
  for (let at = tree.get(id); at; at = at.parentId ? tree.get(at.parentId) : undefined)
    if (++level > tree.size) break;
  return level;
};
const heightOf = (tree: Map<string, Node>, id: string): number =>
  1 + Math.max(0, ...childrenOf(tree, id).map((c) => heightOf(tree, c.id)));

/** Ověří přejmenování nebo přesun proti aktuálnímu stromu; null znamená beze změny. */
function directOperation(
  tree: Map<string, Node>,
  a: DirectAction,
): { values: Row; kind: string; message: string } | null {
  const node = active(tree, a.id);
  if (a.action === 'rename') {
    const name = normalizeCategoryName(a.name);
    if (!name) throw new ToolError('Název kategorie nesmí být prázdný.');
    if (name.length > 200) throw new ToolError('Název kategorie může mít nejvýš 200 znaků.');
    if (name === node.name) return null;
    assertFreeName(tree, node, node.parentId, name);
    return {
      values: { name },
      kind: node.kind,
      message: `Kategorie „${node.name}“ přejmenována na „${name}“. Pohyby i pravidla zůstaly.`,
    };
  }
  if (a.parentId === node.parentId) return null;
  if (a.parentId !== null) {
    const parent = active(tree, a.parentId);
    if (parent.kind !== node.kind)
      throw new ToolError('Nadřazená kategorie musí být stejného druhu.');
    if (parent.id === node.id || descendants(tree, node.id).some((d) => d.id === parent.id))
      throw new ToolError('Kategorii nelze přesunout pod sebe ani pod vlastní podkategorii.');
    if (levelOf(tree, parent.id) + heightOf(tree, node.id) > MAX_CATEGORY_DEPTH)
      throw new ToolError(
        `Po přesunu by strom kategorií měl víc než ${MAX_CATEGORY_DEPTH} úrovní.`,
      );
  }
  assertFreeName(tree, node, a.parentId, node.name);
  return {
    values: { parent_id: a.parentId },
    kind: node.kind,
    message: `Kategorie „${node.name}“ přesunuta pod ${a.parentId ? `„${pathOf(tree, a.parentId)}“` : 'hlavní kategorie'}.`,
  };
}

/**
 * Přejmenování nebo přesun jako jedna okamžitě provedená auditovaná sada nad jedním řádkem.
 * Guard aktuálního vlastníka a otisk struktury katalogu jsou ve stejné D1 dávce jako zápis.
 * Změna řádku zvýší katalogový revision, takže případný pending katalogový návrh už nepůjde provést.
 */
export async function updateCategory(scope: TenantScope, userId: string, a: DirectAction) {
  catalogOwner(scope);
  const fingerprint = await structure(scope);
  const tree = await structureTree(scope);
  const op = directOperation(tree, a);
  const kind = active(tree, a.id).kind;
  if (!op) return { changeSetId: null, kind, message: 'Beze změny.' };
  const changeSetId = await applyChanges(
    scope,
    { source: 'ui', userId, description: describe(tree, a) },
    [
      { action: 'update', entity: 'categories', id: a.id, values: op.values },
      ...(kind === 'transfer' && 'name' in op.values ? await pinTransferRoles(scope) : []),
    ],
    [],
    [currentOwnerGuard(scope, userId), structureGuard(scope, fingerprint)],
  ).catch((error: unknown) => {
    throw friendlyDirect(error);
  });
  return { changeSetId, kind: op.kind, message: op.message };
}

/**
 * Bez category_roles odvozuje párování role převodů z názvů (pairing.transferCategories).
 * Přejmenování převodové kategorie proto nejdřív zapíše dosavadní volbu výslovně, aby se párování nezměnilo.
 */
async function pinTransferRoles(scope: TenantScope): Promise<Operation[]> {
  const configured = await scope
    .prepare('SELECT count(*) AS n FROM category_roles WHERE tenant_id=?1')
    .first<number>('n');
  if (configured) return [];
  const roles = await transferCategories(scope);
  return (['tracked', 'untracked'] as const)
    .filter((id) => roles[id] !== null)
    .map((id) => ({
      action: 'insert' as const,
      entity: 'category_roles',
      values: { id, category_id: roles[id] },
    }));
}

/**
 * Undo přejmenování smaže i role, které tehdy zapsalo. Párování by pak znovu odhadovalo z názvů,
 * proto se undo povolí jen tehdy, když odhad po vrácení názvu dá stejné role jako ty dnešní.
 */
async function assertRolesSurviveUndo(scope: TenantScope, id: string, restoredName: string) {
  const [roles, rows] = await Promise.all([
    scope
      .prepare('SELECT id, category_id FROM category_roles WHERE tenant_id=?1')
      .all<{ id: string; category_id: string | null }>(),
    scope
      .prepare(
        "SELECT id, name, sort FROM categories WHERE tenant_id = ?1 AND kind = 'transfer' AND archived = 0",
      )
      .all<{ id: string; name: string; sort: number }>(),
  ]);
  const inferred = inferTransferRoles(
    rows.results
      .map((r) => (r.id === id ? { ...r, name: restoredName } : r))
      .sort((x, y) => x.sort - y.sort || (x.name < y.name ? -1 : x.name > y.name ? 1 : 0)),
  );
  const current = (role: string) => roles.results.find((r) => r.id === role)?.category_id ?? null;
  if (current('tracked') !== inferred.tracked || current('untracked') !== inferred.untracked)
    throw new ToolError(
      'Tuto úpravu už nejde vrátit, změnilo by to zařazování převodů mezi vlastními účty. Kategorii přejmenujte zpět ručně.',
    );
}

function friendlyDirect(error: unknown): Error {
  if (error instanceof ToolError) return error;
  if (error instanceof Error && /constraint|changed/i.test(error.message))
    return new ToolError('Kategorie se mezitím změnily. Obnovte stránku a zkuste to znovu.');
  console.error('category update failed', errorSummary(error));
  return new ToolError(UNCONFIRMED);
}

/** Přímá sada z quickChange: jediná úprava názvu nebo rodiče jedné kategorie. */
export function isDirectCategorySet(operations: string | null): boolean {
  if (!operations) return false;
  const ops = JSON.parse(operations) as Operation[];
  const op = ops[0];
  if (!op || ops.slice(1).some((o) => o.action !== 'insert' || o.entity !== 'category_roles'))
    return false;
  if (op.action !== 'update' || op.entity !== 'categories') return false;
  const keys = Object.keys(op.values).join();
  return keys === 'name' || keys === 'parent_id';
}

type ApplyDeps = {
  apply: (scope: TenantScope, id: string, userId: string) => Promise<void>;
  reject: (scope: TenantScope, id: string, userId: string) => Promise<void>;
};

const statusOf = (scope: TenantScope, id: string) =>
  scope
    .prepare('SELECT status FROM change_sets WHERE tenant_id=?1 AND id=?2', id)
    .first<string>('status');

/**
 * Provede čerstvý katalogový návrh. Při selhání ho opakovaně zkusí odmítnout; když to nejde,
 * řekne vlastníkovi, že návrh zůstal v „Ke schválení“. Apply, které ve skutečnosti proběhlo, je úspěch.
 */
export async function applyOrReject(
  scope: TenantScope,
  id: string,
  userId: string,
  deps: ApplyDeps = { apply: applyProposed, reject: rejectProposed },
): Promise<void> {
  try {
    await deps.apply(scope, id, userId);
    return;
  } catch (error) {
    for (let attempt = 0; attempt <= 3; attempt++) {
      if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 50 * attempt));
      const status = await statusOf(scope, id).catch(() => undefined);
      if (status === 'applied') return;
      if (status !== undefined && status !== 'proposed') {
        if (error instanceof ToolError) throw error;
        console.error('catalog quick change failed', errorSummary(error));
        throw new ToolError(
          'Úpravu kategorie se nepodařilo provést, nic se nezměnilo. Obnovte stránku a zkuste to znovu.',
        );
      }
      if (attempt < 3) await deps.reject(scope, id, userId).catch(() => undefined);
    }
    console.error('catalog quick change left a pending proposal', id, errorSummary(error));
    throw new ToolError(STUCK);
  }
}

/** Vrácení rychlé úpravy: přímá sada přes revertChangeSet, katalogová čerstvou inverse sadou. */
export async function quickUndo(scope: TenantScope, userId: string, changeSetId: string) {
  catalogOwner(scope);
  const set = await scope
    .prepare(
      "SELECT status, source, operations, json_extract(review,'$.policy') AS policy FROM change_sets WHERE tenant_id=?1 AND id=?2",
      changeSetId,
    )
    .first<{ status: string; source: string; operations: string | null; policy: string | null }>();
  if (set?.policy === CATALOG_POLICY) {
    const inverse = await proposeCatalogUndo(scope, userId, changeSetId, 'ui');
    await applyOrReject(scope, inverse, userId);
    return inverse;
  }
  if (!set || set.policy !== null || set.source !== 'ui' || !isDirectCategorySet(set.operations))
    throw new ToolError('Úprava kategorie nebyla nalezena.');
  if (set.status !== 'applied') throw new ToolError('Tuto úpravu už nejde vrátit.');
  const ops = JSON.parse(set.operations!) as Operation[];
  const op = ops[0] as Extract<Operation, { action: 'update' }>;
  const audit = await scope
    .prepare(
      "SELECT before FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2 AND entity='categories' AND entity_id=?3",
      changeSetId,
      op.id,
    )
    .first<{ before: string | null }>();
  const before = audit?.before ? (JSON.parse(audit.before) as Row) : null;
  if (!before) throw new ToolError('Úprava kategorie nebyla nalezena.');
  const fingerprint = await structure(scope);
  const tree = await structureTree(scope);
  const node = active(tree, op.id);
  if (Object.entries(op.values).some(([k, v]) => (k === 'name' ? node.name : node.parentId) !== v))
    throw new ToolError('Kategorie se od té doby změnila, tuto úpravu už nejde vrátit.');
  const inverse: DirectAction =
    'name' in op.values
      ? { action: 'rename', id: op.id, name: String(before.name) }
      : {
          action: 'move',
          id: op.id,
          parentId: typeof before.parent_id === 'string' ? before.parent_id : null,
        };
  directOperation(tree, inverse);
  if (ops.some((o) => o.entity === 'category_roles'))
    await assertRolesSurviveUndo(scope, op.id, String(before.name));
  return revertChangeSet(
    scope,
    changeSetId,
    userId,
    [],
    [structureGuard(scope, fingerprint)],
  ).catch((error: unknown) => {
    throw friendlyDirect(error);
  });
}

export async function pendingCatalog(scope: TenantScope) {
  return scope
    .prepare(
      "SELECT id, description FROM change_sets WHERE tenant_id=?1 AND status='proposed' AND json_extract(review,'$.policy')=?2 LIMIT 1",
      CATALOG_POLICY,
    )
    .first<{ id: string; description: string | null }>();
}

const czk = (minor: number) =>
  `${minor < 0 ? '−' : minor > 0 ? '+' : ''}${Math.round(Math.abs(minor) / 100).toLocaleString('cs-CZ')} Kč`;

export function totalOf(tree: Map<string, Node>, id: string) {
  const n = tree.get(id)!;
  return descendants(tree, id).reduce(
    (acc, d) => ({ count: acc.count + d.count, sum: acc.sum + d.sum }),
    { count: n.count, sum: n.sum },
  );
}

/** Řádky stromu jako vnořené <details>; rozbalování funguje bez JavaScriptu. */
export function treeHtml(
  tree: Map<string, Node>,
  kind: string,
  base: string,
  opts: { editing?: string | undefined; visible?: Set<string> | undefined },
): string {
  const q = (extra: Record<string, string>) =>
    `${base}?${new URLSearchParams({ druh: kind, ...extra })}`;
  const row = (n: Node, depth: number): string => {
    const kids = childrenOf(tree, n.id).filter((k) => !opts.visible || opts.visible.has(k.id));
    const total = totalOf(tree, n.id);
    const count = kids.length
      ? `<span title="Včetně podkategorií; přímo v kategorii ${n.count.toLocaleString('cs-CZ')}">celkem ${total.count.toLocaleString('cs-CZ')}</span>`
      : n.count
        ? n.count.toLocaleString('cs-CZ')
        : '—';
    const name =
      opts.editing === n.id
        ? `<form class="cat-rename" method="post" action="${base}/upravit"><input type="hidden" name="akce" value="rename"><input type="hidden" name="id" value="${escape(n.id)}"><input type="hidden" name="druh" value="${escape(kind)}"><input name="nazev" value="${escape(n.name)}" maxlength="200" required aria-label="Nový název kategorie" autofocus>${button('Uložit', { icon: 'check' })}${linkButton('Zrušit', q({}), { variant: 'secondary' })}</form>`
        : `<span class="cat-name${depth ? '' : ' top'}">${escape(n.name)}</span>${kids.length ? `<span class="muted cat-kids">${kids.length === 1 ? '1 podkategorie' : `${kids.length} podkategorie`}</span>` : ''}`;
    const line = `<div class="cat-row d${Math.min(depth, 4)}"><div class="cat-label">${kids.length ? '<span class="cat-chevron" aria-hidden="true"></span>' : '<span class="cat-spacer"></span>'}<span class="cat-dot${depth ? ' sub' : ''}"></span>${name}</div><span class="num muted">${count}</span><span class="num">${total.sum ? czk(total.sum) : '—'}</span><span class="cat-actions">${iconLink(`Přejmenovat ${n.name}`, 'edit', q({ prejmenovat: n.id }))}${iconLink(`Přesunout ${n.name} pod jinou kategorii`, 'move', `${base}/presunout/${encodeURIComponent(n.id)}`)}${iconLink(`Smazat ${n.name}`, 'trash', `${base}/smazat/${encodeURIComponent(n.id)}`, 'reject')}</span></div>`;
    if (!kids.length) return `<div class="cat-leaf">${line}</div>`;
    if (opts.editing === n.id)
      return `<div class="cat-node">${line}${kids.map((k) => row(k, depth + 1)).join('')}</div>`;
    return `<details class="cat-node" open><summary>${line}</summary>${kids.map((k) => row(k, depth + 1)).join('')}</details>`;
  };
  const roots = childrenOf(tree, null).filter(
    (n) => n.kind === kind && (!opts.visible || opts.visible.has(n.id)),
  );
  return roots.length
    ? roots.map((n) => row(n, 0)).join('')
    : `<p class="muted cat-empty">${opts.visible ? 'Žádná kategorie neodpovídá hledání.' : 'V tomto druhu zatím nejsou žádné kategorie.'}</p>`;
}

export function searchVisible(tree: Map<string, Node>, query: string): Set<string> | undefined {
  const q = normalizeCategoryName(query).toLocaleLowerCase('cs');
  if (!q) return undefined;
  const visible = new Set<string>();
  for (const n of tree.values()) {
    if (n.archived || !n.name.toLocaleLowerCase('cs').includes(q)) continue;
    for (let at: Node | undefined = n; at; at = at.parentId ? tree.get(at.parentId) : undefined)
      visible.add(at.id);
    for (const d of descendants(tree, n.id)) visible.add(d.id);
  }
  return visible;
}

/** Možnosti <select> pro cílovou nebo nadřazenou kategorii stejného druhu, celou cestou. */
export function options(
  tree: Map<string, Node>,
  kind: string,
  exclude: Set<string>,
  selected?: string | null,
) {
  return [...tree.values()]
    .filter((n) => !n.archived && n.kind === kind && !exclude.has(n.id))
    .map((n) => ({ id: n.id, label: pathOf(tree, n.id) }))
    .sort((a, b) => a.label.localeCompare(b.label, 'cs'))
    .map(
      (o) =>
        `<option value="${escape(o.id)}"${o.id === selected ? ' selected' : ''}>${escape(o.label)}</option>`,
    )
    .join('');
}
