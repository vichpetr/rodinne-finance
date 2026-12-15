import { Hono } from 'hono';
import { applyChanges, type Operation } from './changes';
import { escape, formatDate, tenantPage } from './layout';
import { pairInternalTransfers } from './pairing';
import { missingAccountOf, reprocessStatements } from './statements/import';
import { BANKS, flashResults } from './statements/routes';
import { formResult, setFlash, wantsJson } from './flash';
import { button, callout, linkButton, saveState } from './ui';
import type { TenantScope } from './tenancy';
import type { AppEnv } from './types';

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
  kind: string;
  currency: string;
  owner_person_id: string | null;
  tracked: number;
  opened_at: string | null;
  closed_at: string | null;
}

interface ListRow extends AccountRow {
  owner_name: string | null;
  tx_count: number;
  last_booked: string | null;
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
    iban: orNull(text('iban').replace(/\s/g, '').toUpperCase()),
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
  if (values.iban && !/^[A-Z]{2}\d{2}[0-9A-Z]{8,30}$/.test(values.iban)) {
    errors.push('IBAN nemá správný tvar.');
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
      ${field('iban', 'IBAN', `maxlength="40"${manual}`)}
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
      <p class="muted">Podle čísla účtu a kódu banky aplikace pozná, ke kterému účtu patří výpis.${autosave ? ' Ostatní změny se ukládají automaticky; číslo, kód banky, IBAN a měnu uložte tlačítkem.' : ''}</p>
      <div class="actions">${button(submit, { icon: autosave ? 'save' : 'plus', ...(autosave ? { attrs: 'data-autosave-submit' } : {}) })}${autosave ? saveState() : ''}</div>
    </form>`
  );
}

interface PendingStatement {
  id: string;
  bank: string | null;
  error: string | null;
  account: NonNullable<ReturnType<typeof missingAccountOf>>;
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
  const { number, bankCode } = statement.account;
  const bank = BANKS[statement.bank ?? ''] ?? statement.bank ?? '';
  // Účet bez českého kódu banky v podobě <IBAN>-<měna> (Revolut) je běžný účet v té měně.
  const ibanAccount = /^([A-Z]{2}\d{2}[0-9A-Z]{8,30})-([A-Z]{3})$/.exec(number);
  const currency = /-([A-Z]{3})$/.exec(number)?.[1];
  return {
    name: `${bank} ${number}`.trim(),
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

/** Účet se stejným číslem a kódem banky (jiný než `exceptId`). */
async function duplicateOf(tenant: TenantScope, v: Values, exceptId: string | null) {
  if (!v.number || !v.bank_code) return null;
  return tenant
    .prepare(
      `SELECT name FROM accounts WHERE tenant_id = ?1 AND number = ?2 AND bank_code = ?3
         AND id IS NOT ?4`,
      v.number,
      v.bank_code,
      exceptId,
    )
    .first<{ name: string }>();
}

export function accountRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/ucty`;
    const rows = await tenant
      .prepare(
        `SELECT a.*, p.name AS owner_name,
           (SELECT count(*) FROM transactions t WHERE t.tenant_id = a.tenant_id AND t.account_id = a.id) AS tx_count,
           (SELECT max(booked_at) FROM transactions t WHERE t.tenant_id = a.tenant_id AND t.account_id = a.id) AS last_booked,
           (SELECT max(period_to) FROM statements s WHERE s.tenant_id = a.tenant_id AND s.account_id = a.id) AS last_statement
         FROM accounts a
         LEFT JOIN persons p ON p.tenant_id = a.tenant_id AND p.id = a.owner_person_id
         WHERE a.tenant_id = ?1
         ORDER BY a.closed_at IS NOT NULL, a.tracked DESC, a.name`,
      )
      .all<ListRow>();
    const canEdit = tenant.can('transactions', 'write');
    const table = rows.results.length
      ? `<div class="table-wrap"><table><thead><tr><th>Název</th><th>Číslo</th><th>Druh</th><th>Vlastník</th>` +
        `<th class="num">Pohyby</th><th>Poslední pohyb</th><th>Poslední výpis do</th><th>Stav</th></tr></thead><tbody>` +
        rows.results
          .map((a) => {
            const name = canEdit
              ? `<a href="${base}/${encodeURIComponent(a.id)}">${escape(a.name)}</a>`
              : escape(a.name);
            const number = a.number ? `${a.number}${a.bank_code ? `/${a.bank_code}` : ''}` : '';
            const state = a.closed_at
              ? `zrušen ${formatDate(a.closed_at)}`
              : a.tracked
                ? 'sledovaný'
                : 'nesledovaný';
            return (
              `<tr${a.closed_at || !a.tracked ? ' class="muted"' : ''}><td>${name}</td><td class="nowrap">${escape(number)}</td>` +
              `<td>${escape(ACCOUNT_KINDS[a.kind] ?? a.kind)} · ${escape(a.currency)}</td><td>${escape(a.owner_name ?? '')}</td>` +
              `<td class="num">${a.tx_count.toLocaleString('cs-CZ')}</td><td class="nowrap">${escape(formatDate(a.last_booked))}</td>` +
              `<td class="nowrap">${escape(formatDate(a.last_statement))}</td><td>${escape(state)}</td></tr>`
            );
          })
          .join('') +
        '</tbody></table></div>'
      : '<p class="muted">Zatím žádné účty.</p>';
    return c.html(
      await tenantPage(
        c,
        'Účty',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/">← ${escape(tenant.membership.tenantName)}</a></p>` +
          `<h1>Účty</h1>` +
          (canEdit ? `<p>${linkButton('Přidat účet', `${base}/novy`, { icon: 'plus' })}</p>` : '') +
          table,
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
      ? `<p>Výpis patří účtu ${escape(statement.account.accountNumber)}, který rodina zatím nemá. Po přidání účtu se nahrají i další výpisy čekající na tento účet.</p>`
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
    if (dup) errors.push(`Účet s tímto číslem už je evidovaný („${dup.name}“).`);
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
        { accountNumber: statement.account.accountNumber },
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
          ),
      ),
    );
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
    if (dup) errors.push(`Účet s tímto číslem už je evidovaný („${dup.name}“).`);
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
