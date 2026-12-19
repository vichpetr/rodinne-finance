import { Hono } from 'hono';
import { accountKeys, czechAccountFromIban, ibanIsValid, normalizeIban } from './account-identity';
import { accountDeleteBlockers, accountDeleteSummary, deleteAccount } from './account-delete';
import { applyChanges, type Operation } from './changes';
import { escape, formatDate, tenantPage } from './layout';
import { pairInternalTransfers } from './pairing';
import { missingAccountOf, reprocessStatements, type MissingAccount } from './statements/import';
import { BANKS, flashResults } from './statements/routes';
import { formResult, setFlash, wantsJson } from './flash';
import { button, callout, confirmed, linkButton, saveState } from './ui';
import type { TenantScope } from './tenancy';
import { addDays, gaps, type Interval } from './review/coverage';
import { pragueDate } from './recurrence/run';
import { EVIDENCE_SQL } from './envelopes/read';
import { formatAmount } from './transactions';
import { icon } from './icons';
import type { AppEnv } from './types';

const GROUP_TITLES: Record<string, string> = {
  current: 'Běžné účty',
  savings: 'Spořicí účty',
  credit_card: 'Kreditní karty',
  investment: 'Investiční účty',
  loan: 'Úvěry',
  cash: 'Hotovost',
  other: 'Ostatní účty',
};

export const ACCOUNT_KINDS: Record<string, string> = {
  current: 'běžný',
  savings: 'spořicí',
  credit_card: 'kreditní karta',
  investment: 'investiční',
  loan: 'úvěr',
  cash: 'hotovost',
  other: 'jiný',
};

interface AccountRow {
  id: string;
  name: string;
  bank_code: string | null;
  number: string | null;
  iban: string | null;
  contract_number: string | null;
  kind: string;
  currency: string;
  owner_person_id: string | null;
  tracked: number;
  opened_at: string | null;
  closed_at: string | null;
}

interface ListRow extends AccountRow {
  owner_name: string | null;
  last_statement: string | null;
}

type Values = Omit<AccountRow, 'id'>;

const DATE = /^\d{4}-\d{2}-\d{2}$/;

/** Hodnoty z formuláře, nebo seznam chyb. */
function readForm(
  body: Record<string, unknown>,
  persons: { id: string }[],
): { values: Values; errors: string[] } {
  const text = (name: string) => {
    const v = body[name];
    return typeof v === 'string' ? v.trim() : '';
  };
  const orNull = (v: string) => (v === '' ? null : v);
  const values: Values = {
    name: text('name'),
    number: orNull(text('number').replace(/\s/g, '')),
    bank_code: orNull(text('bank_code').replace(/\s/g, '').toUpperCase()),
    iban: orNull(normalizeIban(text('iban'))),
    contract_number: orNull(text('contract_number').replace(/\s/g, '')),
    kind: text('kind'),
    currency: text('currency').toUpperCase() || 'CZK',
    owner_person_id: orNull(text('owner_person_id')),
    tracked: body.tracked === 'on' ? 1 : 0,
    opened_at: orNull(text('opened_at')),
    closed_at: orNull(text('closed_at')),
  };
  const errors: string[] = [];
  if (!values.name) errors.push('Chybí název účtu.');
  if (values.name.length > 100) errors.push('Název je moc dlouhý.');
  if (values.number && !/^[0-9A-Za-z-]{1,34}$/.test(values.number)) {
    errors.push('Číslo účtu smí obsahovat jen číslice, písmena a pomlčku (předčíslí-číslo).');
  }
  if (values.bank_code && !/^[0-9A-Z-]{1,12}$/.test(values.bank_code)) {
    errors.push('Kód banky smí obsahovat jen číslice, písmena a pomlčku.');
  }
  if (values.number && !values.bank_code) errors.push('K číslu účtu chybí kód banky.');
  if (values.contract_number && !/^[0-9A-Za-z-]{1,34}$/.test(values.contract_number)) {
    errors.push('Číslo smlouvy smí obsahovat jen číslice, písmena a pomlčku.');
  }
  if (values.contract_number && !values.bank_code) errors.push('K číslu smlouvy chybí kód banky.');
  if (values.iban && !ibanIsValid(values.iban)) {
    errors.push('IBAN nemá správný tvar nebo kontrolní číslice.');
  } else if (values.iban) {
    // Český IBAN je jen jiný zápis čísla účtu: doplní ho, nebo musí sedět.
    const czech = czechAccountFromIban(values.iban);
    if (czech && !values.number && !values.bank_code) {
      values.number = czech.number;
      values.bank_code = czech.bankCode;
    } else if (
      czech &&
      (values.bank_code !== czech.bankCode ||
        accountKeys({ number: values.number, bank_code: values.bank_code, iban: null })[0] !==
          accountKeys({ number: czech.number, bank_code: czech.bankCode, iban: null })[0])
    ) {
      errors.push('IBAN neodpovídá číslu účtu a kódu banky.');
    }
  }
  if (!(values.kind in ACCOUNT_KINDS)) errors.push('Neznámý druh účtu.');
  if (!/^[A-Z]{3}$/.test(values.currency)) errors.push('Měna má tři písmena, např. CZK.');
  if (values.owner_person_id && !persons.some((p) => p.id === values.owner_person_id)) {
    errors.push('Neznámý vlastník.');
  }
  for (const [field, label] of [
    ['opened_at', 'založení'],
    ['closed_at', 'zrušení'],
  ] as const) {
    const v = values[field];
    if (v && !DATE.test(v)) errors.push(`Datum ${label} není platné.`);
  }
  return { values, errors };
}

