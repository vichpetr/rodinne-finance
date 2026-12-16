import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { formatDate } from '../src/layout';
import { applyChanges, revertChangeSet } from '../src/changes';
import { sha256Hex } from '../src/crypto';
import { monthlyTerms, reserveWindow } from '../src/envelopes/compute';
import {
  allocationShown,
  allocationSumGuard,
  confirmComputed,
  createEnvelope,
  editEnvelope,
  envelopeState,
  setAllocation,
  type EnvelopeInput,
} from '../src/envelopes/domain';
import { loadEnvelope, loadOverview } from '../src/envelopes/read';
import { listEnvelopes } from '../src/envelopes/tools';
import { pragueDate } from '../src/recurrence/run';
import { addMonths, monthsBetween } from '../src/reports';
import { buildMonthlySummary } from '../src/summary/data';
import { TenantScope } from '../src/tenancy';
import { flashOf } from './helpers/flash';

const BASE = 'https://finance.example';
const TODAY = '2026-12-15';

const scope = (tenantId = 't1', role: 'owner' | 'member' | 'guest' = 'owner') =>
  new TenantScope(env.DB, {
    tenantId,
    tenantName: tenantId,
    role,
    modules: role === 'guest' ? ['transactions'] : null,
  });

async function cookie(userId: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}
const get = async (path: string, user = 'owner') =>
  app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
const post = async (path: string, form: Record<string, string>, user = 'owner') =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams(form),
    },
    env,
  );
const count = async (sql: string, ...params: unknown[]) =>
  (await env.DB.prepare(sql)
    .bind(...params)
    .first<{ n: number }>())!.n;
const html = async (res: Response) =>
  (await res.text())
    .replace(/&#(\d+);/g, (_, n: string) => String.fromCharCode(Number(n)))
    .replace(/[\u00a0\u202f]/g, ' ');

const goal = (over: Partial<EnvelopeInput> = {}): EnvelopeInput => ({
  kind: 'goal',
  name: 'Nová střecha',
  currency: 'CZK',
  target: '3000',
  targetDate: '2027-03-31',
  reserveMonths: '3',
  note: '',
  ...over,
});

async function statement(
  id: string,
  account: string,
  periodTo: string,
  closing: number,
  opts: { status?: string; difference?: number | null; opening?: number | null } = {},
) {
  await env.DB.prepare(
    `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, period_from, period_to,
      opening_balance, closing_balance, status, balance_difference, processed_at)
     VALUES (?1, 't1', ?2, ?1, ?1, 'upload', ?3, ?4, ?5, ?6, ?7, ?8, ?4)`,
  )
    .bind(
      id,
      account,
      `${periodTo.slice(0, 7)}-01`,
      periodTo,
      opts.opening === undefined ? closing : opts.opening,
      closing,
      opts.status ?? 'imported',
      opts.difference === undefined ? 0 : opts.difference,
    )
    .run();
}

async function expense(
  id: string,
  date: string,
  amount: number,
  opts: { type?: string | null; currency?: string; czk?: number | null } = {},
) {
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, amount_czk, type)
     VALUES (?1, 't1', 't1-b', ?1, ?2, ?3, ?4, ?5, ?6)`,
  )
    .bind(
      id,
      date,
      amount,
      opts.currency ?? 'CZK',
      opts.czk ?? null,
      opts.type === undefined ? 'expense' : opts.type,
    )
    .run();
}

async function allocate(
  envelopeId: string,
  accountId: string,
  amount: string,
  opts: { overcommit?: boolean; today?: string; tenant?: string } = {},
) {
  const s = scope(opts.tenant);
  const e = (await loadEnvelope(s, envelopeId))!;
  const rows = await env.DB.prepare(
    'SELECT envelope_id, amount FROM envelope_allocations WHERE tenant_id = ?1 AND account_id = ?2',
  )
    .bind(s.tenantId, accountId)
    .all<{ envelope_id: string; amount: number }>();
  const total = rows.results.reduce((sum, r) => sum + r.amount, 0);
  const own = rows.results.find((r) => r.envelope_id === envelopeId)?.amount ?? null;
  return setAllocation(
    s,
    'owner',
    e,
    { accountId, amount, shown: allocationShown(total, own), overcommit: opts.overcommit ?? false },
    opts.today ?? TODAY,
  );
}

beforeEach(async () => {
  for (const t of [
    'envelope_form_requests',
    'envelope_allocations',
    'envelopes',
    'monthly_summary_sends',
    'statement_expectations',
    'audit_log',
    'change_sets',
    'transactions',
    'statements',
    'accounts',
    'persons',
    'memberships',
    'sessions',
    'tenants',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('guest', 'g@example.com'), ('guestdoc', 'd@example.com'), ('other', 'x@example.com')`,
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Alfa'), ('t2', 'Beta')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["transactions"]'),
        ('t1', 'guestdoc', 'guest', '["documents"]'), ('t2', 'other', 'owner', NULL)`,
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, kind, currency) VALUES
        ('t1-s', 't1', 'Spořicí', '0000', '000000-1111111111', 'savings', 'CZK'),
        ('t1-b', 't1', 'Běžný', '0000', '000000-1111111112', 'current', 'CZK'),
        ('t1-e', 't1', 'Eurový', '0000', '000000-1111111113', 'savings', 'EUR'),
        ('t1-l', 't1', 'Úvěr', '0000', '000000-1111111114', 'loan', 'CZK'),
        ('t2-s', 't2', 'Cizí spořicí', '0000', '000000-2222222222', 'savings', 'CZK')`,
    ),
  ]);
});

