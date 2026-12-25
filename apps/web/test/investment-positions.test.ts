import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { candidates } from '../src/investments/candidates';
import { proposeInvestment } from '../src/investments/domain';
import { isIsin } from '../src/investments/isin';
import {
  holdingsOverview,
  latestDetails,
  multiplyMinor,
  positionValue,
  priceChange,
  type SnapshotDetail,
} from '../src/investments/positions';
import { snapshots } from '../src/investments/read';
import { decideApproved, getApprovedPreview } from '../src/mcp/approved-changes';
import { maskText } from '../src/mcp/mask';
import { TenantScope } from '../src/tenancy';

const ISIN_A = 'XX0000000010';
const ISIN_B = 'XX00TEST0016';
const scope = (role: 'owner' | 'guest' = 'owner', tenant = 't1') =>
  new TenantScope(env.DB, {
    tenantId: tenant,
    tenantName: 'Test',
    role,
    modules: role === 'guest' ? ['investments'] : null,
  });
const propose = (operations: unknown[]) =>
  proposeInvestment(scope(), 'owner', { reason: 'Syntetická evidence', operations });
async function apply(operations: unknown[]) {
  const id = await propose(operations);
  await decideApproved(scope(), id, 'owner', 'apply');
  return id;
}
const product = (id = 'A', extra: Record<string, unknown> = {}) => ({
  kind: 'set_product',
  productId: id,
  name: `Produkt ${id}`,
  platform: 'Testovací platforma',
  assetType: 'stock',
  personId: 'p1',
  currency: 'CZK',
  ...extra,
});
const snapshot = (productId = 'A', extra: Record<string, unknown> = {}) => ({
  kind: 'record_snapshot',
  productId,
  asOf: '2026-03-31',
  currency: 'CZK',
  state: 'valid',
  valueMinor: 100000,
  sourceRef: 'Syntetická tabulka',
  sourceDate: '2026-03-31',
  origin: 'mcp',
  verification: 'unverified',
  ...extra,
});
const candidate = (id = 'k1', extra: Record<string, unknown> = {}) => ({
  kind: 'set_candidate',
  candidateId: id,
  name: `Titul ${id}`,
  assetType: 'etf',
  currency: 'EUR',
  status: 'watch',
  sourceRef: 'Syntetické KID',
  sourceDate: '2026-01-01',
  ...extra,
});

let cookie = '';
let guestCookie = '';
beforeEach(async () => {
  for (const table of [
    'investment_candidate_quotes',
    'investment_candidates',
    'valuation_holdings',
    'valuations',
    'investment_products',
    'audit_log',
    'change_sets',
    'accounts',
    'persons',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ])
    await env.DB.prepare(`DELETE FROM ${table}`).run();
  const [owner, guest] = [crypto.randomUUID(), crypto.randomUUID()];
  cookie = `__Host-session=${owner}`;
  guestCookie = `__Host-session=${guest}`;
  await env.DB.batch(
    [
      "INSERT INTO users(id,email) VALUES('owner','owner@example.com'),('guest','guest@example.com')",
      "INSERT INTO tenants(id,name) VALUES('t1','Syntetická rodina'),('t2','Jiná rodina')",
      `INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL),('t1','guest','guest','["investments"]')`,
      "INSERT INTO persons(id,tenant_id,name) VALUES('p1','t1','Osoba Testová')",
      "INSERT INTO accounts(id,tenant_id,name,number,bank_code,kind,owner_person_id) VALUES('broker','t1','Investiční účet','000000-2222222222','9902','investment','p1')",
      `INSERT INTO sessions(id,user_id,expires_at) VALUES('${await sha256Hex(owner)}','owner','2999-01-01'),('${await sha256Hex(guest)}','guest','2999-01-01')`,
    ].map((sql) => env.DB.prepare(sql)),
  );
});
const get = (path: string, as = cookie) =>
  app.request(`https://app.test/t/t1/investice${path}`, { headers: { cookie: as } }, env);
const post = (path: string, body: Record<string, string>, as = cookie) =>
  app.request(
    `https://app.test/t/t1/investice${path}`,
    {
      method: 'POST',
      headers: { cookie: as, origin: 'https://app.test' },
      body: new URLSearchParams(body),
    },
    env,
  );
