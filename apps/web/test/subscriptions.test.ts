import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { proposeChanges } from '../src/changes';
import { sha256Hex } from '../src/crypto';
import { decideApproved, getApprovedPreview, listApprovedSets } from '../src/mcp/approved-changes';
import { ToolError, type ToolContext } from '../src/mcp/tools';
import { proposeMatches, proposeSubscription } from '../src/subscriptions/domain';
import { SUBSCRIPTION_TOOLS, subscriptionDetail } from '../src/subscriptions/tools';
import { TenantAccessError, TenantScope, type Module, type Role } from '../src/tenancy';

const BASE = 'https://finance.example';
const PARTY = 'Syntetická streamovací služba';

const scope = (tenantId = 't1', role: Role = 'owner', modules: Module[] | null = null) =>
  new TenantScope(env.DB, { tenantId, tenantName: tenantId, role, modules });

async function tx(
  id: string,
  date: string,
  amount = -19900,
  tenantId = 't1',
  account = 'a1',
  extra: { currency?: string; party?: string; type?: string } = {},
) {
  await env.DB.prepare(
    `INSERT INTO transactions (id, tenant_id, account_id, dedup_key, booked_at, amount, currency, counterparty_name, type)
     VALUES (?1, ?2, ?3, ?1, ?4, ?5, ?6, ?7, ?8)`,
  )
    .bind(
      id,
      tenantId,
      account,
      date,
      amount,
      extra.currency ?? 'CZK',
      extra.party ?? PARTY,
      extra.type ?? 'expense',
    )
    .run();
}

const definition = (overrides: Record<string, unknown> = {}) => ({
  kind: 'set_subscription',
  subscriptionId: 'video',
  name: 'Video služba',
  frequency: 'monthly',
  validFrom: '2025-01-10',
  accountId: 'a1',
  payerPersonId: 'p1',
  counterpartyName: PARTY,
  ...overrides,
});
const price = (id = 'price1', validFrom = '2025-01-10', amountMinor = 19900, currency = 'CZK') => ({
  kind: 'set_price',
  subscriptionId: 'video',
  priceId: id,
  validFrom,
  amountMinor,
  currency,
});

async function apply(operations: unknown[], source: 'mcp' | 'ui' = 'mcp', s = scope()) {
  const id = await proposeSubscription(
    s,
    'owner',
    { reason: 'Syntetický test', operations },
    source,
  );
  await decideApproved(s, id, 'owner', 'apply', source);
  return id;
}
const count = (table: string) =>
  env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>('n');
const RANGE = { from: '2025-01-01', to: '2025-06-30' };

