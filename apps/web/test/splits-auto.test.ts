import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { deleteAccount } from '../src/account-delete';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { decideApproved } from '../src/mcp/approved-changes';
import { proposeTemplateSplits } from '../src/splits/auto';
import { createTemplate, type TemplateInput } from '../src/splits/domain';
import { normAccount } from '../src/rules';
import { TenantScope } from '../src/tenancy';

const BASE = 'https://finance.example';
const owner = () =>
  new TenantScope(env.DB, { tenantId: 't1', tenantName: 'Test', role: 'owner', modules: null });
const TEMPLATE: TemplateInput = {
  name: 'Syntetický předpis',
  currency: 'CZK',
  validFrom: null,
  validTo: null,
  matchAccount: normAccount('000000-1111111111/0100'),
  matchVs: '42',
  lines: [
    { categoryId: 'food', mode: 'fixed', amount: 30000, percent_bp: null, note: null },
    { categoryId: 'drug', mode: 'remainder', amount: null, percent_bp: null, note: null },
  ],
};
const parts = async (tx = 'x1') =>
  (
    await env.DB.prepare(
      "SELECT amount, category_id AS category FROM transaction_splits WHERE tenant_id='t1' AND transaction_id=?1 ORDER BY position",
    )
      .bind(tx)
      .all()
  ).results;

let cookie = '';

beforeEach(async () => {
  await env.DB.batch(
    [
      'split_rule_proposals',
      'transaction_splits',
      'split_template_lines',
      'split_templates',
      'document_items',
      'document_links',
      'documents',
      'document_uploads',
      'audit_log',
      'change_sets',
      'rule_suggestions',
      'transactions',
      'statement_expectations',
      'categories',
      'accounts',
      'memberships',
      'sessions',
      'tenants',
      'users',
    ].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  const sha = 'a'.repeat(64);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(id,email) VALUES('owner','owner@example.com')"),
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Test')"),
    env.DB.prepare(
      "INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL)",
    ),
    env.DB.prepare("INSERT INTO accounts(id,tenant_id,name) VALUES('a1','t1','Běžný test')"),
    env.DB.prepare(
      `INSERT INTO categories(id,tenant_id,name,kind,direction,archived) VALUES
       ('misc','t1','Různé','expense','both',0),('food','t1','Potraviny','expense','expense',0),
       ('drug','t1','Drogerie','expense','expense',0),('ship','t1','Doprava','expense','expense',0),
       ('tipc','t1','Spropitné','expense','expense',0)`,
    ),
    env.DB.prepare(
      `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,category_id,type,counterparty_name,counterparty_account,vs)
       VALUES('x1','t1','a1','x1','2026-01-05',-100000,'misc','expense','Syntetické SVJ','000000-1111111111/0100','0042'),
             ('x2','t1','a1','x2','2026-01-06',-100000,'misc','expense','Syntetické SVJ','000000-1111111111/0100','43'),
             ('x3','t1','a1','x3','2025-09-01',-100000,'misc','expense','Syntetické SVJ','000000-1111111111/0100','42')`,
    ),
    env.DB.prepare(
      `INSERT INTO document_uploads(tenant_id,id,user_id,client_id,name,expected_hash,size,next_part,state,mime,document_id,expires_at)
       VALUES('t1','u1','owner','c1','Účtenka.pdf',?1,10,1,'verified','application/pdf','d1','2999-01-01')`,
    ).bind(sha),
    env.DB.prepare(
      "INSERT INTO documents(tenant_id,id,upload_id,name,sha256,size,mime) VALUES('t1','d1','u1','Účtenka.pdf',?1,10,'application/pdf')",
    ).bind(sha),
    env.DB.prepare(
      "INSERT INTO document_links(tenant_id,id,document_id,transaction_id,active) VALUES('t1','l1','d1','x1',1)",
    ),
    env.DB.prepare(
      `INSERT INTO document_items(tenant_id,id,document_id,position,name,total,currency,kind,source) VALUES
       ('t1','i1','d1',1,'Syntetické mléko',60000,'CZK','item','mcp'),
       ('t1','i2','d1',2,'Syntetické mýdlo',30000,'CZK','item','mcp'),
       ('t1','i3','d1',3,'Sleva',-10000,'CZK','discount','mcp'),
       ('t1','i4','d1',4,'Doprava',15000,'CZK','delivery','mcp'),
       ('t1','i5','d1',5,'Spropitné',5000,'CZK','tip','mcp')`,
    ),
  ]);
  const token = crypto.randomUUID();
  cookie = `__Host-session=${token}`;
  await env.DB.prepare(
    "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
  )
    .bind(await sha256Hex(token))
    .run();
});

