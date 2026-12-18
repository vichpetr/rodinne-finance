import { normAccount } from '../rules';
import { proposeTemplateSplits } from './auto';
import { Hono, type Context } from 'hono';
import { revertChangeSet } from '../changes';
import { claimFlash, formResult, toastOf, type Toast } from '../flash';
import { escape, formatDate, tenantPage } from '../layout';
import { parseMoneyInput } from '../cash/domain';
import { categoryFitsAmount } from '../category-direction';
import { categoryOptions, formatAmount, type CategoryOption } from '../transactions';
import type { TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { button, callout, infoTip, linkButton } from '../ui';
import {
  cleanNote,
  createTemplate,
  listTemplates,
  loadSplitTx,
  loadTemplate,
  partsOf,
  saveSplit,
  setTemplateArchived,
  SPLIT_DESCRIPTIONS,
  SplitError,
  splitFingerprint,
  splitSum,
  splitValid,
  templateFingerprint,
  templateFits,
  templateParts,
  UNDOABLE_SPLIT_SETS,
  updateTemplate,
  type Part,
  type PartInput,
  type SplitTx,
  type Template,
  type TemplateInput,
  type TemplateLineRow,
} from './domain';
import {
  documentParts,
  EXTRA_KINDS,
  EXTRA_LABELS,
  linkedDocumentItems,
  type ExtraKind,
} from './document';
import { formatPercent, kindFitsType, MAX_NOTE, MAX_PARTS, parsePercent } from './template';

const str = (v: unknown) => (typeof v === 'string' ? v : '');
const STALE_SPLIT =
  'Pohyb nebo jeho rozdělení se mezitím změnily (jiná záložka, jiný člověk nebo oprava výpisu). Vaše úpravy nejsou uložené; níže je aktuální stav, zadejte je prosím znovu.';
const STALE_TEMPLATE =
  'Šablona se mezitím změnila. Vaše úpravy nejsou uložené; níže je aktuální stav šablony, zadejte je prosím znovu.';
const pohyby = (scope: TenantScope) => `/t/${encodeURIComponent(scope.tenantId)}/pohyby`;
const templatesBase = (scope: TenantScope) => `${pohyby(scope)}/sablony-rozdeleni`;
const plainAmount = (minor: number) => {
  const abs = Math.abs(minor);
  return `${Math.floor(abs / 100)}${abs % 100 ? ',' + String(abs % 100).padStart(2, '0') : ''}`;
};

type RowState = { category: string; amount: string; note: string };

function categorySelect(
  name: string,
  options: CategoryOption[],
  current: string,
  fits: (o: CategoryOption) => boolean,
) {
  const shown = options.filter((o) => o.id === current || (!o.archived && fits(o)));
  return `<select name="${name}" aria-label="Kategorie"><option value="">– kategorie –</option>${shown
    .map(
      (o) =>
        `<option value="${escape(o.id)}"${o.id === current ? ' selected' : ''}>${escape(o.label)}</option>`,
    )
    .join('')}</select>`;
}

function readRows(form: Record<string, unknown>, fields: string[]): Record<string, string>[] {
  const count = Math.min(Math.max(Number(str(form.radku)) || 0, 0), MAX_PARTS);
  return Array.from({ length: count }, (_, i) =>
    Object.fromEntries(fields.map((f) => [f, str(form[`${f}_${i}`]).trim()])),
  );
}

/** Kategorie pohybu jen stejného druhu a směru; typ pohybu se rozdělením nemění. */
async function splitCategories(scope: TenantScope, tx: SplitTx) {
  const [options, kinds] = await Promise.all([
    categoryOptions(scope, true),
    scope
      .prepare('SELECT id, kind FROM categories WHERE tenant_id = ?1')
      .all<{ id: string; kind: string }>(),
  ]);
  const kind = new Map(kinds.results.map((k) => [k.id, k.kind]));
  return {
    options,
    fits: (o: CategoryOption) =>
      kindFitsType(kind.get(o.id) ?? '', tx.type) && categoryFitsAmount(o.direction, tx.amount),
  };
}

async function documentSection(
  scope: TenantScope,
  tx: SplitTx,
  current: Part[],
  action: string,
  options: CategoryOption[],
  fits: (o: CategoryOption) => boolean,
  form: Record<string, unknown> = {},
): Promise<string> {
  if (!scope.can('documents', 'read')) return '';
  const docs = await linkedDocumentItems(scope, tx.id);
  return docs
    .map((doc) => {
      const pick = (key: string) => (str(form.doklad) === doc.id ? str(form[key]) : '');
      const extras = EXTRA_KINDS.filter((k) => doc.items.some((i) => i.kind === k));
      const rows = doc.items
        .map(
          (i) =>
            `<tr><td>${i.position}</td><td class="document-text">${escape(i.name)}</td><td class="num">${escape(formatAmount(i.total, i.currency))}</td><td>${
              i.kind === 'item'
                ? categorySelect(`dkat_${i.position}`, options, pick(`dkat_${i.position}`), fits)
                : i.kind === 'discount'
                  ? 'sleva, rozpočítá se poměrně'
                  : escape(EXTRA_LABELS[i.kind as ExtraKind] ?? i.kind)
            }</td></tr>`,
        )
        .join('');
      return (
        `<form method="post" action="${escape(action)}" class="card stack"><h2>Rozdělit podle položek dokladu</h2>` +
        `<p class="document-text">${escape(doc.name)}</p>` +
        `<input type="hidden" name="zaklad" value="${escape(splitFingerprint(tx, current))}"><input type="hidden" name="doklad" value="${escape(doc.id)}"><input type="hidden" name="radku" value="0">` +
        `<p class="muted">Vyberte kategorii každé položky. Sleva se rozpočítá poměrně podle zboží, spropitné, doprava, poplatky a zálohy na obaly dostanou vlastní kategorii. Části se jen předvyplní, uložíte je až níže.</p>` +
        `<div class="table-wrap"><table><thead><tr><th>#</th><th>Položka</th><th>Částka</th><th>Kategorie</th></tr></thead><tbody>${rows}</tbody></table></div>` +
        extras
          .map(
            (k) =>
              `<label>${escape(EXTRA_LABELS[k])} ${categorySelect(`dextra_${k}`, options, pick(`dextra_${k}`), fits)}</label>`,
          )
          .join('') +
        `<div class="actions"><button type="submit" class="secondary" name="akce" value="doklad">Spočítat části z dokladu</button></div></form>`
      );
    })
    .join('');
}

async function editorPage(
  c: Context<AppEnv>,
  tx: SplitTx,
  current: Part[],
  rows: RowState[],
  notice = '',
  status: 200 | 400 | 409 = 200,
  form: Record<string, unknown> = {},
) {
  const scope = c.get('tenant');
  const action = `${pohyby(scope)}/${encodeURIComponent(tx.id)}/rozdeleni`;
  const [{ options, fits }, templates] = await Promise.all([
    splitCategories(scope, tx),
    listTemplates(scope),
  ]);
  const label = new Map(options.map((o) => [o.id, o.label]));
  const usable = templates.filter((t) => !templateFits(t, tx));
  const entered = rows.map((r) => parseMoneyInput(r.amount, tx.currency));
  const enteredSum = entered.reduce<number>((s, v) => s + (typeof v === 'number' ? v : 0), 0);
  const remaining = Math.abs(tx.amount) - enteredSum;
  const state = !current.length
    ? '<p class="muted">Pohyb zatím rozdělený není; počítá se celý ve své kategorii.</p>'
    : splitValid(tx, current)
      ? `<p>Uložené rozdělení na ${current.length} části sedí na částku pohybu; Přehledy počítají jednotlivé části.</p>`
      : callout(
          'error',
          `<p>Uložené rozdělení nesedí na částku pohybu (součet částí ${escape(formatAmount(splitSum(current), tx.currency))}). Pohyb se zatím počítá celý v kategorii ${escape(tx.category_id ? (label.get(tx.category_id) ?? '?') : '–')}. Upravte části nebo rozdělení zrušte.</p>`,
          true,
        );
  const rowHtml = rows
    .map(
      (r, i) =>
        `<tr><td>${categorySelect(`kategorie_${i}`, options, r.category, fits)}</td>` +
        `<td><input name="castka_${i}" inputmode="decimal" value="${escape(r.amount)}" aria-label="Částka části" autocomplete="off" size="10"></td>` +
        `<td><input name="poznamka_${i}" value="${escape(r.note)}" maxlength="${MAX_NOTE}" aria-label="Poznámka části" autocomplete="off"></td>` +
        `<td><button type="submit" class="secondary" name="akce" value="odebrat-${i}">Odebrat</button></td></tr>`,
    )
    .join('');
  const templatePicker = usable.length
    ? `<div class="inline"><label>Šablona <select name="sablona">${usable.map((t) => `<option value="${escape(t.id)}">${escape(t.name)}</option>`).join('')}</select></label><button type="submit" class="secondary" name="akce" value="sablona">Použít šablonu</button></div>`
    : `<p class="muted">Pro tento pohyb není žádná platná šablona (měna ${escape(tx.currency)}, den ${escape(formatDate(tx.booked_at))}).</p>`;
  const body =
    `<p><a href="${escape(`${pohyby(scope)}?id=${encodeURIComponent(tx.id)}`)}">← Pohyby</a></p>` +
    `<h1>Rozdělení pohybu ${infoTip('rozdeleni', 'Jednu platbu rozdělíte na části, každou s vlastní kategorií a částkou (např. platba SVJ na zálohy, fond oprav a správu). Části musí dát dohromady přesně částku pohybu a mít stejný směr i druh kategorie; typ pohybu se nemění. Přehledy, Rozpočet i souhrny pak počítají části místo celé platby. Částky pište kladně, směr dodá pohyb.', 'Nápověda k rozdělení')}</h1>` +
    `<p>${escape(formatDate(tx.booked_at))} · ${escape(tx.counterparty_name ?? tx.message ?? 'bez protistrany')} · <strong class="${tx.amount < 0 ? 'neg' : 'pos'}">${escape(formatAmount(tx.amount, tx.currency))}</strong></p>` +
    state +
    notice +
    `<form method="post" action="${escape(action)}" class="card stack">` +
    `<input type="hidden" name="zaklad" value="${escape(splitFingerprint(tx, current))}">` +
    `<input type="hidden" name="radku" value="${rows.length}">` +
    `<div class="table-wrap"><table><thead><tr><th>Kategorie</th><th>Částka (${escape(tx.currency)})</th><th>Poznámka</th><th><span class="sr-only">Akce</span></th></tr></thead><tbody>${rowHtml}</tbody></table></div>` +
    `<p class="muted" data-split-remaining>Zbývá rozdělit: ${escape(formatAmount(remaining, tx.currency))}</p>` +
    `<div class="actions">${rows.length < MAX_PARTS ? '<button type="submit" class="secondary" name="akce" value="radky">Přidat řádky</button>' : ''}${templatePicker}</div>` +
    `<div class="actions">${button('Uložit rozdělení', { icon: 'save', attrs: 'name="akce" value="ulozit"' })}${current.length ? button('Zrušit rozdělení', { variant: 'reject', attrs: 'name="akce" value="zrusit"' }) : ''}</div></form>` +
    `<p class="muted"><a href="${escape(templatesBase(scope))}">Šablony rozdělení</a></p>` +
    (await documentSection(scope, tx, current, action, options, fits, form));
  return c.html(await tenantPage(c, 'Rozdělení pohybu', body), status);
}

const partRows = (
  parts: { category_id?: string; categoryId?: string; amount: number; note: string | null }[],
) =>
  parts.map((p) => ({
    category: p.category_id ?? p.categoryId ?? '',
    amount: plainAmount(p.amount),
    note: p.note ?? '',
  }));
const blank = (): RowState => ({ category: '', amount: '', note: '' });
const padded = (rows: RowState[], min = 3) => [
  ...rows,
  ...Array.from({ length: Math.max(0, Math.min(MAX_PARTS, min) - rows.length) }, blank),
];

function parseParts(tx: SplitTx, rows: RowState[]): PartInput[] {
  const sign = tx.amount < 0 ? -1 : 1;
  return rows
    .filter((r) => r.category || r.amount || r.note)
    .map((r, i) => {
      if (!r.category) throw new SplitError(`Řádek ${i + 1}: vyberte kategorii.`);
      const amount = parseMoneyInput(r.amount, tx.currency);
      if (typeof amount === 'string') throw new SplitError(`Řádek ${i + 1}: ${amount}`);
      return { categoryId: r.category, amount: sign * amount, note: cleanNote(r.note) };
    });
}

/** Editor rozdělení pohybu (RFIN-62); mountuje se pod /t/:tenantId/pohyby. Jen vlastník. */
export function splitRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/:id/rozdeleni', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const tx = await loadSplitTx(scope, c.req.param('id'));
    if (!tx) return c.notFound();
    const current = (await partsOf(scope, [tx.id])).get(tx.id) ?? [];
    return editorPage(c, tx, current, padded(partRows(current)));
  });

  app.post('/:id/rozdeleni', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const tx = await loadSplitTx(scope, c.req.param('id'));
    if (!tx) return c.notFound();
    const current = (await partsOf(scope, [tx.id])).get(tx.id) ?? [];
    const form = await c.req.parseBody();
    const rows: RowState[] = readRows(form, ['kategorie', 'castka', 'poznamka']).map((r) => ({
      category: r.kategorie!,
      amount: r.castka!,
      note: r.poznamka!,
    }));
    // Každé odeslání (i mezikroky Přidat/Odebrat/šablona) nese otisk stavu, ze kterého formulář vznikl;
    // nový otisk by jinak tiše přepsal souběžnou změnu.
    if (str(form.zaklad) !== splitFingerprint(tx, current))
      return editorPage(
        c,
        tx,
        current,
        padded(partRows(current)),
        callout('error', `<p>${escape(STALE_SPLIT)}</p>`, true),
        409,
      );
    const akce = str(form.akce);
    const error = (message: string, status: 400 | 409 = 400) =>
      editorPage(c, tx, current, rows, callout('error', `<p>${escape(message)}</p>`, true), status);
    if (akce === 'radky') return editorPage(c, tx, current, padded(rows, rows.length + 3));
    if (akce.startsWith('odebrat-')) {
      const index = Number(akce.slice('odebrat-'.length));
      return editorPage(
        c,
        tx,
        current,
        rows.filter((_, i) => i !== index),
      );
    }
    if (akce === 'sablona') {
      try {
        const parts = await templateParts(scope, tx, str(form.sablona));
        return editorPage(
          c,
          tx,
          current,
          padded(partRows(parts), parts.length),
          callout(
            'info',
            '<p>Části jsou spočtené ze šablony a zatím nejsou uložené. Zkontrolujte je a uložte.</p>',
          ),
        );
      } catch (e) {
        if (e instanceof SplitError) return error(e.message);
        throw e;
      }
    }
    if (akce === 'doklad') {
      const extraCategories: Partial<Record<ExtraKind, string>> = {};
      for (const k of EXTRA_KINDS)
        if (str(form[`dextra_${k}`])) extraCategories[k] = str(form[`dextra_${k}`]);
      const itemCategories = new Map<number, string>();
      for (const [key, value] of Object.entries(form))
        if (/^dkat_\d{1,3}$/.test(key) && str(value))
          itemCategories.set(Number(key.slice(5)), str(value));
      try {
        const parts = await documentParts(scope, tx, {
          documentId: str(form.doklad),
          itemCategories,
          kindCategories: extraCategories,
        });
        return editorPage(
          c,
          tx,
          current,
          padded(partRows(parts), parts.length),
          callout(
            'info',
            '<p>Části jsou spočtené z položek dokladu a zatím nejsou uložené. Zkontrolujte je a uložte.</p>',
          ),
          200,
          form,
        );
      } catch (e) {
        if (e instanceof SplitError)
          return editorPage(
            c,
            tx,
            current,
            padded(partRows(current)),
            callout('error', `<p>${escape(e.message)}</p>`, true),
            400,
            form,
          );
        throw e;
      }
    }
    if (akce !== 'ulozit' && akce !== 'zrusit') return c.text('Neznámá akce', 400);
    try {
      const parts = akce === 'zrusit' ? [] : parseParts(tx, rows);
      if (akce === 'ulozit' && parts.length === 0)
        throw new SplitError('Vyplňte aspoň dvě části, nebo rozdělení zrušte.');
      const id = await saveSplit(scope, c.get('user').id, tx.id, parts, str(form.zaklad));
      const target = `${pohyby(scope)}?id=${encodeURIComponent(tx.id)}#${encodeURIComponent(tx.id)}`;
      if (!id) return formResult(c, 'split_unchanged', target);
      return formResult(c, akce === 'zrusit' ? 'split_cleared' : 'split_saved', target, { id });
    } catch (e) {
      if (e instanceof SplitError) return error(e.message, 400);
      throw e;
    }
  });

  app.post('/rozdeleni/sady/:id/vratit', async (c) => {
    const scope = c.get('tenant');
    scope.require('transactions', 'write');
    const id = c.req.param('id');
    const set = await scope
      .prepare(
        "SELECT description FROM change_sets WHERE tenant_id = ?1 AND id = ?2 AND source = 'ui'",
        id,
      )
      .first<{ description: string | null }>();
    if (
      !set ||
      ![SPLIT_DESCRIPTIONS.save, SPLIT_DESCRIPTIONS.clear].includes(
        (set.description ?? '') as never,
      )
    )
      return c.notFound();
    try {
      await revertChangeSet(scope, id, c.get('user').id);
    } catch {
      return formResult(c, 'split_failed', pohyby(scope), {
        s: 'Změnu nejde vrátit: pohyb nebo jeho rozdělení se mezitím změnily (např. částka po opravě výpisu), nebo už je vrácená.',
      });
    }
    return formResult(c, 'split_reverted', pohyby(scope));
  });

  return app;
}