/** Pole, jejichž změna mění párování výpisů a převodů; ukládají se jen výslovně tlačítkem. */
const MANUAL = 'data-autosave-manual';

function accountForm(
  action: string,
  v: Partial<AccountRow>,
  persons: { id: string; name: string }[],
  errors: string[],
  submit: string,
  statementId: string | null = null,
  autosave = false,
): string {
  const field = (name: keyof AccountRow, label: string, extra = '') =>
    `<label>${label}<input name="${name}" value="${escape(String(v[name] ?? ''))}" ${extra}></label>`;
  const manual = autosave ? ` ${MANUAL}` : '';
  const option = (value: string, label: string, current: string | null | undefined) =>
    `<option value="${escape(value)}"${value === (current ?? '') ? ' selected' : ''}>${escape(label)}</option>`;
  return (
    (errors.length ? callout('error', errors.map(escape).join('<br>'), true) : '') +
    `<form class="card stack" method="post" action="${escape(action)}"${autosave ? ' data-autosave-form' : ''}>
      ${statementId ? `<input type="hidden" name="vypis" value="${escape(statementId)}">` : ''}
      ${field('name', 'Název', 'required maxlength="100"')}
      <div class="row">
        ${field('number', 'Číslo účtu nebo smlouvy', `placeholder="předčíslí-číslo" maxlength="34"${manual}`)}
        ${field('bank_code', 'Kód banky', `placeholder="0800" maxlength="12"${manual}`)}
      </div>
      <div class="row">
        ${field('iban', 'IBAN', `maxlength="40"${manual}`)}
        ${field('contract_number', 'Číslo smlouvy', `maxlength="34"${manual}`)}
      </div>
      <div class="row">
        <label>Druh<select name="kind">${Object.entries(ACCOUNT_KINDS)
          .map(([k, l]) => option(k, l, v.kind ?? 'current'))
          .join('')}</select></label>
        ${field('currency', 'Měna', `maxlength="3" size="4"${manual}`)}
        <label>Vlastník<select name="owner_person_id">${option('', '–', v.owner_person_id)}${persons
          .map((p) => option(p.id, p.name, v.owner_person_id))
          .join('')}</select></label>
      </div>
      <div class="row">
        ${field('opened_at', 'Založen', 'type="date"')}
        ${field('closed_at', 'Zrušen', 'type="date"')}
      </div>
      <label class="check"><input type="checkbox" name="tracked"${v.tracked === 0 ? '' : ' checked'}> Sledovat v přehledech</label>
      <p class="muted">Podle čísla účtu a kódu banky aplikace pozná, ke kterému účtu patří výpis. Číslo smlouvy vyplňte u investičního účtu, jehož některé výpisy uvádějí jen číslo smlouvy (např. custody report RB).${autosave ? ' Ostatní změny se ukládají automaticky; číslo, kód banky, IBAN, číslo smlouvy a měnu uložte tlačítkem.' : ''}</p>
      <div class="actions">${button(submit, { icon: autosave ? 'save' : 'plus', ...(autosave ? { attrs: 'data-autosave-submit' } : {}) })}${autosave ? saveState() : ''}</div>
    </form>`
  );
}

interface PendingStatement {
  id: string;
  bank: string | null;
  error: string | null;
  account: MissingAccount;
}

/** Výpis ke kontrole, kterému chybí účet; z něj se předvyplní nový účet. */
async function pendingStatement(
  tenant: TenantScope,
  id: string | undefined,
): Promise<PendingStatement | null> {
  if (!id) return null;
  const row = await tenant
    .prepare(
      `SELECT id, bank, error FROM statements WHERE tenant_id = ?1 AND id = ?2 AND status = 'needs_review'`,
      id,
    )
    .first<{ id: string; bank: string | null; error: string | null }>();
  const account = missingAccountOf(row?.error ?? null);
  return row && account ? { ...row, account } : null;
}

function prefill(
  statement: PendingStatement,
  persons: { id: string; user_id: string | null }[],
  userId: string,
): Partial<AccountRow> {
  const { number, bankCode, currency: statementCurrency } = statement.account;
  const bank = BANKS[statement.bank ?? ''] ?? statement.bank ?? '';
  // Účet bez českého kódu banky v podobě <IBAN>-<měna> (Revolut) je běžný účet v té měně.
  const ibanAccount = /^([A-Z]{2}\d{2}[0-9A-Z]{8,30})-([A-Z]{3})$/.exec(number);
  const currency = statementCurrency ?? /-([A-Z]{3})$/.exec(number)?.[1];
  return {
    name: `${bank} ${number}${statementCurrency ? ` ${statementCurrency}` : ''}`.trim(),
    number,
    bank_code: bankCode,
    ...(ibanAccount ? { iban: ibanAccount[1]! } : {}),
    // Banky mají čtyřmístný kód; ostatní (investiční společnosti, portfolia) jsou investiční účty.
    kind: /^\d{4}$/.test(bankCode) || ibanAccount ? 'current' : 'investment',
    currency: currency ?? 'CZK',
    owner_person_id: persons.find((p) => p.user_id === userId)?.id ?? null,
  };
}

