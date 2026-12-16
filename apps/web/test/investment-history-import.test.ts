import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { TenantScope } from '../src/tenancy';
import { proposeInvestment } from '../src/investments/domain';
import { decideApproved } from '../src/mcp/approved-changes';
import {
  classifyHistoryImport,
  parseCzechNumber,
  previewHistoryImport,
  proposeHistoryImport,
  toMinorUnits,
  proposeInBatches,
  type ImportRow,
  type KnownProduct,
} from '../src/investments/history-import';
import { FAMILY_TOOLS } from '../src/mcp/server';
import { maskAccounts } from '../src/mcp/mask';

const scope = (role: 'owner' | 'guest' | 'member' = 'owner', tenant = 't1') =>
  new TenantScope(env.DB, {
    tenantId: tenant,
    tenantName: 'Test',
    role,
    modules: (role === 'guest' ? ['investments'] : null) as never,
  });

const row = (
  file: string,
  cell: string,
  date: string | null,
  product: string,
  value: string,
  extra: Partial<ImportRow> = {},
): ImportRow => ({
  source: { file, sheet: 'Přehled', cell },
  date,
  product,
  currency: 'CZK',
  value,
  ...extra,
});

const minor = (raw: string, currency = 'CZK') => {
  const parsed = parseCzechNumber(raw);
  if (!parsed.ok) return parsed.reason;
  const value = toMinorUnits(parsed, currency);
  return value.ok ? value.value : value.reason;
};

