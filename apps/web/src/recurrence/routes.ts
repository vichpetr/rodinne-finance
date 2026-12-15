import { Hono } from 'hono';
import { applyChanges, ChangeError, revertChangeSet } from '../changes';
import { formResult } from '../flash';
import { escape, formatDate, formatDateTime, tenantPage } from '../layout';
import { selectField, filterForm } from '../listing';
import type { Snapshot } from '../rule-learning';
import { categoryPath } from '../transactions';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, infoTip } from '../ui';
import { AMOUNT_TOLERANCE_RATIO, DAY_TOLERANCE, MIN_PAYMENTS, ONE_OFF_BELOW } from './detect';
import { DETECTION_DESCRIPTION, detectRecurrence } from './run';

export const EXEMPT_DESCRIPTION = 'Změna výjimek z pravidla jednorázových plateb';
/** Ruční přepočet je kratší než noční běh, aby se vešel do jednoho požadavku. */
const MANUAL_MAX_CHANGES = 1000;
const LIST_LIMIT = 500;

export const INTERVAL_LABELS: Record<string, string> = {
  monthly: 'Měsíčně',
  quarterly: 'Čtvrtletně',
  yearly: 'Ročně',
};
const STATUS = { active: 'Probíhá', ended: 'Skončila' } as const;
const FILTERS: [string, string][] = [
  ['aktivni', 'probíhající'],
  ['ukoncene', 'skončené'],
  ['zmena', 'se změnou částky u poslední platby'],
  ['spor', 's ručně odlišnou pravidelností'],
];

export function money(minor: number, currency: string): string {
  const abs = Math.abs(minor);
  const fraction = abs % 100;
  return `${minor < 0 ? '−' : ''}${Math.floor(abs / 100).toLocaleString('cs-CZ')}${fraction ? ',' + String(fraction).padStart(2, '0') : ''} ${currency === 'CZK' ? 'Kč' : currency}`;
}

type Series = {
  id: string;
  account_name: string | null;
  direction: string;
  currency: string;
  counterparty_name: string | null;
  counterparty_account: string | null;
  vs: string | null;
  recurrence: string;
  payments: number;
  first_booked_at: string;
  last_booked_at: string;
  next_expected_at: string;
  typical_amount: number;
  last_amount: number;
  previous_amount: number | null;
  amount_changed_at: string | null;
  amount_changed: number;
  status: 'active' | 'ended';
  conflicts: number;
};

const LIMITS = `<p>Pravidelnost se určuje automaticky každou noc ze skutečných pohybů. Platby se seskupují podle účtu, směru, měny a protistrany (číslo protiúčtu, jinak název protistrany); pohyby bez protistrany se neurčují. Měsíční a čtvrtletní řada potřebuje aspoň ${MIN_PAYMENTS.monthly} platby, roční aspoň ${MIN_PAYMENTS.yearly} platby v různých letech; data se smějí lišit o ${DAY_TOLERANCE.monthly} (měsíčně), ${DAY_TOLERANCE.quarterly} (čtvrtletně) a ${DAY_TOLERANCE.yearly} (ročně) dní, částky po sobě jdoucích plateb o ${AMOUNT_TOLERANCE_RATIO * 100} %. Platby, které se v uzavřeném roce s pohyby v každém měsíci opakovaly méně než ${ONE_OFF_BELOW}×, jsou jednorázové (kromě kategorií s výjimkou níže), častější nepravidelné jsou nahodilé. Neúplné roky a jen dvě platby po měsíci se neurčují.</p><p>Pravidelnost nastavenou pravidlem, opravou nebo přes Clauda detekce nikdy nemění; když s ní nesouhlasí, ukáže to zde ve sloupci Stav. Vrácení sady „${DETECTION_DESCRIPTION}“ na stránce změn znamená, že detekce dotčené pohyby už nemění. Nejde o očekávané platby: do příjmů a výdajů se započítávají jen skutečné pohyby.</p>`;