async function personsOf(tenant: TenantScope) {
  return (
    await tenant
      .prepare(
        'SELECT id, name, user_id FROM persons WHERE tenant_id = ?1 AND active = 1 ORDER BY name',
      )
      .all<{ id: string; name: string; user_id: string | null }>()
  ).results;
}

type IdentityRow = Pick<AccountRow, 'id' | 'name' | 'number' | 'bank_code' | 'iban' | 'currency'>;

/**
 * Jiný účet se stejnou identitou: stejné číslo/kód banky (i zapsané jako český IBAN) nebo stejný IBAN,
 * vždy ve stejné měně. Měnové účty se stejným číslem (podúčet v EUR, měnové účty Revolutu se společným
 * IBANem) jsou samostatné účty.
 */
function sameAccount(a: Omit<IdentityRow, 'id' | 'name'>, b: Omit<IdentityRow, 'id' | 'name'>) {
  if (a.currency !== b.currency) return false;
  const keys = new Set(accountKeys(a));
  return accountKeys(b).some((key) => keys.has(key));
}

async function identities(tenant: TenantScope) {
  return (
    await tenant
      .prepare(
        'SELECT id, name, number, bank_code, iban, currency FROM accounts WHERE tenant_id = ?1 ORDER BY name',
      )
      .all<IdentityRow>()
  ).results;
}

/** Účet se stejnou identitou (jiný než `exceptId`). */
async function duplicateOf(tenant: TenantScope, v: Values, exceptId: string | null) {
  if (!(v.number && v.bank_code) && !v.iban) return null;
  return (await identities(tenant)).find((a) => a.id !== exceptId && sameAccount(a, v)) ?? null;
}

/**
 * Data navázaná na účet. Sloučit jde jen prázdný duplicitní účet; jeho pohyby, výpisy a vazby
 * by se musely přepojit a to sloučení zatím neumí. Odvozené řady pravidelných plateb se smažou s ním.
 */
const ACCOUNT_REFERENCES: readonly { label: string; sql: string }[] = [
  { label: 'pohyby', sql: 'SELECT 1 FROM transactions WHERE tenant_id = ?1 AND account_id = ?2' },
  { label: 'výpisy', sql: 'SELECT 1 FROM statements WHERE tenant_id = ?1 AND account_id = ?2' },
  {
    label: 'očekávané výpisy',
    sql: 'SELECT 1 FROM statement_expectations WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'snímky hodnoty',
    sql: 'SELECT 1 FROM valuations WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'investiční produkty',
    sql: 'SELECT 1 FROM investment_products WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'mapování investic',
    sql: 'SELECT 1 FROM investment_mapping_rules WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'předplatná',
    // Platba z účtu této rodiny může být evidovaná u předplatného jiné spravované rodiny (RFIN-32).
    sql: `SELECT 1 FROM subscriptions WHERE (tenant_id = ?1 AND account_id = ?2)
      OR (source_tenant_id = ?1 AND source_account_id = ?2)`,
  },
  {
    label: 'úhrady předplatných',
    sql: 'SELECT 1 FROM subscription_payments WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'platby účastníků',
    sql: 'SELECT 1 FROM subscription_participant_payments WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'mapování nemovitosti',
    sql: 'SELECT 1 FROM rental_property_mappings WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'obálky',
    sql: 'SELECT 1 FROM envelope_allocations WHERE tenant_id = ?1 AND account_id = ?2',
  },
  { label: 'úvěry', sql: 'SELECT 1 FROM loans WHERE tenant_id = ?1 AND account_id = ?2' },
  { label: 'splátky', sql: 'SELECT 1 FROM loan_payments WHERE tenant_id = ?1 AND account_id = ?2' },
  {
    label: 'úhrady smluv',
    sql: 'SELECT 1 FROM contract_payments WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'dorovnání opatrovnictví',
    sql: 'SELECT 1 FROM guardianship_settlements WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'pravidla',
    sql: "SELECT 1 FROM rules WHERE tenant_id = ?1 AND json_extract(conditions, '$.accountId') = ?2",
  },
];

async function accountReferences(tenant: TenantScope, accountId: string): Promise<string[]> {
  const results = await tenant.batch(
    ACCOUNT_REFERENCES.map((r) => tenant.prepare(`${r.sql} LIMIT 1`, accountId)),
  );
  return ACCOUNT_REFERENCES.filter((_, i) => results[i]!.results.length > 0).map((r) => r.label);
}

/** Zastaví dávku sloučení, když na zdrojový účet mezitím přibyla data. */
function emptyAccountGuard(tenant: TenantScope, accountId: string): D1PreparedStatement {
  return tenant.prepare(
    `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?3, NULL WHERE ${ACCOUNT_REFERENCES.map(
      (r) => `EXISTS (${r.sql})`,
    ).join(' OR ')}`,
    accountId,
    crypto.randomUUID(),
  );
}

