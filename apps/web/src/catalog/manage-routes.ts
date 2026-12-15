import type { Hono } from 'hono';
import { boundedBody } from '../documents/files';
import { escape, tenantPage } from '../layout';
import { claimFlash, setFlash, toastOf, type Toast } from '../flash';
import { button, callout, linkButton } from '../ui';
import { ToolError } from '../mcp/tools';
import type { AppEnv } from '../types';
import { MAX_CATEGORY_DEPTH } from './domain';
import {
  KINDS,
  childrenOf,
  descendants,
  isDirectCategorySet,
  loadTree,
  options,
  pathOf,
  pendingCatalog,
  pohyby,
  pravidla,
  quickChange,
  quickUndo,
  searchVisible,
  treeHtml,
  type QuickAction,
} from './manage';
import { CATALOG_POLICY } from './policy';
import { catalogPath } from './read';

const kindOf = (value: string | undefined) => (value && KINDS[value] ? value : 'expense');
const opt = (value: string | null) => (value ? value : null);

export function manageRoutes(app: Hono<AppEnv>) {
  const baseOf = (tenantId: string) => `/t/${encodeURIComponent(tenantId)}/kategorie`;

  app.get('/', async (c) => {
    const scope = c.get('tenant'),
      base = baseOf(scope.tenantId),
      kind = kindOf(c.req.query('druh')),
      query = (c.req.query('hledat') ?? '').slice(0, 200),
      tree = await loadTree(scope),
      visible = searchVisible(tree, query),
      pending = await pendingCatalog(scope);
    const done = claimFlash(c);
    const doneSet =
      done?.k === 'catalog_done' && done.id
        ? await scope
            .prepare(
              "SELECT id, description, status, source, operations, json_extract(review,'$.policy') AS policy, json_extract(review,'$.catalog.undoOf') AS undo_of FROM change_sets WHERE tenant_id=?1 AND id=?2",
              done.id,
            )
            .first<{
              id: string;
              description: string | null;
              status: string;
              source: string;
              operations: string | null;
              policy: string | null;
              undo_of: string | null;
            }>()
        : null;
    const quickSet =
      doneSet &&
      (doneSet.policy === CATALOG_POLICY ||
        (doneSet.policy === null && isDirectCategorySet(doneSet.operations)))
        ? doneSet
        : null;
    // Vrácení přímé sady je sada systému (revertChangeSet), katalogové má undoOf v review.
    const undone = Boolean(quickSet && (quickSet.undo_of || quickSet.source === 'system'));
    const toasts: Toast[] = quickSet
      ? [
          {
            kind: 'success',
            text: undone ? 'Změna vrácena.' : `Hotovo: ${quickSet.description ?? ''}.`,
            ...(quickSet.status === 'applied' && !undone
              ? {
                  action: `<form method="post" action="${base}/vratit/${encodeURIComponent(quickSet.id)}"><input type="hidden" name="druh" value="${kind}"><button type="submit">Vrátit</button></form>`,
                }
              : {}),
          },
        ]
      : done && done.k !== 'catalog_done'
        ? [toastOf(done)]
        : [];
    const tabs = Object.entries(KINDS)
      .map(([k, label]) => {
        const n = [...tree.values()].filter((x) => !x.archived && x.kind === k).length;
        return `<a role="tab" aria-selected="${k === kind}" class="cat-tab${k === kind ? ' active' : ''}" href="${base}?druh=${k}">${label} <span class="muted">${n}</span></a>`;
      })
      .join('');
    const archived = [...tree.values()].filter((n) => n.archived && n.kind === kind && n.count > 0);
    const body = `<div class="cat-page">
<div class="cat-head"><div><h1>Kategorie</h1><p class="muted">Strom kategorií rodiny. Každá změna se uloží do historie a jde vrátit.</p></div>${linkButton('Nová kategorie', `${base}/nova?druh=${kind}`, { icon: 'plus' })}</div>
${pending ? callout('warning', `<p>Čeká rozpracovaná hromadná přestavba katalogu: <a href="${catalogPath(scope, pending.id)}">${escape(pending.description ?? pending.id)}</a>. Dokud ji nepotvrdíte nebo neodmítnete, nejde kategorie upravovat.</p>`) : ''}
<div class="cat-toolbar"><nav class="cat-tabs" role="tablist" aria-label="Druh kategorií">${tabs}</nav><form class="cat-search" method="get" action="${base}" role="search"><input type="hidden" name="druh" value="${kind}"><input type="search" name="hledat" value="${escape(query)}" placeholder="Hledat kategorii" aria-label="Hledat kategorii">${button('Hledat', { variant: 'secondary', icon: 'search' })}</form></div>
<section class="cat-tree" aria-label="Strom kategorií"><div class="cat-row cat-header" aria-hidden="true"><span>Kategorie</span><span class="num">Pohyby</span><span class="num">Za 12 měsíců</span><span class="num">Akce</span></div>${treeOrEmpty()}</section>
${archived.length ? `<details class="cat-archived"><summary>Smazané kategorie se starými pohyby (${archived.length}), jen ke čtení</summary><ul>${archived.map((n) => `<li>${escape(n.name)} <span class="muted">· ${pohyby(n.count)}</span></li>`).join('')}</ul></details>` : ''}
<p class="muted">Doplňkové označení pohybů: <a href="/t/${encodeURIComponent(scope.tenantId)}/tagy">tagy</a>.</p>
<p class="muted">Pokročilé: <a href="${base}/hromadne">hromadná přestavba celého katalogu</a> · <a href="${base}/hromadne#smer">použitelnost kategorií pro příjmy a výdaje</a> · <a href="${base}/smer/podle-druhu">nastavit směr podle druhu</a>.</p>
</div>`;
    function treeOrEmpty() {
      return treeHtml(tree, kind, base, { editing: c.req.query('prejmenovat'), visible });
    }
    return c.html(await tenantPage(c, 'Kategorie', body, { toasts }));
  });

  app.get('/nova', async (c) => {
    const scope = c.get('tenant'),
      base = baseOf(scope.tenantId),
      kind = kindOf(c.req.query('druh')),
      tree = await loadTree(scope);
    return c.html(
      await tenantPage(
        c,
        'Nová kategorie',
        dialog(
          base,
          kind,
          'Nová kategorie',
          `<form class="stack" method="post" action="${base}/upravit"><input type="hidden" name="akce" value="create"><label>Název<input name="nazev" maxlength="200" required autofocus></label><label>Druh<select name="druh">${Object.entries(
            KINDS,
          )
            .map(([k, l]) => `<option value="${k}"${k === kind ? ' selected' : ''}>${l}</option>`)
            .join(
              '',
            )}</select></label><label>Nadřazená kategorie<select name="rodic"><option value="">Žádná (hlavní kategorie)</option>${options(tree, kind, new Set())}</select></label><p class="muted">Nadřazená kategorie musí být stejného druhu. Strom má nejvýš ${MAX_CATEGORY_DEPTH} úrovní.</p>${buttons(base, kind, 'Vytvořit')}</form>`,
        ),
      ),
    );
  });

  app.get('/presunout/:id', async (c) => {
    const scope = c.get('tenant'),
      base = baseOf(scope.tenantId),
      tree = await loadTree(scope),
      node = tree.get(c.req.param('id'));
    if (!node || node.archived) throw new ToolError('Kategorie neexistuje nebo už byla smazána.');
    const exclude = new Set([node.id, ...descendants(tree, node.id).map((d) => d.id)]);
    return c.html(
      await tenantPage(
        c,
        'Přesunout kategorii',
        dialog(
          base,
          node.kind,
          `Přesunout „${node.name}“`,
          `<form class="stack" method="post" action="${base}/upravit"><input type="hidden" name="akce" value="move"><input type="hidden" name="id" value="${escape(node.id)}"><label>Nová nadřazená kategorie<select name="rodic"><option value="">Žádná (hlavní kategorie)</option>${options(tree, node.kind, exclude, node.parentId)}</select></label><p class="muted">Podkategorie se přesunou spolu s ní. Pohyby ani pravidla se nemění.</p>${buttons(base, node.kind, 'Přesunout')}</form>`,
        ),
      ),
    );
  });

  app.get('/smazat/:id', async (c) => {
    const scope = c.get('tenant'),
      base = baseOf(scope.tenantId),
      tree = await loadTree(scope),
      node = tree.get(c.req.param('id'));
    if (!node || node.archived) throw new ToolError('Kategorie neexistuje nebo už byla smazána.');
    const kids = childrenOf(tree, node.id);
    const empty = node.count === 0 && node.rules === 0;
    const kidsNote = kids.length
      ? `<p class="cat-warn">Podkategorie (${kids.map((k) => escape(k.name)).join(', ')}) zůstanou a posunou se o úroveň výš ${node.parentId ? `pod „${escape(pathOf(tree, node.parentId))}“` : 'mezi hlavní kategorie'}. Jejich pohyby se nemění.</p>`
      : '';
    const targets = options(tree, node.kind, new Set([node.id]));
    const content = empty
      ? `<p>Kategorie nemá žádné pohyby ani pravidla. Smaže se hned, v historii změn ji jde vrátit.</p>${kidsNote}<form method="post" action="${base}/upravit"><input type="hidden" name="akce" value="delete"><input type="hidden" name="id" value="${escape(node.id)}"><input type="hidden" name="kam" value="none">${buttons(base, node.kind, 'Smazat', true)}</form>`
      : `<p>V kategorii je <strong>${pohyby(node.count)}</strong> a <strong>${pravidla(node.rules)}</strong>. Kam je převést?</p><form method="post" action="${base}/upravit" class="cat-delete"><input type="hidden" name="akce" value="delete"><input type="hidden" name="id" value="${escape(node.id)}">${
          targets
            ? `<label class="cat-choice"><input type="radio" name="kam" value="target" checked><span><strong>Převést do kategorie</strong><select name="cil" aria-label="Cílová kategorie">${targets}</select><span class="muted">Nabízím jen kategorie stejného druhu. Pravidla začnou zařazovat do vybrané kategorie.</span></span></label>`
            : ''
        }<label class="cat-choice"><input type="radio" name="kam" value="none"${targets ? '' : ' checked'}><span><strong>Nechat bez kategorie</strong><span class="muted">Pohyby se objeví mezi nezařazenými. Pravidlo, které jen zařazovalo do této kategorie, smazání zablokuje; nejdřív ho upravte nebo zvolte cílovou kategorii.</span></span></label>${kidsNote}${buttons(base, node.kind, `Smazat a převést ${pohyby(node.count)}`, true)}</form>`;
    return c.html(
      await tenantPage(
        c,
        'Smazat kategorii',
        dialog(base, node.kind, `Smazat kategorii „${node.name}“?`, content),
      ),
    );
  });

  app.post('/upravit', async (c) => {
    const scope = c.get('tenant'),
      data = new URLSearchParams(new TextDecoder().decode(await boundedBody(c.req.raw, 16 * 1024))),
      id = data.get('id') ?? '',
      action = data.get('akce');
    let input: QuickAction;
    if (action === 'rename') input = { action, id, name: data.get('nazev') ?? '' };
    else if (action === 'move') input = { action, id, parentId: opt(data.get('rodic')) };
    else if (action === 'create')
      input = {
        action,
        name: data.get('nazev') ?? '',
        kind: kindOf(data.get('druh') ?? undefined),
        parentId: opt(data.get('rodic')),
      };
    else if (action === 'delete')
      input = { action, id, targetId: data.get('kam') === 'target' ? opt(data.get('cil')) : null };
    else throw new ToolError('Neznámá úprava kategorie.');
    const result = await quickChange(scope, c.get('user').id, input);
    if (result.changeSetId) setFlash(c, 'catalog_done', { id: result.changeSetId });
    return c.redirect(
      `${baseOf(scope.tenantId)}?${new URLSearchParams({ druh: result.kind })}`,
      303,
    );
  });

  app.post('/vratit/:id', async (c) => {
    const scope = c.get('tenant'),
      data = new URLSearchParams(new TextDecoder().decode(await boundedBody(c.req.raw, 4 * 1024))),
      inverse = await quickUndo(scope, c.get('user').id, c.req.param('id'));
    setFlash(c, 'catalog_done', { id: inverse });
    return c.redirect(
      `${baseOf(scope.tenantId)}?${new URLSearchParams({ druh: kindOf(data.get('druh') ?? undefined) })}`,
      303,
    );
  });
}

function dialog(base: string, kind: string, title: string, content: string) {
  return `<div class="cat-page"><p><a href="${base}?druh=${kind}">← Kategorie</a></p><section class="cat-dialog" aria-labelledby="cat-dialog-title"><h1 id="cat-dialog-title">${escape(title)}</h1>${content}</section></div>`;
}

function buttons(base: string, kind: string, text: string, danger = false) {
  return `<div class="cat-buttons">${linkButton('Zrušit', `${base}?druh=${kind}`, { variant: 'secondary' })}${button(text, danger ? { variant: 'danger', icon: 'trash' } : { icon: 'check' })}</div>`;
}
