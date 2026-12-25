import { Hono, type Context } from 'hono';
import { escape, formatDate, tenantPage } from '../layout';
import { FormError, parseMinor } from '../networth/routes';
import { pragueDate } from '../recurrence/run';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, linkButton, pageHeader } from '../ui';
import {
  currencyField,
  dateField,
  decimalField,
  investmentBase,
  opt,
  proposeForm,
  requireFormOwner,
  str,
  type Form,
} from './forms';
import { minorDigits } from './money';
import type { Position } from './positions';

type ProductRow = { id: string; name: string; currency: string; closed_at: string | null };
type SnapshotRow = {
  id: string;
  product_id: string;
  product_name: string;
  as_of: string;
  value: number | null;
  currency: string;
  quantity: string | null;
  unit: string | null;
  price: string | null;
  price_currency: string | null;
  positions: string | null;
  source_ref: string;
  detail_source: string | null;
};

const SPARE_ROWS = 5;
const MAX_ROWS = 100;
const POSITION_FIELDS = [
  ['nazev', 'Název titulu', 'text', 200],
  ['ticker', 'Ticker', 'text', 40],
  ['isin', 'ISIN', 'text', 12],
  ['kusy', 'Kusy', 'decimal', 60],
  ['jednotka', 'Jednotka', 'text', 40],
  ['cena', 'Cena za kus', 'decimal', 60],
  ['mena', 'Měna ceny', 'text', 3],
  ['hodnota', 'Hodnota', 'decimal', 30],
] as const;

const minorText = (minor: number | null | undefined, currency: string) => {
  if (minor == null) return '';
  const digits = minorDigits(currency);
  const text = String(minor).padStart(digits + 1, '0');
  return digits ? `${text.slice(0, -digits)},${text.slice(-digits)}` : text;
};
const cz = (text: string | null | undefined) => (text ?? '').replace('.', ',');

/** Hodnota titulu ve formuláři je vždy v měně snímku; titul doložený v jiné měně má jen kusy a cenu. */
function positionRows(positions: Position[], currency: string, rows: number): string {
  const cells = Array.from({ length: rows }, (_, i) => {
    const p = positions[i];
    const values: Record<string, string> = {
      nazev: p?.name ?? '',
      ticker: p?.ticker ?? '',
      isin: p?.isin ?? '',
      kusy: cz(p?.quantity),
      jednotka: p?.unit ?? '',
      cena: cz(p?.price),
      mena: p?.priceCurrency ?? '',
      hodnota: p?.currency === currency ? minorText(p.valueMinor, currency) : '',
    };
    return `<tr>${POSITION_FIELDS.map(
      ([key, label, type, max]) =>
        `<td><input name="p_${key}_${i}" aria-label="${escape(`${label}, řádek ${i + 1}`)}" value="${escape(values[key]!)}" maxlength="${max}"${type === 'decimal' ? ' inputmode="decimal"' : ''}></td>`,
    ).join('')}</tr>`;
  }).join('');
  return `<input type="hidden" name="radku" value="${rows}"><div class="table-wrap" tabindex="0" role="region" aria-label="Tituly snímku"><table class="iv-positions-form"><thead><tr>${POSITION_FIELDS.map(([key, label]) => `<th scope="col">${escape(key === 'hodnota' ? `${label} (${currency})` : label)}</th>`).join('')}</tr></thead><tbody>${cells}</tbody></table></div>`;
}

export function parsePositions(form: Form, currency: string, original: Position[]): Position[] {
  const rows = Math.min(MAX_ROWS, Math.max(0, Number(str(form.radku)) || 0));
  const out: Position[] = [];
  for (let i = 0; i < rows; i++) {
    const v = (key: string) => str(form[`p_${key}_${i}`]);
    if (!POSITION_FIELDS.some(([key]) => v(key))) continue;
    const label = `Titul na řádku ${i + 1}`;
    if (!v('nazev')) throw new FormError(`${label}: chybí název.`);
    const price = decimalField(v('cena'), `${label}, cena`);
    const value = v('hodnota') ? parseMinor(v('hodnota'), currency, `${label}, hodnota`) : null;
    const kept = original[i];
    // Hodnota doložená v jiné měně se ve formuláři neukazuje, uložením se nesmí ztratit.
    const foreign =
      value === null && kept?.name === v('nazev') && kept.currency && kept.currency !== currency
        ? { valueMinor: kept.valueMinor ?? null, currency: kept.currency }
        : null;
    out.push({
      name: v('nazev'),
      ticker: opt(v('ticker')),
      isin: opt(v('isin').toUpperCase()),
      quantity: decimalField(v('kusy'), `${label}, kusy`),
      unit: opt(v('jednotka')),
      price,
      priceCurrency:
        price === null ? null : (currencyField(v('mena'), `${label}, měna ceny`) ?? currency),
      ...(foreign ?? { valueMinor: value, currency: value === null ? null : currency }),
    });
  }
  return out;
}