describe('import historie – čisté funkce', () => {
  it('české formáty čísel přesně na minor units, chyby vzorců a pomlčka nejsou nula', () => {
    expect(minor('1 234,50 Kč')).toBe(123450);
    expect(minor('1 234 567,5')).toBe(123456750);
    expect(minor('Kč 12,3')).toBe(1230);
    expect(minor('1 500,- Kč')).toBe(150000);
    expect(minor('2 000 €', 'EUR')).toBe(200000);
    expect(minor('1.234,56', 'EUR')).toBe(123456);
    expect(minor('12.5')).toBe(1250);
    expect(minor('0')).toBe(0);
    expect(minor('0 Kč')).toBe(0);
    expect(minor('0,00')).toBe(0);
    expect(minor('1 000', 'JPY')).toBe(1000);
    expect(minor('1,5', 'JPY')).toBe('value_too_precise');
    expect(minor('1,234')).toBe('value_too_precise');
    expect(minor('1.234')).toBe('value_ambiguous');
    expect(minor('-')).toBe('value_dash');
    expect(minor('–')).toBe('value_dash');
    expect(minor('')).toBe('value_empty');
    expect(minor('   ')).toBe('value_empty');
    for (const error of ['#REF!', '#N/A', '#DIV/0!', '#VALUE!', '#NAME?'])
      expect(minor(error)).toBe('formula_error');
    expect(minor('1 23')).toBe('value_unparseable');
    expect(minor('cca 100')).toBe('value_unparseable');
    expect(minor('99999999999999999')).toBe('value_too_large');
    expect(parseCzechNumber('-100')).toMatchObject({ ok: true, negative: true });
    expect(parseCzechNumber('(100)')).toMatchObject({ ok: true, negative: true });
  });

  const products: KnownProduct[] = [
    {
      id: 'A',
      assetType: 'fund',
      personId: 'p1',
      aliases: [
        { name: 'Fond Alfa', from: '2020-01-01', to: '2024-12-31' },
        { name: 'Alfa Plus', from: '2025-01-01' },
      ],
    },
    { id: 'B', assetType: 'savings', personId: 'p1', aliases: [] },
    { id: 'G', assetType: 'metal', personId: 'p2', aliases: [] },
  ];

  it('syntetická tříletá tabulka: přejmenovaný produkt podle datovaného aliasu, pořadí řádků nehraje roli', () => {
    const rows: ImportRow[] = [];
    for (const [year, alias] of [
      [2024, 'Fond Alfa'],
      [2025, 'Alfa Plus'],
      [2026, 'ALFA  plus'],
    ] as const)
      for (const month of ['03-31', '06-30', '09-30', '12-31']) {
        rows.push(
          row(
            `Investice ${year}`,
            `B${month.slice(0, 2)}`,
            `${year}-${month}`,
            alias,
            `${year}${month.slice(0, 2)},50 Kč`,
          ),
        );
        rows.push(
          row(
            `Investice ${year}`,
            `C${month.slice(0, 2)}`,
            `${year}-${month}`,
            'Spořák',
            '10 000',
            { assetType: 'savings' },
          ),
        );
      }
    const input = { rows, aliases: { spořák: 'B' } };
    const result = classifyHistoryImport(input, products, []);
    expect(result.report.summary).toMatchObject({ accepted: 24, rejected: 0, conflict: 0 });
    expect(
      new Set(result.accepted.filter((a) => a.date < '2025-01-01').map((a) => a.productId)),
    ).toEqual(new Set(['A', 'B']));
    const reversed = classifyHistoryImport({ ...input, rows: [...rows].reverse() }, products, []);
    const key = (r: { productId: string; date: string; source: string; valueMinor: number }) =>
      `${r.productId}|${r.date}|${r.valueMinor}|${r.source}`;
    expect(reversed.accepted.map(key).sort()).toEqual(result.accepted.map(key).sort());
    // Starý alias po přejmenování už neplatí: ke kontrole, ne podle pozice řádku.
    const old = classifyHistoryImport(
      { rows: [row('Investice 2025', 'B3', '2025-03-31', 'Fond Alfa', '1 000')] },
      products,
      [],
    );
    expect(old.report.rejected[0]).toMatchObject({ reason: 'product_unknown', review: true });
  });

  it('neznámý, nejednoznačný a nekonzistentní produkt je ke kontrole', () => {
    const r = classifyHistoryImport(
      {
        rows: [
          row('f', 'A1', '2024-01-31', 'Neznámý fond', '1'),
          row('f', 'A2', '2024-01-31', 'Fond Alfa', '1'),
          row('f', 'A3', '2024-01-31', 'Mapa', '1'),
          row('f', 'A4', '2024-01-31', 'Spořák', '1', { personId: 'p2' }),
          row('f', 'A5', '2024-01-31', 'Spořák', '1', { assetType: 'fund' }),
          row('f', 'A6', '2024-01-31', '', '1'),
          { ...row('f', 'A7', '2024-01-31', '', '1'), productId: 'Z' },
        ],
        aliases: { 'fond alfa': 'B', Mapa: 'Z', Spořák: 'B' },
      },
      products,
      [],
    );
    expect(r.report.rejected.map((x) => [x.source.slice(-2), x.reason, x.review])).toEqual([
      ['A1', 'product_unknown', true],
      ['A2', 'product_ambiguous', true],
      ['A3', 'product_id_unknown', true],
      ['A4', 'person_mismatch', true],
      ['A5', 'asset_type_mismatch', true],
      ['A6', 'product_missing', false],
      ['A7', 'product_id_unknown', true],
    ]);
  });

  it('dělení neúplné dávky nikdy nevytvoří víc sad než maxSets', async () => {
    const items = Array.from({ length: 20 }, (_, i) => i);
    let calls = 0;
    const result = await proposeInBatches(items, 1, async (batch) => {
      calls++;
      if (calls === 1) throw new Error('přechodná chyba');
      return `sada-${calls}-${batch.length}`;
    });
    expect(result.created).toHaveLength(1);
    expect(result.proposed).toBe(10);
    expect(result.failed).toEqual([]);
    expect(calls).toBe(2);
  });

  it('neúplné datum ani souhrnný sloupec nejsou snímek; datum se z názvu souboru neodvozuje', () => {
    const r = classifyHistoryImport(
      {
        rows: [
          row('Investice 2024-12-31', 'A1', null, 'Fond Alfa', '1'),
          row('f', 'A2', '2024-06', 'Fond Alfa', '1'),
          row('f', 'A3', 'Celkem 2024', 'Fond Alfa', '1'),
          row('f', 'A4', '31. 12. 2024', 'Fond Alfa', '1'),
          row('f', 'A5', '2024-02-30', 'Fond Alfa', '1'),
          row('f', 'A6', '2024-02-29', 'Fond Alfa', '#REF!'),
          row('f', 'A7', '2024-03-31', 'Fond Alfa', '-'),
          row('f', 'A8', '2024-04-30', 'Fond Alfa', '0 Kč'),
          row('f', 'A9', '2024-05-31', 'Fond Alfa', '10 €'),
        ],
      },
      products,
      [],
    );
    expect(r.report.rejected.map((x) => x.reason)).toEqual([
      'date_missing',
      'date_incomplete',
      'date_incomplete',
      'date_not_iso',
      'date_invalid',
      'formula_error',
      'value_dash',
      'currency_mismatch',
    ]);
    expect(r.accepted).toHaveLength(1);
    expect(r.accepted[0]).toMatchObject({ date: '2024-04-30', valueMinor: 0 });
    expect(r.report.rowsWithoutExactDate).toBe(5);
  });

  it('kov s desetinným množstvím zachová přesné množství a cenu', () => {
    const r = classifyHistoryImport(
      {
        rows: [
          row('Kovy', 'D2', '2025-12-31', 'Zlato', '12 345,67 Kč', {
            quantity: '0,031 103 5'.replace(/ /g, ''),
            unit: 'kg',
            price: '1 850,25 €',
          }),
          row('Kovy', 'D3', '2025-11-30', 'Zlato', '100', { quantity: '1,5' }),
          row('Kovy', 'D4', '2025-10-31', 'Zlato', '100', {
            quantity: '1,5',
            unit: 'oz',
            price: '7',
          }),
        ],
        aliases: { Zlato: 'G' },
      },
      products,
      [],
    );
    expect(r.accepted).toEqual([
      expect.objectContaining({
        productId: 'G',
        valueMinor: 1234567,
        quantity: '0.0311035',
        unit: 'kg',
        price: '1850.25',
        priceCurrency: 'EUR',
      }),
    ]);
    expect(r.report.rejected.map((x) => x.reason)).toEqual([
      'unit_missing',
      'price_currency_missing',
    ]);
  });

  it('kontrolní součet: rozdíl je vysvětlený řádky ke kontrole, ne dorovnaný', () => {
    const r = classifyHistoryImport(
      {
        rows: [
          row('f', 'B2', '2024-12-31', 'Fond Alfa', '1 000'),
          row('f', 'C2', '2024-12-31', 'Spořák', '#N/A'),
          row('g', 'B2', '2024-12-31', 'Fond Alfa', '1 000'),
        ],
        aliases: { Spořák: 'B' },
        controlTotals: [
          { date: '2024-12-31', currency: 'CZK', total: '1 500 Kč', source: 'f / D2' },
          { date: '2024-12', currency: 'CZK', total: '1' },
          { date: '2024-12-31', currency: 'CZK', total: '1 000 Kč' },
        ],
      },
      products,
      [],
    );
    expect(r.report.summary).toMatchObject({ accepted: 1, duplicate: 1, rejected: 1 });
    expect(r.report.controlTotals).toMatchObject({ match: 1, mismatch: 1, invalid: 1, count: 2 });
    expect(r.report.controlTotals.items[0]).toMatchObject({
      status: 'mismatch',
      controlMinor: 150000,
      computedMinor: 100000,
      differenceMinor: 50000,
      unexplainedRowCount: 1,
      unexplainedRows: [expect.objectContaining({ reason: 'formula_error', status: 'rejected' })],
    });
    expect(r.report.controlTotals.items[1]).toMatchObject({ status: 'invalid_control' });
    expect(r.report.computedTotals).toMatchObject({ count: 1, truncated: false });
  });

  it('limity vstupu', () => {
    expect(() => classifyHistoryImport({ rows: [] }, products, [])).toThrow('1–5000');
    const many = Array.from({ length: 5001 }, (_, i) => row('f', `A${i}`, '2024-01-31', 'x', '1'));
    expect(() => classifyHistoryImport({ rows: many }, products, [])).toThrow('5000');
  });
});

