import { Hono, type Context } from 'hono';
import { revertChangeSet } from '../changes';
import { claimFlash, formResult, toastOf, type Toast } from '../flash';
import { escape, formatDate, tenantPage } from '../layout';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, infoTip } from '../ui';
import {
  createTag,
  MAX_TAG_NAME,
  renameTag,
  setTagArchived,
  TagError,
  tagUsage,
  UNDOABLE_TAG_SETS,
} from './domain';

export const tagsBase = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/tagy`;
const UNDOABLE = new Set(['tag_created', 'tag_renamed', 'tag_archived', 'tag_restored']);
const STATES: Record<string, string> = { applied: 'Provedeno', reverted: 'Vráceno' };

function toasts(c: Context<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  if (UNDOABLE.has(flash.k) && flash.id)
    toast.action = `<form method="post" action="${tagsBase(c.get('tenant'))}/sady/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

const str = (v: unknown) => (typeof v === 'string' ? v : '');

/** Katalog tagů rodiny (RFIN-53): jen vlastník zakládá, přejmenuje, archivuje a vrací změny. */
export function tagRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('transactions', 'write');
    await next();
  });

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    const base = tagsBase(scope);
    const pohyby = `/t/${encodeURIComponent(scope.tenantId)}/pohyby`;
    const [tags, sets] = await Promise.all([
      tagUsage(scope),
      scope
        .prepare(
          `SELECT id, description, status, applied_at FROM change_sets WHERE tenant_id = ?1 AND source = 'ui'
           AND status IN ('applied', 'reverted') AND description IN (SELECT value FROM json_each(?2))
           ORDER BY applied_at DESC, id LIMIT 10`,
          JSON.stringify(UNDOABLE_TAG_SETS),
        )
        .all<{ id: string; description: string; status: string; applied_at: string }>(),
    ]);
    const active = tags.filter((t) => !t.archived);
    const archived = tags.filter((t) => t.archived);
    const usage = (id: string, count: number) =>
      count
        ? `<a href="${escape(`${pohyby}?${new URLSearchParams({ tag: id })}`)}">${count}</a>`
        : '0';
    const rows = active
      .map(
        (t) =>
          `<tr><td><form class="inline" method="post" action="${base}/${encodeURIComponent(t.id)}/prejmenovat"><input type="hidden" name="puvodni" value="${escape(t.name)}"><label><span class="sr-only">Název tagu</span><input name="nazev" value="${escape(t.name)}" maxlength="${MAX_TAG_NAME}" required></label>${button('Přejmenovat', { variant: 'secondary', icon: 'edit' })}</form></td>` +
          `<td class="num">${usage(t.id, t.count)}</td>` +
          `<td><form method="post" action="${base}/${encodeURIComponent(t.id)}/archivovat">${button('Archivovat', { variant: 'secondary', icon: 'archive' })}</form></td></tr>`,
      )
      .join('');
    const table = active.length
      ? `<div class="table-wrap"><table><thead><tr><th>Tag</th><th class="num">Pohyby</th><th>Akce</th></tr></thead><tbody>${rows}</tbody></table></div>`
      : '<p class="muted">Zatím žádné tagy.</p>';
    const archivedHtml = archived.length
      ? `<details><summary>Archivované tagy (${archived.length})</summary><p class="muted">Nenabízejí se k novému přiřazení, u pohybů i ve filtru zůstávají.</p><ul>${archived
          .map(
            (t) =>
              `<li><span class="chip chip-tag">${escape(t.name)}</span> <span class="muted">· pohyby ${usage(t.id, t.count)}</span><form class="inline" method="post" action="${base}/${encodeURIComponent(t.id)}/obnovit">${button('Obnovit', { variant: 'secondary', icon: 'undo' })}</form></li>`,
          )
          .join('')}</ul></details>`
      : '';
    const history = sets.results.length
      ? `<h2>Poslední změny tagů</h2><ul>${sets.results
          .map(
            (s) =>
              `<li>${escape(formatDate(s.applied_at))} – ${escape(s.description)} – ${escape(STATES[s.status] ?? s.status)}${s.status === 'applied' ? `<form class="inline" method="post" action="${base}/sady/${encodeURIComponent(s.id)}/vratit">${button('Vrátit', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`,
          )
          .join('')}</ul>`
      : '';
    return c.html(
      await tenantPage(
        c,
        'Tagy',
        `<p><a href="/t/${encodeURIComponent(scope.tenantId)}/kategorie">← Kategorie</a> · <a href="${pohyby}">Pohyby</a></p>` +
          `<h1>Tagy ${infoTip('tagy', 'Tag je volitelné doplňkové označení bankovního pohybu (např. dovolená nebo projekt A). Pohyb má dál právě jednu kategorii; tagů může mít víc (nejvýš 20) a nemění kategorii, typ, částky ani přehledy. Tagy přidáte nebo odeberete přímo v Pohybech, ukládají se automaticky.', 'Nápověda k tagům')}</h1>` +
          `<p class="muted">Názvy se nerozlišují podle velikosti písmen a mezery se slučují. Přejmenování ani archivace nemění přiřazení u pohybů; každá změna jde vrátit.</p>` +
          `<form class="inline" method="post" action="${base}"><label>Nový tag <input name="nazev" maxlength="${MAX_TAG_NAME}" required></label>${button('Přidat tag', { icon: 'plus' })}</form>` +
          table +
          archivedHtml +
          history +
          (active.length || archived.length
            ? ''
            : callout('info', '<p>Tagy jsou nepovinné. Kategorie zůstává hlavním zařazením.</p>')),
        { toasts: toasts(c) },
      ),
    );
  });

  const run = async (
    c: Context<AppEnv>,
    key: 'tag_created' | 'tag_renamed' | 'tag_archived' | 'tag_restored',
    action: () => Promise<string | null>,
  ) => {
    const base = tagsBase(c.get('tenant'));
    try {
      const id = await action();
      return id ? formResult(c, key, base, { id }) : formResult(c, 'tag_unchanged', base);
    } catch (error) {
      if (error instanceof TagError) return formResult(c, 'tag_failed', base, { s: error.message });
      throw error;
    }
  };

  app.post('/', async (c) => {
    const form = await c.req.parseBody();
    return run(
      c,
      'tag_created',
      async () => (await createTag(c.get('tenant'), c.get('user').id, str(form.nazev))).changeSetId,
    );
  });
  app.post('/:id/prejmenovat', async (c) => {
    const form = await c.req.parseBody();
    return run(c, 'tag_renamed', () =>
      renameTag(
        c.get('tenant'),
        c.get('user').id,
        c.req.param('id'),
        str(form.nazev),
        str(form.puvodni),
      ),
    );
  });
  app.post('/:id/archivovat', (c) =>
    run(c, 'tag_archived', () =>
      setTagArchived(c.get('tenant'), c.get('user').id, c.req.param('id'), true),
    ),
  );
  app.post('/:id/obnovit', (c) =>
    run(c, 'tag_restored', () =>
      setTagArchived(c.get('tenant'), c.get('user').id, c.req.param('id'), false),
    ),
  );

  app.post('/sady/:id/vratit', async (c) => {
    const scope = c.get('tenant');
    const id = c.req.param('id');
    const set = await scope
      .prepare(
        "SELECT description FROM change_sets WHERE tenant_id = ?1 AND id = ?2 AND source = 'ui'",
        id,
      )
      .first<{ description: string | null }>();
    if (!set || !UNDOABLE_TAG_SETS.includes(set.description ?? '')) return c.notFound();
    try {
      await revertChangeSet(scope, id, c.get('user').id);
    } catch {
      return formResult(c, 'tag_failed', tagsBase(scope), {
        s: 'Změnu nejde vrátit: tag nebo vazba se mezitím změnily, nebo už je vrácená.',
      });
    }
    return formResult(c, 'tag_reverted', tagsBase(scope));
  });

  return app;
}