const detailFields = (
  s: Pick<SnapshotRow, 'quantity' | 'unit' | 'price' | 'price_currency'> | null,
  currency: string,
) =>
  `<fieldset><legend>Jeden titul (např. zlato, bitcoin, jeden fond)</legend><div class="row"><label>Počet kusů / množství <input name="kusy" inputmode="decimal" maxlength="60" value="${escape(cz(s?.quantity))}"></label><label>Jednotka <input name="jednotka" maxlength="40" placeholder="ks, g, BTC" value="${escape(s?.unit ?? '')}"></label><label>Cena za jednotku <input name="cena" inputmode="decimal" maxlength="60" value="${escape(cz(s?.price))}"></label><label>Měna ceny <input name="mena_ceny" maxlength="3" placeholder="${escape(currency)}" value="${escape(s?.price_currency ?? '')}"></label></div></fieldset>`;

function parseDetail(form: Form, currency: string, original: Position[]) {
  const quantity = decimalField(form.kusy, 'Počet kusů');
  const price = decimalField(form.cena, 'Cena za jednotku');
  const positions = parsePositions(form, currency, original);
  return {
    quantity,
    price,
    unit: quantity === null && price === null ? null : (opt(form.jednotka) ?? 'ks'),
    priceCurrency: price === null ? null : (currencyField(form.mena_ceny, 'Měna ceny') ?? currency),
    positions: positions.length ? positions : null,
  };
}

const rowsOf = (c: Context<AppEnv>, used: number) =>
  Math.min(MAX_ROWS, Math.max(used + SPARE_ROWS, Number(c.req.query('radku')) || 0));
const moreRows = (href: string, rows: number) =>
  rows < MAX_ROWS
    ? `<p><a href="${escape(`${href}${href.includes('?') ? '&' : '?'}radku=${Math.min(MAX_ROWS, rows + 20)}`)}">Přidat 20 řádků</a> <span class="muted">(před vyplněním; nevyplněné řádky se vynechají)</span></p>`
    : '';
const POSITIONS_HELP =
  '<h2>Více titulů v jednom produktu</h2><p class="muted">Např. účet u obchodníka s více akciemi. Stačí název a počet kusů, nebo název a hodnota. Tituly jsou součást hodnoty snímku, nepřičítají se k ní.</p>';

async function loadProduct(scope: TenantScope, id: string) {
  return scope
    .prepare(
      'SELECT id, name, currency, closed_at FROM investment_products WHERE tenant_id = ?1 AND id = ?2',
      id,
    )
    .first<ProductRow>();
}
async function loadSnapshot(scope: TenantScope, id: string) {
  return scope
    .prepare(
      `SELECT v.id, v.product_id, p.name AS product_name, v.as_of, v.value, v.currency, v.quantity, v.unit, v.price,
        v.price_currency, v.positions, v.source_ref, v.detail_source
        FROM valuations v JOIN investment_products p ON p.tenant_id = v.tenant_id AND p.id = v.product_id
        WHERE v.tenant_id = ?1 AND v.id = ?2`,
      id,
    )
    .first<SnapshotRow>();
}