const proposedId = (res: Response) => {
  expect(res.status).toBe(303);
  return res.headers.get('location')!.split('/zmeny/')[1]!;
};

describe('tituly – čisté výpočty', () => {
  it('ISIN ověří kontrolní číslicí a číselný ISIN nemaskuje jako účet', () => {
    expect(isIsin(ISIN_A)).toBe(true);
    expect(isIsin(ISIN_B)).toBe(true);
    expect(isIsin('XX0000000011')).toBe(false);
    expect(maskText(`Titul ${ISIN_A}`)).toBe(`Titul ${ISIN_A}`);
    expect(maskText('XX0000000011')).toBe('****0011');
  });

  it('kusy × cena počítá přesně podle měny a neznámé nevydává za nulu', () => {
    expect(multiplyMinor('0.1', '0.2', 'CZK')).toBe(2);
    expect(multiplyMinor('3', '10.005', 'CZK')).toBe(3002);
    expect(multiplyMinor('2', '150', 'JPY')).toBe(300);
    expect(multiplyMinor('1 000', '2', 'CZK')).toBeNull();
    expect(positionValue({ name: 'X', quantity: '2' })).toBeNull();
    expect(positionValue({ name: 'X', quantity: '2', price: '3', priceCurrency: 'EUR' })).toEqual({
      valueMinor: 600,
      currency: 'EUR',
      derived: true,
    });
  });

  it('změna ceny jen v téže měně a ze dvou bodů', () => {
    const p = (date: string, price: string, currency = 'EUR') => ({ date, price, currency });
    expect(priceChange([p('2026-02-01', '12'), p('2026-01-01', '10')])).toMatchObject({
      from: '2026-01-01',
      to: '2026-02-01',
    });
    expect(priceChange([p('2026-02-01', '12'), p('2026-01-01', '10')])!.change).toBeCloseTo(0.2);
    expect(priceChange([p('2026-01-01', '10')])).toBeNull();
    expect(priceChange([p('2026-01-01', '10', 'USD'), p('2026-02-01', '12')])).toBeNull();
  });

  const detail = (productId: string, positions: SnapshotDetail['positions'], asOf = '2026-03-31') =>
    ({
      valuationId: productId,
      productId,
      asOf,
      valueMinor: 100000,
      currency: 'CZK',
      source: 'product',
      sourceRef: 'x',
      positions,
    }) satisfies SnapshotDetail;
  const row = (productId: string, valueMinor = 100000) => ({
    productId,
    name: `Produkt ${productId}`,
    currency: 'CZK',
    valueMinor,
    date: '2026-03-31',
  });

  it('stejný ISIN sečte přes produkty, zbytek ukáže jako nerozepsaný', () => {
    const pos = (valueMinor: number) => ({
      name: 'Titul',
      isin: ISIN_A,
      valueMinor,
      currency: 'CZK',
    });
    const h = holdingsOverview(
      [row('A'), row('B'), row('C')],
      new Map([
        ['A', detail('A', [pos(60000)])],
        ['B', detail('B', [pos(100000)])],
      ]),
      'CZK',
      [],
    );
    expect(h.titles.map((t) => [t.valueMinor, t.wholeProduct, t.productIds])).toEqual([
      [160000, false, ['A', 'B']],
      [100000, true, ['C']],
    ]);
    expect(h.uncoveredMinor).toBe(40000);
    expect(h.totalMinor).toBe(300000);
    expect(h.largest).toBeCloseTo(160 / 300);
  });

  it('bez kurzu je koncentrace neznámá a zastaralý rozpis se nepoužije', () => {
    const noRate = holdingsOverview(
      [row('A'), row('C')],
      new Map([['A', detail('A', [{ name: 'T', valueMinor: 100, currency: 'USD' }])]]),
      'CZK',
      [],
    );
    expect(noRate).toMatchObject({
      unknown: 1,
      largest: null,
      topFive: null,
      effectiveCount: null,
    });
    const old = holdingsOverview(
      [row('A')],
      new Map([
        ['A', detail('A', [{ name: 'T', valueMinor: 100, currency: 'CZK' }], '2024-01-31')],
      ]),
      'CZK',
      [],
    );
    expect(old.titles).toMatchObject([{ wholeProduct: true, valueMinor: 100000 }]);
  });
});

