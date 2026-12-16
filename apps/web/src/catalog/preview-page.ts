import type { IconName } from '../icons';
import { escape, formatDate, formatDateTime } from '../layout';
import { button, callout, type ButtonVariant } from '../ui';
import type { Row } from '../changes';
import type { TenantScope } from '../tenancy';
import { categoryPath } from '../transactions';
import { KINDS, pohyby } from './manage';
import { grouped, kinds, money, scroll, states, table, types } from './html';
import type { catalogPreview, catalogReferences } from './read';

type Preview = Awaited<ReturnType<typeof catalogPreview>>;
type References = Awaited<ReturnType<typeof catalogReferences>>;

type Change = {
  id: string;
  name: string;
  kind: string;
  sort: number;
  parentId: string | null;
  isNew: boolean;
  archived: boolean;
  removed: boolean;
  restored: boolean;
  oldName: string | null;
  movedFrom: { parentId: string | null } | null;
  gained: number;
};

const PAGE = 25;
const str = (v: unknown) => (typeof v === 'string' ? v : null);
const isArchived = (row: Row | undefined) => Number(row?.archived ?? 0) === 1;
const u = (n: number, one: string, many: string) =>
  `${n.toLocaleString('cs-CZ')} ${n === 1 ? one : many}`;
const when = (value: string | null) => (value ? escape(formatDateTime(value)) : '');

/** Rozdíl katalogu před a po změně, odvozený jen z neměnného review. */
export function catalogDiff(p: Preview) {
  const draft = p.review.catalog!;
  const changedMapping = draft.mapping.filter((m) => m.sourceId !== m.targetId);
  const moving = new Map<string, { bank: number; cash: number }>();
  for (const row of draft.baseline) {
    if (!row.categoryId || !changedMapping.some((m) => m.sourceId === row.categoryId)) continue;
    const c = moving.get(row.categoryId) ?? { bank: 0, cash: 0 };
    if (row.entity === 'cash_entries') c.cash += row.count;
    else c.bank += row.count;
    moving.set(row.categoryId, c);
  }
  const movingTotal = (id: string) => (moving.get(id)?.bank ?? 0) + (moving.get(id)?.cash ?? 0);
  const gained = new Map<string, number>();
  for (const m of changedMapping)
    if (m.targetId) gained.set(m.targetId, (gained.get(m.targetId) ?? 0) + movingTotal(m.sourceId));
  const nodes = new Map<string, Change>();
  for (const [id, row] of p.after) {
    const old = p.before.get(id),
      gone = !isArchived(old) && isArchived(row),
      restored = Boolean(old) && isArchived(old) && !isArchived(row);
    if (isArchived(row) && !gone) continue;
    const live = !gone && Boolean(old) && !isArchived(old);
    const parentId = gone ? str(old?.parent_id) : str(row.parent_id);
    nodes.set(id, {
      id,
      name: String(gone ? old!.name : row.name),
      kind: String(row.kind),
      sort: Number(row.sort ?? 0),
      parentId,
      isNew: !old,
      archived: gone,
      removed: false,
      restored,
      oldName: live && String(old!.name) !== String(row.name) ? String(old!.name) : null,
      movedFrom:
        live && str(old!.parent_id) !== str(row.parent_id)
          ? { parentId: str(old!.parent_id) }
          : null,
      gained: gained.get(id) ?? 0,
    });
  }
  for (const [id, old] of p.before)
    if (!p.after.has(id))
      nodes.set(id, {
        id,
        name: String(old.name),
        kind: String(old.kind),
        sort: Number(old.sort ?? 0),
        parentId: str(old.parent_id),
        isNew: false,
        archived: false,
        removed: true,
        restored: false,
        oldName: null,
        movedFrom: null,
        gained: 0,
      });
  // Smazaná kategorie zůstane na původním místě, jen když tam rodič ve stromu pořád je.
  for (const n of nodes.values()) {
    const parent = n.parentId ? nodes.get(n.parentId) : undefined;
    const gone = (x: Change) => x.archived || x.removed;
    if (n.parentId && (!parent || (gone(parent) && !gone(n)))) n.parentId = null;
  }
  const all = [...nodes.values()];
  const ruleIds = new Set(p.review.operations.filter((o) => o.entity === 'rules').map((o) => o.id));
  const suggestionIds = new Set(
    p.review.operations.filter((o) => o.entity === 'rule_suggestions').map((o) => o.id),
  );
  let bank = 0,
    cash = 0;
  for (const c of moving.values()) {
    bank += c.bank;
    cash += c.cash;
  }
  return {
    nodes,
    changedMapping,
    moving,
    counts: {
      created: all.filter((n) => n.isNew).length,
      renamed: all.filter((n) => n.oldName !== null).length,
      moved: all.filter((n) => n.movedFrom).length,
      archived: all.filter((n) => n.archived).length,
      removed: all.filter((n) => n.removed).length,
      restored: all.filter((n) => n.restored).length,
      transactions: draft.bulkCount,
      bank,
      cash,
      rules: ruleIds.size,
      suggestions: suggestionIds.size,
    },
  };
}

