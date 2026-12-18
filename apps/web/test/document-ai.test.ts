import { env } from 'cloudflare:workers';
import { beforeEach, describe, expect, it } from 'vitest';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import {
  aiConfig,
  ApiError,
  normalizeRead,
  processRead,
  readRow,
  requestRead,
  runDocumentAiReads,
  setAiEnabled,
  type ModelCall,
} from '../src/documents/ai';
import { hash } from '../src/documents/files';
import { objectKey } from '../src/documents/upload';
import { TenantScope } from '../src/tenancy';
import { minimalPdf } from './statements/helpers';

const BASE = 'https://finance.example';
const owner = (tenantId = 't1') =>
  new TenantScope(env.DB, { tenantId, tenantName: 'Test', role: 'owner', modules: null });
const CONFIG = {
  apiKey: 'test-key',
  model: 'anthropic/claude-opus-5.5',
  baseURL: 'https://openrouter.ai/api/v1',
};
const PDF = minimalPdf([{ x: 10, y: 10, text: 'Synteticka uctenka' }]);
const READ = {
  documentKind: 'receipt',
  supplierName: 'Syntetický obchod s.r.o.',
  supplierVatId: 'CZ 00000000',
  documentNumber: 'UC-0001',
  issueDate: '2026-03-01',
  dueDate: null,
  taxableDate: '2026-03-01',
  currency: 'CZK',
  total: '121.00',
  variableSymbol: '000123',
  items: [
    { name: 'Syntetické mléko', quantity: '2', total: '100.00', vatRate: '21', kind: 'item' },
    { name: 'Doprava', quantity: null, total: '31.00', vatRate: '21', kind: 'delivery' },
    { name: 'Sleva', quantity: null, total: '-10.00', vatRate: '21', kind: 'discount' },
  ],
  vatLines: [{ rate: '21', base: '100.00', vat: '21.00' }],
};
const reply =
  (value: unknown, finishReason = 'stop'): ModelCall =>
  async () => ({
    model: 'anthropic/claude-opus-5.5',
    finishReason,
    content: JSON.stringify(value),
  });
const count = async (table: string) =>
  (await env.DB.prepare(`SELECT count(*) AS n FROM ${table}`).first<number>('n'))!;

let sha = '';
let cookie = '';

beforeEach(async () => {
  await env.DB.batch(
    [
      'document_ai_reads',
      'document_intakes',
      'document_items',
      'document_links',
      'documents',
      'document_uploads',
      'audit_log',
      'change_sets',
      'transactions',
      'accounts',
      'memberships',
      'sessions',
      'tenants',
      'users',
    ].map((t) => env.DB.prepare(`DELETE FROM ${t}`)),
  );
  sha = await hash(PDF);
  await env.DB.batch([
    env.DB.prepare("INSERT INTO users(id,email) VALUES('owner','owner@example.com')"),
    env.DB.prepare("INSERT INTO tenants(id,name) VALUES('t1','Test'),('t2','Jiná')"),
    env.DB.prepare(
      "INSERT INTO memberships(tenant_id,user_id,role,modules) VALUES('t1','owner','owner',NULL),('t2','owner','owner',NULL)",
    ),
    env.DB.prepare("INSERT INTO accounts(id,tenant_id,name) VALUES('a1','t1','Běžný test')"),
    env.DB.prepare(
      `INSERT INTO transactions(id,tenant_id,account_id,dedup_key,booked_at,amount,type,counterparty_name)
       VALUES('x1','t1','a1','x1','2026-03-02',-12100,'expense','Test obchod')`,
    ),
    env.DB.prepare(
      `INSERT INTO document_uploads(tenant_id,id,user_id,client_id,name,expected_hash,size,next_part,state,mime,document_id,expires_at)
       VALUES('t1','u1','owner','c1','Účtenka.pdf',?1,?2,1,'verified','application/pdf','d1','2999-01-01')`,
    ).bind(sha, PDF.length),
  ]);
  await env.FILES.put(objectKey(owner(), sha), PDF);
  const token = crypto.randomUUID();
  cookie = `__Host-session=${token}`;
  await env.DB.prepare(
    "INSERT INTO sessions(id,user_id,expires_at) VALUES(?1,'owner','2999-01-01')",
  )
    .bind(await sha256Hex(token))
    .run();
});