describe('kusy a ceny snímku', () => {
  it('rozpis uloží se snímkem, zachová hodnotu a doplní i starší snímek s undo', async () => {
    await apply([product('A', { ticker: 'TST' }), snapshot()]);
    const before = (await snapshots(scope())).items[0]!;
    expect(before.positions).toBeNull();
    const id = await apply([
      {
        kind: 'set_snapshot_detail',
        valuationId: before.id,
        sourceRef: 'Syntetický výpis, s. 2',
        positions: [
          { name: 'Alfa', isin: ISIN_A, quantity: '2.50', price: '100', priceCurrency: 'EUR' },
          { name: 'Beta', valueMinor: 40000, currency: 'CZK' },
        ],
      },
    ]);
    const after = (await snapshots(scope())).items[0]!;
    expect(after).toMatchObject({ valueMinor: 100000, detail_source: 'Syntetický výpis, s. 2' });
    expect(after.positions).toMatchObject([
      { name: 'Alfa', quantity: '2.5', unit: 'ks', price: '100', priceCurrency: 'EUR' },
      { name: 'Beta', quantity: null, valueMinor: 40000 },
    ]);
    const preview = await getApprovedPreview(scope(), id);
    expect(preview.operations.items[0]!.after!.positions).toHaveLength(2);
    await decideApproved(scope(), id, 'owner', 'revert');
    expect((await snapshots(scope())).items[0]).toMatchObject({
      positions: null,
      detail_source: null,
      valueMinor: 100000,
    });
    await apply([
      snapshot('A', { asOf: '2026-04-30', positions: [{ name: 'Alfa', quantity: '1' }] }),
    ]);
    // Opakovaný zápis stejného zdroje bez rozpisu doplněný rozpis nesmaže ani neodmítne.
    await apply([snapshot('A', { asOf: '2026-04-30' })]);
    expect((await snapshots(scope())).items[0]!.positions).toHaveLength(1);
    // Vynechaný ticker v set_product zůstane.
    await apply([product('A', { platform: 'Jiná platforma' })]);
    expect(
      await env.DB.prepare("SELECT ticker FROM investment_products WHERE id='A'").first('ticker'),
    ).toBe('TST');
  });

  it('odmítne součet nad hodnotou, chybný ISIN, cenu bez měny i titul bez údajů', async () => {
    await apply([product()]);
    const bad = (positions: unknown[]) => propose([snapshot('A', { positions })]);
    await expect(bad([{ name: 'X', valueMinor: 200000, currency: 'CZK' }])).rejects.toThrow(
      'vyšší než hodnota',
    );
    await expect(bad([{ name: 'X', quantity: '1', isin: 'XX0000000011' }])).rejects.toThrow('ISIN');
    await expect(bad([{ name: 'X', quantity: '1', price: '5' }])).rejects.toThrow('měnu');
    await expect(bad([{ name: 'X' }])).rejects.toThrow('počet kusů');
    await expect(bad([])).rejects.toThrow();
  });

  it('bez vlastního rozpisu použije pozice výpisu jen u účtu s jediným produktem', async () => {
    await apply([product('A', { accountId: 'broker' }), snapshot()]);
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO valuations(id,tenant_id,account_id,as_of,value,currency,source) VALUES('acc','t1','broker','2026-02-28',90000,'CZK','statement')",
      ),
      env.DB.prepare(
        "INSERT INTO valuation_holdings(tenant_id,valuation_id,position,name,isin,units,price,value) VALUES('t1','acc',0,'Fond Alfa',?1,'1 234,5','10,00',80000)",
      ).bind(ISIN_A),
    ]);
    const found = (await latestDetails(scope('guest'), ['A'], '2026-12-31')).get('A')!;
    expect(found).toMatchObject({ source: 'statement', asOf: '2026-02-28', sourceRef: null });
    expect(found.positions[0]).toMatchObject({ isin: ISIN_A, valueMinor: 80000 });
    await apply([product('B', { accountId: 'broker' })]);
    expect((await latestDetails(scope(), ['A'], '2026-12-31')).size).toBe(0);
    expect((await latestDetails(scope('owner', 't2'), ['A'], '2026-12-31')).size).toBe(0);
  });

  it('formulář vlastníka vytvoří návrh, přehled ukáže tituly; host formulář nedostane', async () => {
    await apply([product()]);
    expect((await get('/snimek/novy/A')).status).toBe(200);
    expect((await get('/snimek/novy/A', guestCookie)).status).toBe(403);
    expect((await get('/snimek/novy/neni')).status).toBe(404);
    const body = {
      datum: '2026-03-31',
      hodnota: '1 000,00',
      zdroj: 'Syntetický výpis',
      radku: '2',
      p_nazev_0: 'Alfa <b>',
      p_isin_0: ISIN_A.toLowerCase(),
      p_kusy_0: '2,5',
      p_cena_0: '300',
      p_hodnota_0: '760',
    };
    expect((await post('/snimek/novy/A', body, guestCookie)).status).toBe(403);
    expect((await post('/snimek/novy/A', { ...body, p_cena_0: 'abc' })).status).toBe(400);
    const id = proposedId(await post('/snimek/novy/A', body));
    expect((await snapshots(scope())).items).toHaveLength(0);
    const preview = await (
      await app.request(`https://app.test/t/t1/zmeny/${id}`, { headers: { cookie } }, env)
    ).text();
    expect(preview).toContain('Rozpis titulů');
    expect(preview).toContain('760,00 CZK');
    await decideApproved(scope(), id, 'owner', 'apply');
    const saved = (await snapshots(scope())).items[0]!;
    expect(saved).toMatchObject({ valueMinor: 100000, source: 'manual' });

    const dashboard = await (await get('/prehled')).text();
    expect(dashboard).toContain('Tituly a koncentrace');
    expect(dashboard).toContain('Alfa &#60;b&#62;');
    expect(dashboard).not.toContain('Alfa <b>');
    const detail = await (await get('/prehled?produkt=A')).text();
    expect(detail).toContain('Kusy × cena');
    expect(detail).toContain('750,00');
    expect(detail).toContain('10,00');

    const edit = await (await get(`/snimek/${saved.id}`)).text();
    expect(edit).toContain('value="760,00"');
    const second = proposedId(
      await post(`/snimek/${saved.id}`, { zdroj: 'Oprava', kusy: '5', jednotka: 'g', radku: '0' }),
    );
    await decideApproved(scope(), second, 'owner', 'apply');
    expect((await snapshots(scope())).items[0]).toMatchObject({
      positions: null,
      quantityText: '5',
      unit: 'g',
      valueMinor: 100000,
    });
    expect((await get('')).status).toBe(200);
    expect(await (await get('?produkt=A')).text()).toContain('Upravit kusy a ceny');
    expect(await (await get('?produkt=A', guestCookie)).text()).not.toContain('/snimek/');
  });
});