export function recurrenceRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('transactions', 'read');
    await next();
  });

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    const base = `/t/${encodeURIComponent(scope.tenantId)}/pravidelne-platby`;
    const filter = c.req.query('stav') ?? '';
    const where =
      {
        aktivni: " AND s.status = 'active'",
        ukoncene: " AND s.status = 'ended'",
        zmena: ' AND s.amount_changed = 1',
        spor: ' AND s.conflicts > 0',
      }[filter] ?? '';
    const rows = await scope
      .prepare(
        `SELECT s.id, a.name AS account_name, s.direction, s.currency, s.counterparty_name, s.counterparty_account,
           s.vs, s.recurrence, s.payments, s.first_booked_at, s.last_booked_at, s.next_expected_at, s.typical_amount,
           s.last_amount, s.previous_amount, s.amount_changed_at, s.amount_changed, s.status, s.conflicts
         FROM recurring_series s LEFT JOIN accounts a ON a.tenant_id = s.tenant_id AND a.id = s.account_id
         WHERE s.tenant_id = ?1${where}
         ORDER BY s.status, s.amount_changed DESC, s.last_booked_at DESC, s.id LIMIT ?2`,
        LIST_LIMIT + 1,
      )
      .all<Series>();
    const list = rows.results.slice(0, LIST_LIMIT);
    const body = list
      .map((s) => {
        const change =
          s.previous_amount !== null && s.amount_changed_at
            ? `${escape(money(s.previous_amount, s.currency))} → ${escape(money(s.amount_changed ? s.last_amount : s.typical_amount, s.currency))}<div class="muted">od ${escape(formatDate(s.amount_changed_at))}</div>`
            : '–';
        const party = s.counterparty_name ?? s.counterparty_account ?? 'Neznámá protistrana';
        return (
          `<tr${s.amount_changed ? ' class="row-warn"' : ''}><td>${escape(party)}${s.counterparty_name && s.counterparty_account ? `<div class="muted">${escape(s.counterparty_account)}</div>` : ''}${s.vs ? `<div class="muted">VS ${escape(s.vs)}</div>` : ''}</td>` +
          `<td>${escape(s.account_name ?? '')}<div class="muted">${s.direction === 'in' ? 'příjem' : 'výdaj'}</div></td>` +
          `<td>${escape(INTERVAL_LABELS[s.recurrence] ?? s.recurrence)}</td>` +
          `<td class="num nowrap">${escape(money(s.typical_amount, s.currency))}</td>` +
          `<td class="nowrap">${escape(formatDate(s.last_booked_at))}<div class="muted">${escape(money(s.last_amount, s.currency))}</div></td>` +
          `<td class="nowrap">${s.amount_changed ? '<strong class="error-text">Nová částka</strong><br>' : ''}${change}</td>` +
          `<td class="num">${s.payments}<div class="muted">od ${escape(formatDate(s.first_booked_at))}</div></td>` +
          `<td>${STATUS[s.status]}${s.status === 'active' ? `<div class="muted">další kolem ${escape(formatDate(s.next_expected_at))}</div>` : ''}${s.conflicts ? `<div class="error-text">${s.conflicts} ${s.conflicts === 1 ? 'pohyb má' : 'pohybů má'} nastavenou jinou pravidelnost – zkontrolujte</div>` : ''}</td></tr>`
        );
      })
      .join('');
    const table = list.length
      ? `<div class="table-wrap" role="region" tabindex="0" aria-label="Pravidelné platby"><table><thead><tr><th>Protistrana</th><th>Účet</th><th>Interval</th><th class="num">Obvyklá částka</th><th>Poslední platba</th><th>Změna částky</th><th class="num">Plateb</th><th>Stav</th></tr></thead><tbody>${body}</tbody></table></div>${rows.results.length > LIST_LIMIT ? `<p class="muted">Zobrazeno prvních ${LIST_LIMIT} řad. Zúžte výběr filtrem.</p>` : ''}`
      : `<p class="muted">${filter ? 'Výběru neodpovídá žádná řada.' : 'Zatím nebyla rozpoznána žádná pravidelná platba. Detekce běží každou noc.'}</p>`;
    const owner = scope.can('transactions', 'write');
    return c.html(
      await tenantPage(
        c,
        'Pravidelné platby',
        `<h1>Pravidelné platby ${infoTip('pravidelnost-meze', LIMITS, 'Jak se pravidelnost určuje')}</h1>` +
          `<p class="muted">Rozpoznané opakované platby a příjmy s obvyklou částkou. Řádky „Nová částka“ upozorňují, že se poslední platba liší od doložené pravidelné částky.</p>` +
          filterForm(base, [selectField('stav', 'Řady', FILTERS, filter)], Boolean(filter)) +
          table +
          (owner ? await ownerSection(scope, base) : ''),
      ),
    );
  });

  app.post('/prepocet', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const run = await detectRecurrence(scope, {
      userId: c.get('user').id,
      maxChanges: MANUAL_MAX_CHANGES,
    });
    return formResult(
      c,
      'recurrence_recomputed',
      `/t/${encodeURIComponent(scope.tenantId)}/pravidelne-platby`,
      { n: { zmeneno: run.changed, zbyva: run.pending, rady: run.series } },
    );
  });

  app.post('/vyjimky', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(scope.tenantId)}/pravidelne-platby`;
    const form = await c.req.parseBody({ all: true });
    const ids = [form.id ?? []].flat().map(String);
    const was = [form.was ?? []].flat().map(String);
    const checked = new Set([form.exempt ?? []].flat().map(String));
    if (ids.length !== was.length || ids.length > 5000 || was.some((w) => w !== '0' && w !== '1'))
      return c.text('Neplatný formulář', 400);
    const ops: { action: 'update'; entity: string; id: string; values: Record<string, unknown> }[] =
      [];
    const expected: Snapshot[] = [];
    ids.forEach((id, i) => {
      const next = checked.has(id) ? 1 : 0;
      if (Number(was[i]) === next) return;
      expected.push({
        entity: 'categories',
        id,
        values: { recurrence_exempt: Number(was[i]), archived: 0 },
      });
      ops.push({ action: 'update', entity: 'categories', id, values: { recurrence_exempt: next } });
    });
    if (ops.length)
      try {
        await applyChanges(
          scope,
          { source: 'ui', userId: c.get('user').id, description: EXEMPT_DESCRIPTION },
          ops,
          expected,
        );
      } catch (error) {
        if (!(error instanceof ChangeError) && !/constraint/i.test(String(error))) throw error;
        return formResult(c, 'recurrence_exempt_conflict', `${base}#vyjimky`);
      }
    return formResult(c, 'saved', `${base}#vyjimky`);
  });

  app.post('/vyjimky/:id/vratit', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const id = c.req.param('id');
    const set = await scope
      .prepare(
        "SELECT operations FROM change_sets WHERE tenant_id = ?1 AND id = ?2 AND source = 'ui' AND description = ?3",
        id,
        EXEMPT_DESCRIPTION,
      )
      .first<{ operations: string }>();
    const ops = set ? (JSON.parse(set.operations) as { entity: string; values: object }[]) : [];
    if (
      !ops.length ||
      ops.some(
        (op) => op.entity !== 'categories' || Object.keys(op.values).join() !== 'recurrence_exempt',
      )
    )
      return c.notFound();
    const base = `/t/${encodeURIComponent(scope.tenantId)}/pravidelne-platby`;
    try {
      await revertChangeSet(scope, id, c.get('user').id);
    } catch (error) {
      if (!(error instanceof ChangeError) && !/constraint/i.test(String(error))) throw error;
      return formResult(c, 'recurrence_exempt_conflict', `${base}#vyjimky`);
    }
    return formResult(c, 'saved', `${base}#vyjimky`);
  });

  return app;
}