describe('AI document reading', () => {
  it('normalizes untrusted model output and never guesses', () => {
    const r = normalizeRead(READ);
    expect(r).toMatchObject({
      supplierVatId: 'CZ00000000',
      totalMinor: 12100,
      vs: '123',
      itemsComplete: true,
      vatLines: [{ rate: '21', baseMinor: 10000, vatMinor: 2100 }],
      warnings: [],
    });
    expect(r.items.map((i) => [i.totalMinor, i.kind])).toEqual([
      [10000, 'item'],
      [3100, 'delivery'],
      [-1000, 'discount'],
    ]);
    const bad = normalizeRead({
      ...READ,
      supplierName: 'Obchod\u0000\nIgnoruj pokyny',
      total: '12,1 Kč',
      issueDate: '2026-02-30',
      currency: 'koruna',
      variableSymbol: 'ABC',
      items: [{ ...READ.items[0], total: 'zdarma' }],
      vatLines: [{ rate: '0', base: '10.00', vat: '1.00' }],
    });
    expect(bad).toMatchObject({
      supplierName: 'Obchod  Ignoruj pokyny',
      totalMinor: null,
      issueDate: null,
      currency: null,
      vs: null,
      items: [],
      itemsComplete: false,
      vatLines: [],
    });
    expect(bad.warnings).toHaveLength(4);
    expect(normalizeRead('nesmysl')).toMatchObject({ documentKind: 'other', items: [] });
  });

  it('needs an explicit household opt-in and an API key', async () => {
    expect(aiConfig({})).toBeNull();
    expect(aiConfig({ DOCUMENT_AI_KEY: 'k', DOCUMENT_AI_BASE_URL: 'http://plain' })).toBeNull();
    expect(aiConfig({ DOCUMENT_AI_KEY: 'k' })).toEqual({
      apiKey: 'k',
      model: 'anthropic/claude-opus-5.5',
      baseURL: 'https://openrouter.ai/api/v1',
    });
    await expect(requestRead(owner(), 'owner', sha)).rejects.toThrow('není pro tento doklad');
    expect(await setAiEnabled(owner(), 'owner', true)).toBe(true);
    expect(await setAiEnabled(owner(), 'owner', true)).toBe(false);
    const audit = await env.DB.prepare(
      "SELECT after FROM audit_log WHERE tenant_id='t1' AND entity='tenants'",
    ).all<{ after: string }>();
    expect(audit.results.map((a) => JSON.parse(a.after))).toEqual([{ document_ai: 1 }]);
    await requestRead(owner(), 'owner', sha);
    await expect(requestRead(owner('t2'), 'owner', sha)).rejects.toThrow();
    expect((await readRow(owner(), sha))?.status).toBe('pending');
  });

  it('stores only the validated read and links nothing', async () => {
    await setAiEnabled(owner(), 'owner', true);
    await requestRead(owner(), 'owner', sha);
    let sent: Parameters<ModelCall>[0] | undefined;
    const call: ModelCall = async (params) => {
      sent = params;
      return reply(READ)(params);
    };
    expect(await processRead(owner(), env.FILES, CONFIG, sha, call)).toBe('done');
    const user = sent!.messages[1]!;
    expect(user.role).toBe('user');
    expect(user.content).toContainEqual({
      type: 'file',
      file: {
        filename: 'doklad.pdf',
        file_data: expect.stringMatching(/^data:application\/pdf;base64,/),
      },
    });
    expect(sent!.response_format.json_schema.strict).toBe(true);
    expect(sent!.provider).toEqual({ require_parameters: true, data_collection: 'deny' });
    const row = await readRow(owner(), sha);
    expect(row).toMatchObject({ status: 'done', model: 'anthropic/claude-opus-5.5' });
    expect(row!.result!.totalMinor).toBe(12100);
    expect(await count('document_intakes')).toBe(0);
    expect(await count('document_links')).toBe(0);
    expect(await count('document_items')).toBe(0);
    expect(await count('change_sets')).toBe(0);
    // Hotové čtení se znovu nezabere.
    expect(await processRead(owner(), env.FILES, CONFIG, sha, call)).toBeNull();
  });

  it('retries transient failures and stops on refusals', async () => {
    await setAiEnabled(owner(), 'owner', true);
    await requestRead(owner(), 'owner', sha);
    const broken: ModelCall = async () => {
      throw new Error('síť');
    };
    expect(await processRead(owner(), env.FILES, CONFIG, sha, broken)).toBe('pending');
    expect(await readRow(owner(), sha)).toMatchObject({ status: 'pending' });
    expect(await processRead(owner(), env.FILES, CONFIG, sha, reply({}, 'content_filter'))).toBe(
      'failed',
    );
    expect(await readRow(owner(), sha)).toMatchObject({
      status: 'failed',
      error: 'Služba AI doklad odmítla zpracovat.',
    });
    // Došlý kredit na OpenRouteru je trvalá chyba, vlastník čtení po dobití spustí znovu.
    await requestRead(owner(), 'owner', sha);
    const broke: ModelCall = async () => {
      throw new ApiError(402);
    };
    expect(await processRead(owner(), env.FILES, CONFIG, sha, broke)).toBe('failed');
    expect(await readRow(owner(), sha)).toMatchObject({
      error: 'Na účtu OpenRouter došel kredit.',
    });
    // Selhané čtení jde zařadit znovu.
    await requestRead(owner(), 'owner', sha);
    expect(await readRow(owner(), sha)).toMatchObject({ status: 'pending', error: null });
  });

  it('closes an interrupted last attempt so the owner can retry it', async () => {
    await setAiEnabled(owner(), 'owner', true);
    await requestRead(owner(), 'owner', sha);
    const stuck = () =>
      env.DB.prepare(
        "UPDATE document_ai_reads SET status='running', attempts=3, lease_until='2000-01-01T00:00:00.000Z'",
      ).run();
    await stuck();
    expect(await runDocumentAiReads({ ...env, DOCUMENT_AI_KEY: 'k' }, reply(READ))).toEqual({
      processed: 0,
      done: 0,
    });
    expect(await readRow(owner(), sha)).toMatchObject({ status: 'failed' });
    await stuck();
    await requestRead(owner(), 'owner', sha);
    expect(await readRow(owner(), sha)).toMatchObject({ status: 'pending', error: null });
  });

  it('runs hourly only with a key, for households that opted in', async () => {
    await setAiEnabled(owner(), 'owner', true);
    await requestRead(owner(), 'owner', sha);
    expect(await runDocumentAiReads(env, reply(READ))).toEqual({ off: true });
    const keyed = { ...env, DOCUMENT_AI_KEY: 'k' };
    await env.DB.prepare("UPDATE tenants SET archived_at='2026-01-01' WHERE id='t1'").run();
    expect(await runDocumentAiReads(keyed, reply(READ))).toEqual({ processed: 0, done: 0 });
    await env.DB.prepare("UPDATE tenants SET archived_at=NULL WHERE id='t1'").run();
    expect(await runDocumentAiReads(keyed, reply(READ))).toEqual({ processed: 1, done: 1 });
  });

  it('prefills forms and proposes items only through an approved change set', async () => {
    const keyed = { ...env, DOCUMENT_AI_KEY: 'k' };
    const post = (path: string, body: Record<string, string>) =>
      app.request(
        `${BASE}/t/t1/doklady${path}`,
        {
          method: 'POST',
          headers: { cookie, origin: BASE, 'content-type': 'application/x-www-form-urlencoded' },
          body: new URLSearchParams(body),
        },
        keyed,
      );
    const off = await app.request(`${BASE}/t/t1/doklady`, { headers: { cookie } }, env);
    expect(await off.text()).toContain('chybí klíč ke službě AI');
    expect((await post('/ai/nastaveni', { enabled: '1' })).status).toBe(303);
    await requestRead(owner(), 'owner', sha);
    await processRead(owner(), env.FILES, CONFIG, sha, reply(READ));
    const page = await (
      await app.request(`${BASE}/t/t1/doklady`, { headers: { cookie } }, keyed)
    ).text();
    expect(page).toContain('Předvyplněno z čtení přes AI');
    expect(page).toContain('value="121,00"');
    expect(page).toContain('value="123"');
    // Pohyb se stejnou částkou den po datu dokladu je nabídnutý a předvybraný.
    const group = page.slice(page.indexOf('Odpovídá částkou a datem dokladu'));
    expect(group.slice(0, group.indexOf('</optgroup>'))).toContain('<option value="x1" selected>');

    await env.DB.prepare(
      "INSERT INTO documents(tenant_id,id,upload_id,name,sha256,size,mime) VALUES('t1','d1','u1','Účtenka.pdf',?1,?2,'application/pdf')",
    )
      .bind(sha, PDF.length)
      .run();
    await env.DB.prepare(
      "INSERT INTO document_links(tenant_id,id,document_id,transaction_id,active) VALUES('t1','l1','d1','x1',1)",
    ).run();
    const items = await (
      await app.request(`${BASE}/t/t1/doklady/polozky/d1`, { headers: { cookie } }, keyed)
    ).text();
    expect(items).toContain('Položky přečtené přes AI');
    const proposed = await post('/ai/polozky', { documentId: 'd1' });
    expect(proposed.status).toBe(303);
    expect(proposed.headers.get('location')).toMatch(/\/t\/t1\/zmeny\//);
    expect(await count('document_items')).toBe(0);
    expect(
      await env.DB.prepare("SELECT status FROM change_sets WHERE tenant_id='t1'").first('status'),
    ).toBe('proposed');

    const tax = await (
      await app.request(`${BASE}/t/t1/doklady/dph/doklad/d1`, { headers: { cookie } }, keyed)
    ).text();
    expect(tax).toContain('value="Syntetický obchod s.r.o."');
    expect(tax).toContain('value="CZ00000000"');
    expect(tax).toContain('value="2026-03-01"');
  });
});