describe('investiční příležitosti', () => {
  it('sledovaný titul: filtry, neznámé na konci, označení titulu z portfolia a oddělené rodiny', async () => {
    await apply([
      product('A', { isin: ISIN_A }),
      candidate('k1', { isin: ISIN_A, ter: '0.20', region: 'Svět', riskClass: 4 }),
      candidate('k2', { ter: '0.07', isin: ISIN_B, perf1y: '-3.5', perfAsOf: '2026-01-31' }),
      candidate('k3', { status: 'rejected' }),
    ]);
    const list = async (args: Parameters<typeof candidates>[1]) =>
      (await candidates(scope('guest'), args)).items.map((k) => k.id);
    expect(await list({ sort: 'ter' })).toEqual(['k2', 'k1', 'k3']);
    expect(await list({ maxTer: '0.1' })).toEqual(['k2']);
    expect(await list({ maxRisk: 5 })).toEqual(['k1']);
    expect(await list({ excludeRejected: true })).toEqual(['k1', 'k2']);
    expect(await list({ search: ISIN_B.toLowerCase() })).toEqual(['k2']);
    const [first] = (await candidates(scope(), { candidateId: 'k1' })).items;
    expect(first).toMatchObject({
      terPercent: '0.2',
      perf1yPercent: null,
      heldIn: [{ productId: 'A', name: 'Produkt A' }],
    });
    expect((await candidates(scope('owner', 't2'))).items).toEqual([]);
  });

  it('odmítne duplicitní ISIN, výkonnost bez data, přepis ceny a smazání titulu s cenami', async () => {
    await apply([candidate('k1', { isin: ISIN_A })]);
    await expect(propose([candidate('k2', { isin: ISIN_A })])).rejects.toThrow('už mezi');
    await expect(propose([candidate('k2', { perf3y: '5' })])).rejects.toThrow('datum');
    await expect(propose([candidate('k2', { isin: 'XX0000000011' })])).rejects.toThrow('ISIN');
    const quote = (price: string, extra = {}) => ({
      kind: 'record_candidate_quote',
      candidateId: 'k1',
      asOf: '2026-02-01',
      price,
      currency: 'EUR',
      sourceRef: 'Burza',
      ...extra,
    });
    await expect(propose([{ ...quote('1'), candidateId: 'neni' }])).rejects.toThrow();
    await apply([quote('10.50')]);
    await expect(propose([quote('11')])).rejects.toThrow('correction');
    await apply([quote('11', { correction: true })]);
    const [k] = (await candidates(scope())).items;
    expect(k!.quotes).toMatchObject([{ price: '11' }]);
    await expect(propose([{ kind: 'remove_candidate', candidateId: 'k1' }])).rejects.toThrow(
      'ceny',
    );
    const removed = await apply([
      { kind: 'remove_candidate_quote', quoteId: k!.quotes[0]!.id },
      { kind: 'remove_candidate', candidateId: 'k1' },
    ]);
    expect((await candidates(scope())).items).toEqual([]);
    await decideApproved(scope(), removed, 'owner', 'revert');
    expect((await candidates(scope())).items[0]!.quotes).toHaveLength(1);
  });

  it('stránka: přidání, cena, porovnání a detail; zápis jen vlastník', async () => {
    const empty = await get('/prilezitosti');
    expect(empty.status).toBe(200);
    expect(await empty.text()).toContain('Zatím nesledujete');
    const form = {
      nazev: 'Fond <i>',
      typ: 'etf',
      mena: 'eur',
      stav: 'watch',
      isin: ISIN_A,
      ter: '0,2',
      v1: '-1,5',
      v_datum: '2026-01-31',
      zdroj: 'KID',
      datum_zdroje: '2026-01-01',
    };
    expect((await post('/prilezitosti', form, guestCookie)).status).toBe(403);
    expect((await post('/prilezitosti', { ...form, isin: 'X' })).status).toBe(400);
    const created = proposedId(await post('/prilezitosti', form));
    const preview = await (
      await app.request(`https://app.test/t/t1/zmeny/${created}`, { headers: { cookie } }, env)
    ).text();
    expect(preview).toContain('Sledovaná investiční možnost');
    expect(preview).toContain('Stav sledování');
    await decideApproved(scope(), created, 'owner', 'apply');
    const { id } = (await candidates(scope())).items[0]!;
    for (const [datum, cena] of [
      ['2026-01-01', '10'],
      ['2026-06-01', '12'],
    ] as const)
      await decideApproved(
        scope(),
        proposedId(
          await post(`/prilezitosti/${id}/cena`, { datum, cena, mena: 'EUR', zdroj: 'Burza' }),
        ),
        'owner',
        'apply',
      );
    const detail = await (await get(`/prilezitosti/${id}`)).text();
    expect(detail).toContain('Fond &#60;i&#62;');
    expect(detail).not.toContain('Fond <i>');
    expect(detail).toContain('+20,00');
    expect(detail).toContain('Cena za kus v EUR');
    const guestDetail = await (await get(`/prilezitosti/${id}`, guestCookie)).text();
    expect(guestDetail).not.toContain('Upravit údaje');
    expect((await get('/prilezitosti/neni')).status).toBe(404);

    await apply([candidate('k2')]);
    expect((await get(`/prilezitosti/porovnani?id=${id}`)).status).toBe(400);
    const compare = await get(`/prilezitosti/porovnani?id=${id}&id=k2`);
    expect(compare.status).toBe(200);
    expect(await compare.text()).toContain('Titul k2');
    expect(await (await get('/prilezitosti?ter=0,3')).text()).not.toContain('Titul k2');
    expect((await get('/prilezitosti?ter=abc')).status).toBe(200);
    const quoteId = (await candidates(scope(), { candidateId: id })).items[0]!.quotes[0]!.id;
    const unconfirmed = await post(`/prilezitosti/${id}/cena/smazat`, { cena: quoteId });
    expect(unconfirmed.headers.get('location') ?? '').not.toContain('/zmeny/');
    proposedId(await post(`/prilezitosti/${id}/cena/smazat`, { cena: quoteId, potvrzeno: '1' }));
  });
});