describe('obálky: zápisy přes sadu změn', () => {
  it('založení je auditované, opakované odeslání nic dalšího nevytvoří a vrácení obálku odebere', async () => {
    const requestId = crypto.randomUUID();
    const form = {
      pozadavek: requestId,
      druh: 'goal',
      nazev: 'Dovolená',
      mena: 'CZK',
      cil: '60 000',
      datum: '2030-06-30',
      mesicu: '3',
      poznamka: '',
    };
    const res = await post('/t/t1/obalky', form);
    expect(res.status).toBe(303);
    expect(flashOf(res)?.k).toBe('envelope_saved');
    const again = await post('/t/t1/obalky', form);
    expect(flashOf(again)?.k).toBe('envelope_duplicate');
    expect(await count('SELECT count(*) AS n FROM envelopes')).toBe(1);
    const row = await env.DB.prepare(
      'SELECT id, target_amount, target_basis FROM envelopes',
    ).first<{
      id: string;
      target_amount: number;
      target_basis: string;
    }>();
    expect(row).toMatchObject({ target_amount: 6_000_000, target_basis: 'manual' });
    expect(
      await count(
        "SELECT count(*) AS n FROM audit_log WHERE entity = 'envelopes' AND action = 'insert' AND source = 'ui'",
      ),
    ).toBe(1);
    const undo = await post(`/t/t1/obalky/sady/${flashOf(res)!.id}/vratit`, {});
    expect(flashOf(undo)?.k).toBe('envelope_reverted');
    expect(await count('SELECT count(*) AS n FROM envelopes')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM transactions')).toBe(0);
  });

  it('velká akce bez data nebo částky a neplatná rezerva se odmítnou bez zápisu', async () => {
    await expect(
      createEnvelope(scope(), 'owner', goal({ targetDate: '' }), crypto.randomUUID()),
    ).rejects.toThrow('cílové datum');
    await expect(
      createEnvelope(scope(), 'owner', goal({ target: '' }), crypto.randomUUID()),
    ).rejects.toThrow('cílovou částku');
    await expect(
      createEnvelope(
        scope(),
        'owner',
        goal({ kind: 'reserve', reserveMonths: '6' }),
        crypto.randomUUID(),
      ),
    ).rejects.toThrow('3, 4 nebo 5');
    expect(await count('SELECT count(*) AS n FROM envelopes')).toBe(0);
    expect(await count('SELECT count(*) AS n FROM change_sets')).toBe(0);
  });

  it('zapisuje jen aktuální vlastník; host bez modulu pohybů obálky nevidí', async () => {
    const { id } = await createEnvelope(scope(), 'owner', goal(), crypto.randomUUID());
    for (const user of ['member', 'guest']) {
      const page = await get(`/t/t1/obalky/${id}`, user);
      expect(page.status).toBe(200);
      const text = await html(page);
      expect(text).toContain('Nová střecha');
      expect(text).not.toContain('Změnit přidělení');
      expect(text).not.toContain('Upravit obálku');
      const write = await post(`/t/t1/obalky/${id}`, { stav: '[]' }, user);
      expect(write.status).toBe(403);
    }
    expect((await get('/t/t1/obalky', 'guestdoc')).status).toBe(403);
    const nav = await html(await get('/t/t1/doklady', 'guestdoc'));
    expect(nav).not.toContain('/t/t1/obalky');
    // Vlastník, který mezitím přestal být vlastníkem, nic nezapíše (guard ve stejné dávce).
    await env.DB.prepare("UPDATE memberships SET role = 'member' WHERE user_id = 'owner'").run();
    await expect(createEnvelope(scope(), 'owner', goal(), crypto.randomUUID())).rejects.toThrow();
    expect(await count('SELECT count(*) AS n FROM envelopes')).toBe(1);
  });

  it('zastaralý formulář úpravy nic nezmění', async () => {
    const { id } = await createEnvelope(scope(), 'owner', goal(), crypto.randomUUID());
    const shown = (await loadEnvelope(scope(), id))!;
    await editEnvelope(scope(), 'owner', shown, {
      ...goal({ name: 'Střecha A' }),
      archived: false,
    });
    const res = await post(`/t/t1/obalky/${id}`, {
      stav: envelopeState(shown),
      druh: 'goal',
      nazev: 'Střecha B',
      mena: 'CZK',
      cil: '3000',
      datum: '2027-03-31',
      mesicu: '3',
      poznamka: '',
    });
    expect(flashOf(res)?.k).toBe('envelope_failed');
    expect((await loadEnvelope(scope(), id))!.name).toBe('Střecha A');
  });
});

describe('obálky: přidělení a krytí', () => {
  it('jeden účet kryje více obálek; přidělení nad zůstatek vyžaduje potvrzení a ukáže nedostatečné krytí', async () => {
    await statement('st1', 't1-s', '2026-11-30', 100_000);
    const a = await createEnvelope(scope(), 'owner', goal({ name: 'Akce A' }), crypto.randomUUID());
    const b = await createEnvelope(scope(), 'owner', goal({ name: 'Akce B' }), crypto.randomUUID());
    expect(await allocate(a.id, 't1-s', '600')).toBeTruthy();
    await expect(allocate(b.id, 't1-s', '600')).rejects.toThrow('přesáhl doložený zůstatek');
    expect(await allocate(b.id, 't1-s', '400')).toBeTruthy();
    const o = await loadOverview(scope(), TODAY);
    const acc = o.accounts.find((x) => x.id === 't1-s')!;
    expect(acc.coverage).toMatchObject({ state: 'covered', allocated: 100_000n, free: 0n });
    // Po změně zůstatku (nový výpis) obálky ukážou nedostatečné krytí; cíle zůstanou.
    await statement('st2', 't1-s', '2026-12-10', 70_000);
    const after = await loadOverview(scope(), TODAY);
    expect(after.accounts.find((x) => x.id === 't1-s')!.coverage).toMatchObject({
      state: 'short',
      shortfall: 30_000n,
    });
    for (const v of after.envelopes) {
      expect(v.coverage.state).toBe('short');
      expect(v.envelope.target_amount).toBe(300_000);
    }
    expect(await count('SELECT count(*) AS n FROM transactions')).toBe(0);
    // Snížení přidělení potvrzení nepotřebuje, navýšení nad zůstatek ano.
    expect(await allocate(b.id, 't1-s', '100')).toBeTruthy();
    await expect(allocate(b.id, 't1-s', '200')).rejects.toThrow('přesáhl');
    expect(await allocate(b.id, 't1-s', '200', { overcommit: true })).toBeTruthy();
    const page = await html(await get(`/t/t1/obalky/${b.id}`));
    expect(page).toContain('Přidělit i nad doložený zůstatek');
    const list = await html(await get('/t/t1/obalky'));
    expect(list).toContain('Nedostatečné krytí u 2 obálek');
  });

  it('souběžná změna přidělení na stejném účtu projde nejvýš jednou', async () => {
    await statement('st1', 't1-s', '2026-11-30', 100_000);
    const a = await createEnvelope(scope(), 'owner', goal({ name: 'Akce A' }), crypto.randomUUID());
    const b = await createEnvelope(scope(), 'owner', goal({ name: 'Akce B' }), crypto.randomUUID());
    const ea = (await loadEnvelope(scope(), a.id))!;
    const eb = (await loadEnvelope(scope(), b.id))!;
    const shown = allocationShown(0, null);
    const results = await Promise.allSettled([
      setAllocation(
        scope(),
        'owner',
        ea,
        { accountId: 't1-s', amount: '700', shown, overcommit: false },
        TODAY,
      ),
      setAllocation(
        scope(),
        'owner',
        eb,
        { accountId: 't1-s', amount: '700', shown, overcommit: false },
        TODAY,
      ),
    ]);
    expect(results.filter((r) => r.status === 'fulfilled')).toHaveLength(1);
    expect(await count('SELECT count(*) AS n FROM envelope_allocations')).toBe(1);
    expect(await count('SELECT coalesce(sum(amount), 0) AS n FROM envelope_allocations')).toBe(
      70_000,
    );
  });

  it('součtový guard v D1 dávce zastaví zápis podle starého stavu účtu', async () => {
    await statement('st1', 't1-s', '2026-11-30', 100_000);
    const a = await createEnvelope(scope(), 'owner', goal({ name: 'Akce A' }), crypto.randomUUID());
    const b = await createEnvelope(scope(), 'owner', goal({ name: 'Akce B' }), crypto.randomUUID());
    await allocate(a.id, 't1-s', '500');
    const eb = (await loadEnvelope(scope(), b.id))!;
    await expect(
      setAllocation(
        scope(),
        'owner',
        eb,
        { accountId: 't1-s', amount: '500', shown: allocationShown(0, null), overcommit: false },
        TODAY,
      ),
    ).rejects.toThrow('mezitím změnily');
    const res = await post(`/t/t1/obalky/${b.id}/prideleni`, {
      stav: envelopeState(eb),
      ucet: 't1-s',
      castka: '500',
      prideleni: allocationShown(0, null),
    });
    expect(flashOf(res)?.k).toBe('envelope_failed');
    expect(await count('SELECT count(*) AS n FROM envelope_allocations')).toBe(1);
  });

  it('součtový guard zruší celou dávku i se zápisem, když se součet na účtu mezitím změnil', async () => {
    await statement('st1', 't1-s', '2026-11-30', 100_000);
    const a = await createEnvelope(scope(), 'owner', goal({ name: 'Akce A' }), crypto.randomUUID());
    const b = await createEnvelope(scope(), 'owner', goal({ name: 'Akce B' }), crypto.randomUUID());
    await allocate(a.id, 't1-s', '500');
    const s = scope();
    const insert = s.prepare(
      `INSERT INTO envelope_allocations (tenant_id, id, envelope_id, account_id, amount) VALUES (?1, 'race', ?2, 't1-s', 50000)`,
      b.id,
    );
    await expect(s.batch([allocationSumGuard(s, 't1-s', 0, b.id, false), insert])).rejects.toThrow(
      /NOT NULL/,
    );
    expect(await count('SELECT count(*) AS n FROM envelope_allocations')).toBe(1);
    await s.batch([allocationSumGuard(s, 't1-s', 50_000, b.id, false), insert]);
    expect(await count('SELECT count(*) AS n FROM envelope_allocations')).toBe(2);
  });

  it('jiná měna, nekrycí druh účtu ani účet jiné rodiny nejde přidělit', async () => {
    const a = await createEnvelope(scope(), 'owner', goal(), crypto.randomUUID());
    await expect(allocate(a.id, 't1-e', '10', { overcommit: true })).rejects.toThrow(
      'nepřepočítávají',
    );
    await expect(allocate(a.id, 't1-l', '10', { overcommit: true })).rejects.toThrow('ne úvěr');
    await expect(allocate(a.id, 't2-s', '10', { overcommit: true })).rejects.toThrow(
      'v rodině není',
    );
    // Měnu hlídá i trigger pro každého zapisovatele.
    await expect(
      env.DB.prepare(
        `INSERT INTO envelope_allocations (tenant_id, id, envelope_id, account_id, amount) VALUES ('t1', 'x', ?1, 't1-e', 1)`,
      )
        .bind(a.id)
        .run(),
    ).rejects.toThrow(/currency mismatch/);
    await expect(
      env.DB.prepare(
        `INSERT INTO envelope_allocations (tenant_id, id, envelope_id, account_id, amount) VALUES ('t1', 'x', ?1, 't2-s', 1)`,
      )
        .bind(a.id)
        .run(),
    ).rejects.toThrow();
    expect(await count('SELECT count(*) AS n FROM envelope_allocations')).toBe(0);
  });

  it('chybějící, neověřený a starý zůstatek přizná a bez potvrzení nepřidělí', async () => {
    const a = await createEnvelope(scope(), 'owner', goal(), crypto.randomUUID());
    await expect(allocate(a.id, 't1-s', '10')).rejects.toThrow('nemá doložený zůstatek');
    await allocate(a.id, 't1-s', '10', { overcommit: true });
    let o = await loadOverview(scope(), TODAY);
    expect(o.envelopes[0]!.coverage.state).toBe('unknown');
    await statement('old', 't1-b', '2026-06-30', 500_000, {
      status: 'needs_review',
      difference: 1200,
    });
    await allocate(a.id, 't1-b', '10');
    o = await loadOverview(scope(), TODAY);
    const b = o.accounts.find((x) => x.id === 't1-b')!.coverage;
    expect(b).toMatchObject({ stale: true, state: 'covered' });
    expect(b.evidence.verification).toBe('unverified');
    expect(o.envelopes[0]!.coverage).toMatchObject({
      state: 'unknown',
      stale: true,
      unverified: true,
    });
    await statement('csv', 't1-b', '2026-12-01', 1, { opening: null, difference: null });
    o = await loadOverview(scope(), TODAY);
    expect(o.accounts.find((x) => x.id === 't1-b')!.coverage.evidence).toMatchObject({
      verification: 'unverified',
      balance: 1,
    });
    const page = await html(await get(`/t/t1/obalky/${a.id}`));
    expect(page).toContain('Zůstatek z výpisu chybí');
  });

  it('archivace s přidělením neprojde, po uvolnění ano; vrácení přidělení obnoví stav', async () => {
    await statement('st1', 't1-s', '2026-11-30', 100_000);
    const a = await createEnvelope(scope(), 'owner', goal(), crypto.randomUUID());
    const set = (await allocate(a.id, 't1-s', '300'))!;
    let e = (await loadEnvelope(scope(), a.id))!;
    await expect(editEnvelope(scope(), 'owner', e, { ...goal(), archived: true })).rejects.toThrow(
      /archived with allocations/,
    );
    const release = (await allocate(a.id, 't1-s', '0'))!;
    expect(await count('SELECT count(*) AS n FROM envelope_allocations')).toBe(0);
    await revertChangeSet(scope(), release, 'owner');
    expect(await count('SELECT amount AS n FROM envelope_allocations')).toBe(30_000);
    await revertChangeSet(scope(), set, 'owner');
    expect(await count('SELECT count(*) AS n FROM envelope_allocations')).toBe(0);
    e = (await loadEnvelope(scope(), a.id))!;
    await editEnvelope(scope(), 'owner', e, { ...goal(), archived: true });
    expect((await loadEnvelope(scope(), a.id))!.archived).toBe(1);
    await expect(allocate(a.id, 't1-s', '1', { overcommit: true })).rejects.toThrow('Archivované');
    expect(
      await count("SELECT count(*) AS n FROM audit_log WHERE entity = 'envelope_allocations'"),
    ).toBeGreaterThanOrEqual(4);
  });
});

describe('obálky: rezerva z výdajů', () => {
  async function seedExpenses(today: string, skip?: string) {
    const w = reserveWindow(today);
    for (const m of monthsBetween(w.from, w.to))
      if (m !== skip) await expense(`e-${m}`, `${m}-10`, -1_000_001);
  }

  it('potvrzený výpočet se uloží s podkladem a později se sám nemění', async () => {
    await seedExpenses(TODAY);
    const { id } = await createEnvelope(
      scope(),
      'owner',
      goal({ kind: 'reserve', target: '', targetDate: '', reserveMonths: '3' }),
      crypto.randomUUID(),
    );
    let o = await loadOverview(scope(), TODAY);
    expect(o.basis.complete).toBe(true);
    expect(o.envelopes[0]!.computed).toBe(3_000_003n);
    expect(o.envelopes[0]!.plan.state).toBe('no_target');
    const e = (await loadEnvelope(scope(), id))!;
    await expect(confirmComputed(scope(), 'owner', e, '1', TODAY)).rejects.toThrow('mezitím');
    const setId = await confirmComputed(scope(), 'owner', e, '3000003', TODAY);
    const saved = (await loadEnvelope(scope(), id))!;
    expect(saved).toMatchObject({ target_amount: 3_000_003, target_basis: 'computed' });
    expect(saved.target_basis_note).toContain('12/2025 až 11/2026');
    await expense('extra', '2026-05-20', -5_000_000);
    o = await loadOverview(scope(), TODAY);
    expect(o.envelopes[0]!.computed).not.toBe(3_000_003n);
    expect((await loadEnvelope(scope(), id))!.target_amount).toBe(3_000_003);
    await revertChangeSet(scope(), setId, 'owner');
    expect((await loadEnvelope(scope(), id))!.target_amount).toBeNull();
  });

  it('z neúplných dat (chybějící měsíc, kurz, typ) rezervu nevyčíslí ani nepotvrdí', async () => {
    await seedExpenses(TODAY, '2026-03');
    const { id } = await createEnvelope(
      scope(),
      'owner',
      goal({ kind: 'reserve', target: '', targetDate: '', reserveMonths: '4' }),
      crypto.randomUUID(),
    );
    let o = await loadOverview(scope(), TODAY);
    expect(o.basis).toMatchObject({ complete: false, emptyMonths: ['2026-03'] });
    expect(o.envelopes[0]!.computed).toBeNull();
    const e = (await loadEnvelope(scope(), id))!;
    await expect(confirmComputed(scope(), 'owner', e, '0', TODAY)).rejects.toThrow('nejsou úplná');
    await expense('fill', '2026-03-05', -100);
    await expense('fx', '2026-04-05', -100, { currency: 'EUR' });
    o = await loadOverview(scope(), TODAY);
    expect(o.basis).toMatchObject({ complete: false, missingFx: 1, emptyMonths: [] });
    await env.DB.prepare("UPDATE transactions SET amount_czk = -2500 WHERE id = 'fx'").run();
    await expense('untyped', '2026-04-06', -100, { type: null });
    o = await loadOverview(scope(), TODAY);
    expect(o.basis).toMatchObject({ complete: false, untyped: 1, missingFx: 0 });
    await env.DB.prepare(
      "UPDATE transactions SET type = 'internal_transfer' WHERE id = 'untyped'",
    ).run();
    o = await loadOverview(scope(), TODAY);
    expect(o.basis.complete).toBe(true);
    expect(o.envelopes[0]!.computed).not.toBeNull();
  });

  it('stránka uvádí období, definici výdajů a nevydává neúplná data za doporučení', async () => {
    const today = pragueDate();
    const w = reserveWindow(today);
    await expense('one', `${w.to}-05`, -10_000);
    await createEnvelope(
      scope(),
      'owner',
      goal({ kind: 'reserve', target: '', targetDate: '', reserveMonths: '5' }),
      crypto.randomUUID(),
    );
    const list = await html(await get('/t/t1/obalky'));
    expect(list).toContain(`Období: ${formatDate(w.from)} až ${formatDate(w.to)}`);
    expect(list).toContain('pohyby typu výdaj včetně hotovosti');
    expect(list).toContain('Z neúplných dat se rezerva nevyčísluje');
    expect(list).not.toContain('Potvrdit vypočtenou částku');
    expect(addMonths(w.from, 11)).toBe(w.to);
  });
});

describe('obálky: oddělení rodin, MCP a souhrn', () => {
  it('cizí rodina obálku nevidí ani nezmění', async () => {
    const { id } = await createEnvelope(scope(), 'owner', goal(), crypto.randomUUID());
    expect((await get('/t/t1/obalky', 'other')).status).toBe(404);
    expect((await get(`/t/t2/obalky/${id}`, 'other')).status).toBe(404);
    const res = await post(`/t/t2/obalky/${id}`, { stav: '[]' }, 'other');
    expect(res.status).toBe(404);
    expect((await loadOverview(scope('t2'), TODAY)).envelopes).toHaveLength(0);
    expect(await loadEnvelope(scope('t2'), id)).toBeNull();
  });

  it('MCP čtení vrací plán a krytí bez čísel účtů', async () => {
    await statement('st1', 't1-s', '2026-11-30', 100_000);
    const { id } = await createEnvelope(
      scope(),
      'owner',
      goal({ target: '5000' }),
      crypto.randomUUID(),
    );
    await allocate(id, 't1-s', '1000');
    const out = (await listEnvelopes.run(
      {},
      {
        tenant: scope('t1', 'guest'),
        userId: 'guest',
        connectionId: 'c',
      },
    )) as {
      envelopes: { allocatedMinor: number; plan: { state: string; remainingMinor: number } }[];
      accounts: { balanceMinor: number; verification: string; state: string }[];
    };
    expect(out.envelopes[0]).toMatchObject({
      allocatedMinor: 100_000,
      plan: { remainingMinor: 400_000 },
    });
    expect(out.accounts[0]).toMatchObject({
      balanceMinor: 100_000,
      verification: 'verified',
      state: 'covered',
    });
    expect(JSON.stringify(out)).not.toContain('1111111111');
    expect(listEnvelopes.module).toBe('transactions');
    expect(listEnvelopes.access).toBe('read');
  });

  it('měsíční souhrn ukáže stav obálek a nedostatečné krytí', async () => {
    await statement('st1', 't1-s', '2026-11-30', 10_000);
    const { id } = await createEnvelope(
      scope(),
      'owner',
      goal({ name: 'Rekonstrukce' }),
      crypto.randomUUID(),
    );
    await allocate(id, 't1-s', '200', { overcommit: true });
    const s = await buildMonthlySummary(scope(), '2026-11', { today: TODAY, waitDays: 10 });
    const section = s.sections.find((x) => x.key === 'obalky')!;
    expect(section.status).toBe('incomplete');
    expect(section.items.join(' ')).toContain('Rekonstrukce');
    expect(section.items.join(' ')).toContain('Nedostatečné krytí');
    expect(section.links[0]!.path).toBe('/t/t1/obalky');
  });
});

describe('obálky: opravy z review', () => {
  it('souhrn přizná neověřený (i čerstvý) zůstatek a sekci označí jako neúplnou', async () => {
    await statement('csv', 't1-s', '2026-12-10', 100_000, { opening: null, difference: null });
    const { id } = await createEnvelope(
      scope(),
      'owner',
      goal({ name: 'Kolo' }),
      crypto.randomUUID(),
    );
    await allocate(id, 't1-s', '100');
    const s = await buildMonthlySummary(scope(), '2026-11', { today: TODAY, waitDays: 10 });
    const section = s.sections.find((x) => x.key === 'obalky')!;
    expect(section.status).toBe('incomplete');
    expect(section.items.join(' ')).toContain('není ověřený');
  });

  it('měnu účtu s přidělením nejde změnit úpravou ani vrácením sady; uvolnění dál funguje', async () => {
    await statement('st1', 't1-s', '2026-11-30', 100_000);
    const { id } = await createEnvelope(scope(), 'owner', goal(), crypto.randomUUID());
    await allocate(id, 't1-s', '100');
    const res = await post('/t/t1/ucty/t1-s', {
      name: 'Spořicí',
      number: '000000-1111111111',
      bank_code: '0000',
      kind: 'savings',
      currency: 'EUR',
      tracked: 'on',
    });
    expect(res.status).toBe(400);
    expect(await html(res)).toContain('Měnu účtu nejde změnit, dokud jsou na něm přidělené obálky');
    expect(
      await count("SELECT count(*) AS n FROM accounts WHERE id = 't1-s' AND currency = 'CZK'"),
    ).toBe(1);
    await expect(
      env.DB.prepare("UPDATE accounts SET currency = 'EUR' WHERE id = 't1-s'").run(),
    ).rejects.toThrow(/account currency has envelope allocations/);
    // Úprava měny před přidělením a její pozdější vrácení: trigger zastaví i undo.
    const edit = await applyChanges(scope(), { source: 'ui', userId: 'owner' }, [
      { action: 'update', entity: 'accounts', id: 't1-e', values: { currency: 'CZK' } },
    ]);
    await allocate(id, 't1-e', '50', { overcommit: true });
    await expect(revertChangeSet(scope(), edit, 'owner')).rejects.toThrow(
      /account currency has envelope allocations/,
    );
    expect(
      await count("SELECT count(*) AS n FROM accounts WHERE id = 't1-e' AND currency = 'CZK'"),
    ).toBe(1);
    expect(await allocate(id, 't1-e', '0')).toBeTruthy();
    await revertChangeSet(scope(), edit, 'owner');
    expect(
      await count("SELECT count(*) AS n FROM accounts WHERE id = 't1-e' AND currency = 'EUR'"),
    ).toBe(1);
  });

  it('cíl za víc než 240 měsíců seznam nerozbije a nesmyslné datum se odmítne', async () => {
    expect(monthlyTerms(TODAY, '2060-01-31')).toEqual({
      first: '2027-01-01',
      last: '2060-01-01',
      count: 397,
    });
    await createEnvelope(scope(), 'owner', goal({ targetDate: '2060-01-31' }), crypto.randomUUID());
    const o = await loadOverview(scope(), TODAY);
    expect(o.envelopes[0]!.plan).toMatchObject({ state: 'saving', terms: 397 });
    expect((await get('/t/t1/obalky')).status).toBe(200);
    await expect(
      createEnvelope(scope(), 'owner', goal({ targetDate: '2999-01-01' }), crypto.randomUUID()),
    ).rejects.toThrow('nejvýš 100 let');
    await expect(
      createEnvelope(scope(), 'owner', goal({ targetDate: '1800-01-01' }), crypto.randomUUID()),
    ).rejects.toThrow('Cílové datum musí být mezi');
  });

  it('přidělení z uzavřeného nebo už nekrycího účtu jde snížit a uvolnit, ne navýšit', async () => {
    await statement('st1', 't1-s', '2026-11-30', 100_000);
    const { id } = await createEnvelope(scope(), 'owner', goal(), crypto.randomUUID());
    await allocate(id, 't1-s', '300');
    await env.DB.prepare(
      "UPDATE accounts SET closed_at = '2026-12-01', kind = 'loan' WHERE id = 't1-s'",
    ).run();
    await expect(allocate(id, 't1-s', '400')).rejects.toThrow('otevřený spořicí');
    expect(await allocate(id, 't1-s', '100')).toBeTruthy();
    expect(await count('SELECT amount AS n FROM envelope_allocations')).toBe(10_000);
    expect(await allocate(id, 't1-s', '0')).toBeTruthy();
    expect(await count('SELECT count(*) AS n FROM envelope_allocations')).toBe(0);
  });
});
