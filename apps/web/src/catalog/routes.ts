import { Hono } from 'hono';
import { button, callout } from '../ui';
import { escape, formatDateTime, page, tenantPage } from '../layout';
import { boundedBody } from '../documents/files';
import { ToolError } from '../mcp/tools';
import {
  applyChanges,
  applyProposed,
  ChangeError,
  currentOwnerGuard,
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
import { kinds, scroll, states, table } from './html';
import { catalogPreviewBody } from './preview-page';
import { kindDirectionPlan } from './direction-by-kind';
const DIRECTION_DESCRIPTION = 'Změna použitelnosti kategorií (příjem/výdaj)';
const STALE_DIRECTION = 'Kategorie se mezitím změnily. Obnovte stránku a zkuste to znovu.';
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
      ? `<section id="smer"><h2>Použitelnost podle směru</h2><p>Určuje, které kategorie se nabízejí u příchozích (kladných) a odchozích (záporných) pohybů. Nesouvisí s druhem kategorie ani s typem pohybu. Změna neupraví existující přiřazení ani částky; pohyby, kterým kategorie přestane sedět, najdete v Pohybech filtrem „kategorie nesedí ke směru“.</p>${conflicts.length ? callout('warning', `<p>Kategorie s kladnými i zápornými pohyby: ${conflicts.length}. Před omezením zkontrolujte jejich pohyby, například vratky.</p>`) : ''}<p><a href="${base}/smer/podle-druhu">Nastavit směr podle druhu kategorie</a> <span class="muted">– příjmové kategorie jen pro příjem, výdajové jen pro výdaj; nejdřív uvidíte náhled.</span></p><form method="post" action="${base}/smer"><input type="hidden" name="count" value="${active.length}">${table('Použitelnost kategorií', '<th>Kategorie</th><th>Kladných pohybů</th><th>Záporných pohybů</th><th>Použitelnost</th>', directionRows)}${button('Uložit použitelnost', { icon: 'save' })}</form>${directionSets.results.length ? `<h3>Poslední změny použitelnosti</h3><ul>${directionSets.results.map((r) => `<li>${escape(formatDateTime(r.applied_at))} – ${escape(states[r.status] ?? r.status)}${r.status === 'applied' ? `<form method="post" action="${base}/smer/${encodeURIComponent(r.id)}/vratit" class="inline">${button('Vrátit tuto změnu', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`).join('')}</ul>` : ''}</section>`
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
        throw error instanceof ChangeError ? new ToolError(STALE_DIRECTION) : error;
      });
    return c.redirect(`/t/${encodeURIComponent(scope.tenantId)}/kategorie/hromadne#smer`, 303);
  });
  app.get('/smer/podle-druhu', async (c) => {
    const scope = c.get('tenant'),
      base = `/t/${encodeURIComponent(scope.tenantId)}/kategorie`,
      plan = await kindDirectionPlan(scope),
      mismatched = plan.reduce((n, r) => n + r.mismatched, 0),
      affected = plan.filter((r) => r.mismatched > 0).length;
    const rows = plan
      .map(
        (r, i) =>
          `<tr><td>${scroll(r.path, 'Kategorie')}<input type="hidden" name="id_${i}" value="${escape(r.id)}"></td><td>${escape(kinds[r.kind] ?? r.kind)}</td><td>${escape(DIRECTION_LABELS.both)} → <strong>${escape(DIRECTION_LABELS[r.direction])}</strong></td><td class="num">${r.mismatched}${r.mismatched ? '<div class="error-text">Nesedící pohyby</div>' : ''}</td></tr>`,
      )
      .join('');
    const body = plan.length
      ? `<p>Po potvrzení se u ${plan.length} kategorií změní použitelnost. Mění se jen kategorie, které mají dnes „${escape(DIRECTION_LABELS.both)}“; výslovně nastavené kategorie, převody a investice zůstanou beze změny. Existující přiřazení pohybů, částky ani typy se nemění a změnu lze vrátit.</p>${
          mismatched
            ? callout(
                'warning',
                `<p>U ${affected} kategorií je ${mismatched} pohybů, kterým nový směr nebude sedět (například vratka v kategorii výdaje). Pohyby si kategorii ponechají a najdete je v Pohybech filtrem <a href="/t/${encodeURIComponent(scope.tenantId)}/pohyby?kategorie=nesedi">kategorie nesedí ke směru</a>. Pokud má kategorie sloužit oběma směrům, ponechte ji po změně ručně na „${escape(DIRECTION_LABELS.both)}“.</p>`,
              )
            : ''
        }<form method="post" action="${base}/smer/podle-druhu"><input type="hidden" name="count" value="${plan.length}"><input type="hidden" name="mismatched" value="${mismatched}">${table('Změny použitelnosti', '<th>Kategorie</th><th>Druh</th><th>Použitelnost</th><th>Nesedících pohybů</th>', rows)}${button('Potvrdit změnu', { icon: 'save' })}</form>`
      : `<p>Žádná kategorie ke změně: všechny příjmové a výdajové kategorie už mají směr nastavený.</p>`;
    return c.html(
      await tenantPage(
        c,
        'Nastavit směr podle druhu',
        `<div class="catalog"><p><a href="${base}/hromadne#smer">← Použitelnost podle směru</a></p><h1>Nastavit směr podle druhu kategorie</h1>${body}</div>`,
      ),
    );
  });
  app.post('/smer/podle-druhu', async (c) => {
    const scope = c.get('tenant'),
      userId = c.get('user').id;
    const data = new URLSearchParams(
        new TextDecoder().decode(await boundedBody(c.req.raw, 64 * 1024)),
      ),
      count = Number(data.get('count'));
    if (!Number.isInteger(count) || count < 1 || count > 200)
      throw new ToolError('Neplatný počet kategorií.');
    const ids = Array.from({ length: count }, (_, i) => data.get('id_' + i) ?? '');
    const plan = await kindDirectionPlan(scope);
    if (
      plan.length !== count ||
      plan.some((r, i) => r.id !== ids[i]) ||
      String(plan.reduce((n, r) => n + r.mismatched, 0)) !== data.get('mismatched')
    )
      throw new ToolError(
        'Kategorie nebo jejich pohyby se od náhledu změnily. Zkontrolujte nový náhled a potvrďte znovu.',
      );
    await applyChanges(
      scope,
      { source: 'ui', userId, description: DIRECTION_DESCRIPTION },
      plan.map((r) => ({
        action: 'update' as const,
        entity: 'categories',
        id: r.id,
        values: { direction: r.direction },
      })),
      plan.map((r) => ({
        entity: 'categories',
        id: r.id,
        values: { direction: 'both', kind: r.kind, archived: 0 },
      })),
      [currentOwnerGuard(scope, userId)],
    ).catch((error: unknown) => {
      throw error instanceof ChangeError ? new ToolError(STALE_DIRECTION) : error;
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
      afterRow = c.req.query('afterRow'),
      offset = queryOffset(c.req.query('skupiny'));
    const refs = await catalogReferences(scope, id, {
      limit: 25,
      ...(afterRow ? { afterRow: Number(afterRow) } : {}),
    });
    return c.html(
      await tenantPage(
        c,
        'Náhled změny kategorií',
        catalogPreviewBody({
          scope,
          id,
          base: catalogPath(scope, id),
          p,
          refs,
          offset,
          openDetail: c.req.query('skupiny') !== undefined,
          openRefs: afterRow !== undefined,
        }),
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