/** Identifikátory zdroje, které cíl nemá; číslo a kód banky jen spolu. */
function mergedIdentity(source: AccountRow, target: AccountRow): Partial<AccountRow> {
  const values: Partial<AccountRow> = {};
  if (!target.number && !target.bank_code && source.number && source.bank_code) {
    values.number = source.number;
    values.bank_code = source.bank_code;
  }
  const czech = source.iban ? czechAccountFromIban(source.iban) : null;
  const number = values.number ?? target.number;
  const bank = values.bank_code ?? target.bank_code;
  // Český IBAN jiného čísla účtu by cíl rozporoval; takový se nepřenese.
  const fits =
    !czech ||
    !number ||
    (bank === czech.bankCode &&
      accountKeys({ number, bank_code: bank, iban: null })[0] ===
        accountKeys({ number: czech.number, bank_code: czech.bankCode, iban: null })[0]);
  if (!target.iban && source.iban && fits) values.iban = source.iban;
  return values;
}

function mergeForm(
  action: string,
  account: AccountRow,
  candidates: (IdentityRow & { same: boolean })[],
  references: string[],
): string {
  if (!candidates.length) return '';
  if (references.length) {
    return `<section class="card stack"><h2>Sloučit s jiným účtem</h2>
      <p class="muted">Sloučit jde jen účet bez navázaných dat. Na tomto účtu jsou: ${escape(references.join(', '))}.</p></section>`;
  }
  const options = candidates
    .map(
      (a) =>
        `<option value="${escape(a.id)}">${escape(a.name)}${
          a.number ? ` · ${escape(a.number)}${a.bank_code ? `/${escape(a.bank_code)}` : ''}` : ''
        }${a.same ? ' (stejný účet)' : ''}</option>`,
    )
    .join('');
  return `<form class="card stack" method="post" action="${escape(action)}">
      <h2>Sloučit s jiným účtem</h2>
      <p>Je „${escape(account.name)}“ jen jiný zápis existujícího účtu (např. IBAN místo čísla účtu)? Sloučením se tento účet
        smaže a jeho číslo či IBAN se přenese k vybranému účtu, pokud ho tam chybí. Změna jde vrátit v historii změn.</p>
      <label>Sloučit do<select name="target" required>${options}</select></label>
      <div class="actions">${button('Sloučit účty', { icon: 'save' })}</div>
    </form>`;
}

/** Smazání účtu: tlačítko otevře modal s počty a potvrzením názvem; při vazbách z jiných modulů jen vysvětlení. */
async function deleteSection(
  tenant: TenantScope,
  account: AccountRow,
  action: string,
): Promise<string> {
  const [blockers, summary] = await Promise.all([
    accountDeleteBlockers(tenant, account.id),
    accountDeleteSummary(tenant, account.id),
  ]);
  const body = blockers.length
    ? `<p>Účet teď smazat nejde, odkazují na něj data jinde v aplikaci: <strong>${escape(blockers.join(', '))}</strong>.</p>
       <p class="muted">Nejdřív tyto vazby zrušte v příslušné sekci, smazání účtu je samo nepřepojí ani nesmaže.</p>
       <form method="dialog" class="actions">${button('Zavřít', { variant: 'secondary' })}</form>`
    : `<p>Smaže se účet „${escape(account.name)}“ a s ním natrvalo:</p>
       <ul><li>výpisy: ${summary.statements} (i uložené soubory)</li><li>pohyby: ${summary.transactions} (včetně jejich tagů a rozdělení na části)</li>
         <li>snímky hodnoty: ${summary.valuations}</li><li>očekávané výpisy a rozpoznané pravidelné platby účtu</li></ul>
       <p class="muted">Smazání se zapíše do historie změn se snímkem všech smazaných řádků, ale nejde vrátit tlačítkem.</p>
       <form method="post" action="${escape(action)}" class="stack">
         <label>Pro potvrzení napište název účtu<input name="nazev" autocomplete="off" required></label>
         <input type="hidden" name="potvrzeno" value="1">
         <div class="actions">${button('Smazat účet se všemi daty', { variant: 'danger', icon: 'trash' })}
           ${button('Zrušit', { variant: 'secondary', attrs: 'formmethod="dialog" formnovalidate' })}</div>
       </form>`;
  return `<section class="card stack"><h2>Smazat účet</h2>
      <p class="muted">Smaže účet i se všemi jeho výpisy a pohyby.</p>
      <div class="actions">${button('Smazat účet…', { variant: 'reject', icon: 'trash', type: 'button', attrs: 'data-dialog-open="smazat-ucet" aria-haspopup="dialog"' })}</div>
      <dialog id="smazat-ucet" class="modal" aria-labelledby="smazat-ucet-title"><h2 id="smazat-ucet-title">Smazat účet ${escape(account.name)}</h2>${body}</dialog>
    </section>`;
}

/** Nejvýš tolik zpracovaných výpisů se načte pro pruh pokrytí; víc = pruh se přizná jako neúplný. */
const COVERAGE_LIMIT = 5000;

/**
 * Pokrytí posledních 12 kalendářních měsíců zpracovanými výpisy (sjednocení jejich období, ne součet dnů).
 * Jen přehled: chybějící výpis tvrdí výhradně Ke kontrole podle výslovných očekávaných výpisů.
 */