const changed = (n: Change) =>
  n.isNew ||
  n.archived ||
  n.removed ||
  n.restored ||
  n.oldName !== null ||
  n.movedFrom !== null ||
  n.gained > 0;

function badge(
  kind: 'new' | 'renamed' | 'moved' | 'archived' | 'removed' | 'restored',
  text: string,
) {
  return `<span class="diff-badge diff-${kind}">${escape(text)}</span>`;
}

function tree(p: Preview, diff: ReturnType<typeof catalogDiff>) {
  const children = new Map<string | null, Change[]>();
  for (const n of diff.nodes.values()) {
    const list = children.get(n.parentId) ?? [];
    list.push(n);
    children.set(n.parentId, list);
  }
  for (const list of children.values())
    list.sort(
      (a, b) =>
        Number(a.archived || a.removed) - Number(b.archived || b.removed) ||
        a.sort - b.sort ||
        a.name.localeCompare(b.name, 'cs'),
    );
  const subtreeChanged = new Map<string, boolean>();
  const touched = (n: Change, depth = 0): boolean => {
    const known = subtreeChanged.get(n.id);
    if (known !== undefined) return known;
    const kids = depth > 10 ? [] : (children.get(n.id) ?? []);
    const result = kids.map((k) => touched(k, depth + 1)).some(Boolean) || changed(n);
    subtreeChanged.set(n.id, result);
    return result;
  };
  const targetOf = new Map(diff.changedMapping.map((m) => [m.sourceId, m.targetId]));
  const afterPath = (id: string) => categoryPath(id, p.after) || id;
  const notes = (n: Change) => {
    const parts: string[] = [];
    if (n.isNew) parts.push(badge('new', 'Nová'));
    if (n.restored) parts.push(badge('restored', 'Obnovená'));
    if (n.removed)
      parts.push(
        `${badge('removed', 'Odstraní se')} <span class="muted">kategorie z katalogu úplně zmizí</span>`,
      );
    if (n.oldName !== null)
      parts.push(
        `${badge('renamed', 'Přejmenovaná')} <span class="muted">dříve „${escape(n.oldName)}“</span>`,
      );
    if (n.movedFrom)
      parts.push(
        `${badge('moved', 'Přesunutá')} <span class="muted">${
          n.movedFrom.parentId
            ? `dříve pod „${escape(categoryPath(n.movedFrom.parentId, p.before) || n.movedFrom.parentId)}“`
            : 'dříve hlavní kategorie'
        }</span>`,
      );
    if (n.archived) {
      const target = targetOf.get(n.id);
      const moved = diff.moving.has(n.id);
      parts.push(
        `${badge('archived', 'Smazaná')}${
          target
            ? ` <span class="muted">pohyby a pravidla přejdou do „${escape(afterPath(target))}“</span>`
            : target === null && moved
              ? ' <span class="muted">pohyby zůstanou bez kategorie</span>'
              : ''
        }`,
      );
    }
    if (n.gained > 0)
      parts.push(`<span class="diff-gain">přibude ${escape(pohyby(n.gained))}</span>`);
    return parts.join(' ');
  };
  const row = (n: Change, depth: number): string => {
    const kids = depth > 10 ? [] : (children.get(n.id) ?? []);
    const open = kids.some((k) => touched(k, depth + 1));
    const line = `<div class="cat-row d${Math.min(depth, 4)}${changed(n) ? ' diff-changed' : ''}"><div class="cat-label">${kids.length ? '<span class="cat-chevron" aria-hidden="true"></span>' : '<span class="cat-spacer"></span>'}<span class="cat-dot${depth ? ' sub' : ''}"></span><span class="cat-name${depth ? '' : ' top'}${n.archived || n.removed ? ' diff-gone' : ''}" title="${escape(n.name)}">${escape(n.name)}</span>${kids.length && !open ? `<span class="muted cat-kids">${kids.length === 1 ? '1 podkategorie' : `${kids.length} podkategorie`}, beze změny</span>` : ''}</div><div class="diff-note">${notes(n)}</div></div>`;
    if (!kids.length) return `<div class="cat-leaf">${line}</div>`;
    return `<details class="cat-node"${open ? ' open' : ''}><summary>${line}</summary>${kids.map((k) => row(k, depth + 1)).join('')}</details>`;
  };
  const roots = children.get(null) ?? [];
  const order = [...Object.keys(KINDS), ...new Set(roots.map((r) => r.kind))].filter(
    (k, i, all) => all.indexOf(k) === i,
  );
  return order
    .map((kind) => {
      const list = roots.filter((r) => r.kind === kind);
      if (!list.length) return '';
      const label = KINDS[kind] ?? kinds[kind] ?? kind;
      const body = `<section class="cat-tree cat-diff" aria-label="${escape(label)} po změně"><div class="cat-row cat-header" aria-hidden="true"><span>Kategorie po změně</span><span>Co se mění</span></div>${list.map((r) => row(r, 0)).join('')}</section>`;
      return list.some((r) => touched(r))
        ? `<h3>${escape(label)}</h3>${body}`
        : `<details class="cat-archived diff-same"><summary>${escape(label)} – beze změny (kategorií: ${[...diff.nodes.values()].filter((n) => n.kind === kind).length})</summary>${body}</details>`;
    })
    .join('');
}