async function ownerSection(scope: TenantScope, base: string) {
  const categories = await scope
    .prepare(
      'SELECT id, parent_id, name, kind, archived, recurrence_exempt FROM categories WHERE tenant_id = ?1 ORDER BY kind, sort, name, id',
    )
    .all<{
      id: string;
      parent_id: string | null;
      name: string;
      kind: string;
      archived: number;
      recurrence_exempt: number;
    }>();
  const tree = new Map(categories.results.map((r) => [r.id, r]));
  const active = categories.results
    .filter((r) => r.archived === 0)
    .map((r) => ({ ...r, path: categoryPath(r.id, tree) }))
    .sort((a, b) => a.path.localeCompare(b.path, 'cs'));
  const sets = await scope
    .prepare(
      "SELECT id, status, applied_at FROM change_sets WHERE tenant_id = ?1 AND source = 'ui' AND description = ?2 ORDER BY applied_at DESC, id LIMIT 5",
      EXEMPT_DESCRIPTION,
    )
    .all<{ id: string; status: string; applied_at: string | null }>();
  const items = active
    .map(
      (r) =>
        `<li><label><input type="checkbox" name="exempt" value="${escape(r.id)}"${r.recurrence_exempt ? ' checked' : ''}> ${escape(r.path)}</label><input type="hidden" name="id" value="${escape(r.id)}"><input type="hidden" name="was" value="${r.recurrence_exempt}"></li>`,
    )
    .join('');
  const history = sets.results.length
    ? `<h3>Poslední změny výjimek</h3><ul>${sets.results
        .map(
          (r) =>
            `<li>${escape(formatDateTime(r.applied_at))} – ${r.status === 'reverted' ? 'vráceno' : 'provedeno'}${r.status === 'applied' ? `<form method="post" action="${base}/vyjimky/${encodeURIComponent(r.id)}/vratit" class="inline">${button('Vrátit tuto změnu', { variant: 'secondary', icon: 'undo' })}</form>` : ''}</li>`,
        )
        .join('')}</ul>`
    : '';
  return (
    `<section id="vyjimky"><h2>Výjimky z pravidla jednorázových plateb</h2>` +
    `<p>Pohyby v zaškrtnutých kategoriích (typicky potraviny, restaurace, hotovost, doprava, úklid) se při méně než ${ONE_OFF_BELOW} platbách za rok neoznačí jako jednorázové, ale jako nahodilé. Bez zaškrtnutí se nic nevyjímá. Změna se projeví při dalším přepočtu.</p>` +
    (active.length
      ? `<form method="post" action="${base}/vyjimky"><ul class="plain">${items}</ul>${button('Uložit výjimky', { icon: 'save' })}</form>`
      : callout('info', '<p>Rodina zatím nemá žádné kategorie.</p>')) +
    history +
    `<h2>Přepočet</h2><p>Detekce běží každou noc. Po změně výjimek nebo nahrání starších výpisů ji můžete spustit hned; jeden přepočet změní nejvýš ${MANUAL_MAX_CHANGES.toLocaleString('cs-CZ')} pohybů, zbytek dokončí další.</p>` +
    `<form method="post" action="${base}/prepocet">${button('Přepočítat teď', { variant: 'secondary', icon: 'refresh' })}</form></section>`
  );
}
