import { applyProposed, rejectProposed, type Row } from '../changes';
import { escape } from '../layout';
import { ToolError } from '../mcp/tools';
import type { TenantScope } from '../tenancy';
import {
  catalogOwner,
  catalogRows,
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

/**
 * Jedna úprava katalogu z vlastnického UI. Vlastník ji výslovně potvrdil formulářem,
 * proto se neměnný návrh vytvoří a hned provede; selhání apply návrh odmítne, aby neblokoval další.
 */
export async function quickChange(
  scope: TenantScope,
  userId: string,
  a: QuickAction,
): Promise<{ changeSetId: string; kind: string; message: string }> {
  const tree = await loadTree(scope);
  const { categories, mapping } = currentPlan(tree);
  let kind: string;
  let message: string;
  if (a.action === 'rename') {
    const node = active(tree, a.id);
    const name = normalizeCategoryName(a.name);
    if (!name) throw new ToolError('Název kategorie nesmí být prázdný.');
    categories.set(node.id, { ...categories.get(node.id)!, name });
    kind = node.kind;
    message = `Kategorie „${node.name}“ přejmenována na „${name}“. Pohyby i pravidla zůstaly.`;
  } else if (a.action === 'move') {
    const node = active(tree, a.id);
    if (a.parentId !== null) {
      const parent = active(tree, a.parentId);
      if (parent.kind !== node.kind)
        throw new ToolError('Nadřazená kategorie musí být stejného druhu.');
      if (parent.id === node.id || descendants(tree, node.id).some((d) => d.id === parent.id))
        throw new ToolError('Kategorii nelze přesunout pod sebe ani pod vlastní podkategorii.');
    }
    categories.set(node.id, { ...categories.get(node.id)!, parentId: a.parentId });
    kind = node.kind;
    message = `Kategorie „${node.name}“ přesunuta pod ${a.parentId ? `„${pathOf(tree, a.parentId)}“` : 'hlavní kategorie'}.`;
  } else if (a.action === 'create') {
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

async function applyOrReject(scope: TenantScope, id: string, userId: string) {
  try {
    await applyProposed(scope, id, userId);
  } catch (e) {
    await rejectProposed(scope, id, userId).catch(() => undefined);
    throw e;
  }
}

/** Vrácení provedené katalogové sady jedním potvrzením vlastníka (čerstvá inverse sada). */
export async function quickUndo(scope: TenantScope, userId: string, changeSetId: string) {
  const inverse = await proposeCatalogUndo(scope, userId, changeSetId, 'ui');
  await applyOrReject(scope, inverse, userId);
  return inverse;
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

const icon = {
  rename:
    '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 20h4L19 9l-4-4L4 16v4z"/><path d="M13.5 6.5l4 4"/></svg>',
  move: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M5 4v9a3 3 0 003 3h11"/><path d="M15 12l4 4-4 4"/></svg>',
  del: '<svg width="17" height="17" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" aria-hidden="true"><path d="M4 7h16"/><path d="M10 11v6M14 11v6"/><path d="M6 7l1 13h10l1-13"/><path d="M9 7V4h6v3"/></svg>',
};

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
        ? `<form class="cat-rename" method="post" action="${base}/upravit"><input type="hidden" name="akce" value="rename"><input type="hidden" name="id" value="${escape(n.id)}"><input type="hidden" name="druh" value="${escape(kind)}"><input name="nazev" value="${escape(n.name)}" maxlength="200" required aria-label="Nový název kategorie" autofocus><button>Uložit</button><a class="button secondary" href="${q({})}">Zrušit</a></form>`
        : `<span class="cat-name${depth ? '' : ' top'}">${escape(n.name)}</span>${kids.length ? `<span class="muted cat-kids">${kids.length === 1 ? '1 podkategorie' : `${kids.length} podkategorie`}</span>` : ''}`;
    const line = `<div class="cat-row" style="--depth:${depth}"><div class="cat-label">${kids.length ? '<span class="cat-chevron" aria-hidden="true"></span>' : '<span class="cat-spacer"></span>'}<span class="cat-dot${depth ? ' sub' : ''}"></span>${name}</div><span class="num muted">${count}</span><span class="num">${total.sum ? czk(total.sum) : '—'}</span><span class="cat-actions"><a class="cat-act" href="${q({ prejmenovat: n.id })}" title="Přejmenovat" aria-label="Přejmenovat ${escape(n.name)}">${icon.rename}</a><a class="cat-act" href="${base}/presunout/${encodeURIComponent(n.id)}" title="Přesunout pod jinou kategorii" aria-label="Přesunout ${escape(n.name)}">${icon.move}</a><a class="cat-act danger" href="${base}/smazat/${encodeURIComponent(n.id)}" title="Smazat" aria-label="Smazat ${escape(n.name)}">${icon.del}</a></span></div>`;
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