async function statementCoverage(tenant: TenantScope, today: string) {
  const months: Interval[] = [];
  for (let i = 11; i >= 0; i--) {
    const d = new Date(Date.UTC(Number(today.slice(0, 4)), Number(today.slice(5, 7)) - 1 - i, 1));
    const from = d.toISOString().slice(0, 10);
    const next = new Date(Date.UTC(d.getUTCFullYear(), d.getUTCMonth() + 1, 1))
      .toISOString()
      .slice(0, 10);
    months.push({ from, to: addDays(next, -1) });
  }
  const rows = await tenant
    .prepare(
      `SELECT account_id, substr(period_from, 1, 10) AS "from", substr(period_to, 1, 10) AS "to"
       FROM statements WHERE tenant_id = ?1 AND status = 'imported' AND account_id IS NOT NULL
         AND period_from IS NOT NULL AND period_to IS NOT NULL AND substr(period_to, 1, 10) >= ?2
       ORDER BY period_from LIMIT ${COVERAGE_LIMIT + 1}`,
      months[0]!.from,
    )
    .all<Interval & { account_id: string }>();
  const byAccount = new Map<string, Interval[]>();
  for (const r of rows.results.slice(0, COVERAGE_LIMIT)) {
    const list = byAccount.get(r.account_id) ?? [];
    list.push({ from: r.from, to: r.to });
    byAccount.set(r.account_id, list);
  }
  return { months, byAccount, truncated: rows.results.length > COVERAGE_LIMIT };
}

const MONTH_DAYS = (m: Interval) => (Date.parse(m.to) - Date.parse(m.from)) / 86_400_000 + 1;

function coverageStrip(months: Interval[], covers: Interval[], truncated: boolean): string {
  const cells = months.map((m) => {
    const missing = gaps(m, covers).reduce((n, g) => n + MONTH_DAYS(g), 0);
    const state = missing === 0 ? 'full' : missing === MONTH_DAYS(m) ? 'none' : 'part';
    const text = { full: 'pokryto výpisem', part: 'pokryto jen částečně', none: 'bez výpisu' }[
      state
    ];
    const label = `${m.from.slice(5, 7)}/${m.from.slice(0, 4)}: ${text}`;
    return `<span class="cov-${state}" title="${escape(label)}"><span class="sr-only">${escape(label)}; </span></span>`;
  });
  return `<span class="cov-strip">${cells.join('')}</span>${truncated ? '<div class="muted">neúplné</div>' : ''}`;
}