function summary(d: ReturnType<typeof catalogDiff>['counts']) {
  const tile = (label: string, n: number, note = '') =>
    `<div class="tile${n ? '' : ' tile-zero'}"><div class="tile-label">${escape(label)}</div><div class="hero">${n.toLocaleString('cs-CZ')}</div>${note ? `<div class="muted small">${note}</div>` : ''}</div>`;
  return `<div class="tiles diff-tiles">${[
    tile('Nové kategorie', d.created),
    tile('Přejmenované', d.renamed),
    tile('Přesunuté', d.moved),
    tile('Smazané (archivované)', d.archived),
    ...(d.removed ? [tile('Odstraněné', d.removed)] : []),
    ...(d.restored ? [tile('Obnovené', d.restored)] : []),
    tile(
      'Pohyby se změnou kategorie',
      d.transactions,
      d.bank + d.cash === d.transactions && d.cash
        ? escape(
            `bankovní ${d.bank.toLocaleString('cs-CZ')}, hotovost ${d.cash.toLocaleString('cs-CZ')}`,
          )
        : '',
    ),
    tile(
      'Pravidla se změnou kategorie',
      d.rules,
      d.suggestions
        ? escape(`dotčené návrhy pravidel: ${d.suggestions.toLocaleString('cs-CZ')}`)
        : '',
    ),
  ].join('')}</div>`;
}

function lead(status: string, d: ReturnType<typeof catalogDiff>['counts'], undo: boolean) {
  const what = [
    d.transactions ? `u ${u(d.transactions, 'pohybu', 'pohybů')}` : '',
    d.rules ? `${d.transactions ? '' : 'u '}${u(d.rules, 'pravidla', 'pravidel')}` : '',
  ]
    .filter(Boolean)
    .join(' a ');
  const subject = undo
    ? 'se vrátí dřívější podoba katalogu kategorií'
    : 'se změní katalog kategorií';
  const kat = (n: number) =>
    `${n.toLocaleString('cs-CZ')} ${n === 1 || (n >= 2 && n <= 4) ? 'kategorie' : 'kategorií'}`;
  if (status === 'proposed')
    return `Po potvrzení ${subject} podle náhledu níže${what ? ` a ${what} se změní kategorie` : ''}.${d.removed ? ` Z katalogu se úplně odstraní ${kat(d.removed)}.` : ''}`;
  if (status === 'rejected')
    return `Návrh byl odmítnut, nic se nezměnilo. Níže je pro kontrolu, co navrhoval.`;
  return `Touto změnou ${undo ? 'se vrátila dřívější podoba katalogu kategorií' : 'se změnil katalog kategorií'}${what ? ` a ${what} se změnila kategorie` : ''}.${d.removed ? ` Z katalogu se úplně odstranila ${kat(d.removed)}.` : ''}`;
}