// --- Šablony --------------------------------------------------------------------------------------

const MODES: [TemplateLineRow['mode'], string][] = [
  ['fixed', 'Pevná částka'],
  ['percent', 'Procento ze zbytku'],
  ['remainder', 'Zbytek'],
];

function templateToasts(c: Context<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  if (flash.k === 'split_template_saved' && flash.id)
    toast.action = `<form method="post" action="${templatesBase(c.get('tenant'))}/sady/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

function lineValue(l: TemplateLineRow, currency: string) {
  return l.mode === 'fixed'
    ? formatAmount(l.amount!, currency)
    : l.mode === 'percent'
      ? formatPercent(l.percent_bp!)
      : 'zbytek';
}

type TemplateRow = { category: string; mode: string; value: string; note: string };

async function templateForm(
  c: Context<AppEnv>,
  template: Template | null,
  lines: TemplateLineRow[],
  input: {
    name: string;
    currency: string;
    from: string;
    to: string;
    account?: string;
    vs?: string;
    rows: TemplateRow[];
  },
  notice = '',
  status: 200 | 400 | 409 = 200,
) {
  const scope = c.get('tenant');
  const options = await categoryOptions(scope, true);
  const historic = new Set(lines.map((l) => l.category_id));
  const action = template
    ? `${templatesBase(scope)}/${encodeURIComponent(template.id)}`
    : templatesBase(scope);
  const rows = input.rows
    .map(
      (r, i) =>
        `<tr><td>${categorySelect(`kategorie_${i}`, options, r.category, (o) => !o.archived || historic.has(o.id))}</td>` +
        `<td><select name="rezim_${i}" aria-label="Způsob">${MODES.map(([v, t]) => `<option value="${v}"${v === r.mode ? ' selected' : ''}>${t}</option>`).join('')}</select></td>` +
        `<td><input name="hodnota_${i}" value="${escape(r.value)}" inputmode="decimal" aria-label="Částka nebo procento" size="8" autocomplete="off"></td>` +
        `<td><input name="poznamka_${i}" value="${escape(r.note)}" maxlength="${MAX_NOTE}" aria-label="Poznámka" autocomplete="off"></td></tr>`,
    )
    .join('');
  const body =
    `<p><a href="${escape(templatesBase(scope))}">← Šablony rozdělení</a></p>` +
    `<h1>${template ? 'Úprava šablony' : 'Nová šablona rozdělení'}</h1>` +
    `<p class="muted">Nejdřív se odečtou pevné částky, z toho, co zbude, se spočtou procenta (zaokrouhlená dolů na haléře) a zbytek dostane řádek „Zbytek“. Šablona musí mít právě jeden zbytek a kategorie jednoho druhu. Částky pište kladně; směr dodá pohyb.</p>` +
    notice +
    `<form method="post" action="${escape(action)}" class="card stack">` +
    (template
      ? `<input type="hidden" name="zaklad" value="${escape(templateFingerprint(template, lines))}">`
      : '') +
    `<input type="hidden" name="radku" value="${input.rows.length}">` +
    `<label>Název <input name="nazev" value="${escape(input.name)}" maxlength="100" required></label>` +
    `<label>Měna <input name="mena" value="${escape(input.currency)}" maxlength="3" size="4" required></label>` +
    `<label>Platí od <input type="date" name="od" value="${escape(input.from)}"></label>` +
    `<label>Platí do <input type="date" name="do" value="${escape(input.to)}"></label>` +
    `<fieldset><legend>Automatický návrh (nepovinné)</legend><p class="muted">Když vyplníte protiúčet nebo variabilní symbol, noční údržba u nových plateb v měně a období šablony bez rozdělení navrhne rozpad podle šablony. Návrh čeká na vaše schválení v Ke schválení; zamítnutý se znovu nenavrhuje. Vyplněné podmínky musí sedět obě.</p>` +
    `<label>Protiúčet <input name="protiucet" value="${escape(input.account ?? '')}" maxlength="40" placeholder="číslo účtu/kód banky" autocomplete="off"></label>` +
    `<label>Variabilní symbol <input name="vs" value="${escape(input.vs ?? '')}" maxlength="10" inputmode="numeric" autocomplete="off"></label></fieldset>` +
    `<div class="table-wrap"><table><thead><tr><th>Kategorie</th><th>Způsob</th><th>Částka / %</th><th>Poznámka</th></tr></thead><tbody>${rows}</tbody></table></div>` +
    `<div class="actions">${input.rows.length < MAX_PARTS ? '<button type="submit" class="secondary" name="akce" value="radky">Přidat řádky</button>' : ''}${button('Uložit šablonu', { icon: 'save', attrs: 'name="akce" value="ulozit"' })}</div></form>`;
  return c.html(await tenantPage(c, 'Šablona rozdělení', body), status);
}

function parseTemplate(form: Record<string, unknown>, rows: TemplateRow[]): TemplateInput {
  const lines = rows
    .filter((r) => r.category || r.value || r.note)
    .map((r, i) => {
      if (!r.category) throw new SplitError(`Řádek ${i + 1}: vyberte kategorii.`);
      const mode = MODES.find(([m]) => m === r.mode)?.[0];
      if (!mode) throw new SplitError(`Řádek ${i + 1}: neznámý způsob.`);
      let amount: number | null = null;
      let percent: number | null = null;
      if (mode === 'fixed') {
        const parsed = parseMoneyInput(r.value, str(form.mena).trim().toUpperCase());
        if (typeof parsed === 'string') throw new SplitError(`Řádek ${i + 1}: ${parsed}`);
        amount = parsed;
      } else if (mode === 'percent') {
        percent = parsePercent(r.value);
        if (percent === null)
          throw new SplitError(
            `Řádek ${i + 1}: procento napište jako číslo mezi 0 a 100, např. 33,33.`,
          );
      }
      return { categoryId: r.category, mode, amount, percent_bp: percent, note: cleanNote(r.note) };
    });
  return {
    name: str(form.nazev).replace(/\s+/g, ' ').trim(),
    currency: str(form.mena).trim().toUpperCase(),
    validFrom: str(form.od).trim() || null,
    validTo: str(form.do).trim() || null,
    matchAccount: normAccount(str(form.protiucet)) || null,
    matchVs: str(form.vs).trim().replace(/^0+/, '') || null,
    lines,
  };
}

const formInput = (form: Record<string, unknown>) => ({
  name: str(form.nazev),
  currency: str(form.mena),
  from: str(form.od),
  to: str(form.do),
  account: str(form.protiucet),
  vs: str(form.vs),
  rows: readRows(form, ['kategorie', 'rezim', 'hodnota', 'poznamka']).map((r) => ({
    category: r.kategorie!,
    mode: r.rezim!,
    value: r.hodnota!,
    note: r.poznamka!,
  })),
});
const blankTemplateRow = (mode = 'percent'): TemplateRow => ({
  category: '',
  mode,
  value: '',
  note: '',
});

const storedInput = (template: Template, lines: TemplateLineRow[]) => ({
  name: template.name,
  currency: template.currency,
  from: template.valid_from ?? '',
  to: template.valid_to ?? '',
  account: template.match_account ?? '',
  vs: template.match_vs ?? '',
  rows: [
    ...lines.map((l) => ({
      category: l.category_id,
      mode: l.mode,
      value:
        l.mode === 'fixed'
          ? plainAmount(l.amount!)
          : l.mode === 'percent'
            ? formatPercent(l.percent_bp!).replace(' %', '')
            : '',
      note: l.note ?? '',
    })),
    blankTemplateRow(),
  ],
});

/** Šablony rozdělení (RFIN-62); mountuje se pod /t/:tenantId/pohyby/sablony-rozdeleni. Jen vlastník. */
export function splitTemplateRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    c.get('tenant').require('transactions', 'write');
    await next();
  });

  app.get('/', async (c) => {
    const scope = c.get('tenant');
    const templates = await listTemplates(scope);
    const [options, loaded] = await Promise.all([
      categoryOptions(scope, true),
      Promise.all(templates.map((t) => loadTemplate(scope, t.id))),
    ]);
    const label = new Map(options.map((o) => [o.id, o.label]));
    const card = (t: Template, lines: TemplateLineRow[]) =>
      `<tr><td><a href="${escape(`${templatesBase(scope)}/${encodeURIComponent(t.id)}`)}">${escape(t.name)}</a>${t.archived ? ' <span class="muted">(archivovaná)</span>' : ''}</td>` +
      `<td>${escape(t.currency)}</td><td>${escape(t.valid_from ? formatDate(t.valid_from) : '–')} – ${escape(t.valid_to ? formatDate(t.valid_to) : '–')}</td>` +
      `<td><ul>${lines.map((l) => `<li>${escape(label.get(l.category_id) ?? '?')}: ${escape(lineValue(l, t.currency))}</li>`).join('')}</ul></td>` +
      `<td><form method="post" action="${escape(`${templatesBase(scope)}/${encodeURIComponent(t.id)}/${t.archived ? 'obnovit' : 'archivovat'}`)}">${button(t.archived ? 'Obnovit' : 'Archivovat', { variant: 'secondary', icon: t.archived ? 'undo' : 'archive' })}</form></td></tr>`;
    const table = templates.length
      ? `<div class="table-wrap"><table><thead><tr><th>Šablona</th><th>Měna</th><th>Platnost</th><th>Řádky</th><th>Akce</th></tr></thead><tbody>${templates.map((t, i) => card(t, loaded[i]?.lines ?? [])).join('')}</tbody></table></div>`
      : '<p class="muted">Zatím žádné šablony.</p>';
    return c.html(
      await tenantPage(
        c,
        'Šablony rozdělení',
        `<p><a href="${escape(pohyby(scope))}">← Pohyby</a></p><h1>Šablony rozdělení</h1>` +
          `<p class="muted">Šablona předvyplní rozdělení pohybu pevnými částkami, procenty a zbytkem. Poměr vždy zadává vlastník, aplikace ho neodhaduje. Uložená rozdělení pohybů se úpravou šablony nemění.</p>` +
          `<p>${linkButton('Nová šablona', `${templatesBase(scope)}/nova`, { icon: 'plus' })}</p>${table}` +
          (templates.some((t) => !t.archived && (t.match_account || t.match_vs))
            ? `<form method="post" action="${escape(`${templatesBase(scope)}/navrhnout`)}"><p class="muted">Šablony s protiúčtem nebo VS navrhují rozpad nových plateb každou noc. Návrh můžete vytvořit i hned; čeká na schválení.</p>${button('Navrhnout rozdělení plateb teď', { variant: 'secondary', icon: 'plus' })}</form>`
            : ''),
        { toasts: templateToasts(c) },
      ),
    );
  });

  app.get('/nova', (c) =>
    templateForm(c, null, [], {
      name: '',
      currency: 'CZK',
      from: '',
      to: '',
      account: '',
      vs: '',
      rows: [blankTemplateRow(), blankTemplateRow(), blankTemplateRow('remainder')],
    }),
  );

  const save = async (c: Context<AppEnv>, id: string | null) => {
    const scope = c.get('tenant');
    const loaded = id ? await loadTemplate(scope, id) : null;
    if (id && !loaded) return c.notFound();
    const form = await c.req.parseBody();
    const input = formInput(form);
    const template = loaded?.template ?? null;
    const lines = loaded?.lines ?? [];
    if (loaded && str(form.zaklad) !== templateFingerprint(loaded.template, loaded.lines))
      return templateForm(
        c,
        loaded.template,
        loaded.lines,
        storedInput(loaded.template, loaded.lines),
        callout('error', `<p>${escape(STALE_TEMPLATE)}</p>`, true),
        409,
      );
    if (str(form.akce) === 'radky')
      return templateForm(c, template, lines, {
        ...input,
        rows: [
          ...input.rows,
          ...Array.from({ length: Math.min(3, MAX_PARTS - input.rows.length) }, () =>
            blankTemplateRow(),
          ),
        ],
      });
    try {
      const parsed = parseTemplate(form, input.rows);
      const changeSetId = id
        ? await updateTemplate(scope, c.get('user').id, id, parsed, str(form.zaklad))
        : (await createTemplate(scope, c.get('user').id, parsed)).changeSetId;
      return formResult(c, 'split_template_saved', templatesBase(scope), { id: changeSetId });
    } catch (e) {
      if (e instanceof SplitError)
        return templateForm(
          c,
          template,
          lines,
          input,
          callout('error', `<p>${escape(e.message)}</p>`, true),
          400,
        );
      throw e;
    }
  };
  app.post('/', (c) => save(c, null));

  app.post('/navrhnout', async (c) => {
    const scope = c.get('tenant');
    if (scope.membership.role !== 'owner') return c.text('Návrhy spouští jen vlastník.', 403);
    await proposeTemplateSplits(scope, new Date().toISOString().slice(0, 10));
    return c.redirect(`/t/${encodeURIComponent(scope.tenantId)}/ke-schvaleni`, 303);
  });

  app.post('/sady/:id/vratit', async (c) => {
    const scope = c.get('tenant');
    const id = c.req.param('id');
    const set = await scope
      .prepare(
        "SELECT description FROM change_sets WHERE tenant_id = ?1 AND id = ?2 AND source = 'ui'",
        id,
      )
      .first<{ description: string | null }>();
    if (!set || !UNDOABLE_SPLIT_SETS.includes(set.description ?? '')) return c.notFound();
    try {
      await revertChangeSet(scope, id, c.get('user').id);
    } catch {
      return formResult(c, 'split_failed', templatesBase(scope), {
        s: 'Změnu nejde vrátit: šablona se mezitím změnila nebo už je vrácená.',
      });
    }
    return formResult(c, 'split_reverted', templatesBase(scope));
  });

  app.get('/:id', async (c) => {
    const scope = c.get('tenant');
    const loaded = await loadTemplate(scope, c.req.param('id'));
    if (!loaded) return c.notFound();
    return templateForm(
      c,
      loaded.template,
      loaded.lines,
      storedInput(loaded.template, loaded.lines),
    );
  });
  app.post('/:id', (c) => save(c, c.req.param('id')));

  for (const [path, archived] of [
    ['archivovat', true],
    ['obnovit', false],
  ] as const)
    app.post(`/:id/${path}`, async (c) => {
      const scope = c.get('tenant');
      try {
        await setTemplateArchived(scope, c.get('user').id, c.req.param('id'), archived);
      } catch (e) {
        if (e instanceof SplitError)
          return formResult(c, 'split_failed', templatesBase(scope), { s: e.message });
        throw e;
      }
      return formResult(
        c,
        archived ? 'split_template_archived' : 'split_template_restored',
        templatesBase(scope),
      );
    });

  return app;
}