export function accountRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/ucty`;
    const closedView = c.req.query('stav') === 'uzavrene';
    const search = (c.req.query('hledat') ?? '').trim().slice(0, 100);
    const [rows, evidence, coverage] = await Promise.all([
      tenant
        .prepare(
          `SELECT a.*, p.name AS owner_name,
             (SELECT max(period_to) FROM statements s WHERE s.tenant_id = a.tenant_id AND s.account_id = a.id) AS last_statement
           FROM accounts a
           LEFT JOIN persons p ON p.tenant_id = a.tenant_id AND p.id = a.owner_person_id
           WHERE a.tenant_id = ?1
           ORDER BY a.tracked DESC, a.name`,
        )
        .all<ListRow>(),
      tenant.prepare(EVIDENCE_SQL).all<{
        id: string;
        balance: number | null;
        as_of: string | null;
        verification: 'verified' | 'unverified' | 'missing';
      }>(),
      statementCoverage(tenant, pragueDate()),
    ]);
    const balances = new Map(evidence.results.map((e) => [e.id, e]));
    const canEdit = tenant.can('transactions', 'write');
    const needle = search.toLocaleLowerCase('cs');
    const all = rows.results;
    const shown = all.filter(
      (a) =>
        !!a.closed_at === closedView &&
        (!needle ||
          [a.name, a.number, a.bank_code, a.iban, a.contract_number, a.owner_name]
            .filter(Boolean)
            .some((v) => String(v).toLocaleLowerCase('cs').includes(needle))),
    );
    const plural = (n: number, one: string, few: string, many: string) =>
      `${n} ${n === 1 ? one : n >= 2 && n <= 4 ? few : many}`;
    const accountsWord = (n: number) => plural(n, 'účet', 'účty', 'účtů');
    const stateChip = (a: ListRow) => {
      if (a.closed_at)
        return `<span class="chip-neutral">zrušen ${escape(formatDate(a.closed_at))}</span>`;
      if (!a.tracked) return '<span class="chip-neutral">nesledovaný</span>';
      const v = balances.get(a.id)?.verification ?? 'missing';
      return v === 'verified'
        ? '<span class="chip-ok" title="Poslední výpis má oba zůstatky a sedí na pohyby">ověřeno</span>'
        : v === 'unverified'
          ? '<span class="chip-warn" title="Poslední výpis nemá oba zůstatky nebo nesedí na pohyby">neověřeno</span>'
          : '<span class="chip-neutral" title="Žádný výpis se zůstatkem">bez zůstatku</span>';
    };
    const row = (a: ListRow) => {
      const name = canEdit
        ? `<a class="acc-name" href="${base}/${encodeURIComponent(a.id)}">${escape(a.name)}</a>`
        : `<span class="acc-name">${escape(a.name)}</span>`;
      const number = a.number
        ? `${a.number}${a.bank_code ? `/${a.bank_code}` : ''}`
        : (a.iban ?? a.contract_number ?? '');
      const balance = balances.get(a.id);
      const amount =
        balance?.balance != null
          ? `${escape(formatAmount(balance.balance, a.currency))}`
          : '<span class="muted">–</span>';
      return (
        `<tr${!a.tracked && !a.closed_at ? ' class="muted"' : ''}><td>${name}${number ? `<div class="muted acc-sub">${escape(number)}</div>` : ''}</td>` +
        `<td class="acc-owner">${escape(a.owner_name ?? '')}</td><td class="acc-cur">${escape(a.currency)}</td>` +
        `<td class="num acc-balance">${amount}</td>` +
        `<td>${coverageStrip(coverage.months, coverage.byAccount.get(a.id) ?? [], coverage.truncated)}</td>` +
        `<td class="nowrap acc-last">${escape(formatDate(a.last_statement))}</td><td>${stateChip(a)}</td></tr>`
      );
    };
    const first = coverage.months[0]!.from,
      last = coverage.months.at(-1)!.from;
    const range = `${first.slice(5, 7)}/${first.slice(0, 4)}–${last.slice(5, 7)}/${last.slice(0, 4)}`;
    const groups = Object.keys(ACCOUNT_KINDS)
      .map((kind) => [kind, shown.filter((a) => a.kind === kind)] as const)
      .concat([['', shown.filter((a) => !(a.kind in ACCOUNT_KINDS))] as const])
      .filter(([, list]) => list.length)
      .map(([kind, list]) => {
        // Součet doložených zůstatků po měnách; účet bez výpisu se zůstatkem se přizná, nesčítá se jako nula.
        const sums = new Map<string, number>();
        let unknown = 0;
        for (const a of list) {
          const b = balances.get(a.id)?.balance;
          if (b == null) unknown++;
          else sums.set(a.currency, (sums.get(a.currency) ?? 0) + b);
        }
        const total = [...sums]
          .map(([cur, v]) => formatAmount(v, cur))
          .concat(unknown ? [`bez zůstatku ${unknown}`] : [])
          .join(' · ');
        return (
          `<section class="card acc-group"><div class="card-head"><div><h2 class="card-title">${escape(GROUP_TITLES[kind] ?? 'Ostatní účty')}</h2>` +
          `<div class="card-sub">${escape([accountsWord(list.length), total].filter(Boolean).join(' · '))}</div></div></div>` +
          `<div class="table-wrap"><table class="acc-table"><thead><tr><th>Účet</th><th>Vlastník</th><th>Měna</th><th class="num">Zůstatek</th>` +
          `<th>Výpisy ${escape(range)} <span class="sr-only">(výpisy za 12 měsíců)</span></th><th>Poslední výpis</th><th>Stav</th></tr></thead><tbody>${list.map(row).join('')}</tbody></table></div></section>`
        );
      })
      .join('');
    const activeCount = all.filter((a) => !a.closed_at).length;
    const closedCount = all.length - activeCount;
    const toggle = (label: string, closed: boolean, n: number) => {
      const q = new URLSearchParams(
        Object.entries({ stav: closed ? 'uzavrene' : '', hledat: search }).filter(([, v]) => v),
      ).toString();
      return `<a href="${escape(q ? `${base}?${q}` : base)}"${closed === closedView ? ' aria-current="page"' : ''}>${label} <span class="chip-count">${n}</span></a>`;
    };
    const toolbar =
      `<div class="acc-toolbar"><form class="tx-filterbar" method="get" action="${escape(base)}" role="search" aria-label="Hledat účet">` +
      `<label class="tx-search">${icon('search', 16)}<input type="search" name="hledat" value="${escape(search)}" placeholder="Název, číslo účtu, vlastník…" aria-label="Hledat účet"></label>` +
      `${closedView ? '<input type="hidden" name="stav" value="uzavrene">' : ''}</form>` +
      `<nav class="chip-filter" aria-label="Stav účtů">${toggle('Aktivní', false, activeCount)}${toggle('Uzavřené', true, closedCount)}</nav>` +
      `<p class="acc-legend" aria-hidden="true"><span><i class="lg-full"></i>pokryto výpisem</span><span><i class="lg-part"></i>částečně</span><span><i class="lg-none"></i>bez výpisu</span></p></div>`;
    const empty = all.length
      ? `<p class="muted">${search ? 'Žádný účet neodpovídá hledání.' : closedView ? 'Žádné uzavřené účty.' : 'Žádné aktivní účty.'}</p>`
      : '<p class="muted">Zatím žádné účty.</p>';
    const tenantPath = `/t/${encodeURIComponent(tenant.tenantId)}`;
    return c.html(
      await tenantPage(
        c,
        'Účty',
        `<div class="page-header"><div><h1>Účty a výpisy</h1><div class="page-sub">${escape(accountsWord(activeCount))} · zůstatky z posledního výpisu se zůstatkem</div></div>` +
          `<div class="header-controls">${canEdit ? linkButton('Přidat účet', `${base}/novy`, { icon: 'plus', variant: 'secondary' }) + linkButton('Nahrát výpisy', `${tenantPath}/vypisy`, { icon: 'upload' }) : ''}</div></div>` +
          toolbar +
          (groups || empty),
      ),
    );
  });

  app.get('/novy', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/ucty`;
    const persons = await personsOf(tenant);
    const statement = await pendingStatement(tenant, c.req.query('vypis'));
    const intro = statement
      ? `<p>Výpis patří účtu ${escape(statement.account.accountNumber)}${statement.account.currency ? ` v měně ${escape(statement.account.currency)}` : ''}, který rodina zatím nemá. Po přidání účtu se nahrají i další výpisy čekající na tento účet.</p>`
      : '';
    return c.html(
      await tenantPage(
        c,
        'Nový účet',
        `<p><a href="${base}">← Účty</a></p><h1>Nový účet</h1>${intro}` +
          accountForm(
            `${base}/novy`,
            statement ? prefill(statement, persons, c.get('user').id) : {},
            persons,
            [],
            statement ? 'Přidat účet a nahrát výpisy' : 'Přidat účet',
            statement?.id ?? null,
          ),
      ),
    );
  });

  app.post('/novy', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/ucty`;
    const persons = await personsOf(tenant);
    const body = await c.req.parseBody();
    const statement = await pendingStatement(
      tenant,
      typeof body.vypis === 'string' ? body.vypis : undefined,
    );
    const { values, errors } = readForm(body, persons);
    const dup = errors.length ? null : await duplicateOf(tenant, values, null);
    if (dup) errors.push(`Účet s tímto číslem a měnou už je evidovaný („${dup.name}“).`);
    if (errors.length) {
      return c.html(
        await tenantPage(
          c,
          'Nový účet',
          `<p><a href="${base}">← Účty</a></p><h1>Nový účet</h1>` +
            accountForm(
              `${base}/novy`,
              values,
              persons,
              errors,
              statement ? 'Přidat účet a nahrát výpisy' : 'Přidat účet',
              statement?.id ?? null,
            ),
        ),
        400,
      );
    }
    await applyChanges(
      tenant,
      { source: 'ui', userId: c.get('user').id, description: `Nový účet ${values.name}` },
      [{ action: 'insert', entity: 'accounts', values: { ...values } }],
    );
    // Nový vlastní účet může z dřívějších plateb udělat vlastní převody.
    if (values.number) await pairInternalTransfers(tenant, c.get('user').id);
    if (statement) {
      // Výpisy čekají na účet z chybové zprávy; po změně čísla ve formuláři se nenahrají.
      const results = await reprocessStatements(
        tenant,
        c.env.FILES,
        c.env.PDF_PASSWORD_KEY,
        c.get('user').id,
        statement.account,
      );
      flashResults(c, results);
      return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/vypisy`, 303);
    }
    setFlash(c, 'account_created');
    return c.redirect(base, 303);
  });

  app.get('/:id', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/ucty`;
    const account = await tenant
      .prepare('SELECT * FROM accounts WHERE tenant_id = ?1 AND id = ?2', c.req.param('id'))
      .first<AccountRow>();
    if (!account) return c.notFound();
    return c.html(
      await tenantPage(
        c,
        account.name,
        `<p><a href="${base}">← Účty</a></p><h1>${escape(account.name)}</h1>` +
          accountForm(
            `${base}/${encodeURIComponent(account.id)}`,
            account,
            await personsOf(tenant),
            [],
            'Uložit',
            null,
            true,
          ) +
          (tenant.membership.role === 'owner'
            ? mergeForm(
                `${base}/${encodeURIComponent(account.id)}/sloucit`,
                account,
                await mergeCandidates(tenant, account),
                await accountReferences(tenant, account.id),
              ) +
              (await deleteSection(
                tenant,
                account,
                `${base}/${encodeURIComponent(account.id)}/smazat`,
              ))
            : ''),
      ),
    );
  });

  app.get('/:id/smazat', (c) =>
    c.redirect(
      `/t/${encodeURIComponent(c.get('tenant').tenantId)}/ucty/${encodeURIComponent(c.req.param('id'))}`,
      303,
    ),
  );

  app.post('/:id/smazat', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    if (tenant.membership.role !== 'owner') return c.notFound();
    const account = await tenant
      .prepare('SELECT * FROM accounts WHERE tenant_id = ?1 AND id = ?2', c.req.param('id'))
      .first<AccountRow>();
    if (!account) return c.notFound();
    const here = `/t/${encodeURIComponent(tenant.tenantId)}/ucty/${encodeURIComponent(account.id)}`;
    const body = await c.req.parseBody();
    if (!confirmed(body) || typeof body.nazev !== 'string' || body.nazev.trim() !== account.name) {
      setFlash(c, 'account_delete_name');
      return c.redirect(here, 303);
    }
    const result = await deleteAccount(tenant, c.env.FILES, c.get('user').id, account.id);
    if (result.status === 'not_found') return c.notFound();
    if (result.status === 'blocked') {
      setFlash(c, 'account_delete_blocked', { s: result.blockers.join(', ') });
      return c.redirect(here, 303);
    }
    setFlash(c, 'account_deleted', {
      n: { vypisu: result.summary.statements, pohybu: result.summary.transactions },
    });
    return c.redirect(`/t/${encodeURIComponent(tenant.tenantId)}/ucty`, 303);
  });

  app.post('/:id/sloucit', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    if (tenant.membership.role !== 'owner') return c.notFound();
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/ucty`;
    const body = await c.req.parseBody();
    const targetId = typeof body.target === 'string' ? body.target : '';
    const [source, target] = await Promise.all(
      [c.req.param('id'), targetId].map((id) =>
        tenant
          .prepare('SELECT * FROM accounts WHERE tenant_id = ?1 AND id = ?2', id)
          .first<AccountRow>(),
      ),
    );
    if (!source) return c.notFound();
    const fail = (message: string) => c.text(message, 409);
    if (!target || target.id === source.id) return fail('Vyberte jiný účet rodiny.');
    const references = await accountReferences(tenant, source.id);
    if (references.length)
      return fail(`Účet nejde sloučit, jsou na něm navázaná data: ${references.join(', ')}.`);
    const values = mergedIdentity(source, target);
    const ops: Operation[] = [{ action: 'delete', entity: 'accounts', id: source.id }];
    if (Object.keys(values).length)
      ops.push({ action: 'update', entity: 'accounts', id: target.id, values });
    await applyChanges(
      tenant,
      {
        source: 'ui',
        userId: c.get('user').id,
        description: `Sloučení účtu ${source.name} do ${target.name}`,
      },
      ops,
      [],
      [emptyAccountGuard(tenant, source.id)],
    );
    // Nový IBAN nebo číslo cíle může z dřívějších plateb udělat vlastní převody.
    if (Object.keys(values).length) await pairInternalTransfers(tenant, c.get('user').id);
    setFlash(c, 'accounts_merged');
    return c.redirect(`${base}/${encodeURIComponent(target.id)}`, 303);
  });

  app.post('/:id', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/ucty`;
    const account = await tenant
      .prepare('SELECT * FROM accounts WHERE tenant_id = ?1 AND id = ?2', c.req.param('id'))
      .first<AccountRow>();
    if (!account) return c.notFound();
    const persons = await personsOf(tenant);
    const { values, errors } = readForm(await c.req.parseBody(), persons);
    const dup = errors.length ? null : await duplicateOf(tenant, values, account.id);
    if (dup) errors.push(`Účet s tímto číslem a měnou už je evidovaný („${dup.name}“).`);
    if (
      !errors.length &&
      values.currency !== account.currency &&
      (await hasEnvelopes(tenant, account.id))
    )
      errors.push(
        'Měnu účtu nejde změnit, dokud jsou na něm přidělené obálky. Nejdřív přidělení na stránce Obálky uvolněte.',
      );
    if (errors.length && wantsJson(c)) return c.json({ ok: false, error: errors.join(' ') }, 400);
    if (errors.length) {
      return c.html(
        await tenantPage(
          c,
          account.name,
          `<p><a href="${base}">← Účty</a></p><h1>${escape(account.name)}</h1>` +
            accountForm(
              `${base}/${encodeURIComponent(account.id)}`,
              { ...values, id: account.id },
              persons,
              errors,
              'Uložit',
              null,
              true,
            ),
        ),
        400,
      );
    }
    const changed = Object.fromEntries(
      Object.entries(values).filter(([k, v]) => account[k as keyof AccountRow] !== v),
    );
    if (Object.keys(changed).length) {
      const op: Operation = {
        action: 'update',
        entity: 'accounts',
        id: account.id,
        values: changed,
      };
      try {
        await applyChanges(
          tenant,
          { source: 'ui', userId: c.get('user').id, description: `Úprava účtu ${values.name}` },
          [op],
        );
      } catch (error) {
        // Obálka přidělená mezi kontrolou a zápisem: trigger zápis zastavil.
        if (!/account currency has envelope allocations/.test(String(error))) throw error;
        if (wantsJson(c))
          return c.json(
            { ok: false, error: 'Měnu účtu nejde změnit, dokud jsou na něm přidělené obálky.' },
            400,
          );
        return c.text('Měnu účtu nejde změnit, dokud jsou na něm přidělené obálky.', 409);
      }
      if ('number' in changed || 'bank_code' in changed || 'tracked' in changed) {
        await pairInternalTransfers(tenant, c.get('user').id);
      }
    }
    return formResult(c, 'saved', base);
  });

  return app;
}

async function hasEnvelopes(tenant: TenantScope, accountId: string): Promise<boolean> {
  return Boolean(
    await tenant
      .prepare(
        'SELECT 1 AS x FROM envelope_allocations WHERE tenant_id = ?1 AND account_id = ?2 LIMIT 1',
        accountId,
      )
      .first(),
  );
}

/** Účty, do kterých jde účet sloučit; stejný účet v jiném zápisu první. */
async function mergeCandidates(tenant: TenantScope, account: AccountRow) {
  return (await identities(tenant))
    .filter((a) => a.id !== account.id)
    .map((a) => ({ ...a, same: sameAccount(a, account) }))
    .sort((a, b) => Number(b.same) - Number(a.same));
}