export function catalogPreviewBody(opts: {
  scope: TenantScope;
  id: string;
  base: string;
  p: Preview;
  refs: References;
  offset: number;
  openDetail: boolean;
  openRefs: boolean;
}) {
  const { scope, id, base, p, refs, offset } = opts;
  const draft = p.review.catalog!,
    status = p.set.status,
    undo = Boolean(draft.undoOf),
    diff = catalogDiff(p),
    d = diff.counts;
  const oldName = (id: string | null) =>
      !id
        ? 'Bez kategorie'
        : p.before.has(id)
          ? categoryPath(id, p.before)
          : categoryPath(id, p.after) || id,
    newName = (id: string | null) =>
      !id
        ? 'Bez kategorie'
        : p.after.has(id)
          ? categoryPath(id, p.after)
          : categoryPath(id, p.before) || id;
  const form = (
    action: string,
    text: string,
    variant: ButtonVariant = 'primary',
    name: IconName = 'check',
  ) =>
    `<form method="post" action="${base}/${action}">${button(text, { variant, icon: name })}</form>`;
  const safe =
    'Pohyby se nemažou: částky, data, účty, typy i párování zůstanou, mění se jen jejich kategorie.';
  const actions =
    status === 'proposed'
      ? p.pendingSnapshotAvailable
        ? `<div class="diff-actions">${form('potvrdit', 'Potvrdit změnu')}${form('odmitnout', 'Odmítnout návrh', 'reject', 'close')}</div><p class="muted small">${safe} Odmítnutí nic nezmění, návrh se jen uzavře. Potvrzenou změnu půjde později vrátit.</p>`
        : callout(
            'warning',
            '<p>Podklady potřebné k potvrzení tohoto náhledu nejsou dostupné, například po obnově ze zálohy. Tento plán nelze potvrdit; výslovně jej odmítněte a vytvořte nový náhled z aktuálního katalogu.</p>',
          ) +
          `<div class="diff-actions">${form('odmitnout', 'Odmítnout návrh', 'reject', 'close')}</div>`
      : status === 'applied'
        ? `<div class="diff-actions">${form('inverse', 'Navrhnout vrácení této změny', 'secondary', 'undo')}</div><p class="muted small">Vrácení nejdřív připraví nový náhled, který znovu výslovně potvrdíte.</p>`
        : '';
  const stateNote =
    status === 'applied'
      ? callout(
          'info',
          `<p>Změna byla provedena${p.set.applied_at ? ` ${when(p.set.applied_at)}` : ''}.</p>`,
        )
      : status === 'rejected'
        ? callout(
            'info',
            `<p>Návrh byl odmítnut${p.set.decided_at ? ` ${when(p.set.decided_at)}` : ''}. Nic se nezměnilo.</p>`,
          )
        : status === 'reverted'
          ? callout(
              'info',
              `<p>Změna byla provedena a později vrácena${p.set.reverted_at ? ` ${when(p.set.reverted_at)}` : ''}.</p>`,
            )
          : '';
  const mappingSection = undo
    ? `<p>Tento návrh vrací pohyby a pravidla do kategorií, ve kterých byly před <a href="${escape(`/t/${encodeURIComponent(scope.tenantId)}/kategorie/zmeny/${encodeURIComponent(draft.undoOf!)}`)}">původní změnou</a>. Konkrétní pohyby jsou v části Dotčené pohyby.</p>`
    : diff.changedMapping.length
      ? `<p class="muted">Jen kategorie, jejichž pohyby a pravidla se přesouvají jinam. Kategorie, které zůstávají, tu nejsou.</p><section class="cat-tree cat-map" aria-label="Přesun pohybů mezi kategoriemi"><div class="cat-row cat-header" aria-hidden="true"><span>Z kategorie</span><span>Do kategorie</span><span class="num">Pohyby</span></div>${diff.changedMapping
          .map((m) => {
            const n =
              (diff.moving.get(m.sourceId)?.bank ?? 0) + (diff.moving.get(m.sourceId)?.cash ?? 0);
            return `<div class="cat-row"><span>${escape(oldName(m.sourceId))}</span><span>→ ${m.targetId ? escape(newName(m.targetId)) : '<em>Bez kategorie</em>'}</span><span class="num">${n.toLocaleString('cs-CZ')}</span></div>`;
          })
          .join('')}</section>`
      : '<p>Žádné pohyby ani pravidla se nepřesouvají do jiné kategorie; mění se jen názvy nebo uspořádání katalogu.</p>';

  const targets = p.review.operations
    .filter((op) => op.entity === 'categories' && op.after)
    .map((op) => op.id)
    .filter((tid, i, all) => all.indexOf(tid) === i)
    .map((tid) => ({ id: tid, row: p.after.get(tid), isNew: !p.before.has(tid) }))
    .filter((t) => t.row && !isArchived(t.row));
  const definitions = targets.length
    ? table(
        'Nové a upravené cílové kategorie',
        '<th>Kategorie</th><th>Druh</th><th>Změna</th>',
        targets
          .map(
            ({ id, row, isNew }) =>
              `<tr><td>${scroll(categoryPath(id, p.after), 'Kategorie s cestou')}</td><td>${escape(kinds[String(row!.kind)] ?? String(row!.kind))}</td><td>${isNew ? 'Nová' : 'Upravená'}</td></tr>`,
          )
          .join(''),
      )
    : '<p>Žádná nová ani upravená cílová kategorie.</p>';
  const fullMapping = undo
    ? '<p>Návrh vrácení nemá vlastní mapování; obnovuje zařazení zaznamenaná v auditu původní změny.</p>'
    : table(
        'Úplné mapování původní a cílové kategorie',
        '<th>Původní kategorie</th><th>Cílová kategorie</th>',
        draft.mapping
          .map(
            (m) =>
              `<tr><td>${scroll(oldName(m.sourceId), 'Původní název')}</td><td>${scroll(newName(m.targetId), 'Cílový název')}</td></tr>`,
          )
          .join(''),
      );
  const before = grouped(draft.baseline),
    after = grouped(draft.expected);
  const financial = table(
    'Kontrolní součty po měnách a typech',
    '<th>Rozsah</th><th>Před</th><th>Po</th>',
    [...before]
      .slice(offset, offset + PAGE)
      .map(([key, b]) => {
        const a = after.get(key)!;
        return `<tr><td>${b.entity === 'cash_entries' ? 'Hotovost' : (types[b.type ?? ''] ?? 'Bankovní pohyby bez typu')} · ${escape(b.currency)}</td><td>${b.count} pohybů<br>${escape(money(b.amountMinorText, b.currency))}</td><td>${a.count} pohybů<br>${escape(money(a.amountMinorText, a.currency))}</td></tr>`;
      })
      .join(''),
  );
  const expected = table(
    'Výsledné rozdělení kategorií',
    '<th>Kategorie a rozsah</th><th>Počet</th><th>Částka</th>',
    draft.expected
      .slice(offset, offset + PAGE)
      .map(
        (row) =>
          `<tr><td>${scroll(newName(row.categoryId), 'Kategorie')} ${row.entity === 'cash_entries' ? 'Hotovost' : (types[row.type ?? ''] ?? 'Bez typu')}</td><td>${row.count}</td><td>${escape(money(row.amountMinorText, row.currency))}</td></tr>`,
      )
      .join(''),
  );
  const opsBy = new Map<string, number>();
  for (const op of p.review.operations)
    opsBy.set(`${op.entity} · ${op.action}`, (opsBy.get(`${op.entity} · ${op.action}`) ?? 0) + 1);
  const detail = `<details class="cat-archived diff-detail" id="detail"${opts.openDetail ? ' open' : ''}><summary>Detail pro kontrolu (revize, kontrolní součty, operace)</summary><dl class="diff-dl"><dt>Sada změn</dt><dd><code>${escape(id)}</code></dd><dt>Stav</dt><dd>${escape(states[status] ?? status)}</dd><dt>Důvod</dt><dd>${escape(p.set.description ?? '')}</dd><dt>Revize katalogu</dt><dd>${escape(String(draft.revision))}</dd><dt>Řídicí operace</dt><dd>${p.review.operations.length}: ${[...opsBy].map(([k, v]) => `${escape(k)} ${v}`).join(', ')}</dd><dt>Zmrazené reference</dt><dd>${draft.bulkCount.toLocaleString('cs-CZ')} bankovních a hotovostních pohybů; kontext ${draft.contextBytes.toLocaleString('cs-CZ')} B</dd></dl><p class="muted small">Limity: 4 KiB na kontext, 10 MiB kontextu celkem, ID nejvýše 160 znaků, ID a kontext dohromady 16 MiB a nejvýše 50 000 referencí. Katalogové změny nespouštějí učení. Přesné součty před a po jsou zvlášť pro každou měnu a typ pohybu; měny se nesčítají.</p><h3>Cílové kategorie</h3>${definitions}<h3>Úplné mapování</h3>${fullMapping}<h3>Kontrolní součty</h3>${financial}<h3>Výsledné rozdělení</h3>${expected}${Math.max(before.size, draft.expected.length) > offset + PAGE ? `<p><a href="${base}?skupiny=${offset + PAGE}#detail">Další kontrolní skupiny</a></p>` : ''}<p><a href="/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(id)}">Podrobný technický náhled operací a audit</a></p></details>`;
  const refsTable = table(
    'Kontrolované pohyby',
    '<th>Pohyb</th><th>Před</th><th>Po</th>',
    refs.items
      .map(
        (r) =>
          `<tr><td>${r.entity === 'cash_entries' ? 'Hotovost' : 'Bankovní pohyb'} · ${escape(formatDate(String(r.context.booked_at ?? r.context.occurred_at)))}<br>${escape(money(String(r.context.amount), String(r.context.currency)))}</td><td>${scroll(oldName(r.beforeId), 'Původní kategorie pohybu')}</td><td>${scroll(newName(r.afterId), 'Nová kategorie pohybu')}</td></tr>`,
      )
      .join(''),
  );
  const refsSection = `<details class="cat-archived" id="pohyby"${opts.openRefs ? ' open' : ''}><summary>Dotčené pohyby (${escape(pohyby(draft.bulkCount))})</summary><p>${refs.source === 'append_only_audit' ? 'Podklady provedené změny zůstávají v auditu.' : refs.source === 'rejected_preview_rows_removed' ? 'Návrh byl odmítnut. Pro další změnu vytvořte nový náhled.' : 'Podklady tohoto náhledu. Po obnově ze zálohy je třeba neprovedený návrh odmítnout a vytvořit nový náhled aktuálních dat.'}</p>${refsTable}${refs.nextCursor ? `<p><a href="${base}?${new URLSearchParams({ afterRow: String(refs.nextCursor.afterRow) })}#pohyby">Další pohyby</a></p>` : ''}</details>`;
  return `<div class="cat-page catalog diff-page"><p><a href="/t/${encodeURIComponent(scope.tenantId)}/kategorie">← Kategorie</a></p><div class="cat-head"><div><h1>${undo ? 'Vrácení změny kategorií' : 'Hromadná změna kategorií'}</h1><p class="muted">${escape(p.set.description ?? '')}</p></div><span class="chip chip-app diff-state">${escape(states[status] ?? status)}</span></div>${stateNote}<p class="diff-lead">${escape(lead(status, d, undo))}</p>${actions}<h2>Souhrn</h2>${summary(d)}<h2>Katalog po změně</h2><p class="muted">Změněné kategorie jsou označené; větve beze změny jsou sbalené a dají se rozbalit.</p>${tree(p, diff)}<h2>Kam se přesunou pohyby</h2>${mappingSection}${refsSection}${detail}${status === 'proposed' && p.pendingSnapshotAvailable ? `<h2>Rozhodnutí</h2>${actions}` : ''}</div>`;
}
