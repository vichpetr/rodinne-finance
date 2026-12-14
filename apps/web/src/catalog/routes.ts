import { Hono } from 'hono';
import type { IconName } from '../icons';
import { button, callout, type ButtonVariant } from '../ui';
import { escape, page, tenantPage } from '../layout';
import { boundedBody } from '../documents/files';
import { ToolError } from '../mcp/tools';
import {
  applyChanges,
  applyProposed,
  ChangeError,
  rejectProposed,
  revertChangeSet,
} from '../changes';
import { CATEGORY_DIRECTIONS, DIRECTION_LABELS, isCategoryDirection } from '../category-direction';
import type { Snapshot } from '../rule-learning';
import type { AppEnv } from '../types';
import {
  MAX_CATEGORY_DEPTH,
  catalogOwner,
  catalogRows,
  proposeCatalog,
  type CatalogInput,
} from './domain';
import { categoryPath } from '../transactions';
import { catalogInventory, catalogPreview, catalogPath, catalogReferences } from './read';
import { proposeCatalogUndo } from './undo';
import { manageRoutes } from './manage-routes';
import type { CatalogTotal } from './policy';
const kinds: Record<string, string> = {
  income: 'Příjmová',
  expense: 'Výdajová',
  transfer: 'Převodová',
  investment: 'Investiční',
};
const types: Record<string, string> = {
  income: 'Příjem',
  expense: 'Výdaj',
  internal_transfer: 'Vlastní převod',
  tenant_transfer: 'Převod mezi rodinami',
  investment: 'Investice',
  extraordinary: 'Mimořádný pohyb',
};
const states: Record<string, string> = {
  proposed: 'K potvrzení',
  applied: 'Provedeno',
  rejected: 'Odmítnuto',
  reverted: 'Vráceno',
};
const scroll = (value: string, label: string) =>
  `<div class="catalog-cell" role="region" tabindex="0" aria-label="${escape(label)}">${escape(value)}</div>`;
const table = (label: string, header: string, rows: string) =>
  `<p class="muted">Tabulku lze posouvat vodorovně, také klávesnicí po zaměření; dlouhý obsah buněk má vlastní posuv.</p><div class="table-wrap" role="region" tabindex="0" aria-label="${escape(label)}"><table><thead><tr>${header}</tr></thead><tbody>${rows}</tbody></table></div>`;
