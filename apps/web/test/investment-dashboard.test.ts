import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { TenantScope } from '../src/tenancy';
import { proposeInvestment } from '../src/investments/domain';
import { decideApproved } from '../src/mcp/approved-changes';
import { investmentReturns } from '../src/investments/returns';
import {
  composition,
  depositBars,
  flowsState,
  monthGrid,
  portfolioBoundary,
  primaryAggregate,
  portfolioTimeline,
  productTimeline,
  valueSummary,
  type ProductMeta,
  type ProductResult,
} from '../src/investments/dashboard';
import {
  flowsUnknownText,
  money,
  timeChart,
  timelineSection,
  twrLabel,
  xirrLabel,
} from '../src/investments/dashboard-view';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';

// ---------------------------------------------------------------------------------------------
// Čisté funkce nad syntetickým výstupem RFIN-31

type Point = { date: string; valueMinor: number | null };
const fake = (
  id: string,
  points: Point[],
  opts: {
    flows?: { date: string; amountMinor: number; kind: string; counterProductId?: string | null }[];
    status?: 'known' | 'incomplete';
    currency?: string;
    closedAt?: string | null;
    costs?: { date: string; amountMinor: number }[];
  } = {},
) =>
  ({
    productId: id,
    name: `Produkt ${id}`,
    currency: opts.currency ?? 'CZK',
    closedAt: opts.closedAt ?? null,
    status: opts.status ?? 'known',
    reasons: opts.status === 'incomplete' ? ['unverified_or_incomplete_flows'] : [],
    beforeFees: { reconstruction: 'full' },
    series: {
      points: points.map((p) =>
        p.valueMinor === null
          ? { date: p.date, valueMinor: null, gap: true, reason: 'snapshot_conflict' }
          : { ...p, gap: false },
      ),
      flowsComplete: opts.status !== 'incomplete',
      flows: (opts.flows ?? []).map((f) => ({
        productId: id,
        counterProductId: f.counterProductId ?? null,
        ...f,
      })),
      costs: {
        window: null,
        actual: [],
        estimates: [],
        coverage: opts.costs
          ? { state: 'partial', actualCoverage: 'partial', hasUnknown: false, needsReview: false }
          : { state: 'none', actualCoverage: 'none', hasUnknown: false, needsReview: false },
        countedActual: (opts.costs ?? []).map((c) => ({
          ...c,
          currency: opts.currency ?? 'CZK',
          feeType: 'management',
        })),
      },
    },
  }) as unknown as ProductResult;

describe('přehled investic – formát a stavy', () => {
  it('jednotky Kč/měna a neznámé stavy nejsou nula', () => {
    expect(money(123456, 'CZK').replace(/\u00a0/g, ' ')).toBe('1 234,56 Kč');
    expect(money(-500, 'EUR')).toBe('−5,00 EUR');
    expect(xirrLabel({ status: 'ok', annualRate: 0.1 } as never)).toBe('10,00 % p.a.');
    expect(xirrLabel({ status: 'undefined', annualRate: null } as never)).toBe(
      'Nedostupné – nedefinováno (toky jen jednoho znaménka)',
    );
    expect(
      twrLabel({ status: 'unavailable', reason: 'valuations_not_simultaneous' } as never),
    ).toBe('Nedostupné – ocenění produktů nejsou ze stejných dnů');
    expect(flowsUnknownText({ state: 'no_flows', productIds: ['A'] }, 3)).toBe(
      'Neznámé – chybí spárované platby (1 z 3 produktů)',
    );
    expect(flowsUnknownText({ state: 'incomplete', reasons: ['missing_end_valuation'] })).toBe(
      'Neznámé – neúplná data – chybí koncové ocenění',
    );
  });

  it('stav plateb: produkt bez jediné platby dává neznámé vklady i výnos', () => {
    const a = fake('A', [{ date: '2025-01-31', valueMinor: 100 }]);
    expect(flowsState([a], new Map())).toEqual({ state: 'no_flows', productIds: ['A'] });
    expect(flowsState([a], new Map([['A', 2]]))).toEqual({ state: 'known' });
    expect(
      flowsState([fake('B', [], { status: 'incomplete' })], new Map([['B', 1]])),
    ).toMatchObject({ state: 'incomplete', reasons: ['unverified_or_incomplete_flows'] });
  });
});