export function snapshotRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    requireFormOwner(c.get('tenant'));
    await next();
  });

  app.get('/novy/:productId', async (c) => {
    const scope = c.get('tenant');
    const p = await loadProduct(scope, c.req.param('productId'));
    if (!p) return c.notFound();
    const base = investmentBase(scope);
    const self = `${base}/snimek/novy/${encodeURIComponent(p.id)}`;
    const today = pragueDate();
    const rows = rowsOf(c, 0);
    return c.html(
      await tenantPage(
        c,
        'Nový snímek',
        `<div class="investment-evidence">${pageHeader(`Nový snímek – ${escape(p.name)}`, 'Hodnota produktu k jednomu dni. Zapíše se až po potvrzení návrhu.', linkButton('Zpět na produkt', `${base}?produkt=${encodeURIComponent(p.id)}`, { variant: 'secondary' }))}<form method="post" action="${escape(self)}" class="stack iv-snapshot-form"><div class="row"><label>K datu <input type="date" name="datum" required max="${today}" value="${today}"></label><label>Hodnota (${escape(p.currency)}) <input name="hodnota" required inputmode="decimal" maxlength="30"></label></div><div class="row"><label>Zdroj <input name="zdroj" required maxlength="500" placeholder="např. výpis brokera, strana 2"></label><label>Datum zdroje <input type="date" name="datum_zdroje" value="${today}"></label></div><label class="check"><input type="checkbox" name="overeno" value="1"> Hodnotu jsem ověřil(a) proti dokladu</label>${detailFields(null, p.currency)}${POSITIONS_HELP}${positionRows([], p.currency, rows)}${moreRows(self, rows)}<div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></div>`,
      ),
    );
  });
  app.post('/novy/:productId', async (c) => {
    const scope = c.get('tenant');
    const p = await loadProduct(scope, c.req.param('productId'));
    if (!p) return c.notFound();
    const form = (await c.req.parseBody()) as Form;
    return proposeForm(
      c,
      () => {
        const asOf = dateField(form.datum, 'K datu');
        const verified = str(form.overeno) === '1';
        if (!str(form.zdroj)) throw new FormError('Zdroj: uveďte, odkud údaj je.');
        return {
          reason: `Snímek produktu ${p.name}`.slice(0, 1000),
          operations: [
            {
              kind: 'record_snapshot',
              productId: p.id,
              asOf,
              currency: p.currency,
              valueMinor: parseMinor(str(form.hodnota), p.currency, 'Hodnota'),
              state: 'valid',
              sourceRef: str(form.zdroj),
              sourceDate: str(form.datum_zdroje)
                ? dateField(form.datum_zdroje, 'Datum zdroje')
                : asOf,
              origin: 'manual',
              verification: verified ? 'verified' : 'unverified',
              verifiedOn: verified ? pragueDate() : null,
              ...parseDetail(form, p.currency, []),
            },
          ],
        };
      },
      `${investmentBase(scope)}/snimek/novy/${encodeURIComponent(p.id)}`,
    );
  });

  app.get('/:id', async (c) => {
    const scope = c.get('tenant');
    const s = await loadSnapshot(scope, c.req.param('id'));
    if (!s) return c.notFound();
    const base = investmentBase(scope);
    const self = `${base}/snimek/${encodeURIComponent(s.id)}`;
    const positions = s.positions ? (JSON.parse(s.positions) as Position[]) : [];
    const rows = rowsOf(c, positions.length);
    const value =
      s.value === null ? 'bez hodnoty' : `${minorText(s.value, s.currency)} ${s.currency}`;
    return c.html(
      await tenantPage(
        c,
        'Kusy a ceny',
        `<div class="investment-evidence">${pageHeader(`Kusy a ceny – ${escape(s.product_name)}`, `Snímek k ${escape(formatDate(s.as_of))}, hodnota ${escape(value)}. Hodnota snímku se nemění.`, linkButton('Zpět na produkt', `${base}?produkt=${encodeURIComponent(s.product_id)}`, { variant: 'secondary' }))}<form method="post" action="${escape(self)}" class="stack iv-snapshot-form">${detailFields(s, s.currency)}${POSITIONS_HELP}${positionRows(positions, s.currency, rows)}${moreRows(self, rows)}<label>Zdroj kusů a cen <input name="zdroj" required maxlength="500" value="${escape(s.detail_source ?? '')}" placeholder="např. výpis brokera, strana 2"></label><div class="actions">${button('Navrhnout ke schválení', { icon: 'save' })}</div></form></div>`,
      ),
    );
  });
  app.post('/:id', async (c) => {
    const scope = c.get('tenant');
    const s = await loadSnapshot(scope, c.req.param('id'));
    if (!s) return c.notFound();
    const form = (await c.req.parseBody()) as Form;
    return proposeForm(
      c,
      () => {
        if (!str(form.zdroj)) throw new FormError('Zdroj: uveďte, odkud údaje jsou.');
        return {
          reason: `Kusy a ceny – ${s.product_name}, snímek ${s.as_of}`.slice(0, 1000),
          operations: [
            {
              kind: 'set_snapshot_detail',
              valuationId: s.id,
              sourceRef: str(form.zdroj),
              ...parseDetail(
                form,
                s.currency,
                s.positions ? (JSON.parse(s.positions) as Position[]) : [],
              ),
            },
          ],
        };
      },
      `${investmentBase(scope)}/snimek/${encodeURIComponent(s.id)}`,
    );
  });
  return app;
}
