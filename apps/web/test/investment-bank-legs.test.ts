import { env } from 'cloudflare:workers';
import { expect, it } from 'vitest';

const ALPHABET = [
  '0',
  '0',
  '0',
  '1',
  '9',
  '-',
  '-',
  '/',
  'a',
  'Z',
  ' ',
  '\t',
  '\u00a0',
  '\u2028',
  '\ufeff',
  '\u3000',
  'é',
  '"',
  '*',
];

function randomText(next: () => number): string | null {
  const length = next() % 16;
  if (length === 15) return null;
  let text = '';
  for (let i = 0; i < length; i++) text += ALPHABET[next() % ALPHABET.length];
  return text;
}

// UNIQUE (tenant_id, bank_code, number) – vyplněný kód banky nese pořadí, aby se náhodná čísla nesrazila.
const bankCode = (next: () => number, i: number) => {
  const code = randomText(next);
  return code === null ? null : `${code}${i}`;
};

it('keeps the 0019 bank leg keys while reading each normalization step once', async () => {
  const legacy = env.TEST_MIGRATIONS.find(
    (m) => m.name === '0019_investment_evidence.sql',
  )!.queries.find((sql) => sql.trimStart().startsWith('CREATE VIEW investment_bank_legs'))!;
  expect(legacy).toBeDefined();
  await env.DB.prepare(
    legacy.replace('CREATE VIEW investment_bank_legs', 'CREATE VIEW legacy_bank_legs'),
  ).run();

  let seed = 42;
  const next = () => {
    seed = (Math.imul(seed, 1103515245) + 12345) >>> 0;
    return seed >>> 8;
  };
  const statements = [
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Syntetická rodina')"),
  ];
  for (let i = 0; i < 600; i++) {
    statements.push(
      env.DB.prepare(
        'INSERT INTO accounts(id,tenant_id,name,number,bank_code,iban) VALUES(?1,?2,?3,?4,?5,?6)',
      ).bind(`a${i}`, 't1', `Účet ${i}`, randomText(next), bankCode(next, i), randomText(next)),
      env.DB.prepare(
        "INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,currency,counterparty_account) VALUES(?1,'t1',?2,?1,'2026-01-01',100,'CZK',?3)",
      ).bind(`x${i}`, `a${i}`, randomText(next)),
    );
  }
  await env.DB.batch(statements);

  const mismatches = await env.DB.prepare(
    `SELECT o.id FROM legacy_bank_legs o JOIN investment_bank_legs n ON n.tenant_id=o.tenant_id AND n.id=o.id
     WHERE o.counterparty_key IS NOT n.counterparty_key OR o.own_key IS NOT n.own_key OR o.iban_key IS NOT n.iban_key
       OR typeof(o.counterparty_key)!=typeof(n.counterparty_key) OR typeof(o.own_key)!=typeof(n.own_key)`,
  ).all();
  const counts = await env.DB.prepare(
    'SELECT count(*) AS n, count(DISTINCT counterparty_key) AS keys FROM investment_bank_legs',
  ).first<{ n: number; keys: number }>();
  expect(counts!.n).toBe(600);
  expect(counts!.keys).toBeGreaterThan(300);
  expect(mismatches.results).toEqual([]);
});