describe('přehled investic – časová řada', () => {
  it('produkt: body jen ve dnech snímků, rozpor je mezera, vklad zvyšuje vloženo, ne přírůstek', () => {
    const p = fake(
      'A',
      [
        { date: '2025-01-31', valueMinor: 100000 },
        { date: '2025-02-28', valueMinor: null },
        { date: '2025-03-31', valueMinor: 160000 },
      ],
      {
        flows: [{ date: '2025-03-10', amountMinor: -50000, kind: 'contribution' }],
        costs: [{ date: '2025-03-31', amountMinor: 700 }],
      },
    );
    const t = productTimeline(p, true);
    expect(t.rows.map((r) => r.date)).toEqual(['2025-01-31', '2025-02-28', '2025-03-31']);
    expect(t.rows[1]).toMatchObject({ valueMinor: null, gap: 'snapshot_conflict' });
    expect(t.rows[2]).toMatchObject({
      investedMinor: 150000,
      cumulativeGainMinor: 10000,
      cumulativeCostsMinor: 700,
      interval: {
        from: '2025-01-31',
        valueChangeMinor: 60000,
        netDepositsMinor: 50000,
        gainMinor: 10000,
      },
    });
    // Bez zaznamenaných plateb je vloženo i přírůstek neznámé, hodnota zůstává.
    const unknown = productTimeline(p, false);
    expect(unknown.flowsKnown).toBe(false);
    expect(unknown.rows[2]).toMatchObject({
      valueMinor: 160000,
      investedMinor: null,
      cumulativeGainMinor: null,
      interval: { valueChangeMinor: 60000, gainMinor: null },
    });
    // Mezera přeruší čáru grafu: dva oddělené body bez spojnice.
    const svg = timeChart({
      id: 't',
      title: 'Test',
      desc: 'Popis',
      currency: 'CZK',
      series: [
        {
          name: 'Hodnota',
          cls: 'iv-value',
          points: t.rows.map((r) => ({ date: r.date, value: r.valueMinor })),
        },
      ],
    });
    expect(svg).toContain('role="img"');
    expect(svg).toContain('<title id="t-t">Test</title><desc id="t-d">Popis</desc>');
    expect(svg).not.toContain('class="iv-line');
    expect(svg.match(/<circle/g)).toHaveLength(2);
  });

  it('portfolio: nesoučasné snímky označí, zastaralý produkt v měsíci je mezera, výnosy neprůměruje', () => {
    const a = fake(
      'A',
      [
        { date: '2025-01-31', valueMinor: 100000 },
        { date: '2025-02-28', valueMinor: 110000 },
        { date: '2025-03-31', valueMinor: 120000 },
        { date: '2025-04-30', valueMinor: 125000 },
      ],
      { flows: [{ date: '2025-03-15', amountMinor: 5000, kind: 'payout' }] },
    );
    const b = fake('B', [
      { date: '2025-01-01', valueMinor: 1000 },
      { date: '2025-01-30', valueMinor: 1000 },
      { date: '2025-04-30', valueMinor: 3000 },
    ]);
    const aggregate = {
      currency: 'CZK',
      status: 'known',
      seriesFlows: [
        {
          date: '2025-03-15',
          amountMinor: 5000,
          kind: 'payout',
          productId: 'A',
          counterProductId: null,
        },
      ],
    } as never;
    const t = portfolioTimeline([a, b], aggregate, { state: 'known' });
    expect(t.rows.map((r) => r.gap)).toEqual([null, null, 'missing_product_snapshot', null]);
    expect(t.rows[0]).toMatchObject({
      date: '2025-01-31',
      oldestDate: '2025-01-30',
      simultaneous: false,
      valueMinor: 101000,
      investedMinor: 101000,
      cumulativeGainMinor: 0,
    });
    // Únor: B jen posledním známým snímkem z 30. 1. (29 dní), označeno; březen: B 60 dní staré při
    // obvyklém odstupu 29 dní = mezera.
    expect(t.rows[1]).toMatchObject({
      valueMinor: 111000,
      oldestDate: '2025-01-30',
      simultaneous: false,
    });
    // Přírůstek ze sečtených hodnot a toků: 128000 − 101000 + výplata 5000; žádný průměr procent.
    expect(t.rows[3]).toMatchObject({
      simultaneous: true,
      valueMinor: 128000,
      cumulativeGainMinor: 32000,
      interval: {
        from: '2025-02-28',
        valueChangeMinor: 17000,
        payoutsMinor: 5000,
        gainMinor: 22000,
      },
    });
    // Čtvrtletní produkt: snímek starý do jeho obvyklého odstupu není mezera, jen označený starší bod.
    const q = fake('Q', [
      { date: '2025-01-31', valueMinor: 500 },
      { date: '2025-04-30', valueMinor: 600 },
    ]);
    const withQuarterly = portfolioTimeline([a, q], undefined, { state: 'known' });
    expect(withQuarterly.rows.map((r) => [r.gap, r.oldestDate])).toEqual([
      [null, '2025-01-31'],
      [null, '2025-01-31'],
      [null, '2025-01-31'],
      [null, '2025-04-30'],
    ]);
    // Neznámé platby: hodnota ano, vloženo a přírůstek ne.
    const noFlows = portfolioTimeline([a, b], aggregate, { state: 'no_flows', productIds: ['B'] });
    expect(noFlows.flowsKnown).toBe(false);
    expect(noFlows.rows[3]).toMatchObject({ valueMinor: 128000, cumulativeGainMinor: null });
  });

  const monthly = (
    id: string,
    values: [string, number | null][],
    opts: Parameters<typeof fake>[2] = {},
  ) =>
    fake(
      id,
      values.map(([date, valueMinor]) => ({ date, valueMinor })),
      opts,
    );
  const knownAggregate = (seriesFlows: unknown[] = []) =>
    ({ currency: 'CZK', status: 'known', seriesFlows }) as never;

  it('uzavřený produkt bez nulového snímku vypadne jako změna složení, ne syntetická nula', () => {
    const b = monthly('B', [
      ['2025-01-31', 1000],
      ['2025-02-28', 1000],
      ['2025-03-31', 1000],
    ]);
    const closed = monthly('A', [['2025-01-31', 100000]], { closedAt: '2025-01-31' });
    const t = portfolioTimeline([closed, b], knownAggregate(), { state: 'known' });
    expect(t.rows.map((r) => [r.gap, r.valueMinor, r.segmentStart])).toEqual([
      [null, 101000, false],
      [null, 1000, true],
      [null, 1000, false],
    ]);
    expect(t.exits).toEqual([
      { month: '2025-02', products: [{ productId: 'A', lastDate: '2025-01-31' }] },
    ]);
    // Přechod přes změnu složení nemá vklady ani přírůstek; nový úsek začíná na 1000.
    expect(t.rows[1]).toMatchObject({
      investedMinor: 1000,
      cumulativeGainMinor: 0,
      interval: { valueChangeMinor: -100000, gainMinor: null, unavailable: 'composition_change' },
    });
    expect(t.rows[2]!.interval).toMatchObject({ gainMinor: 0 });
    expect(t.rows[2]!.interval!.unavailable).toBeUndefined();
    // S doloženým nulovým snímkem při uzavření platí nula dál a výběr nedělá fiktivní ztrátu.
    const withdrawal = {
      date: '2025-02-05',
      amountMinor: 100000,
      kind: 'withdrawal',
      productId: 'A',
      counterProductId: null,
    };
    const zero = monthly(
      'A',
      [
        ['2025-01-31', 100000],
        ['2025-02-05', 0],
      ],
      { closedAt: '2025-02-05', flows: [withdrawal] },
    );
    const z = portfolioTimeline([zero, b], knownAggregate([withdrawal]), { state: 'known' });
    expect(z.rows.map((r) => [r.gap, r.valueMinor, r.cumulativeGainMinor])).toEqual([
      [null, 101000, 0],
      [null, 1000, 0],
      [null, 1000, 0],
    ]);
  });

  it('produkční tvar: 31 produktů, 2+3+2 ukončené – žádná mezera, 3 změny složení', () => {
    const dates = [
      '2024-01-02',
      '2024-02-01',
      '2024-03-30',
      '2024-05-02',
      '2024-06-28',
      '2024-08-01',
      '2024-09-30',
      '2024-12-03',
      '2025-01-31',
      '2025-03-03',
      '2025-04-30',
      '2025-06-02',
      '2025-07-31',
      '2025-09-01',
      '2025-10-31',
      '2025-12-01',
      '2026-01-30',
      '2026-03-02',
      '2026-04-30',
      '2026-06-01',
      '2026-08-03',
      '2026-10-01',
      '2026-11-13',
    ];
    const product = (id: string, until: string, value: number) =>
      fake(
        id,
        dates.filter((d) => d <= until).map((date) => ({ date, valueMinor: value })),
      );
    const full = Array.from({ length: 24 }, (_, i) => product(`F${i}`, '2026-12-31', 1000));
    const old = ['O1', 'O2'].map((id) => product(id, '2024-03-30', 500));
    const mid = ['M1', 'M2', 'M3'].map((id) => product(id, '2025-12-01', 300));
    const zero = ['Z1', 'Z2'].map((id) => product(id, '2024-12-03', 0));
    const all = [...full, ...old, ...mid, ...zero];
    const t = portfolioTimeline(all, undefined, { state: 'no_flows', productIds: [] });
    expect(t.rows).toHaveLength(23);
    expect(t.rows.filter((r) => r.gap)).toEqual([]);
    expect(t.rows.filter((r) => r.segmentStart).map((r) => r.date)).toEqual([
      '2024-06-28',
      '2025-03-03',
      '2026-03-02',
    ]);
    expect(t.exits.map((e) => [e.month, e.products.map((p) => p.productId)])).toEqual([
      ['2024-06', ['O1', 'O2']],
      ['2025-03', ['Z1', 'Z2']],
      ['2026-03', ['M1', 'M2', 'M3']],
    ]);
    expect(t.exits[2]!.products[0]!.lastDate).toBe('2025-12-01');
    expect(t.rows.at(-1)!.valueMinor).toBe(24000);
    // Karta Hodnota sčítá jen produkty, které neskončily; ukončené se vypíšou zvlášť.
    const [v] = valueSummary(all);
    expect(v).toMatchObject({ valueMinor: 24000, valuedProducts: 24 });
    expect(v!.ended.map((e) => e.productId).sort()).toEqual([
      'M1',
      'M2',
      'M3',
      'O1',
      'O2',
      'Z1',
      'Z2',
    ]);
    // Graf: čára hodnoty se na změně složení přeruší a pod grafem je poznámka.
    const html = timelineSection({
      id: 'p',
      timeline: t,
      heading: 'Portfolio',
      unknownFlows: 'neznámé',
      names: new Map(all.map((p) => [p.productId, `Produkt ${p.productId}`])),
    });
    expect(html).toContain('Od 03/2026 bez Produkt M1 (poslední ocenění 01. 12. 2025)');
    expect(html).toContain('class="iv-break"');
    expect(html.match(/<path d="[^"]*" class="iv-line iv-value"/)![0].match(/M/g)).toHaveLength(4);
  });

  it('dočasně chybějící produkt s pozdějším snímkem zůstává mezerou', () => {
    const a = monthly('A', [
      ['2025-01-31', 100],
      ['2025-02-28', 100],
      ['2025-03-31', 100],
      ['2025-04-30', 100],
      ['2025-05-30', 100],
      ['2025-06-30', 100],
    ]);
    // B má obvyklý měsíční odstup; v květnu je poslední snímek 60 dní starý, ale v červnu přijde další.
    const b = monthly('B', [
      ['2025-01-31', 10],
      ['2025-02-28', 10],
      ['2025-03-31', 10],
      ['2025-06-30', 10],
    ]);
    const t = portfolioTimeline([a, b], undefined, { state: 'no_flows', productIds: [] });
    expect(t.rows.map((r) => r.gap)).toEqual([
      null,
      null,
      null,
      null,
      'missing_product_snapshot',
      null,
    ]);
    expect(t.exits).toEqual([]);
    expect(t.rows.some((r) => r.segmentStart)).toBe(false);
    expect(valueSummary([a, b])[0]!.ended).toEqual([]);
  });

  it('dluhopis drží jmenovitou hodnotu do dalšího snímku; bez toho je mezera', () => {
    const a = monthly('A', [
      ['2025-01-31', 100],
      ['2025-02-28', 100],
      ['2025-03-31', 100],
      ['2025-04-30', 100],
      ['2025-05-30', 100],
      ['2025-06-30', 100],
    ]);
    const bond = monthly('D', [
      ['2025-01-15', 30],
      ['2025-01-25', 30],
      ['2025-06-20', 21],
    ]);
    const flows = { state: 'no_flows' as const, productIds: [] as string[] };
    const held = portfolioTimeline([a, bond], undefined, flows, new Set(['D']));
    expect(held.rows.map((r) => r.gap)).toEqual([null, null, null, null, null, null]);
    expect(held.rows.map((r) => r.valueMinor)).toEqual([130, 130, 130, 130, 130, 121]);
    const plain = portfolioTimeline([a, bond], undefined, flows);
    expect(plain.rows.some((r) => r.gap === 'missing_product_snapshot')).toBe(true);
  });

  it('sloupce vklady + přírůstek: známé vklady rozdělí, ostatní produkty šedě, výška = celek', () => {
    const k = monthly('K', [
      ['2025-01-31', 1000],
      ['2025-02-28', 1100],
      ['2025-03-31', 1300],
    ]);
    const o = monthly('O', [
      ['2025-02-28', 500],
      ['2025-03-31', 500],
    ]);
    const flow = {
      date: '2025-02-10',
      amountMinor: -100,
      kind: 'contribution',
      productId: 'K',
      counterProductId: null,
    };
    const noFlows = { state: 'no_flows' as const, productIds: ['O'] };
    const full = portfolioTimeline([k, o], knownAggregate([flow]), noFlows);
    expect(full.flowsKnown).toBe(false);
    const grid = monthGrid([k, o]);
    const known = portfolioTimeline(
      [k],
      knownAggregate([flow]),
      { state: 'known' },
      new Set(),
      grid,
    );
    const other = portfolioTimeline([o], undefined, noFlows, new Set(), grid);
    expect(other.rows.map((r) => r.date)).toEqual(['2025-02-28', '2025-03-31']);
    const bars = depositBars(full, known, other);
    expect(
      bars.map((b) => [b.valueMinor, b.investedMinor, b.knownValueMinor, b.otherMinor]),
    ).toEqual([
      [1000, 1000, 1000, 0],
      [1600, 1100, 1100, 500],
      [1800, 1100, 1300, 500],
    ]);
    // Bez dílčích řad je celá hodnota šedá, nic se nedopočítává.
    expect(depositBars(full, null, full).map((b) => [b.investedMinor, b.otherMinor])).toEqual([
      [null, 1000],
      [null, 1600],
      [null, 1800],
    ]);
    const html = timelineSection({
      id: 't',
      timeline: full,
      heading: 'Portfolio',
      unknownFlows: 'neznámé',
      names: new Map(),
      bars,
      plans: [
        { date: '2025-02-15', label: 'plán K' },
        { date: '2026-01-15', label: 'mimo období' },
      ],
    });
    expect(html).toContain('vklady a přírůstek');
    expect(html.match(/class="iv-plan"/g)).toHaveLength(1);
    expect(html).toContain('Plánovaný vklad');
    expect(html).toContain('class="iv-bar iv-invested"');
    expect(html).toContain('class="iv-bar iv-gain"');
    expect(html).toContain('class="iv-bar iv-other"');
    expect(html).toContain('Produkty bez známých vkladů');
    expect(html).not.toContain('style=');
  });

  it('sloupce: dluhopis se známými vklady a řidšími snímky drží rozdělení i v měsících bez snímku', () => {
    const bond = monthly('D', [
      ['2025-01-15', 1000],
      ['2025-04-15', 1000],
    ]);
    const o = monthly('O', [
      ['2025-01-31', 500],
      ['2025-02-28', 500],
      ['2025-03-31', 500],
      ['2025-04-30', 500],
    ]);
    const holds = new Set(['D']);
    const noFlows = { state: 'no_flows' as const, productIds: ['O'] };
    const full = portfolioTimeline([bond, o], knownAggregate(), noFlows, holds);
    const grid = monthGrid([bond, o]);
    const known = portfolioTimeline([bond], knownAggregate(), { state: 'known' }, holds, grid);
    expect(known.rows.map((r) => [r.month, r.date])).toEqual([
      ['2025-01', '2025-01-15'],
      ['2025-02', '2025-01-15'],
      ['2025-03', '2025-01-15'],
      ['2025-04', '2025-04-15'],
    ]);
    const other = portfolioTimeline([o], undefined, noFlows, holds, grid);
    const bars = depositBars(full, known, other);
    expect(bars.map((b) => [b.investedMinor, b.knownValueMinor, b.otherMinor])).toEqual([
      [1000, 1000, 500],
      [1000, 1000, 500],
      [1000, 1000, 500],
      [1000, 1000, 500],
    ]);
  });

  it('sloupce: po skončení produktu bez známých vkladů zůstane rozdělení přeživších', () => {
    const k = monthly('K', [
      ['2025-01-31', 1000],
      ['2025-02-28', 1000],
      ['2025-03-31', 1000],
    ]);
    const u = monthly('U', [['2025-01-31', 300]], { closedAt: '2025-01-31' });
    const noFlows = { state: 'no_flows' as const, productIds: ['U'] };
    const full = portfolioTimeline([k, u], knownAggregate(), noFlows);
    const grid = monthGrid([k, u]);
    const known = portfolioTimeline([k], knownAggregate(), { state: 'known' }, new Set(), grid);
    const other = portfolioTimeline([u], undefined, noFlows, new Set(), grid);
    expect(other.rows.map((r) => r.month)).toEqual(['2025-01']);
    expect(
      depositBars(full, known, other).map((b) => [b.valueMinor, b.investedMinor, b.otherMinor]),
    ).toEqual([
      [1300, 1000, 300],
      [1000, 1000, 0],
      [1000, 1000, 0],
    ]);
  });

  it('agregát v primární měně: bez přepočtu je to agregát té měny, jinak neznámý', () => {
    const czk = { currency: 'CZK', status: 'known' };
    const eur = { currency: 'EUR', status: 'known' };
    const p = (byCurrency: unknown[], combinedPrimary: unknown = null) =>
      ({ byCurrency, combinedCzk: null, combinedPrimary }) as never;
    expect(primaryAggregate(p([czk]), 'CZK')).toBe(czk);
    expect(primaryAggregate(p([eur]), 'CZK')).toBeUndefined();
    expect(primaryAggregate(p([czk, eur]), 'CZK')).toBeUndefined();
    const combined = { currency: 'CZK', status: 'known' };
    expect(primaryAggregate(p([czk, eur], combined), 'CZK')).toBe(combined);
  });

  it('souhrn hodnoty počítá otevřený dluhopis se starým snímkem stejně jako graf', () => {
    const fund = monthly('A', [
      ['2025-01-31', 100],
      ['2025-02-28', 100],
      ['2025-03-31', 100],
      ['2025-04-30', 100],
    ]);
    const bond = monthly('D', [['2025-01-15', 30]]);
    const [held] = valueSummary([fund, bond], undefined, new Set(['D']));
    expect(held!.valueMinor).toBe(130);
    expect(held!.ended).toEqual([]);
    const [plain] = valueSummary([fund, bond]);
    expect(plain!.valueMinor).toBe(100);
  });

  it('sporný první snímek je mezera, ne vynechaný produkt ani bod bez data', () => {
    const only = monthly('A', [
      ['2025-01-31', null],
      ['2025-02-28', 100],
    ]);
    const t = portfolioTimeline([only], undefined, { state: 'no_flows', productIds: [] });
    expect(t.rows.map((r) => [r.date, r.gap, r.valueMinor])).toEqual([
      ['2025-01-01', 'snapshot_conflict', null],
      ['2025-02-28', null, 100],
    ]);
    const other = monthly('B', [
      ['2025-01-31', 5],
      ['2025-02-28', 5],
    ]);
    const both = portfolioTimeline([only, other], undefined, { state: 'no_flows', productIds: [] });
    expect(both.rows.map((r) => [r.gap, r.valueMinor])).toEqual([
      ['snapshot_conflict', null],
      [null, 105],
    ]);
    expect(both.rows.every((r) => r.gap !== null || typeof r.date === 'string')).toBe(true);
    const html = timelineSection({
      id: 'c',
      timeline: t,
      heading: 'Portfolio',
      unknownFlows: 'neznámé',
      names: new Map(),
    });
    expect(html).not.toContain('NaN');
  });

  it('náklad jen v procentech bez částky: křivka nákladů není známá, ne nula', () => {
    const p = monthly('A', [
      ['2025-01-31', 100],
      ['2025-02-28', 100],
    ]);
    const costs = (p as unknown as { series: { costs: Record<string, unknown> } }).series.costs;
    costs.coverage = {
      state: 'full',
      actualCoverage: 'full',
      hasUnknown: false,
      needsReview: false,
    };
    costs.actual = [
      {
        currency: 'CZK',
        totalExTaxMinor: 0,
        taxMinor: 0,
        alreadyInValueMinor: 0,
        paidOutsideMinor: 0,
        amountsComplete: false,
      },
    ];
    const product = productTimeline(p, false);
    expect(product.costsKnown).toBe(false);
    expect(product.rows.map((r) => r.cumulativeCostsMinor)).toEqual([null, null]);
    const portfolio = portfolioTimeline([p], undefined, { state: 'no_flows', productIds: [] });
    expect(portfolio.costsKnown).toBe(false);
    expect(portfolio.rows.map((r) => r.cumulativeCostsMinor)).toEqual([null, null]);
  });

  it('nový úsek: výchozí stav až v bodě bez interního převodu mezi snímky', () => {
    // A končí v březnu; B je k 31. 3., C k 10. 3. a C 15. 3. převede 100 na B.
    const a = monthly(
      'A',
      [
        ['2025-01-31', 50],
        ['2025-02-28', 50],
      ],
      { closedAt: '2025-03-01' },
    );
    const b = monthly(
      'B',
      [
        ['2025-01-31', 100],
        ['2025-02-28', 100],
        ['2025-03-31', 200],
        ['2025-04-30', 200],
      ],
      {
        flows: [
          { date: '2025-03-15', amountMinor: -100, kind: 'internal_in', counterProductId: 'C' },
        ],
      },
    );
    const c = monthly(
      'C',
      [
        ['2025-01-31', 100],
        ['2025-02-28', 100],
        ['2025-03-10', 100],
        ['2025-04-30', 0],
      ],
      {
        flows: [
          { date: '2025-03-15', amountMinor: 100, kind: 'internal_out', counterProductId: 'B' },
        ],
      },
    );
    const t = portfolioTimeline([a, b, c], knownAggregate(), { state: 'known' });
    expect(t.rows.map((r) => [r.segmentStart, r.valueMinor])).toEqual([
      [false, 250],
      [false, 250],
      [true, 300],
      [false, 200],
    ]);
    // Březen: složení se změnilo, ale snímky leží na opačných stranách převodu – výchozí stav zatím není.
    expect(t.rows[2]).toMatchObject({
      investedMinor: null,
      cumulativeGainMinor: null,
      flowsUnavailable: 'internal_transfer_split',
    });
    // Duben: výchozí stav 200, žádná fiktivní ztráta 100.
    expect(t.rows[3]).toMatchObject({
      investedMinor: 200,
      cumulativeGainMinor: 0,
      flowsUnavailable: null,
    });
    expect(t.rows[3]!.interval!.gainMinor).toBeNull();
  });

  it('náklad v jiné měně než produkt: křivka nákladů nedostupná, ne nula', () => {
    const p = monthly(
      'A',
      [
        ['2025-01-31', 100],
        ['2025-02-28', 100],
      ],
      { costs: [{ date: '2025-02-28', amountMinor: 50 }] },
    );
    const costs = (p as unknown as { series: { costs: Record<string, unknown> } }).series.costs;
    costs.coverage = {
      state: 'full',
      actualCoverage: 'full',
      hasUnknown: false,
      needsReview: false,
    };
    costs.actual = [
      {
        currency: 'EUR',
        totalExTaxMinor: 50,
        taxMinor: 0,
        alreadyInValueMinor: 50,
        paidOutsideMinor: 0,
        amountsComplete: true,
      },
    ];
    costs.countedActual = [
      { date: '2025-02-28', amountMinor: 50, currency: 'EUR', feeType: 'management' },
    ];
    const product = productTimeline(p, false);
    expect(product).toMatchObject({ costsKnown: false, costsUnavailable: 'other_currency' });
    expect(product.rows.map((r) => r.cumulativeCostsMinor)).toEqual([null, null]);
    const portfolio = portfolioTimeline([p], undefined, { state: 'no_flows', productIds: [] });
    expect(portfolio).toMatchObject({ costsKnown: false, costsUnavailable: 'other_currency' });
    expect(portfolio.rows.map((r) => r.cumulativeCostsMinor)).toEqual([null, null]);
    const html = timelineSection({
      id: 'k',
      timeline: portfolio,
      heading: 'Portfolio',
      unknownFlows: 'neznámé',
      names: new Map(),
    });
    expect(html).toContain('v jiné měně než graf');
    expect(html).not.toContain('iv-key iv-cost');
  });

  it('chybějící či neplatný snímek je mezera; starší platný ho v portfoliu nenahradí', () => {
    const a = fake('A', [
      { date: '2025-01-31', valueMinor: 100 },
      { date: '2025-02-28', valueMinor: 110 },
      { date: '2025-03-31', valueMinor: 120 },
    ]);
    const points = (a as unknown as { series: { points: unknown[] } }).series.points;
    points[1] = { date: '2025-02-28', valueMinor: null, gap: true, reason: 'snapshot_missing' };
    const product = productTimeline(a, false);
    expect(product.rows.map((r) => [r.gap, r.valueMinor])).toEqual([
      [null, 100],
      ['snapshot_missing', null],
      [null, 120],
    ]);
    const b = monthly('B', [
      ['2025-01-31', 5],
      ['2025-02-28', 5],
      ['2025-03-31', 5],
    ]);
    const t = portfolioTimeline([a, b], undefined, { state: 'no_flows', productIds: [] });
    expect(t.rows.map((r) => [r.gap, r.valueMinor])).toEqual([
      [null, 105],
      ['snapshot_missing', null],
      [null, 125],
    ]);
    points[1] = { date: '2025-02-28', valueMinor: null, gap: true, reason: 'snapshot_invalid' };
    expect(
      portfolioTimeline([a, b], undefined, { state: 'no_flows', productIds: [] }).rows[1]!.gap,
    ).toBe('snapshot_invalid');
  });

  it('sporný potřebný snímek dělá mezeru a starší hodnota ho nenahradí', () => {
    const a = monthly('A', [
      ['2025-01-31', 100],
      ['2025-02-28', null],
      ['2025-03-31', 120],
    ]);
    const b = monthly('B', [
      ['2025-01-31', 50],
      ['2025-02-28', 50],
      ['2025-03-31', 50],
    ]);
    const t = portfolioTimeline([a, b], knownAggregate(), { state: 'known' });
    expect(t.rows.map((r) => [r.gap, r.valueMinor])).toEqual([
      [null, 150],
      ['snapshot_conflict', null],
      [null, 170],
    ]);
    // Graf čáru přes sporný měsíc nespojí.
    const svg = timeChart({
      id: 'c',
      title: 'T',
      desc: 'D',
      currency: 'CZK',
      series: [
        {
          name: 'Hodnota',
          cls: 'iv-value',
          points: t.rows.map((r) => ({ date: r.date, value: r.valueMinor })),
        },
      ],
    });
    expect(svg).not.toContain('class="iv-line');
  });

  it('snímky na opačných stranách interního převodu: hodnota ano, přírůstek nedostupný', () => {
    // A i B po 100, převod 100 A→B 15. 2.; A má 28. 2. hodnotu 0, B 10. 2. ještě 100.
    const a = monthly(
      'A',
      [
        ['2025-01-31', 100],
        ['2025-02-28', 0],
        ['2025-03-31', 0],
      ],
      {
        flows: [
          { date: '2025-02-15', amountMinor: 100, kind: 'internal_out', counterProductId: 'B' },
        ],
      },
    );
    const b = monthly(
      'B',
      [
        ['2025-01-31', 100],
        ['2025-02-10', 100],
        ['2025-03-31', 200],
      ],
      {
        flows: [
          { date: '2025-02-15', amountMinor: -100, kind: 'internal_in', counterProductId: 'A' },
        ],
      },
    );
    // RFIN-31 převod mezi vybranými produkty v agregátu vynechá.
    const t = portfolioTimeline([a, b], knownAggregate([]), { state: 'known' });
    expect(t.rows[1]).toMatchObject({
      valueMinor: 100,
      flowsUnavailable: 'internal_transfer_split',
      investedMinor: null,
      cumulativeGainMinor: null,
      interval: { valueChangeMinor: -100, gainMinor: null },
    });
    // Březen: oba snímky po převodu – bez fiktivní ztráty v únoru a zisku v březnu.
    expect(t.rows[2]).toMatchObject({
      valueMinor: 200,
      flowsUnavailable: null,
      cumulativeGainMinor: 0,
      investedMinor: 200,
      interval: { gainMinor: null },
    });
  });

  it('souhrn hodnot přizná stáří a produkty bez ocenění; složení nesčítá měny', () => {
    const a = fake('A', [{ date: '2025-03-31', valueMinor: 30000 }]);
    const b = fake('B', [{ date: '2025-02-28', valueMinor: 10000 }]);
    const e = fake('E', [{ date: '2025-03-31', valueMinor: 500 }], { currency: 'EUR' });
    const c = fake('C', []);
    expect(valueSummary([a, b, c, e])).toEqual([
      {
        currency: 'CZK',
        valueMinor: 40000,
        oldestDate: '2025-02-28',
        newestDate: '2025-03-31',
        valuedProducts: 2,
        withoutValuation: ['C'],
        ended: [],
      },
      {
        currency: 'EUR',
        valueMinor: 500,
        oldestDate: '2025-03-31',
        newestDate: '2025-03-31',
        valuedProducts: 1,
        withoutValuation: [],
        ended: [],
      },
    ]);
    const meta = new Map<string, ProductMeta>(
      ['A', 'B', 'C', 'E'].map((id) => [
        id,
        {
          id,
          name: `Produkt ${id}`,
          platform: id === 'A' ? 'Platforma 1' : 'Platforma 2',
          assetType: 'fund',
          personId: 'p',
          personName: 'Osoba',
          currency: id === 'E' ? 'EUR' : 'CZK',
          closedAt: null,
        },
      ]),
    );
    expect(composition([a, b, c, e], meta, 'platform')).toEqual([
      {
        key: 'Platforma 1',
        label: 'Platforma 1',
        currency: 'CZK',
        valueMinor: 30000,
        share: 0.75,
        products: 1,
      },
      {
        key: 'Platforma 2',
        label: 'Platforma 2',
        currency: 'CZK',
        valueMinor: 10000,
        share: 0.25,
        products: 1,
      },
      {
        key: 'Platforma 2',
        label: 'Platforma 2',
        currency: 'EUR',
        valueMinor: 500,
        share: 1,
        products: 1,
      },
    ]);
  });

  it('filtr určuje hranici portfolia předávanou do výpočtu výnosu', () => {
    const meta: ProductMeta[] = [
      {
        id: 'A',
        name: 'A',
        platform: 'X',
        assetType: 'fund',
        personId: 'p1',
        personName: 'Jedna',
        currency: 'CZK',
        closedAt: null,
      },
      {
        id: 'B',
        name: 'B',
        platform: 'Y',
        assetType: 'stock',
        personId: 'p2',
        personName: 'Dva',
        currency: 'EUR',
        closedAt: null,
      },
      {
        id: 'Z',
        name: 'Z',
        platform: 'X',
        assetType: 'fund',
        personId: 'p1',
        personName: 'Jedna',
        currency: 'CZK',
        closedAt: '2024-06-30',
      },
    ];
    const f = { from: '2025-01-01', to: '2025-12-31' };
    expect(portfolioBoundary(meta, f).productIds).toBeUndefined();
    expect(portfolioBoundary(meta, f).selected.map((m) => m.id)).toEqual(['A', 'B']);
    expect(portfolioBoundary(meta, { ...f, personId: 'p1' }).productIds).toEqual(['A']);
    expect(portfolioBoundary(meta, { ...f, currency: 'EUR' }).productIds).toEqual(['B']);
    expect(portfolioBoundary(meta, { ...f, platform: 'X', assetType: 'stock' }).productIds).toEqual(
      [],
    );
    expect(portfolioBoundary(meta, { ...f, personId: 'p2', productId: 'Z' }).productIds).toEqual([
      'Z',
    ]);

    expect(portfolioBoundary(meta, f).archived.map((m) => m.id)).toEqual(['Z']);
  });

  it('archiv: produkt ukončený v období vypadne z hranice, jen s includeClosed zůstane', () => {
    const product = (id: string, closedAt: string | null) => ({
      id,
      name: id,
      platform: 'X',
      assetType: 'bond',
      personId: 'p1',
      personName: 'Jedna',
      currency: 'CZK',
      closedAt,
    });
    const meta = [product('A', null), product('C', '2025-06-30'), product('L', '2026-03-01')];
    const f = { from: '2025-01-01', to: '2025-12-31' };
    const hidden = portfolioBoundary(meta, f);
    expect(hidden.selected.map((m) => m.id)).toEqual(['A', 'L']);
    expect(hidden.productIds).toEqual(['A', 'L']);
    expect(hidden.archived.map((m) => m.id)).toEqual(['C']);
    const shown = portfolioBoundary(meta, { ...f, includeClosed: true });
    expect(shown.selected.map((m) => m.id)).toEqual(['A', 'C', 'L']);
    expect(shown.productIds).toBeUndefined();
    expect(portfolioBoundary(meta, { ...f, productId: 'C' }).productIds).toEqual(['C']);
    expect(portfolioBoundary(meta, { ...f, assetType: 'fund' }).archived).toEqual([]);
  });
});

// ---------------------------------------------------------------------------------------------
// D1 a stránka

const scope = (
  role: 'owner' | 'guest' = 'owner',
  tenant = 't1',
  modules: string[] | null = role === 'guest' ? ['investments'] : null,
) =>
  new TenantScope(env.DB, {
    tenantId: tenant,
    tenantName: 'Test',
    role,
    modules: modules as never,
  });
async function apply(operations: unknown[]) {
  const id = await proposeInvestment(scope(), 'owner', {
    reason: 'Syntetická evidence přehledu',
    operations,
  });
  await decideApproved(scope(), id, 'owner', 'apply');
}
const product = (
  id: string,
  extra: Partial<{ currency: string; personId: string; platform: string; assetType: string }> = {},
) => ({
  kind: 'set_product',
  productId: id,
  name: `Fond ${id}`,
  platform: extra.platform ?? 'Testovací platforma',
  assetType: extra.assetType ?? 'fund',
  personId: extra.personId ?? 'p1',
  currency: extra.currency ?? 'CZK',
  accountId: 'broker',
});
const snap = (productId: string, asOf: string, valueMinor: number, currency = 'CZK') => ({
  kind: 'record_snapshot',
  productId,
  asOf,
  currency,
  state: 'valid',
  valueMinor,
  sourceRef: `Syntetický výpis ${productId} ${asOf}`,
  sourceDate: asOf,
  origin: 'mcp',
  verification: 'verified',
  verifiedOn: asOf,
});
const flow = (id: string, date: string, amountMinor: number, allocations: unknown[]) => ({
  kind: 'record_flow',
  flowId: id,
  occurredAt: date,
  currency: 'CZK',
  amountMinor,
  sourceRef: `Syntetický výpis, řádek ${id}`,
  sourceDate: date,
  verification: 'verified',
  verifiedOn: date,
  evidenceState: 'complete',
  allocations,
});

async function session(user: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare('INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,?2,?3)')
    .bind(await sha256Hex(token), user, '2999-01-01')
    .run();
  return { cookie: `__Host-session=${token}` };
}
async function page(path: string, headers: Record<string, string>) {
  const res = await app.request(`https://app.test${path}`, { headers }, env);
  return { status: res.status, html: (await res.text()).replace(/\u00a0/g, ' ') };
}
const PERIOD = 'od=2025-01-01&do=2025-12-31';

describe('přehled investic – D1 a stránka', () => {
  let owner: Record<string, string>;
  beforeEach(async () => {
    for (const table of [
      'investment_costs',
      'investment_fee_rates',
      'investment_flows',
      'investment_mapping_rules',
      'investment_plans',
      'valuation_holdings',
      'valuations',
      'investment_products',
      'audit_log',
      'transactions',
      'statements',
      'change_sets',
      'accounts',
      'persons',
      'memberships',
      'tenants',
      'sessions',
      'users',
      'fx_rates',
    ])
      await env.DB.prepare(`DELETE FROM ${table}`).run();
    await env.DB.batch([
      env.DB.prepare(
        "INSERT INTO users(id,email) VALUES('owner','owner@example.com'),('guest','guest@example.com'),('bank','bank@example.com')",
      ),
      env.DB.prepare(
        "INSERT INTO tenants(id,name) VALUES('t1','Syntetická rodina'),('t2','Jiná rodina')",
      ),
      env.DB.prepare(
        `INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL),('t1','guest','guest','["investments"]'),('t1','bank','guest','["transactions"]')`,
      ),
      env.DB.prepare(
        "INSERT INTO persons(id,tenant_id,name) VALUES('p1','t1','Osoba Jedna'),('p2','t1','Osoba Dvě'),('px','t2','Cizí osoba')",
      ),
      env.DB.prepare(
        "INSERT INTO accounts(id,tenant_id,name,number,bank_code,kind,owner_person_id) VALUES('broker','t1','Investiční účet','000000-2222222222','9902','investment','p1'),('foreign-acc','t2','Cizí účet','000000-3333333333','9903','investment','px')",
      ),
      env.DB.prepare(
        "INSERT INTO investment_products(id,tenant_id,name,platform,asset_type,person_id,currency,account_id) VALUES('X','t2','Cizí fond','Jinde','fund','px','CZK','foreign-acc')",
      ),
    ]);
    owner = await session('owner');
  });

  it('prázdné portfolio ukáže vysvětlení, ne nuly', async () => {
    const { status, html } = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    expect(status).toBe(200);
    expect(html).toContain('Zatím není evidovaný žádný investiční produkt.');
    const main = await page('/t/t1/investice', owner);
    expect(main.html).toContain('href="/t/t1/investice/prehled"');
  });

  it('víc osob a měn, interní přesun: filtr osoby ho mění na externí tok', async () => {
    await apply([
      product('A'),
      product('B', { personId: 'p2', platform: 'Jiná platforma' }),
      product('E', { currency: 'EUR', personId: 'p2', assetType: 'stock' }),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-06-30', 90000),
      snap('A', '2025-12-31', 75000),
      snap('B', '2024-12-31', 50000),
      snap('B', '2025-06-30', 60000),
      snap('B', '2025-12-31', 82000),
      snap('E', '2024-12-31', 1000, 'EUR'),
      snap('E', '2025-12-31', 1100, 'EUR'),
      flow('I', '2025-07-02', 30000, [
        { productId: 'A', counterProductId: 'B', kind: 'internal_transfer', amountMinor: 30000 },
      ]),
      flow('D', '2025-03-03', 1000, [
        { productId: 'A', kind: 'principal_deposit', amountMinor: 1000 },
      ]),
      {
        ...flow('DE', '2025-05-05', 100, [
          { productId: 'E', kind: 'principal_deposit', amountMinor: 100 },
        ]),
        currency: 'EUR',
      },
    ]);
    // Hranice portfolia z filtru je stejná jako vstup výpočtu výnosu.
    const both = await investmentReturns(scope(), {
      productIds: ['A', 'B'],
      from: '2025-01-01',
      to: '2025-12-31',
      includeSeries: true,
    });
    const czk = both.portfolio.byCurrency[0]!;
    expect(czk).toMatchObject({
      status: 'known',
      flows: { internalInMinor: 0, internalOutMinor: 0 },
    });
    expect('seriesFlows' in czk && czk.seriesFlows?.map((f) => f.kind)).toEqual(['contribution']);
    // Časová řada skládá jen započtené toky: konečný přírůstek = přírůstek agregátu RFIN-31.
    const timeline = portfolioTimeline(both.products, czk, { state: 'known' });
    expect(timeline.rows.at(-1)).toMatchObject({
      date: '2025-12-31',
      simultaneous: true,
      cumulativeGainMinor: czk.afterFees.gainMinor,
    });
    expect(czk.afterFees.gainMinor).toBe(6000);
    const noRate = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    // Bez kurzu ČNB pro EUR není součet ani přírůstek v Kč známý (ne nula).
    expect(noRate.html).toContain('neúplná data – chybí kurz ČNB');
    expect(noRate.html).toContain('v Kč neznámé (chybí kurz)');

    // Syntetické kurzy ČNB (Kč za euro).
    await env.DB.prepare(
      `INSERT INTO fx_rates (currency, rate_date, czk_per_unit) VALUES
        ('EUR', '2024-12-31', 25), ('EUR', '2025-05-05', 25), ('EUR', '2025-12-31', 24)`,
    ).run();
    const all = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    expect(all.status).toBe(200);
    // Víc měn: jeden celek v primární měně (Kč), žádné bloky ani grafy po měnách.
    expect(all.html).toContain('Celkem v Kč (primární měna domácnosti, 3 produkty)');
    expect(all.html).toContain('Portfolio celkem v Kč');
    expect(all.html).not.toContain('Portfolio v CZK');
    expect(all.html).not.toContain('Portfolio v EUR');
    // 157000 + 1100 × 24 − (150000 + 1000 × 25) − vklady (1000 + 100 × 25) = 4900; přesun A→B se vynechá.
    expect(all.html).toContain('<div class="hero">49,00 Kč</div>');
    expect(all.html).toContain('<div class="hero">1 834,00 Kč</div>');
    expect(all.html).not.toContain('převody z/do produktů mimo výběr');
    expect(all.html).toContain('role="img"');
    expect(all.html).toContain('Data grafu v tabulce');
    expect(all.html).toContain('XIRR');
    expect(all.html).toContain('264,00 Kč<br><span class="muted">11,00 EUR</span>');

    const onlyA = await page(`/t/t1/investice/prehled?${PERIOD}&osoba=p1`, owner);
    expect(onlyA.html).toContain('Portfolio v CZK (1 produkt)');
    expect(onlyA.html).toContain(
      'převody z/do produktů mimo výběr: dovnitř 0,00 Kč, ven 300,00 Kč',
    );
    expect(onlyA.html).not.toContain('Portfolio v EUR');

    const productPage = await page(`/t/t1/investice/prehled?${PERIOD}&produkt=A`, owner);
    expect(productPage.html).toContain('Detail produktu');
    expect(productPage.html).toContain('Přesun mezi produkty (ven): 300,00 Kč');
    expect(productPage.html).toContain('Nákladové zdroje');
  });

  it('bez spárovaných plateb: hodnota v čase ano, vklady a výnos neznámé', async () => {
    await apply([
      product('A'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-06-30', 105000),
      snap('A', '2025-12-31', 110000),
    ]);
    const { html } = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    expect(html).toContain('Platby zatím nejsou spárované.');
    expect(html).toContain('Neznámé – chybí spárované platby');
    expect(html).toContain('1 100,00 Kč');
    expect(html).not.toContain('Počáteční hodnota + čisté vklady</span>');
    // Výsledek RFIN-31 by bez toků ukázal přírůstek 100 Kč; přehled ho bez plateb netvrdí.
    expect(html).not.toContain('<strong>100,00 Kč</strong>');
  });

  it('změna měny produktu s historií se odmítne srozumitelně, ne jako změněný kontext', async () => {
    await apply([product('A'), snap('A', '2025-06-30', 100000)]);
    await expect(apply([product('A', { currency: 'EUR' })])).rejects.toThrow(
      /měnu investičního produktu nejde změnit/,
    );
  });

  it('neplatné období: chyba v layoutu aplikace s hláškou, ne holý text', async () => {
    const owner = await session('owner');
    const res = await app.request(
      'https://app.test/t/t1/investice/prehled?od=x',
      { headers: { ...owner, referer: 'https://app.test/t/t1/investice' } },
      env,
    );
    expect(res.status).toBe(400);
    expect(res.headers.get('content-type')).toMatch(/text\/html/);
    const html = await res.text();
    expect(html).toContain('class="toast toast-error"');
    expect(html).toContain('Neplatné období.');
    expect(html).toContain('href="/t/t1/investice">Zpět');
  });

  it('spořicí účty: jedna položka ze zůstatků výpisů, spoření z tabulek v portfoliu není', async () => {
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO accounts(id,tenant_id,name,number,bank_code,kind,currency,owner_person_id,closed_at) VALUES
          ('s1','t1','Spořicí jedna','000000-4444444444','9904','savings','CZK','p1',NULL),
          ('s2','t1','Spořicí dvě','000000-5555555555','9905','savings','CZK','p2',NULL),
          ('s3','t1','Spořicí bez výpisu','000000-6666666666','9906','savings','CZK','p1',NULL),
          ('s4','t1','Spořicí zrušený','000000-7777777777','9907','savings','CZK','p1','2025-01-31')`,
      ),
      ...[
        ['st1', 's1', '2025-11-30', 500000],
        ['st2', 's1', '2025-12-31', 600000],
        ['st3', 's2', '2025-12-31', 250050],
        ['st4', 's2', '2026-01-31', 999999],
        ['st5', 's4', '2024-12-31', 777700],
      ].map(([id, account, to, closing]) =>
        env.DB.prepare(
          `INSERT INTO statements (id, tenant_id, account_id, r2_key, sha256, source, period_from, period_to,
            opening_balance, closing_balance, status, balance_difference, processed_at)
           VALUES (?1, 't1', ?2, ?1, ?1, 'upload', ?3, ?3, ?4, ?4, 'imported', 0, ?3)`,
        ).bind(id, account, to, closing),
      ),
    ]);
    await apply([
      product('A'),
      product('S', { assetType: 'savings' }),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 110000),
      snap('S', '2024-12-31', 9900000),
      snap('S', '2025-12-31', 9900000),
    ]);
    const { html } = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    expect(html).toContain('Portfolio v CZK (1 produkt)');
    expect(html).toContain('1 100,00 Kč');
    expect(html).not.toContain('99 000,00 Kč');
    expect(html).not.toContain('Fond S');
    // 6 000 + 2 500,50 k 31. 12. 2025; výpis po konci období ani zrušený účet se nepočítá.
    expect(html).toContain('<h2>Spořicí účty</h2>');
    expect(html).toContain('8 500,50 Kč');
    expect(html).toContain('2 z 3 účtů');
    expect(html).toContain('1 bez výpisu (neznámý zůstatek, ne nula');
    expect(html).toContain('href="/t/t1/ucty/s1"');
    expect(html).not.toContain('Spořicí zrušený');
    // Souhrn výše investic: portfolio 1 100 + spořicí účty 8 500,50, s přiznaným účtem bez výpisu.
    expect(html).toContain('Investice celkem včetně spořicích účtů');
    expect(html).toContain('9 600,50 Kč');
    expect(html).toContain('spořicí účty 8 500,50 Kč (2 z 3 účtů)');
    expect(html).toContain('neúplné – známý mezisoučet');
    // S filtrem osoby se úspory celé rodiny k portfoliu nepřičítají.
    const filtered = await page(`/t/t1/investice/prehled?${PERIOD}&osoba=p1`, owner);
    expect(filtered.html).not.toContain('Investice celkem včetně spořicích účtů');
    // Host jen s investicemi bankovní zůstatky nevidí.
    const guest = await page(`/t/t1/investice/prehled?${PERIOD}`, await session('guest'));
    expect(guest.status).toBe(200);
    expect(guest.html).not.toContain('Spořicí účty');
  });

  it('zastaralé a chybějící ocenění, neúplné náklady', async () => {
    await apply([
      product('A'),
      product('B'),
      product('C'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 110000),
      snap('B', '2024-12-31', 100000),
      snap('B', '2025-11-28', 105000),
      flow('DA', '2025-02-02', 100, [
        { productId: 'A', kind: 'principal_deposit', amountMinor: 100 },
      ]),
      flow('DB', '2025-02-02', 100, [
        { productId: 'B', kind: 'principal_deposit', amountMinor: 100 },
      ]),
      flow('DC', '2025-02-02', 100, [
        { productId: 'C', kind: 'principal_deposit', amountMinor: 100 },
      ]),
      {
        kind: 'record_cost',
        costId: 'K1',
        productId: 'A',
        feeType: 'management',
        granularity: 'item',
        certainty: 'actual',
        amountMinor: 300,
        currency: 'CZK',
        chargeMethod: 'deducted_in_portfolio',
        periodFrom: '2025-06-30',
        periodTo: '2025-06-30',
        foundOn: '2026-01-05',
        sourceKind: 'statement',
        sourceRef: 'Syntetický výpis nákladů',
        sourceLocator: 'řádek 1',
        sourceDate: '2026-01-02',
        verification: 'verified',
        verifiedOn: '2026-01-05',
      },
    ]);
    const { html } = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    expect(html).toContain('poslední známé hodnoty, nejstarší z 28. 11. 2025');
    expect(html).toContain('1 produkt bez ocenění v období (známý mezisoučet)');
    expect(html).toContain('Bez snímku v období (v hodnotě chybí): Fond C');
    expect(html).toContain('Neznámé – neúplná data – chybí počáteční ocenění');
    expect(html).toContain('Skutečné náklady pokrývají období jen zčásti');
    expect(html).toContain('3,00 Kč');
    expect(html).toContain('Žádný doložený skutečný náklad');
  });

  it('chybějící snímek z evidence je v grafu mezera, ne čára přes něj', async () => {
    await apply([
      product('A'),
      snap('A', '2025-01-31', 100000),
      snap('A', '2025-02-28', 100000),
      { ...snap('A', '2025-03-31', 0), state: 'missing', valueMinor: null },
      snap('A', '2025-04-30', 100000),
    ]);
    const { html } = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    expect(html).toContain('Mezera – snímek chybí (zdroj hodnotu neuvádí)');
    const detail = await page(`/t/t1/investice/prehled?${PERIOD}&produkt=A`, owner);
    expect(detail.html).toContain('31. 03. 2025 · snímek chybí (zdroj hodnotu neuvádí)');
    // Výpočet výnosu RFIN-31 se nemění: chybějící snímek do něj nevstupuje.
    const r = await investmentReturns(scope(), {
      from: '2025-01-01',
      to: '2025-12-31',
    });
    expect(r.products[0]).toMatchObject({ period: { valuationTo: '2025-04-30' } });
  });

  it('archiv: ukončený produkt je mimo přehled, s archiv=1 se započte', async () => {
    await apply([
      product('A'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 110000),
      { ...product('U'), closedAt: '2025-06-30' },
      snap('U', '2023-05-01', 50000),
      snap('U', '2025-06-30', 0),
    ]);
    const { html } = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    expect(html).toContain('Archiv – ukončené investice (1)');
    expect(html).toContain('bez ukončených produktů z archivu');
    expect(html).toContain('30. 06. 2025');
    expect(html).toContain('archiv=1');
    const row = /<th scope="row"><a [^>]*produkt=U">Fond U<\/a>/;
    expect(html).not.toMatch(row);
    expect(html).toContain('1 produkt v hranici portfolia');
    const all = await page(`/t/t1/investice/prehled?${PERIOD}&archiv=1`, owner);
    expect(all.html).toContain('včetně ukončených');
    expect(all.html).toContain('Skrýt je z přehledu');
    expect(all.html).toMatch(row);
    const detail = await page(`/t/t1/investice/prehled?${PERIOD}&produkt=U`, owner);
    expect(detail.html).toContain('Detail produktu');
    expect(detail.html).not.toContain('Archiv – ukončené investice');
  });

  it('cizí rodina, host bez modulu a host s modulem bez bankovních detailů', async () => {
    await apply([
      product('A'),
      snap('A', '2024-12-31', 100000),
      snap('A', '2025-12-31', 110000),
      flow('D', '2025-03-03', 1000, [
        { productId: 'A', kind: 'principal_deposit', amountMinor: 1000 },
      ]),
    ]);
    expect((await page(`/t/t1/investice/prehled?${PERIOD}&produkt=X`, owner)).status).toBe(404);
    expect([403, 404]).toContain((await page(`/t/t2/investice/prehled?${PERIOD}`, owner)).status);
    const bank = await session('bank');
    expect((await page(`/t/t1/investice/prehled?${PERIOD}`, bank)).status).toBe(403);
    const guest = await session('guest');
    const g = await page(`/t/t1/investice/prehled?${PERIOD}&produkt=A`, guest);
    expect(g.status).toBe(200);
    expect(g.html).toContain('Detail produktu');
    for (const secret of ['Investiční účet', '2222222222', '/pohyby?id=', 'broker'])
      expect(g.html).not.toContain(secret);
    const o = await page(`/t/t1/investice/prehled?${PERIOD}&produkt=A`, owner);
    expect(o.html).toContain('Historický doklad bez bankovní vazby');
    expect((await page(`/t/t1/investice/prehled?od=2025-12-31&do=2025-01-01`, owner)).status).toBe(
      400,
    );
  });

  it('renta je oddělený scénář s roční i měsíční částkou', async () => {
    await apply([product('A'), snap('A', '2024-12-31', 100000), snap('A', '2025-12-31', 110000)]);
    const { html } = await page(`/t/t1/investice/prehled?${PERIOD}&renta=4&srazka=15`, owner);
    expect(html).toContain('Scénář, ne výnos.');
    expect(html).toContain('ročně 37,40 Kč');
    expect(html).toContain('měsíčně 3,11 Kč');
  });

  it('primární měna EUR: souhrn, graf a podíly kurzem ke dni snímku, bez kurzu neúplné', async () => {
    await apply([
      product('A'),
      product('U', { currency: 'USD', platform: 'Zahraniční platforma' }),
      snap('A', '2024-12-31', 250000),
      snap('A', '2025-12-31', 480000),
      snap('U', '2024-12-31', 10000, 'USD'),
      snap('U', '2025-12-31', 12000, 'USD'),
    ]);
    // Syntetické kurzy ČNB (Kč za jednotku).
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO fx_rates (currency, rate_date, czk_per_unit) VALUES
          ('EUR', '2024-12-31', 25), ('USD', '2024-12-31', 22.5), ('EUR', '2025-12-31', 24)`,
      ),
      env.DB.prepare("UPDATE tenants SET primary_currency = 'EUR' WHERE id = 't1'"),
    ]);
    // USD k 31. 12. 2025 chybí: hodnota v EUR je jen známý mezisoučet, ne nula ani starší snímek.
    const partial = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    expect(partial.html).toContain('Celkem v EUR (primární měna domácnosti, 2 produkty)');
    expect(partial.html).toContain('200,00 EUR');
    expect(partial.html).toContain('neúplné – známý mezisoučet');
    expect(partial.html).toContain('Fond U (USD k 31. 12. 2025)');
    expect(partial.html).toContain('chybí kurz ČNB k datu snímku');
    expect(partial.html).not.toContain('Portfolio v CZK');
    expect(partial.html).not.toContain('Portfolio v USD');

    await env.DB.prepare(
      "INSERT INTO fx_rates (currency, rate_date, czk_per_unit) VALUES ('USD', '2025-12-31', 20)",
    ).run();
    const full = await page(`/t/t1/investice/prehled?${PERIOD}`, owner);
    // 4800 Kč / 24 = 200 EUR; 120 USD × 20 / 24 = 100 EUR
    expect(full.html).toContain('300,00 EUR');
    expect(full.html).not.toContain('neúplné – známý mezisoučet');
    expect(full.html).toContain('Portfolio celkem v EUR');
    // Graf v EUR: 31. 12. 2024 = 2500 Kč / 25 + 100 USD × 22,5 / 25 = 190 EUR
    expect(full.html).toContain('190,00 EUR');
    expect(full.html).toContain('100,00 EUR<br><span class="muted">120,00 USD</span>');
    expect(full.html).toContain('Podíl (v EUR)');
    expect(full.html).toContain('<strong>300,00 EUR</strong>');
    const returns = await investmentReturns(scope(), {
      from: '2025-01-01',
      to: '2025-12-31',
    });
    expect(returns.primaryCurrency).toBe('EUR');
    expect(returns.portfolio.combinedPrimary).toMatchObject({
      currency: 'EUR',
      values: { startMinor: 19000, endMinor: 30000 },
    });
    expect(returns.portfolio.combinedCzk?.currency).toBe('CZK');
  });
});