describe('automatic template splits', () => {
  it('proposes a split for a matching payment once and applies it only after approval', async () => {
    await createTemplate(owner(), 'owner', TEMPLATE);
    const run = await proposeTemplateSplits(owner(), '2026-01-31');
    expect(run.proposed).toHaveLength(1);
    expect(await parts()).toEqual([]);
    const set = await env.DB.prepare(
      'SELECT source, author_user_id, status FROM change_sets WHERE id = ?1',
    )
      .bind(run.proposed[0])
      .first();
    expect(set).toMatchObject({ source: 'ui', author_user_id: null, status: 'proposed' });
    expect((await proposeTemplateSplits(owner(), '2026-01-31')).proposed).toEqual([]);
    const list = await app.request(`${BASE}/t/t1/ke-schvaleni`, { headers: { cookie } }, env);
    expect(list.status).toBe(200);
    expect(await list.text()).toContain('Rozpad podle šablony');
    const preview = await app.request(
      `${BASE}/t/t1/zmeny/${run.proposed[0]}`,
      { headers: { cookie } },
      env,
    );
    expect(preview.status).toBe(200);
    await decideApproved(owner(), run.proposed[0]!, 'owner', 'apply');
    expect(await parts()).toEqual([
      { amount: -30000, category: 'food' },
      { amount: -70000, category: 'drug' },
    ]);
    expect(await parts('x2')).toEqual([]);
    expect(await parts('x3')).toEqual([]);
  });

  it('does not repropose a rejected payment and skips ambiguous templates', async () => {
    await createTemplate(owner(), 'owner', TEMPLATE);
    const [id] = (await proposeTemplateSplits(owner(), '2026-01-31')).proposed;
    await decideApproved(owner(), id!, 'owner', 'reject');
    expect((await proposeTemplateSplits(owner(), '2026-01-31')).proposed).toEqual([]);
    await createTemplate(owner(), 'owner', { ...TEMPLATE, name: 'Druhý', matchVs: '43' });
    await createTemplate(owner(), 'owner', { ...TEMPLATE, name: 'Třetí', matchVs: '43' });
    expect(await proposeTemplateSplits(owner(), '2026-01-31')).toEqual({
      proposed: [],
      skipped: 1,
    });
  });

  it('finds matching payments behind many non-matching ones', async () => {
    await createTemplate(owner(), 'owner', TEMPLATE);
    const filler = Array.from({ length: 520 }, (_, i) =>
      env.DB.prepare(
        `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,category_id,type,counterparty_account,vs)
         VALUES(?1,'t1','a1',?1,'2026-01-01',-100,'misc','expense','000000-2222222222/0100','7')`,
      ).bind(`f${String(i).padStart(4, '0')}`),
    );
    await env.DB.batch(filler);
    expect((await proposeTemplateSplits(owner(), '2026-01-31')).proposed).toHaveLength(1);
  });

  it('deletes proposal records with the audited account deletion', async () => {
    await createTemplate(owner(), 'owner', TEMPLATE);
    await env.DB.batch([
      env.DB.prepare("INSERT INTO accounts(id,tenant_id,name) VALUES('a2','t1','Druhý test')"),
      env.DB.prepare(
        `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,category_id,type,counterparty_account,vs)
         VALUES('y1','t1','a2','y1','2026-01-07',-100000,'misc','expense','000000-1111111111/0100','42')`,
      ),
    ]);
    await proposeTemplateSplits(owner(), '2026-01-31');
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM split_rule_proposals WHERE transaction_id='y1'",
      ).first('n'),
    ).toBe(1);
    expect((await deleteAccount(owner(), env.FILES, 'owner', 'a2')).status).toBe('deleted');
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM split_rule_proposals WHERE transaction_id='y1'",
      ).first('n'),
    ).toBe(0);
    expect(
      await env.DB.prepare(
        "SELECT count(*) AS n FROM audit_log WHERE entity='split_rule_proposals' AND entity_id='y1'",
      ).first('n'),
    ).toBe(1);
  });

  it('rejects an invalid rule and saves a rule from the template form', async () => {
    await expect(
      createTemplate(owner(), 'owner', { ...TEMPLATE, matchVs: '0042' }),
    ).rejects.toThrow(/číslic/);
    const res = await app.request(
      `${BASE}/t/t1/pohyby/sablony-rozdeleni`,
      {
        method: 'POST',
        headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          nazev: 'Formulář',
          mena: 'CZK',
          od: '',
          do: '',
          protiucet: '000000-1111111111/0100',
          vs: '0042',
          radku: '2',
          kategorie_0: 'food',
          rezim_0: 'fixed',
          hodnota_0: '300',
          poznamka_0: '',
          kategorie_1: 'drug',
          rezim_1: 'remainder',
          hodnota_1: '',
          poznamka_1: '',
          akce: 'ulozit',
        }).toString(),
      },
      env,
    );
    expect(res.status).toBeLessThan(400);
    expect(
      await env.DB.prepare('SELECT match_account, match_vs FROM split_templates').first(),
    ).toEqual({ match_account: normAccount('000000-1111111111/0100'), match_vs: '42' });
  });
});