describe('import historie – D1 a MCP', () => {
  beforeEach(async () => {
    for (const table of [
      'investment_flows',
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
    await env.DB.batch([
      env.DB.prepare("INSERT INTO users(id,email) VALUES('owner','owner@example.com')"),
      env.DB.prepare(
        "INSERT INTO tenants(id,name) VALUES('t1','Syntetická rodina'),('t2','Jiná rodina')",
      ),
      env.DB.prepare(
        "INSERT INTO memberships(tenant_id,user_id,role) VALUES('t1','owner','owner'),('t2','owner','owner')",
      ),
      env.DB.prepare(
        "INSERT INTO persons(id,tenant_id,name) VALUES('p1','t1','Osoba Testová'),('p2','t2','Cizí osoba')",
      ),
    ]);
    const product = (id: string, person: string, aliases: unknown[] = []) => ({
      kind: 'set_product',
      productId: id,
      name: `Fond ${id}`,
      platform: 'Testovací platforma',
      assetType: 'fund',
      personId: person,
      currency: 'CZK',
      aliases,
    });
    const statementSnapshot = (productId: string, asOf: string, valueMinor: number) => ({
      kind: 'record_snapshot',
      productId,
      asOf,
      currency: 'CZK',
      valueMinor,
      state: 'valid',
      sourceRef: `Syntetický výpis ${asOf}`,
      sourceDate: asOf,
      origin: 'statement',
      verification: 'verified',
      verifiedOn: asOf,
    });
    for (const [tenant, ops] of [
      [
        't1',
        [
          product('A', 'p1', [{ name: 'Fond Alfa', from: '2020-01-01' }]),
          product('B', 'p1'),
          statementSnapshot('A', '2024-12-31', 500000),
          statementSnapshot('B', '2024-12-31', 70000),
        ],
      ],
      [
        't2',
        [
          product('X', 'p2', [{ name: 'Fond Alfa', from: '2020-01-01' }]),
          statementSnapshot('X', '2024-06-30', 1),
        ],
      ],
    ] as const) {
      const id = await proposeInvestment(scope('owner', tenant), 'owner', {
        reason: 'Syntetický základ',
        operations: ops,
      });
      await decideApproved(scope('owner', tenant), id, 'owner', 'apply');
    }
  });

  // Dva roční soubory se překrývají v prosinci 2024; prosinec 2024 je i ve výpisu.
  const input = () => ({
    rows: [
      row('Investice 2024', 'B7', '2024-06-30', 'Fond Alfa', '4 000,00 Kč'),
      row('Investice 2024', 'B13', '2024-12-31', 'Fond Alfa', '5 000,00 Kč'),
      row('Investice 2025', 'B2', '2024-12-31', 'Fond Alfa', '5 000 Kč'),
      row('Investice 2025', 'B7', '2025-06-30', 'Fond Alfa', '5 500,00'),
      row('Investice 2024', 'C13', '2024-12-31', 'Bé', '800,00'),
      row('Investice 2024', 'C7', '2024-06-30', 'Bé', '600,00'),
      row('Investice 2025', 'C7', '2025-06-30', 'Bé', '900,00'),
      row('Investice 2026', 'C7', '2025-06-30', 'Bé', '950,00'),
      row('Investice 2025', 'D7', '2025-06-30', 'Bé', '-'),
    ],
    aliases: { Bé: 'B' },
  });
  const valuations = (tenant = 't1') =>
    env.DB.prepare(
      'SELECT product_id,as_of,value,source,verification,source_ref FROM valuations WHERE tenant_id=?1 ORDER BY product_id,as_of,source',
    )
      .bind(tenant)
      .all()
      .then((r) => r.results);

  it('překryv ročních souborů a výpisu, konflikt zdrojů, návrh → apply → audit → undo, opakovaný import', async () => {
    const preview = await previewHistoryImport(scope(), input());
    expect(preview.summary).toMatchObject({ accepted: 3, duplicate: 2, conflict: 3, rejected: 1 });
    const bySource = Object.fromEntries(
      [...preview.accepted, ...preview.duplicate, ...preview.conflict, ...preview.rejected].map(
        (r) => [r.source, r.reason],
      ),
    );
    expect(bySource).toMatchObject({
      'Investice 2024 / Přehled / B7': 'new',
      'Investice 2024 / Přehled / B13': 'existing_same_value',
      'Investice 2025 / Přehled / B2': 'existing_same_value',
      'Investice 2024 / Přehled / C13': 'existing_different_value',
      'Investice 2025 / Přehled / C7': 'input_conflict',
      'Investice 2026 / Přehled / C7': 'input_conflict',
      'Investice 2025 / Přehled / D7': 'value_dash',
    });
    const conflict = preview.conflict.find((c) => c.reason === 'existing_different_value')!;
    expect(conflict.valueMinor).toBe(80000);
    expect(conflict.existing![0]).toMatchObject({ valueMinor: 70000, origin: 'statement' });
    expect(await valuations()).toHaveLength(2);

    await expect(proposeHistoryImport(scope('member'), 'owner', input())).rejects.toThrow();
    const proposed = await proposeHistoryImport(scope(), 'owner', input());
    expect(proposed.proposal.createdSets).toHaveLength(1);
    expect(proposed.proposal.proposedSnapshots).toBe(3);
    expect(await valuations()).toHaveLength(2);

    // Čekající návrh: opakování nic nového nenavrhne.
    const again = await proposeHistoryImport(scope(), 'owner', input());
    expect(again.summary.accepted).toBe(0);
    expect(again.duplicate.map((d) => d.reason)).toContain('pending_same_value');
    expect(again.proposal.createdSets).toHaveLength(0);

    const setId = proposed.proposal.createdSets[0]!.changeSetId;
    const audits = (await env.DB.prepare('SELECT count(*) AS n FROM audit_log').first<number>(
      'n',
    ))!;
    await decideApproved(scope(), setId, 'owner', 'apply');
    const stored = (await valuations()).filter((v) => v.source === 'sheets');
    expect(stored).toHaveLength(3);
    expect(stored.every((v) => v.verification === 'unverified')).toBe(true);
    expect(stored.map((v) => v.source_ref)).toContain(
      'Google Sheets: Investice 2024 / Přehled / B7 (produkt podle aliasu „Fond Alfa“)',
    );
    expect(await env.DB.prepare('SELECT count(*) AS n FROM audit_log').first<number>('n')).toBe(
      audits + 3,
    );
    const audit = await env.DB.prepare(
      "SELECT DISTINCT source,user_id FROM audit_log WHERE entity='valuations' AND change_set_id=?1",
    )
      .bind(setId)
      .all();
    expect(audit.results).toEqual([{ source: 'mcp', user_id: 'owner' }]);

    const repeat = await proposeHistoryImport(scope(), 'owner', input());
    expect(repeat.summary).toMatchObject({ accepted: 0, duplicate: 5 });
    expect(repeat.proposal.createdSets).toHaveLength(0);

    await decideApproved(scope(), setId, 'owner', 'revert');
    expect((await valuations()).filter((v) => v.source === 'sheets')).toHaveLength(0);
    expect((await previewHistoryImport(scope(), input())).summary.accepted).toBe(3);
  });

  it('izolace rodin a oprávnění: host nečte, člen čte, cizí produkt neexistuje', async () => {
    const other = await previewHistoryImport(scope('owner', 't2'), {
      rows: [
        row('f', 'A1', '2024-12-31', 'Fond Alfa', '5 000'),
        { ...row('f', 'A2', '2024-12-31', '', '5 000'), productId: 'A' },
        row('f', 'A3', '2024-06-30', 'Fond Alfa', '0,01'),
      ],
    });
    expect(other.accepted.map((a) => [a.productId, a.reason])).toEqual([['X', 'new']]);
    expect(other.rejected.map((r) => r.reason)).toEqual(['product_id_unknown']);
    expect(other.duplicate.map((r) => [r.productId, r.reason])).toEqual([
      ['X', 'existing_same_value'],
    ]);
    expect(JSON.stringify(other)).not.toContain('Syntetický výpis 2024-12-31');

    const own = await previewHistoryImport(scope(), {
      rows: [{ ...row('f', 'A1', '2024-12-31', '', '1'), productId: 'X' }],
    });
    expect(own.rejected[0]!.reason).toBe('product_id_unknown');
    await expect(previewHistoryImport(scope('guest'), input())).rejects.toThrow();
    expect((await previewHistoryImport(scope('member'), input())).summary.accepted).toBe(3);
    await expect(proposeHistoryImport(scope('guest'), 'owner', input())).rejects.toThrow();
    const tools = FAMILY_TOOLS.filter((t) => t.name.endsWith('investment_history_import'));
    expect(tools.map((t) => [t.name, t.access])).toEqual([
      ['preview_investment_history_import', 'read'],
      ['propose_investment_history_import', 'write'],
    ]);
    const validated = await tools[0]!.inputSchema['~standard'].validate({
      rows: [row('f', 'A1', '2024-12-31', 'x', '1')],
      aliases: { x: 'A' },
    });
    expect(validated.issues).toBeUndefined();
  });
  it('velký import: report se vejde do limitu odpovědi a návrh neprojde naprázdno', async () => {
    const tool = (name: string) => FAMILY_TOOLS.find((t) => t.name === name)!;
    const output = (name: string, result: unknown) =>
      tool(name).formatOutput!(maskAccounts(result)) as object;
    const file = `Investice ${'x'.repeat(180)}`;
    const day = (i: number) => new Date(Date.UTC(2015, 0, 1 + i)).toISOString().slice(0, 10);
    const big = (maxListed?: number) => ({
      rows: Array.from({ length: 2000 }, (_, i) => ({
        ...row(file, `B${i + 2}`, day(i), '', `${i + 1}00,00 Kč`),
        productId: 'A',
      })),
      controlTotals: Array.from({ length: 2000 }, (_, i) => ({
        date: day(i),
        currency: 'CZK',
        total: `${i + 1}00,01`,
        source: `${file} / C${i + 2}`,
      })),
      ...(maxListed === undefined ? {} : { maxListed }),
    });
    const sets = () => env.DB.prepare('SELECT count(*) AS n FROM change_sets').first<number>('n');
    for (const maxListed of [undefined, 0]) {
      const preview = await previewHistoryImport(scope(), big(maxListed));
      expect(preview.summary.accepted).toBe(2000);
      expect(preview.controlTotals).toMatchObject({ mismatch: 2000, count: 2000, truncated: true });
      expect(
        JSON.stringify(output('preview_investment_history_import', preview)).length,
      ).toBeLessThan(256 * 1024);
    }
    // Při maxListed 500 by odpověď limit překročila: nic se nenavrhne.
    await expect(
      previewHistoryImport(scope(), big(500)).then((r) =>
        output('preview_investment_history_import', r),
      ),
    ).rejects.toThrow('256 KiB');
    const before = (await sets())!;
    await expect(proposeHistoryImport(scope(), 'owner', big(500))).rejects.toThrow('žádná sada');
    expect(await sets()).toBe(before);

    const proposed = await proposeHistoryImport(scope(), 'owner', { ...big(), maxSets: 3 });
    expect(proposed.proposal.createdSets).toHaveLength(3);
    expect(proposed.proposal.remainingAccepted).toBe(1940);
    const sent = output('propose_investment_history_import', proposed) as typeof proposed;
    expect(sent.proposal.createdSets.map((c) => c.changeSetId)).toEqual(
      proposed.proposal.createdSets.map((c) => c.changeSetId),
    );
    expect(await sets()).toBe(before + 3);
  });
});