beforeEach(async () => {
  for (const t of [
    'subscription_payments',
    'subscription_participants',
    'subscription_prices',
    'subscriptions',
    'recurring_series',
    'audit_log',
    'change_sets',
    'rule_suggestions',
    'transactions',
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
      "INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'), ('guest', 'g@example.com')",
    ),
    env.DB.prepare("INSERT INTO tenants (id, name) VALUES ('t1', 'Alfa'), ('t2', 'Beta')"),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role, modules) VALUES ('t1', 'owner', 'owner', NULL),
        ('t1', 'member', 'member', NULL), ('t1', 'guest', 'guest', '["subscriptions"]'),
        ('t2', 'owner', 'owner', NULL), ('t2', 'member', 'member', NULL)`,
    ),
    env.DB.prepare(
      "INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Osoba Testová'), ('p2', 't2', 'Cizí osoba')",
    ),
    env.DB.prepare(
      `INSERT INTO accounts (id, tenant_id, name, bank_code, number, kind) VALUES
        ('a1', 't1', 'Běžný Alfa', '0000', '000000-1111111111', 'current'),
        ('card', 't2', 'Karta Beta', '0000', '000000-2222222222', 'credit_card')`,
    ),
  ]);
});

describe('evidence předplatného přes schvalované sady', () => {
  it('návrh nic nezapíše, schválení zapíše s auditem a vrácení vše obnoví', async () => {
    const id = await proposeSubscription(scope(), 'owner', {
      reason: 'Nové předplatné',
      operations: [definition(), price()],
    });
    expect(await count('subscriptions')).toBe(0);
    expect(await count('audit_log')).toBe(0);
    const preview = await getApprovedPreview(scope(), id);
    expect(preview).toMatchObject({ policy: 'mcp_subscriptions_v1', module: 'subscriptions' });
    expect(preview.operations.items.map((op) => op.entity)).toEqual([
      'subscriptions',
      'subscription_prices',
    ]);
    await decideApproved(scope(), id, 'owner', 'apply');
    const row = await env.DB.prepare('SELECT * FROM subscriptions').first<
      Record<string, unknown>
    >();
    expect(row).toMatchObject({
      tenant_id: 't1',
      status: 'active',
      counterparty_key: 'name:synteticka streamovaci sluzba',
      pauses: '[]',
    });
    const audit = await env.DB.prepare(
      'SELECT entity, action, source FROM audit_log WHERE change_set_id = ?1 ORDER BY id',
    )
      .bind(id)
      .all();
    expect(audit.results).toEqual([
      { entity: 'subscriptions', action: 'insert', source: 'mcp' },
      { entity: 'subscription_prices', action: 'insert', source: 'mcp' },
    ]);
    await decideApproved(scope(), id, 'owner', 'revert');
    expect(await count('subscriptions')).toBe(0);
    expect(await count('subscription_prices')).toBe(0);
  });

  it('jen aktuální vlastník; člen čte, host nic', async () => {
    await apply([definition(), price()]);
    await expect(
      proposeSubscription(scope('t1', 'member'), 'member', {
        reason: 'x',
        operations: [definition({ subscriptionId: 'b' })],
      }),
    ).rejects.toBeInstanceOf(TenantAccessError);
    const id = await proposeSubscription(scope(), 'owner', {
      reason: 'x',
      operations: [definition({ name: 'Přejmenováno' })],
    });
    await env.DB.prepare(
      "UPDATE memberships SET role = 'member' WHERE user_id = 'owner' AND tenant_id = 't1'",
    ).run();
    await expect(decideApproved(scope(), id, 'owner', 'apply')).rejects.toBeInstanceOf(ToolError);
    expect((await env.DB.prepare('SELECT name FROM subscriptions').first())!.name).toBe(
      'Video služba',
    );
    const member = await subscriptionDetail(scope('t1', 'member'), {
      subscriptionId: 'video',
      ...RANGE,
    });
    expect(member.name).toBe('Video služba');
    const guest = scope('t1', 'guest', ['subscriptions']);
    await expect(subscriptionDetail(guest, { subscriptionId: 'video' })).rejects.toBeInstanceOf(
      TenantAccessError,
    );
    // Host, který není účastníkem, nedostane z MCP žádné předplatné.
    const context: ToolContext = { tenant: guest, userId: 'guest', connectionId: 'c' };
    const tool = (name: string) => SUBSCRIPTION_TOOLS.find((t) => t.name === name)!;
    expect(await tool('list_subscriptions').run({}, context)).toMatchObject({ items: [] });
    await expect(
      tool('get_subscription').run({ subscriptionId: 'video' }, context),
    ).rejects.toBeInstanceOf(ToolError);
    expect(await tool('get_subscription_settlement').run({}, context)).toMatchObject({
      debts: [],
      subscriptions: [],
    });
    for (const t of SUBSCRIPTION_TOOLS.filter((t) => t.access === 'write'))
      await expect(t.run({ from: '2025-01-01', to: '2025-02-01' }, context)).rejects.toBeInstanceOf(
        TenantAccessError,
      );
  });

  it('cena se nepřepisuje a nová cena nemění dřívější období', async () => {
    await apply([definition(), price()]);
    await apply([price('price2', '2025-04-10', 24900)]);
    await expect(apply([price('price2', '2025-05-10', 1)])).rejects.toThrow('nepřepisuje');
    await expect(apply([price('price3', '2025-04-10', 1)])).rejects.toThrow('K tomuto dni');
    const detail = await subscriptionDetail(scope(), { subscriptionId: 'video', ...RANGE });
    expect(detail.periods.map((p) => [p.period, p.expected?.amountMinor])).toEqual([
      ['2025-01-10', 19900],
      ['2025-02-10', 19900],
      ['2025-03-10', 19900],
      ['2025-04-10', 24900],
      ['2025-05-10', 24900],
      ['2025-06-10', 24900],
    ]);
    expect(detail.priceHistory).toHaveLength(2);
    expect(detail.expectationsAreNotPayments).toBe(true);
  });

  it('podíly: přesný zlomek nebo pevná částka, součet nad celek se odmítne', async () => {
    await apply([definition(), price()]);
    const participant = (id: string, extra: Record<string, unknown>) => ({
      kind: 'set_participant',
      participantId: id,
      subscriptionId: 'video',
      name: `Účastník ${id}`,
      validFrom: '2025-01-10',
      ...extra,
    });
    await apply([
      participant('u1', { shareNumerator: 1, shareDenominator: 2, personId: 'p1' }),
      participant('u2', { shareAmountMinor: 5000, currency: 'EUR' }),
    ]);
    await expect(
      apply([participant('u3', { shareNumerator: 2, shareDenominator: 3 })]),
    ).rejects.toThrow('přesahuje celek');
    await expect(
      apply([
        participant('u4', {
          shareNumerator: 1,
          shareDenominator: 2,
          shareAmountMinor: 1,
          currency: 'CZK',
        }),
      ]),
    ).rejects.toThrow('buď jako zlomek');
    const detail = await subscriptionDetail(scope(), { subscriptionId: 'video', ...RANGE });
    expect(detail.participants.map((p) => p.share)).toEqual([
      { kind: 'ratio', numerator: 1, denominator: 2 },
      { kind: 'fixed', amountMinor: 5000, currency: 'EUR' },
    ]);
  });

  it('dva čekající návrhy podílů, které by spolu přesáhly celek, neprojdou při schválení', async () => {
    await apply([definition(), price()]);
    const share = (id: string, numerator: number, denominator: number) => ({
      kind: 'set_participant',
      participantId: id,
      subscriptionId: 'video',
      name: `Účastník ${id}`,
      validFrom: '2025-01-10',
      shareNumerator: numerator,
      shareDenominator: denominator,
    });
    await apply([share('u1', 1, 2)]);
    const propose = (id: string) =>
      proposeSubscription(scope(), 'owner', { reason: id, operations: [share(id, 1, 3)] });
    const first = await propose('u2');
    const second = await propose('u3');
    await decideApproved(scope(), first, 'owner', 'apply');
    await expect(decideApproved(scope(), second, 'owner', 'apply')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('subscription_participants')).toBe(2);
    expect(
      (await env.DB.prepare('SELECT status FROM change_sets WHERE id = ?1').bind(second).first())!
        .status,
    ).toBe('proposed');
  });

  it('sada nezmění stejný řádek dvakrát (návrh ani ručně sestavená sada)', async () => {
    await apply([definition(), price()]);
    const share = (numerator: number) => ({
      kind: 'set_participant',
      participantId: 'u1',
      subscriptionId: 'video',
      name: 'Účastník u1',
      validFrom: '2025-01-10',
      shareNumerator: numerator,
      shareDenominator: 3,
    });
    await apply([share(1)]);
    await expect(apply([share(2), { ...share(3), name: 'Jiné jméno' }])).rejects.toThrow('víckrát');
    await expect(
      proposeChanges(
        scope(),
        { source: 'mcp', userId: 'owner' },
        [
          {
            action: 'update',
            entity: 'subscription_participants',
            id: 'u1',
            values: { share_numerator: 2 },
          },
          {
            action: 'update',
            entity: 'subscription_participants',
            id: 'u1',
            values: { share_numerator: 4, share_denominator: 3 },
          },
        ],
        [],
        'mcp_subscriptions_v1',
      ),
    ).rejects.toThrow('more than once');
    expect(
      await env.DB.prepare('SELECT share_numerator FROM subscription_participants').first(),
    ).toEqual({ share_numerator: 1 });
  });

  it('přerušení a ukončení zastaví očekávání; obnovení je znovu otevře', async () => {
    await apply([definition(), price()]);
    await apply([
      { kind: 'set_status', subscriptionId: 'video', status: 'paused', on: '2025-03-01' },
    ]);
    let detail = await subscriptionDetail(scope(), { subscriptionId: 'video', ...RANGE });
    expect(detail.periods.map((p) => p.period)).toEqual(['2025-01-10', '2025-02-10']);
    expect(detail.nextExpected).toBeNull();
    await apply([
      { kind: 'set_status', subscriptionId: 'video', status: 'active', on: '2025-05-01' },
    ]);
    detail = await subscriptionDetail(scope(), { subscriptionId: 'video', ...RANGE });
    expect(detail.periods.map((p) => p.period)).toEqual([
      '2025-01-10',
      '2025-02-10',
      '2025-05-10',
      '2025-06-10',
    ]);
    await apply([
      { kind: 'set_status', subscriptionId: 'video', status: 'ended', on: '2025-05-31' },
    ]);
    detail = await subscriptionDetail(scope(), { subscriptionId: 'video', ...RANGE });
    expect(detail.periods.at(-1)!.period).toBe('2025-05-10');
    expect(detail).toMatchObject({ status: 'ended', validTo: '2025-05-31', nextExpected: null });
  });
});

describe('párování s platbami', () => {
  beforeEach(async () => {
    await apply([definition(), price()]);
    await tx('jan', '2025-01-11');
    await tx('feb', '2025-02-10', -24900);
    await tx('mar1', '2025-03-09');
    await tx('mar2', '2025-03-12');
    await tx('apr', '2025-04-10', -799, 't1', 'a1', { currency: 'EUR' });
    await tx('other', '2025-01-11', -19900, 't1', 'a1', { party: 'Jiný obchod' });
  });
  const opts = { from: '2025-01-01', to: '2025-04-30', today: '2025-12-31' };

  it('navrhne jen jednoznačné shody, ukáže změnu částky a nejednoznačné nechá ke kontrole', async () => {
    const id = await proposeMatches(scope(), 'owner', opts);
    const preview = await getApprovedPreview(scope(), id);
    expect(preview.operations.items.map((op) => op.after!.transaction_id)).toEqual(['jan', 'feb']);
    expect(await count('subscription_payments')).toBe(0);
    await decideApproved(scope(), id, 'owner', 'apply');
    const detail = await subscriptionDetail(scope(), {
      subscriptionId: 'video',
      from: opts.from,
      to: opts.to,
    });
    expect(detail.periods.map((p) => [p.period, p.state, p.amountCheck.state])).toEqual([
      ['2025-01-10', 'paid', 'ok'],
      ['2025-02-10', 'paid', 'differs'],
      ['2025-03-10', 'ambiguous', 'none'],
      ['2025-04-10', 'review', 'none'],
    ]);
    expect(detail.periods[1]!.amountCheck).toMatchObject({
      expectedMinor: 19900,
      actualMinor: 24900,
      differenceMinor: 5000,
      currency: 'CZK',
    });
    expect(detail.periods[2]!.candidates.map((c) => c.transactionId)).toEqual(['mar1', 'mar2']);
    await expect(proposeMatches(scope(), 'owner', opts)).rejects.toThrow('Žádná jednoznačná');
  });

  it('stejný dodavatel placený ze dvou účtů: každý účet nabídne jen svou platbu', async () => {
    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, bank_code, number, kind) VALUES ('a2', 't1', 'Spořicí Alfa', '0000', '000000-3333333333', 'current')",
    ).run();
    await apply([
      definition({ subscriptionId: 'video2', accountId: 'a2' }),
      { ...price('price-b'), subscriptionId: 'video2' },
    ]);
    await tx('a2-jan', '2025-01-11', -19900, 't1', 'a2');
    const range = { from: '2025-01-01', to: '2025-01-31' };
    const own = await subscriptionDetail(scope(), { subscriptionId: 'video', ...range });
    const second = await subscriptionDetail(scope(), { subscriptionId: 'video2', ...range });
    expect(own.periods[0]).toMatchObject({ state: 'unique' });
    expect(own.periods[0]!.candidates.map((c) => c.transactionId)).toEqual(['jan']);
    expect(second.periods[0]).toMatchObject({ state: 'unique' });
    expect(second.periods[0]!.candidates.map((c) => c.transactionId)).toEqual(['a2-jan']);
    const id = await proposeMatches(scope(), 'owner', { ...opts, to: '2025-01-31' });
    const preview = await getApprovedPreview(scope(), id);
    expect(
      preview.operations.items.map((op) => [op.after!.subscription_id, op.after!.transaction_id]),
    ).toEqual([
      ['video', 'jan'],
      ['video2', 'a2-jan'],
    ]);
  });

  it('výběr jednoho předplatného nevydá platbu sdílenou s jiným předplatným za jednoznačnou', async () => {
    await apply([
      definition({ subscriptionId: 'video-b', name: 'Druhá služba' }),
      { ...price('price-b'), subscriptionId: 'video-b' },
    ]);
    await expect(
      proposeMatches(scope(), 'owner', { ...opts, subscriptionIds: ['video'] }),
    ).rejects.toThrow('Žádná jednoznačná');
    const detail = await subscriptionDetail(scope(), { subscriptionId: 'video', ...RANGE });
    expect(detail.periods[0]).toMatchObject({ state: 'ambiguous' });
  });

  it('sousední splatnost těsně za obdobím dělá platbu nejednoznačnou', async () => {
    await apply([
      definition({ subscriptionId: 'video-b', name: 'Druhá služba', validFrom: '2025-01-15' }),
      { ...price('price-b', '2025-01-15'), subscriptionId: 'video-b' },
    ]);
    const range = { from: '2025-01-01', to: '2025-01-10' };
    const detail = await subscriptionDetail(scope(), { subscriptionId: 'video', ...range });
    expect(detail.periods.map((p) => [p.period, p.state])).toEqual([['2025-01-10', 'ambiguous']]);
    const later = await subscriptionDetail(scope(), { subscriptionId: 'video-b', ...range });
    expect(later.periods).toEqual([]);
    await expect(
      proposeMatches(scope(), 'owner', { ...range, today: '2025-12-31' }),
    ).rejects.toThrow('Žádná jednoznačná');
  });

  it('změna rozvrhu navržená před spárováním pozdější úhrady se při schválení odmítne', async () => {
    const end = await proposeSubscription(scope(), 'owner', {
      reason: 'Konec',
      operations: [
        { kind: 'set_status', subscriptionId: 'video', status: 'ended', on: '2025-01-31' },
      ],
    });
    await apply([
      { kind: 'link_payment', subscriptionId: 'video', transactionId: 'feb', period: '2025-02-10' },
    ]);
    await expect(decideApproved(scope(), end, 'owner', 'apply')).rejects.toBeInstanceOf(ToolError);
    expect(await env.DB.prepare('SELECT status, valid_to FROM subscriptions').first()).toEqual({
      status: 'active',
      valid_to: null,
    });
    expect(await count('subscription_payments')).toBe(1);
  });

  it('pohyb přeznačený po návrhu na převod se jako úhrada nespáruje', async () => {
    const id = await proposeSubscription(scope(), 'owner', {
      reason: 'Párování',
      operations: [
        {
          kind: 'link_payment',
          subscriptionId: 'video',
          transactionId: 'jan',
          period: '2025-01-10',
        },
      ],
    });
    await env.DB.prepare(
      "UPDATE transactions SET type = 'internal_transfer' WHERE id = 'jan'",
    ).run();
    await expect(decideApproved(scope(), id, 'owner', 'apply')).rejects.toBeInstanceOf(ToolError);
    expect(await count('subscription_payments')).toBe(0);
  });

  it('vrácení odpárování neobnoví úhradu mimo aktuální rozvrh', async () => {
    await apply([
      { kind: 'link_payment', subscriptionId: 'video', transactionId: 'feb', period: '2025-02-10' },
    ]);
    const paymentId = (await env.DB.prepare('SELECT id FROM subscription_payments').first())!
      .id as string;
    const unlink = await apply([{ kind: 'unlink_payment', paymentId }]);
    await apply([
      { kind: 'set_status', subscriptionId: 'video', status: 'ended', on: '2025-01-31' },
    ]);
    await expect(decideApproved(scope(), unlink, 'owner', 'revert')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('subscription_payments')).toBe(0);
  });

  it('tlačítko párování v detailu navrhne jen zobrazené předplatné a období', async () => {
    await env.DB.prepare(
      "INSERT INTO accounts (id, tenant_id, name, bank_code, number, kind) VALUES ('a2', 't1', 'Spořicí Alfa', '0000', '000000-3333333333', 'current')",
    ).run();
    await apply([
      definition({ subscriptionId: 'video2', accountId: 'a2' }),
      { ...price('price-b'), subscriptionId: 'video2' },
    ]);
    await tx('a2-jan', '2025-01-11', -19900, 't1', 'a2');
    const page = await (
      await get('/t/t1/predplatna/video?od=2025-01-01&do=2025-01-31', 'owner')
    ).text();
    expect(page).toContain('name="predplatne" value="video"');
    expect(page).toContain('name="od" value="2025-01-01"');
    const res = await post(
      '/t/t1/predplatna/parovani',
      [
        ['predplatne', 'video'],
        ['od', '2025-01-01'],
        ['do', '2025-01-31'],
      ],
      'owner',
    );
    expect(res.status).toBe(303);
    const set = await env.DB.prepare(
      "SELECT operations FROM change_sets WHERE status = 'proposed'",
    ).first<{
      operations: string;
    }>();
    expect(
      (JSON.parse(set!.operations) as { values: Record<string, unknown> }[]).map((op) => [
        op.values.subscription_id,
        op.values.transaction_id,
      ]),
    ).toEqual([['video', 'jan']]);
    const bad = await post(
      '/t/t1/predplatna/parovani',
      [
        ['predplatne', 'video'],
        ['od', '2025-02-01'],
        ['do', '2025-01-31'],
      ],
      'owner',
    );
    expect(bad.status).toBe(400);
  });

  it('hromadné párování neprojde, když se cena období po návrhu změní', async () => {
    const id = await proposeMatches(scope(), 'owner', { ...opts, to: '2025-01-31' });
    await apply([
      { kind: 'remove_price', priceId: 'price1' },
      price('price-eur', '2025-01-10', 799, 'EUR'),
    ]);
    await expect(decideApproved(scope(), id, 'owner', 'apply')).rejects.toBeInstanceOf(ToolError);
    expect(await count('subscription_payments')).toBe(0);
  });

  it('hromadné párování neprojde, když na stejném účtu mezitím přibude soupeřící předplatné', async () => {
    const id = await proposeMatches(scope(), 'owner', { ...opts, to: '2025-01-31' });
    await apply([
      definition({ subscriptionId: 'video-b', name: 'Druhá služba' }),
      { ...price('price-b'), subscriptionId: 'video-b' },
    ]);
    await expect(decideApproved(scope(), id, 'owner', 'apply')).rejects.toBeInstanceOf(ToolError);
    expect(await count('subscription_payments')).toBe(0);
  });

  it('hromadné párování neprojde, když v okně párování přibude další pohyb', async () => {
    const id = await proposeMatches(scope(), 'owner', { ...opts, to: '2025-01-31' });
    await tx('jan-late-import', '2025-01-12');
    await expect(decideApproved(scope(), id, 'owner', 'apply')).rejects.toBeInstanceOf(ToolError);
    expect(await count('subscription_payments')).toBe(0);
    // Pohyb mimo okno párování návrh neruší.
    const again = await proposeMatches(scope(), 'owner', {
      ...opts,
      from: '2025-02-01',
      to: '2025-02-28',
    });
    await tx('summer', '2025-07-01');
    await decideApproved(scope(), again, 'owner', 'apply');
    expect(await count('subscription_payments')).toBe(1);
  });

  it('odstranění navržené před přidáním ceny neprojde (cizí klíč v dávce)', async () => {
    const remove = await proposeSubscription(scope(), 'owner', {
      reason: 'Pryč',
      operations: [{ kind: 'remove_subscription', subscriptionId: 'video' }],
    });
    await apply([price('price2', '2025-03-10', 24900)]);
    await expect(decideApproved(scope(), remove, 'owner', 'apply')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('subscriptions')).toBe(1);
  });

  it('platba v jiné měně se spáruje jen výslovně a není změnou ceny', async () => {
    await apply([
      { kind: 'link_payment', subscriptionId: 'video', transactionId: 'apr', period: '2025-04-10' },
    ]);
    const detail = await subscriptionDetail(scope(), { subscriptionId: 'video', ...RANGE });
    expect(detail.periods[3]).toMatchObject({
      state: 'paid',
      amountCheck: { state: 'fx_unknown', differenceMinor: null, actualCurrency: 'EUR' },
    });
  });

  it('stejná úhrada se nezapočte dvakrát ani v jedné sadě, ani souběžnými návrhy', async () => {
    const link = (period: string, transactionId = 'mar1') => ({
      kind: 'link_payment',
      subscriptionId: 'video',
      transactionId,
      period,
    });
    await expect(apply([link('2025-03-10'), link('2025-02-10')])).rejects.toThrow('dvakrát');
    const first = await proposeSubscription(scope(), 'owner', {
      reason: 'a',
      operations: [link('2025-03-10')],
    });
    const second = await proposeSubscription(scope(), 'owner', {
      reason: 'b',
      operations: [link('2025-02-10')],
    });
    await decideApproved(scope(), first, 'owner', 'apply');
    await expect(decideApproved(scope(), second, 'owner', 'apply')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('subscription_payments')).toBe(1);
    await expect(apply([link('2025-03-10')])).rejects.toThrow('už je započtená');
    await expect(apply([link('2025-02-10', 'other')])).resolves.toBeTruthy();
    await expect(apply([link('2025-03-11', 'mar2')])).rejects.toThrow('očekávanou splatností');
  });

  it('zamítne cizí, příchozí a vlastní převody i pohyb mimo účet', async () => {
    await tx('in', '2025-03-10', 19900);
    await tx('own', '2025-03-10', -19900, 't1', 'a1', { type: 'internal_transfer' });
    await tx('foreign', '2025-03-10', -19900, 't2', 'card');
    for (const [transactionId, message] of [
      ['in', 'odchozí'],
      ['own', 'odchozí'],
      ['foreign', 'neexistuje'],
    ])
      await expect(
        apply([
          { kind: 'link_payment', subscriptionId: 'video', transactionId, period: '2025-03-10' },
        ]),
      ).rejects.toThrow(message);
  });

  it('změna pohybu po návrhu schválení odmítne a vrácení párování uvolní platbu', async () => {
    const id = await proposeSubscription(scope(), 'owner', {
      reason: 'x',
      operations: [
        {
          kind: 'link_payment',
          subscriptionId: 'video',
          transactionId: 'jan',
          period: '2025-01-10',
        },
      ],
    });
    await env.DB.prepare("UPDATE transactions SET amount = -1 WHERE id = 'jan'").run();
    await expect(decideApproved(scope(), id, 'owner', 'apply')).rejects.toBeInstanceOf(ToolError);
    await env.DB.prepare("UPDATE transactions SET amount = -19900 WHERE id = 'jan'").run();
    const ok = await apply([
      { kind: 'link_payment', subscriptionId: 'video', transactionId: 'jan', period: '2025-01-10' },
    ]);
    const feb = await apply([
      { kind: 'link_payment', subscriptionId: 'video', transactionId: 'feb', period: '2025-02-10' },
    ]);
    await expect(
      apply([{ kind: 'set_status', subscriptionId: 'video', status: 'ended', on: '2025-01-31' }]),
    ).rejects.toThrow('spárované');
    await decideApproved(scope(), feb, 'owner', 'revert');
    await decideApproved(scope(), ok, 'owner', 'revert');
    expect(await count('subscription_payments')).toBe(0);
    expect((await proposeMatches(scope(), 'owner', opts)).length).toBeGreaterThan(0);
  });

  it('databáze nepřijme vymyšlenou úhradu ani odlišný podklad pohybu', async () => {
    const insert = (id: string, amount: number) =>
      env.DB.prepare(
        `INSERT INTO subscription_payments (tenant_id, id, subscription_id, period, transaction_tenant_id, transaction_id,
           account_id, booked_at, amount, currency) VALUES ('t1', ?1, 'video', '2025-01-10', 't1', ?2, 'a1', '2025-01-11', ?3, 'CZK')`,
      )
        .bind(crypto.randomUUID(), id, amount)
        .run();
    await expect(insert('neexistuje', -19900)).rejects.toThrow('does not match');
    await expect(insert('jan', -1)).rejects.toThrow('does not match');
    await insert('jan', -19900);
    await expect(insert('jan', -19900)).rejects.toThrow(/UNIQUE/);
  });

  it('odstranění předplatného smaže i párování v jedné sadě a undo vše vrátí', async () => {
    await apply([
      { kind: 'link_payment', subscriptionId: 'video', transactionId: 'jan', period: '2025-01-10' },
    ]);
    const id = await apply([{ kind: 'remove_subscription', subscriptionId: 'video' }]);
    expect(await count('subscriptions')).toBe(0);
    expect(await count('subscription_payments')).toBe(0);
    await decideApproved(scope(), id, 'owner', 'revert');
    expect(await count('subscriptions')).toBe(1);
    expect(await count('subscription_payments')).toBe(1);
    expect(await count('subscription_prices')).toBe(1);
  });
});

describe('předplatné placené kartou z jiné spravované rodiny', () => {
  const shared = definition({
    accountId: null,
    sourceTenantId: 't2',
    sourceAccountId: 'card',
  });
  beforeEach(async () => {
    await tx('b-jan', '2025-01-10', -19900, 't2', 'card');
  });

  it('MCP vazbu na jinou rodinu nepřijme', async () => {
    await expect(
      proposeSubscription(scope(), 'owner', { reason: 'x', operations: [shared] }, 'mcp'),
    ).rejects.toThrow('schématu');
  });

  it('vlastník obou rodin spáruje platbu přes TenantScope zdrojové rodiny; host ani MCP bankovní detaily nedostanou', async () => {
    await apply([shared, price()], 'ui');
    const view = await reconcileUi();
    expect(view).toEqual([['2025-01-10', 'unique']]);
    const id = await proposeMatches(
      scope(),
      'owner',
      { ...RANGE, to: '2025-01-31', today: '2025-12-31' },
      'ui',
    );
    await expect(decideApproved(scope(), id, 'owner', 'apply', 'mcp')).rejects.toBeInstanceOf(
      ToolError,
    );
    await decideApproved(scope(), id, 'owner', 'apply', 'ui');
    const payment = await env.DB.prepare('SELECT * FROM subscription_payments').first();
    expect(payment).toMatchObject({
      tenant_id: 't1',
      transaction_tenant_id: 't2',
      transaction_id: 'b-jan',
    });
    // Rodina B stejnou platbu znovu nezapočte.
    await expect(
      apply([definition({ accountId: 'card', payerPersonId: 'p2' }), price()], 'ui', scope('t2')),
    ).resolves.toBeTruthy();
    await expect(
      apply(
        [
          {
            kind: 'link_payment',
            subscriptionId: 'video',
            transactionId: 'b-jan',
            period: '2025-01-10',
          },
        ],
        'ui',
        scope('t2'),
      ),
    ).rejects.toBeInstanceOf(ToolError);
    expect(await count('subscription_payments')).toBe(1);
    const mcp = await subscriptionDetail(scope(), { subscriptionId: 'video', ...RANGE });
    expect(mcp).toMatchObject({
      paidFromOtherHousehold: true,
      accountId: null,
      bankCandidatesAvailable: false,
      recurringSeries: [],
    });
    expect(JSON.stringify(mcp)).not.toContain('b-jan');
    expect(JSON.stringify(mcp)).not.toContain('card');
    expect(mcp.periods[0]).toMatchObject({ state: 'paid', payments: [{ amountMinor: -19900 }] });
  });

  it('bez vlastnictví zdrojové rodiny nelze vazbu navrhnout ani schválit', async () => {
    const id = await proposeSubscription(
      scope(),
      'owner',
      { reason: 'x', operations: [shared, price()] },
      'ui',
    );
    await env.DB.prepare(
      "UPDATE memberships SET role = 'member' WHERE user_id = 'owner' AND tenant_id = 't2'",
    ).run();
    await expect(decideApproved(scope(), id, 'owner', 'apply', 'ui')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(await count('subscriptions')).toBe(0);
    await expect(
      proposeSubscription(scope(), 'owner', { reason: 'x', operations: [shared] }, 'ui'),
    ).rejects.toThrow('jen její vlastník');
    await env.DB.prepare(
      "DELETE FROM memberships WHERE user_id = 'owner' AND tenant_id = 't2'",
    ).run();
    await expect(
      proposeSubscription(scope(), 'owner', { reason: 'x', operations: [shared] }, 'ui'),
    ).rejects.toThrow('jen její vlastník');
  });

  it('MCP sadu s jinou rodinou nečte ani nevypíše; úplný náhled zůstává v aplikaci', async () => {
    const id = await proposeSubscription(
      scope(),
      'owner',
      { reason: 'x', operations: [shared, price()] },
      'ui',
    );
    await expect(getApprovedPreview(scope(), id)).rejects.toBeInstanceOf(ToolError);
    await expect(decideApproved(scope(), id, 'owner', 'reject', 'mcp')).rejects.toBeInstanceOf(
      ToolError,
    );
    const listed = await listApprovedSets(scope());
    expect(listed.items.map((r) => r.id)).not.toContain(id);
    expect(JSON.stringify(listed)).not.toContain('card');
    const own = await proposeSubscription(scope(), 'owner', {
      reason: 'y',
      operations: [definition({ subscriptionId: 'own' })],
    });
    expect((await listApprovedSets(scope())).items.map((r) => r.id)).toEqual([own]);
    const ui = await getApprovedPreview(scope(), id, {}, 'ui');
    expect(JSON.stringify(ui.operations)).toContain('card');
    const page = await get(`/t/t1/zmeny/${id}`, 'owner');
    expect(page.status).toBe(200);
  });

  it('bez aktuálního vlastnictví zdrojové rodiny nelze předplatné přerušit, odpárovat ani smazat', async () => {
    await apply([shared, price()], 'ui');
    await apply(
      [
        {
          kind: 'link_payment',
          subscriptionId: 'video',
          transactionId: 'b-jan',
          period: '2025-01-10',
        },
      ],
      'ui',
    );
    const paymentId = (await env.DB.prepare('SELECT id FROM subscription_payments').first())!
      .id as string;
    const pause = await proposeSubscription(
      scope(),
      'owner',
      {
        reason: 'x',
        operations: [
          { kind: 'set_status', subscriptionId: 'video', status: 'paused', on: '2025-03-01' },
        ],
      },
      'ui',
    );
    const unlink = await proposeSubscription(
      scope(),
      'owner',
      { reason: 'x', operations: [{ kind: 'unlink_payment', paymentId }] },
      'ui',
    );
    await env.DB.prepare(
      "UPDATE memberships SET role = 'member' WHERE user_id = 'owner' AND tenant_id = 't2'",
    ).run();
    for (const id of [pause, unlink])
      await expect(decideApproved(scope(), id, 'owner', 'apply', 'ui')).rejects.toBeInstanceOf(
        ToolError,
      );
    await expect(
      proposeSubscription(
        scope(),
        'owner',
        { reason: 'x', operations: [{ kind: 'remove_subscription', subscriptionId: 'video' }] },
        'ui',
      ),
    ).rejects.toBeInstanceOf(ToolError);
    expect(await env.DB.prepare('SELECT status FROM subscriptions').first()).toEqual({
      status: 'active',
    });
    expect(await count('subscription_payments')).toBe(1);
  });

  it('cenu ani účastníka předplatného placeného jinou rodinou nezmění bývalý vlastník ani MCP', async () => {
    await apply([shared, price()], 'ui');
    const newPrice = await proposeSubscription(
      scope(),
      'owner',
      { reason: 'x', operations: [price('price2', '2025-03-10', 24900)] },
      'ui',
    );
    await expect(getApprovedPreview(scope(), newPrice)).rejects.toBeInstanceOf(ToolError);
    expect((await listApprovedSets(scope())).items.map((r) => r.id)).not.toContain(newPrice);
    await expect(
      proposeSubscription(scope(), 'owner', {
        reason: 'x',
        operations: [price('price3', '2025-04-10', 24900)],
      }),
    ).rejects.toThrow('jen v aplikaci');
    await env.DB.prepare(
      "UPDATE memberships SET role = 'member' WHERE user_id = 'owner' AND tenant_id = 't2'",
    ).run();
    await expect(decideApproved(scope(), newPrice, 'owner', 'apply', 'ui')).rejects.toBeInstanceOf(
      ToolError,
    );
    await expect(
      proposeSubscription(
        scope(),
        'owner',
        {
          reason: 'x',
          operations: [
            {
              kind: 'set_participant',
              participantId: 'u1',
              subscriptionId: 'video',
              name: 'Účastník',
              validFrom: '2025-01-10',
              shareNumerator: 1,
              shareDenominator: 2,
            },
          ],
        },
        'ui',
      ),
    ).rejects.toBeInstanceOf(ToolError);
    expect(await count('subscription_prices')).toBe(1);
    expect(await count('subscription_participants')).toBe(0);
  });

  it('změna platícího účtu navržená před spárováním úhrady jiné rodiny se při schválení odmítne', async () => {
    await apply([shared, price()], 'ui');
    const local = await proposeSubscription(
      scope(),
      'owner',
      { reason: 'Platí se z vlastního účtu', operations: [definition()] },
      'ui',
    );
    await apply(
      [
        {
          kind: 'link_payment',
          subscriptionId: 'video',
          transactionId: 'b-jan',
          period: '2025-01-10',
        },
      ],
      'ui',
    );
    await expect(decideApproved(scope(), local, 'owner', 'apply', 'ui')).rejects.toBeInstanceOf(
      ToolError,
    );
    expect(
      await env.DB.prepare('SELECT account_id, source_tenant_id FROM subscriptions').first(),
    ).toEqual({ account_id: null, source_tenant_id: 't2' });
    const mcp = await subscriptionDetail(scope(), { subscriptionId: 'video', ...RANGE });
    expect(JSON.stringify(mcp)).not.toContain('b-jan');
    await expect(
      proposeSubscription(scope(), 'owner', { reason: 'x', operations: [definition()] }, 'ui'),
    ).rejects.toThrow('účet plátce');
  });

  it('MCP nevrátí dřívější změnu ceny, když předplatné nyní platí jiná rodina', async () => {
    await apply([definition(), price()]);
    const priceSet = await apply([price('price2', '2025-03-10', 24900)]);
    await apply([shared], 'ui');
    await expect(
      decideApproved(scope(), priceSet, 'owner', 'revert', 'mcp'),
    ).rejects.toBeInstanceOf(ToolError);
    expect(await count('subscription_prices')).toBe(2);
    await decideApproved(scope(), priceSet, 'owner', 'revert', 'ui');
    expect(await count('subscription_prices')).toBe(1);
  });

  async function reconcileUi() {
    const { reconcileSubscriptions, loadSubscriptions } = await import('../src/subscriptions/read');
    const rows = await loadSubscriptions(scope());
    const [view] = await reconcileSubscriptions(scope(), rows, {
      from: '2025-01-01',
      to: '2025-01-31',
      today: '2025-12-31',
      userId: 'owner',
      allowOther: true,
    });
    return view!.periods.map((p) => [p.period, p.state]);
  }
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
const get = async (path: string, user: string) =>
  app.request(`${BASE}${path}`, { headers: { cookie: await cookie(user) } }, env);
const post = async (path: string, form: [string, string][], user: string) =>
  app.request(
    `${BASE}${path}`,
    {
      method: 'POST',
      headers: { cookie: await cookie(user), origin: BASE },
      body: new URLSearchParams(form),
    },
    env,
  );

describe('stránka Předplatná', () => {
  it('vlastník založí předplatné návrhem, potvrdí ho v náhledu a vidí detail', async () => {
    const res = await post(
      '/t/t1/predplatna/nove',
      [
        ['name', 'Hudební služba'],
        ['frequency', 'monthly'],
        ['valid_from', '2025-01-10'],
        ['price', '149,90'],
        ['currency', 'CZK'],
        ['account', 'own:a1'],
        ['counterparty_name', PARTY],
      ],
      'owner',
    );
    expect(res.status).toBe(303);
    const location = res.headers.get('location')!;
    expect(location).toMatch(/^\/t\/t1\/zmeny\//);
    expect(await count('subscriptions')).toBe(0);
    const preview = await get(location, 'owner');
    expect(preview.status).toBe(200);
    expect(await preview.text()).toContain('Předplatné');
    expect((await post(`${location}/potvrdit`, [], 'owner')).status).toBe(303);
    const row = await env.DB.prepare('SELECT id FROM subscriptions').first<{ id: string }>();
    const price = await env.DB.prepare('SELECT amount FROM subscription_prices').first<number>(
      'amount',
    );
    expect(price).toBe(14990);
    const list = await (await get('/t/t1/predplatna', 'owner')).text();
    expect(list).toContain('Hudební služba');
    expect(list).toContain('Nové předplatné');
    const detail = await get(`/t/t1/predplatna/${row!.id}?od=2025-01-01&do=2025-03-31`, 'owner');
    expect(detail.status).toBe(200);
    const html = await detail.text();
    expect(html).toContain('149,90');
    expect(html).toContain('Platba nenalezena');
  });

  it('člen čte bez vlastnických akcí, host a cizí rodina nic', async () => {
    await apply([definition(), price()]);
    const member = await get('/t/t1/predplatna', 'member');
    expect(member.status).toBe(200);
    const html = await member.text();
    expect(html).toContain('Video služba');
    expect(html).not.toContain('Nové předplatné');
    expect((await get('/t/t1/predplatna/video', 'member')).status).toBe(200);
    expect(
      (
        await post(
          '/t/t1/predplatna/video/cena',
          [
            ['price', '1'],
            ['currency', 'CZK'],
            ['valid_from', '2025-02-01'],
          ],
          'member',
        )
      ).status,
    ).toBe(403);
    const guestList = await get('/t/t1/predplatna', 'guest');
    expect(guestList.status).toBe(200);
    const guestHtml = await guestList.text();
    expect(guestHtml).toContain('Nejste účastníkem');
    expect(guestHtml).not.toContain('Video služba');
    expect((await get('/t/t1/predplatna/video', 'guest')).status).toBe(404);
    expect((await get('/t/t1/predplatna/nove', 'guest')).status).toBe(403);
    expect((await get('/t/t2/predplatna/video', 'member')).status).toBe(404);
  });

  it('neplatný vstup ukáže chybu a nic nenavrhne', async () => {
    const res = await post(
      '/t/t1/predplatna/nove',
      [
        ['name', 'X'],
        ['frequency', 'monthly'],
        ['valid_from', '2025-02-30'],
      ],
      'owner',
    );
    expect(res.status).toBe(400);
    expect(await count('change_sets')).toBe(0);
  });
});