function money(value: string, currency: string) {
  const n = BigInt(value),
    abs = n < 0n ? -n : n;
  return `${n < 0n ? '−' : ''}${(abs / 100n).toLocaleString('cs-CZ')},${(abs % 100n).toString().padStart(2, '0')} ${currency}`;
}
function grouped(rows: CatalogTotal[]) {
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
const DIRECTION_DESCRIPTION = 'Změna použitelnosti kategorií (příjem/výdaj)';
const queryOffset = (s: string | undefined) => {
  const n = Number(s ?? 0);
  return Number.isInteger(n) && n >= 0 && n <= 2000 ? n : 0;
};
export function catalogRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    catalogOwner(c.get('tenant'));
    await next();
  });
  app.onError((e, c) => {
    if (
      e instanceof ToolError ||
      (e instanceof Error && /constraint|changed|record|catalog|proposed/i.test(e.message))
    )
      return c.html(
        page(
          'Katalog kategorií',
          `<div class="catalog"><h1>Plán nelze bezpečně provést</h1>${callout('error', `<p>${escape(e instanceof ToolError ? e.message : 'Změnily se podklady nebo stav návrhu. Obnovte katalog a vytvořte nový náhled; starý návrh lze výslovně odmítnout.')}</p>`, true)}<p><a href="/t/${encodeURIComponent(c.get('tenant').tenantId)}/kategorie">Zpět na katalog</a></p></div>`,
        ),
        409,
      );
    throw e;
  });
  manageRoutes(app);
  app.get('/hromadne', async (c) => {
    const scope = c.get('tenant'),
      data = await catalogInventory(scope),
      base = `/t/${encodeURIComponent(scope.tenantId)}/kategorie`;
    const tree = new Map(data.categories.map((x) => [String(x.id), x]));
    const active = data.categories.filter((x) => x.archived !== 1),
      archived = data.categories.filter((x) => x.archived === 1),
      rows = active
        .map(
          (row, index) =>
            `<tr><td>${scroll(categoryPath(String(row.id), tree) + (row.archived ? ' (archivovaná)' : ''), 'Původní kategorie')}<span class="muted">${escape(kinds[String(row.kind)] ?? String(row.kind))}; pohyby ${row.bankCount}, hotovost ${row.cashCount}</span><input type="hidden" name="source_${index}" value="${escape(String(row.id))}"></td><td><label>Cílová kategorie<select name="target_${index}"><option value="">Bez kategorie</option>${active
              .filter((x) => x.kind === row.kind)
              .map(
                (x) =>
                  `<option value="${escape(String(x.id))}"${x.id === row.id ? ' selected' : ''}>${escape(categoryPath(String(x.id), tree))}</option>`,
              )
              .join(
                '',
              )}</select></label></td><td><label>Název, pokud kategorie zůstane cílem<input name="name_${index}" maxlength="200" value="${escape(String(row.name))}"></label><label>Nadřazená kategorie<select name="parent_${index}"><option value="">Žádná (hlavní kategorie)</option>${active
              .filter((x) => x.kind === row.kind && x.id !== row.id)
              .map(
                (x) =>
                  `<option value="${escape(String(x.id))}"${x.id === row.parent_id ? ' selected' : ''}>${escape(categoryPath(String(x.id), tree))}</option>`,
              )
              .join('')}</select></label></td></tr>`,
        )
        .join('');
    const pending = await scope
      .prepare(
        "SELECT id,description,status FROM change_sets WHERE tenant_id=?1 AND json_extract(review,'$.policy')='mcp_category_catalog_v1' ORDER BY created_at DESC LIMIT 10",
      )
      .all<{ id: string; description: string; status: string }>();
    const directionSets = await scope
      .prepare(
        "SELECT id,status,applied_at FROM change_sets WHERE tenant_id=?1 AND source='ui' AND description=?2 ORDER BY applied_at DESC,id LIMIT 5",
        DIRECTION_DESCRIPTION,
      )
      .all<{ id: string; status: string; applied_at: string }>();
    const conflicts = active.filter((row) => row.positiveCount > 0 && row.negativeCount > 0);
    const directionRows = active
      .map(
        (row, index) =>
          `<tr><td>${scroll(categoryPath(String(row.id), tree), 'Kategorie')}<span class="muted">${escape(kinds[String(row.kind)] ?? String(row.kind))}</span><input type="hidden" name="id_${index}" value="${escape(String(row.id))}"><input type="hidden" name="was_${index}" value="${escape(row.direction)}"></td><td class="num">${row.positiveCount}</td><td class="num">${row.negativeCount}${row.positiveCount > 0 && row.negativeCount > 0 ? '<div class="error-text">Obě znaménka</div>' : ''}</td><td><label>Použitelnost<select name="direction_${index}">${CATEGORY_DIRECTIONS.map((d) => `<option value="${d}"${d === row.direction ? ' selected' : ''}>${escape(DIRECTION_LABELS[d])}</option>`).join('')}</select></label></td></tr>`,
      )
      .join('');
    const directionSection = active.length
      ? `<section id="smer"><h2>Použitelnost podle směru</h2><p>Určuje, které kategorie se nabízejí u příchozích (kladných) a odchozích (záporných) pohybů. Nesouvisí s druhem kategorie ani s typem pohybu. Změna neupraví existující přiřazení ani částky; pohyby, kterým kategorie přestane sedět, najdete v Pohybech filtrem „kategorie nesedí ke směru“.</p>${conflicts.length ? callout('warning', `<p>Kategorie s kladnými i zápornými pohyby: ${conflicts.length}. Před omezením zkontrolujte jejich pohyby, například vratky.</p>`) : ''}<form method="post" action="${base}/smer"><input type="hidden" name="count" value="${active.length}">${table('Použitelnost kategorií', '<th>Kategorie</th><th>Kladných pohybů</th><th>Záporných pohybů</th><th>Použitelnost</th>', directionRows)}${button('Uložit použitelnost', { icon: 'save' })}</form>${directionSets.results.length ? `<h3>Poslední změny použitelnosti</h3><ul>${directionSets.results.map((r) => `<li>${escape(r.applied_at ?? '')} – ${escape(states[r.status] ?? r.status)}${r.status === 'applied' ? `<form method="post" action="${base}/smer/${encodeURIComponent(r.id)}/vratit" class="inline">${button('Vrátit tuto změnu', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`).join('')}</ul>` : ''}</section>`
      : '';
    return c.html(
      await tenantPage(
        c,
        'Hromadná přestavba kategorií',
        `<div class="catalog"><p><a href="/t/${encodeURIComponent(scope.tenantId)}/kategorie">← Kategorie</a></p><h1>Hromadná přestavba kategorií</h1><p class="muted">Pokročilá volba pro změnu celého katalogu najednou. Vlevo je každá dnešní kategorie, vpravo kategorie, do které mají její pohyby po přestavbě patřit. Když vyberete tu samou, kategorie zůstane (případně s novým názvem); když jinou, sloučí se do ní a zmizí. Běžné přejmenování a mazání je jednodušší přímo ve stromu kategorií.</p><p>Jeden pohyb má jednu kategorii. Kategorie může mít nejvýš jednu nadřazenou kategorii, strom má nejvýš ${MAX_CATEGORY_DEPTH} úrovní. Zde připravíte katalog a výslovné mapování; změnu provedete až po kontrole a výslovném potvrzení náhledu. Částky, typy, osoby, párování i původ zůstanou.</p><p>Nové kategorie založíte ve stromu kategorií.</p><ul>${pending.results.map((r) => `<li><a href="${catalogPath(scope, r.id)}">${escape(r.description ?? r.id)}</a> – ${states[r.status] ?? escape(r.status)}</li>`).join('')}</ul><form method="post" action="${base}/navrh"><input type="hidden" name="count" value="${data.categories.length}">${archived.map((row, index) => `<input type="hidden" name="source_${active.length + index}" value="${escape(String(row.id))}"><input type="hidden" name="target_${active.length + index}" value="${escape(String(row.id))}">`).join('')}<label>Důvod<input name="reason" maxlength="1000" required></label>${table('Mapování kategorií', '<th>Dnešní kategorie</th><th>Pohyby po přestavbě patří do</th><th>Název a umístění, pokud kategorie zůstane</th>', rows)}${archived.length ? `<h2>Historické archivované kategorie</h2><p>Tyto řádky zůstávají beze změny včetně historických přiřazení. Jejich výslovné přemapování vyžaduje samostatný návrh.</p>${table('Historické kategorie', '<th>Kategorie</th><th>Bankovní použití</th><th>Hotovostní použití</th>', archived.map((row) => `<tr><td>${scroll(String(row.name), 'Archivovaná kategorie')}</td><td>${row.bankCount}</td><td>${row.cashCount}</td></tr>`).join(''))}` : ''}<p>Název cíle se bere z jeho vlastního řádku, ne z archivovaného aliasu. Každý cíl bude právě jednou. Druhy se nemění; odlišné role převodů nelze sloučit.</p>${button('Vytvořit neměnný náhled', { icon: 'plus' })}</form>${directionSection}</div>`,
      ),
    );
  });
  app.post('/smer', async (c) => {
    const scope = c.get('tenant');
    const data = new URLSearchParams(
        new TextDecoder().decode(await boundedBody(c.req.raw, 64 * 1024)),
      ),
      count = Number(data.get('count'));
    if (!Number.isInteger(count) || count < 1 || count > 200)
      throw new ToolError('Neplatný počet kategorií.');
    const ops: { action: 'update'; entity: string; id: string; values: Record<string, unknown> }[] =
        [],
      expected: Snapshot[] = [];
    for (let i = 0; i < count; i++) {
      const id = data.get('id_' + i) ?? '',
        was = data.get('was_' + i),
        next = data.get('direction_' + i);
      if (!id || !isCategoryDirection(was) || !isCategoryDirection(next))
        throw new ToolError('Neplatná použitelnost kategorie.');
      if (was === next) continue;
      expected.push({ entity: 'categories', id, values: { direction: was, archived: 0 } });
      ops.push({ action: 'update', entity: 'categories', id, values: { direction: next } });
    }
    if (ops.length)
      await applyChanges(
        scope,
        { source: 'ui', userId: c.get('user').id, description: DIRECTION_DESCRIPTION },
        ops,
        expected,
      ).catch((error: unknown) => {
        throw error instanceof ChangeError
          ? new ToolError('Kategorie se mezitím změnily. Obnovte stránku a zkuste to znovu.')
          : error;
      });
    return c.redirect(`/t/${encodeURIComponent(scope.tenantId)}/kategorie/hromadne#smer`, 303);
  });
  app.post('/smer/:id/vratit', async (c) => {
    const scope = c.get('tenant'),
      id = c.req.param('id');
    const set = await scope
      .prepare(
        'SELECT operations FROM change_sets WHERE tenant_id=?1 AND id=?2 AND source=?3 AND description=?4',
        id,
        'ui',
        DIRECTION_DESCRIPTION,
      )
      .first<{ operations: string }>();
    const ops = set ? (JSON.parse(set.operations) as { entity: string; values: object }[]) : [];
    if (
      !ops.length ||
      ops.some((op) => op.entity !== 'categories' || Object.keys(op.values).join() !== 'direction')
    )
      throw new ToolError('Změna použitelnosti nebyla nalezena.');
    await revertChangeSet(scope, id, c.get('user').id);
    return c.redirect(`/t/${encodeURIComponent(scope.tenantId)}/kategorie/hromadne#smer`, 303);
  });
  app.post('/navrh', async (c) => {
    const data = new URLSearchParams(
        new TextDecoder().decode(await boundedBody(c.req.raw, 128 * 1024)),
      ),
      count = Number(data.get('count'));
    if (!Number.isInteger(count) || count < 1 || count > 200)
      throw new ToolError('Neplatný počet kategorií.');
    const scope = c.get('tenant'),
      current = await catalogRows(scope, 'categories'),
      definitions = new Map(current.map((r) => [String(r.id), r]));
    const input: CatalogInput = { reason: data.get('reason') ?? '', mapping: [], categories: [] },
      targets = new Set<string>(),
      names = new Map<string, string>(),
      parents = new Map<string, string | null>();
    for (let i = 0; i < count; i++) {
      const sourceId = data.get('source_' + i) ?? '',
        targetId = data.get('target_' + i) || null;
      input.mapping.push({ sourceId, targetId });
      names.set(sourceId, data.get('name_' + i) ?? '');
      parents.set(sourceId, data.get('parent_' + i) || null);
      if (targetId && !(targetId === sourceId && definitions.get(sourceId)?.archived === 1))
        targets.add(targetId);
    }
    const targetOf = new Map(input.mapping.map((m) => [m.sourceId, m.targetId]));
    for (const id of targets) {
      const old = definitions.get(id),
        parent = parents.get(id) ?? null;
      if (!old) throw new ToolError('Cíl není součástí aktuálního katalogu.');
      input.categories.push({
        id,
        name: names.get(id) ?? '',
        kind: String(old.kind),
        sort: Number(old.sort),
        parentId: parent === null ? null : (targetOf.get(parent) ?? parent),
      });
    }
    const id = await proposeCatalog(scope, c.get('user').id, input, 'ui');
    return c.redirect(catalogPath(scope, id), 303);
  });
  app.get('/zmeny/:id', async (c) => {
    const scope = c.get('tenant'),
      id = c.req.param('id'),
      p = await catalogPreview(scope, id),
      draft = p.review.catalog!,
      offset = queryOffset(c.req.query('skupiny'));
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
    const maps = draft.undoOf
      ? `<p>Tento náhled vrácení obnovuje původní zařazení z vybrané změny. Provede se až po výslovném potvrzení tohoto nového náhledu.</p>`
      : table(
          'Původní a cílový katalog',
          '<th>Původní kategorie</th><th>Cílová kategorie</th>',
          draft.mapping
            .map(
              (m) =>
                `<tr><td>${scroll(oldName(m.sourceId), 'Původní název')}</td><td>${scroll(newName(m.targetId), 'Cílový název')}</td></tr>`,
            )
            .join(''),
        );
    const targets = p.review.operations
      .filter((op) => op.entity === 'categories' && op.after)
      .map((op) => ({ id: op.id, isNew: op.before === null, row: p.after.get(op.id) }))
      .filter((t, i, all) => t.row && !t.row.archived && all.findIndex((o) => o.id === t.id) === i)
      .map((t) => ({
        ...t,
        isNew: p.review.operations.some(
          (op) => op.entity === 'categories' && op.id === t.id && op.before === null,
        ),
      }));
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
    const before = grouped(draft.baseline),
      after = grouped(draft.expected);
    const financial = table(
      'Kontrolní součty po měnách a typech',
      '<th>Rozsah</th><th>Před</th><th>Po</th>',
      [...before]
        .slice(offset, offset + 25)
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
        .slice(offset, offset + 25)
        .map(
          (row) =>
            `<tr><td>${scroll(newName(row.categoryId), 'Kategorie')} ${row.entity === 'cash_entries' ? 'Hotovost' : (types[row.type ?? ''] ?? 'Bez typu')}</td><td>${row.count}</td><td>${escape(money(row.amountMinorText, row.currency))}</td></tr>`,
        )
        .join(''),
    );
    const refs = await catalogReferences(scope, id, {
      limit: 25,
      ...(c.req.query('afterRow') ? { afterRow: Number(c.req.query('afterRow')) } : {}),
    });
    const refsTable = table(
      'Kontrolované pohyby',
      '<th>Pohyb</th><th>Před</th><th>Po</th>',
      refs.items
        .map(
          (r) =>
            `<tr><td>${r.entity === 'cash_entries' ? 'Hotovost' : 'Bankovní pohyb'} · ${escape(String(r.context.booked_at ?? r.context.occurred_at))}<br>${escape(money(String(r.context.amount), String(r.context.currency)))}</td><td>${scroll(oldName(r.beforeId), 'Původní kategorie pohybu')}</td><td>${scroll(newName(r.afterId), 'Nová kategorie pohybu')}</td></tr>`,
        )
        .join(''),
    );
    const base = catalogPath(scope, id),
      form = (
        action: string,
        text: string,
        variant: ButtonVariant = 'primary',
        name: IconName = 'check',
      ) =>
        `<form method="post" action="${base}/${action}">${button(text, { variant, icon: name })}</form>`;
    return c.html(
      await tenantPage(
        c,
        'Náhled katalogu',
        `<div class="catalog"><p><a href="/t/${encodeURIComponent(scope.tenantId)}/kategorie">← Kategorie</a></p><h1>Konkrétní změna katalogu</h1><p>${escape(states[p.set.status] ?? p.set.status)} · ${escape(p.set.description ?? '')}</p><p>Zařazení se změní u ${draft.bulkCount.toLocaleString('cs-CZ')} bankovních a hotovostních pohybů. Potvrzujete jejich kategorie a podobu katalogu uvedenou níže. Přesné součty před a po jsou uvedené zvlášť pro každou měnu a typ pohybu.</p><h2>Cílové kategorie</h2>${definitions}${maps}<h2>Kontrolní součty</h2>${financial}<h2>Výsledné rozdělení</h2>${expected}${Math.max(before.size, draft.expected.length) > offset + 25 ? `<p><a href="${base}?skupiny=${offset + 25}">Další kontrolní skupiny</a></p>` : ''}<h2>Pohyby se změnou zařazení</h2><p>${refs.source === 'append_only_audit' ? 'Podklady provedené změny zůstávají v auditu.' : refs.source === 'rejected_preview_rows_removed' ? 'Návrh byl odmítnut. Pro další změnu vytvořte nový náhled.' : 'Podklady tohoto náhledu. Po obnově ze zálohy je třeba neprovedený návrh odmítnout a vytvořit nový náhled aktuálních dat.'}</p>${refsTable}${refs.nextCursor ? `<p><a href="${base}?${new URLSearchParams({ afterRow: String(refs.nextCursor.afterRow) })}">Další pohyby</a></p>` : ''}<details><summary>Technické podrobnosti a audit</summary><p>${p.review.operations.length} řídicích operací; kontext ${draft.contextBytes.toLocaleString('cs-CZ')} B. Limity: 4 KiB na kontext, 10 MiB kontextu celkem, ID nejvýše 160 znaků, ID a kontext dohromady 16 MiB a nejvýše 50 000 referencí. Katalogové změny nespouštějí učení.</p><p><a href="/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(id)}">Podrobný technický náhled operací a audit</a></p></details>${p.set.status === 'proposed' ? (p.pendingSnapshotAvailable ? form('potvrdit', 'Výslovně potvrdit tento katalog') : callout('warning', '<p>Podklady potřebné k potvrzení tohoto náhledu nejsou dostupné, například po obnově ze zálohy. Tento plán nelze potvrdit; výslovně jej odmítněte a vytvořte nový náhled z aktuálního katalogu.</p>')) + form('odmitnout', 'Odmítnout tento návrh', 'reject', 'close') : p.set.status === 'applied' ? form('inverse', 'Navrhnout konkrétní vrácení katalogu', 'secondary', 'undo') : ''}</div>`,
      ),
    );
  });
  app.post('/zmeny/:id/potvrdit', async (c) => {
    await catalogPreview(c.get('tenant'), c.req.param('id'));
    await applyProposed(c.get('tenant'), c.req.param('id'), c.get('user').id);
    return c.redirect(catalogPath(c.get('tenant'), c.req.param('id')), 303);
  });
  app.post('/zmeny/:id/odmitnout', async (c) => {
    await catalogPreview(c.get('tenant'), c.req.param('id'));
    await rejectProposed(c.get('tenant'), c.req.param('id'), c.get('user').id);
    return c.redirect(catalogPath(c.get('tenant'), c.req.param('id')), 303);
  });
  app.post('/zmeny/:id/inverse', async (c) => {
    const id = await proposeCatalogUndo(c.get('tenant'), c.get('user').id, c.req.param('id'), 'ui');
    return c.redirect(catalogPath(c.get('tenant'), id), 303);
  });
  return app;
}
