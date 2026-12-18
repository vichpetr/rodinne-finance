import { env } from 'cloudflare:workers';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flashCookie, toastFrom, formError } from './helpers/flash';
import { app } from '../src/app';
import { sha256Hex } from '../src/crypto';
import { generateBackupKeyPair, type BackupKeyPair } from '../src/drive/backup-format';
import { runDriveBackup, runDriveBackups, sealToken } from '../src/drive/drive-backup';
import { exportTenant, tenantTables } from '../src/drive/export';
import {
  accountFromIdToken,
  DRIVE_SCOPE,
  MULTIPART_LIMIT,
  uploadFile,
  type Fetcher,
} from '../src/drive/google-api';
import worker from '../src/index';
import { TenantScope } from '../src/tenancy';
import { hash } from '../src/documents/files';
// @ts-expect-error -- plain JS script without type declarations
import { decryptBackup, verifyCounts } from '../../../scripts/decrypt-backup.mjs';

const BASE = 'https://finance.example';
const KEY = env.DRIVE_TOKEN_KEY!;

type DriveFile = {
  name: string;
  parents: string[];
  mimeType: string;
  trashed: boolean;
  createdTime?: string;
  body?: Uint8Array;
};

/** Paměťová náhrada Google OAuth a Drive API; nic nevolá skutečný Google. */
class FakeGoogle {
  files = new Map<string, DriveFile>();
  calls: string[] = [];
  revoked: string[] = [];
  invalid = new Set<string>();
  codeResponse: Record<string, string> = {
    access_token: 'at-new',
    refresh_token: 'rt-secret-from-google',
    scope: `${DRIVE_SCOPE} openid`,
    id_token: idToken({ sub: 'google-sub-1' }),
  };
  failUploads = false;
  /** createdTime nahrávaných souborů; jinak serverový čas podle pořadí. */
  uploadCreatedTime: string | null = null;
  private seq = 0;
  private sessions = new Map<string, { name: string; parents: string[] }>();

  add(file: DriveFile): string {
    const id = `f${String(++this.seq).padStart(3, '0')}`;
    const createdTime =
      file.createdTime ?? new Date(Date.UTC(2026, 11, 14, 2) + this.seq * 1000).toISOString();
    this.files.set(id, { ...file, createdTime });
    return id;
  }

  fetcher: Fetcher = async (input, init = {}) => {
    const url = new URL(input);
    const method = init.method ?? 'GET';
    this.calls.push(`${method} ${url.host}${url.pathname}`);
    const auth = new Headers(init.headers).get('authorization');
    if (url.href === 'https://oauth2.googleapis.com/token') {
      const form = new URLSearchParams(String(init.body));
      if (form.get('grant_type') === 'authorization_code') return Response.json(this.codeResponse);
      const rt = form.get('refresh_token')!;
      if (this.invalid.has(rt)) return Response.json({ error: 'invalid_grant' }, { status: 400 });
      return Response.json({ access_token: `at-${rt}` });
    }
    if (url.href === 'https://oauth2.googleapis.com/revoke') {
      this.revoked.push(new URLSearchParams(String(init.body)).get('token')!);
      return new Response('', { status: 200 });
    }
    if (!auth?.startsWith('Bearer at-')) return new Response('', { status: 401 });
    if (url.pathname === '/drive/v3/files' && method === 'POST') {
      const meta = JSON.parse(String(init.body));
      return Response.json({ id: this.add({ ...meta, parents: [], trashed: false }) });
    }
    if (url.pathname === '/drive/v3/files' && method === 'GET') {
      const parent = /'([^']+)' in parents/.exec(url.searchParams.get('q')!)![1]!;
      const files = [...this.files]
        .filter(([, f]) => f.parents.includes(parent) && !f.trashed)
        .map(([id, f]) => ({ id, name: f.name, createdTime: f.createdTime }));
      // Google pořadí nezaručuje: vrací liché a pak sudé položky pozpátku.
      const mixed = [
        ...files.filter((_, i) => i % 2),
        ...files.filter((_, i) => !(i % 2)),
      ].reverse();
      return Response.json({ files: mixed });
    }
    const one = /^\/drive\/v3\/files\/([^/]+)$/.exec(url.pathname);
    if (one) {
      const file = this.files.get(one[1]!);
      if (!file) return Response.json({ error: { status: 'NOT_FOUND' } }, { status: 404 });
      if (method === 'DELETE') {
        this.files.delete(one[1]!);
        return new Response(null, { status: 204 });
      }
      return Response.json({ id: one[1], trashed: file.trashed, mimeType: file.mimeType });
    }
    if (url.pathname === '/upload/drive/v3/files') {
      if (this.failUploads)
        return Response.json({ error: { status: 'INTERNAL' } }, { status: 500 });
      if (url.searchParams.get('uploadType') === 'multipart') {
        const bytes = new Uint8Array(init.body as Uint8Array);
        const boundary = /boundary=(.+)$/.exec(new Headers(init.headers).get('content-type')!)![1]!;
        const text = new TextDecoder('latin1').decode(bytes.subarray(0, 2000));
        const meta = JSON.parse(text.split('\r\n\r\n')[1]!.split('\r\n')[0]!);
        const start = text.indexOf('\r\n\r\n', text.indexOf('application/octet-stream')) + 4;
        const end = bytes.length - `\r\n--${boundary}--\r\n`.length;
        return Response.json({
          id: this.add({
            ...meta,
            trashed: false,
            body: bytes.slice(start, end),
            ...(this.uploadCreatedTime ? { createdTime: this.uploadCreatedTime } : {}),
          }),
        });
      }
      const session = `s${++this.seq}`;
      this.sessions.set(session, JSON.parse(String(init.body)));
      return new Response('{}', {
        headers: {
          location: `https://www.googleapis.com/upload/drive/v3/files?upload_id=${session}`,
        },
      });
    }
    return new Response('unexpected', { status: 500 });
  };

  resumable: Fetcher = async (input, init = {}) => {
    const url = new URL(input);
    const session = url.searchParams.get('upload_id');
    if (init.method === 'PUT' && session) {
      const meta = this.sessions.get(session)!;
      this.calls.push('PUT session');
      return Response.json({
        id: this.add({
          ...meta,
          mimeType: 'application/octet-stream',
          trashed: false,
          body: init.body as Uint8Array,
        }),
      });
    }
    return this.fetcher(input, init);
  };

  backups(folder: string): string[] {
    return [...this.files.values()]
      .filter((f) => f.parents.includes(folder))
      .map((f) => f.name)
      .sort();
  }
}

/** Nepodepsaný id_token; aplikace podpis neověřuje, protože token přichází přímo z token endpointu. */
function idToken(claims: Record<string, unknown>): string {
  const part = (v: object) =>
    btoa(JSON.stringify(v)).replace(/=+$/, '').replace(/\+/g, '-').replace(/\//g, '_');
  return `${part({ alg: 'RS256' })}.${part({ iss: 'https://accounts.google.com', aud: 'test-client', ...claims })}.sig`;
}

let google: FakeGoogle;
const keys: Record<string, BackupKeyPair> = {};

beforeEach(async () => {
  google = new FakeGoogle();
  for (const t of [
    'drive_document_copies',
    'documents',
    'document_uploads',
    'drive_backups',
    'audit_log',
    'change_sets',
    'pdf_passwords',
    'persons',
    'memberships',
    'tenants',
    'sessions',
    'users',
  ]) {
    await env.DB.prepare(`DELETE FROM ${t}`).run();
  }
  await env.DB.batch([
    env.DB.prepare(
      `INSERT INTO users (id, email) VALUES ('owner', 'o@example.com'), ('member', 'm@example.com'),
        ('other', 'x@example.com')`,
    ),
    env.DB.prepare(
      "INSERT INTO tenants (id, name) VALUES ('t1', 'Rodina A'), ('t2', 'Rodina B'), ('t3', 'Rodina C'), ('t4', 'Rodina D')",
    ),
    env.DB.prepare(
      `INSERT INTO memberships (tenant_id, user_id, role) VALUES ('t1', 'owner', 'owner'),
        ('t1', 'member', 'member'), ('t2', 'other', 'owner'), ('t3', 'owner', 'owner'), ('t4', 'owner', 'owner')`,
    ),
    env.DB.prepare(
      `INSERT INTO persons (id, tenant_id, name) VALUES ('p1', 't1', 'Jan Testovací'),
        ('p2', 't2', 'Cizí Osoba'), ('p3', 't1', 'Eva Testovací')`,
    ),
    env.DB.prepare(
      "INSERT INTO pdf_passwords (id, tenant_id, label, iv, ciphertext) VALUES ('pw1', 't1', 'Banka', 'iv', 'ct')",
    ),
  ]);
});

afterEach(() => vi.unstubAllGlobals());

function scope(tenantId: string) {
  return new TenantScope(env.DB, { tenantId, tenantName: tenantId, role: 'owner', modules: null });
}

async function connect(
  tenantId: string,
  opts: {
    refreshToken?: string;
    connectedBy?: string;
    lastSuccess?: string | null;
    folderId?: string | null;
    googleAccount?: string | null;
  } = {},
) {
  keys[tenantId] = await generateBackupKeyPair();
  const sealed = await sealToken(KEY, tenantId, opts.refreshToken ?? `rt-${tenantId}`);
  await env.DB.prepare(
    `INSERT INTO drive_backups (tenant_id, connected_by, connected_at, refresh_token_iv, refresh_token_enc,
       folder_id, public_key, key_fingerprint, last_success_at, google_account)
     VALUES (?1, ?2, '2026-12-01T10:00:00.000Z', ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
  )
    .bind(
      tenantId,
      opts.connectedBy ?? (tenantId === 't2' ? 'other' : 'owner'),
      sealed.iv,
      sealed.ciphertext,
      opts.folderId ?? null,
      keys[tenantId].publicKey,
      keys[tenantId].fingerprint,
      opts.lastSuccess ?? null,
      opts.googleAccount === undefined ? `sub-${tenantId}` : opts.googleAccount,
    )
    .run();
}

async function state(tenantId: string) {
  return env.DB.prepare('SELECT * FROM drive_backups WHERE tenant_id = ?1')
    .bind(tenantId)
    .first<Record<string, string | number | null>>();
}

async function cookie(userId: string) {
  const token = crypto.randomUUID();
  await env.DB.prepare(
    "INSERT INTO sessions (id, user_id, expires_at) VALUES (?1, ?2, '2999-01-01T00:00:00.000Z')",
  )
    .bind(await sha256Hex(token), userId)
    .run();
  return `__Host-session=${token}`;
}

const CONFIRM = { potvrzeno: '1' };

async function request(
  path: string,
  opts: {
    user?: string;
    method?: string;
    extraCookie?: string;
    bindings?: object;
    form?: Record<string, string>;
  } = {},
) {
  const cookies = [await cookie(opts.user ?? 'owner'), opts.extraCookie].filter(Boolean).join('; ');
  return app.request(
    `${BASE}${path}`,
    {
      method: opts.method ?? 'GET',
      headers: { cookie: cookies, ...(opts.method === 'POST' ? { origin: BASE } : {}) },
      ...(opts.method === 'POST' ? { body: new URLSearchParams(opts.form ?? {}) } : {}),
    },
    { ...env, ...opts.bindings },
  );
}

function setCookieValue(res: Response, name: string): string | undefined {
  const hit = res.headers.getSetCookie().find((c) => c.startsWith(`__Host-${name}=`));
  return hit?.split(';')[0]?.split('=').slice(1).join('=');
}

async function startConnect(user = 'owner', tenant = 't1') {
  const res = await request(`/t/${tenant}/zaloha/pripojit`, { method: 'POST', user });
  expect(res.status).toBe(303);
  const location = new URL(res.headers.get('location')!);
  return { location, cookie: `__Host-drive_connect=${setCookieValue(res, 'drive_connect')}` };
}

async function decrypt(tenantId: string, body: Uint8Array) {
  return decryptBackup(body, JSON.stringify(keys[tenantId]!.privateJwk)) as Promise<{
    header: { tenant: string; tables: Record<string, number>; key_fingerprint: string };
    ndjson: string;
  }>;
}

describe('export', () => {
  it('contains only the family data and skips secrets and staging', async () => {
    const data = await exportTenant(env.DB, scope('t1'));
    const text = await new Response(
      new Blob([data.gzip]).stream().pipeThrough(new DecompressionStream('gzip')),
    ).text();
    const lines = text
      .trim()
      .split('\n')
      .map((l) => JSON.parse(l) as { table: string; row: Record<string, unknown> });
    expect(lines.filter((l) => l.table === 'tenants').map((l) => l.row.id)).toEqual(['t1']);
    expect(
      lines
        .filter((l) => l.table === 'persons')
        .map((l) => l.row.name)
        .sort(),
    ).toEqual(['Eva Testovací', 'Jan Testovací']);
    expect(text).not.toContain('Cizí Osoba');
    expect(lines.every((l) => l.table === 'tenants' || l.row.tenant_id === 't1')).toBe(true);
    expect(data.tables.persons).toBe(2);
    expect(data.tables.memberships).toBe(2);
    const tables = await tenantTables(env.DB);
    for (const skipped of [
      'pdf_passwords',
      'drive_backups',
      'sessions',
      'mcp_connections',
      'mcp_connection_households',
      'mcp_tool_calls',
      'transaction_save_receipts',
      'category_catalog_rows',
      'category_catalog_seals',
    ]) {
      expect(tables).not.toContain(skipped);
      expect(data.tables).not.toHaveProperty(skipped);
    }
    expect(tables).toContain('transactions');
  });

  it('refuses a backup over the size limit', async () => {
    await expect(exportTenant(env.DB, scope('t1'), 10)).rejects.toThrow(/MiB/);
  });
});

describe('drive backup run', () => {
  it('uploads an encrypted backup that the restore script opens', async () => {
    await connect('t1');
    const result = await runDriveBackup(
      env,
      scope('t1'),
      google.fetcher,
      new Date('2026-12-14T01:30:00Z'),
    );
    expect(result).toMatchObject({
      ok: true,
      fileName: 'rodinne-finance-t1-2026-12-14T013000Z.rfbak',
    });
    const row = (await state('t1'))!;
    expect(row.last_success_at).toBe('2026-12-14T01:30:00.000Z');
    expect(row.last_error).toBeNull();
    const file = google.files.get(row.last_file_id as string)!;
    expect(file.parents).toEqual([row.folder_id]);
    expect(google.files.get(row.folder_id as string)!.name).toBe('Rodinné finance – zálohy');
    expect(row.last_size).toBe(file.body!.byteLength);

    const { header, ndjson } = await decrypt('t1', file.body!);
    expect(header.tenant).toBe('t1');
    expect(header.key_fingerprint).toBe(keys.t1!.fingerprint);
    expect(header.tables.persons).toBe(2);
    expect(ndjson).toContain('Jan Testovací');
    expect(ndjson).not.toContain('Cizí Osoba');
    expect(verifyCounts(header, ndjson).mismatches).toEqual([]);
    expect(new TextDecoder().decode(file.body!)).not.toContain('Jan Testovací');
    await expect(
      decryptBackup(file.body!, JSON.stringify((await generateBackupKeyPair()).privateJwk)),
    ).rejects.toThrow();
  });

  it('recreates a deleted folder', async () => {
    await connect('t1', { folderId: 'gone' });
    expect((await runDriveBackup(env, scope('t1'), google.fetcher)).ok).toBe(true);
    const row = (await state('t1'))!;
    expect(row.folder_id).not.toBe('gone');
    expect(google.files.has(row.folder_id as string)).toBe(true);
  });

  it('keeps the last 8 backups of the family and leaves other files alone', async () => {
    const folder = google.add({
      name: 'x',
      parents: [],
      mimeType: 'application/vnd.google-apps.folder',
      trashed: false,
    });
    for (let day = 1; day <= 10; day++) {
      google.add({
        name: `rodinne-finance-t1-2026-11-${String(day).padStart(2, '0')}.rfbak`,
        createdTime: `2026-11-${String(day).padStart(2, '0')}T01:30:00.000Z`,
        parents: [folder],
        mimeType: 'application/octet-stream',
        trashed: false,
      });
    }
    google.add({ name: 'poznamky.txt', parents: [folder], mimeType: 'text/plain', trashed: false });
    google.add({
      name: 'rodinne-finance-t2-2026-10-01.rfbak',
      parents: [folder],
      mimeType: 'x',
      trashed: false,
    });
    await connect('t1', { folderId: folder });
    const result = await runDriveBackup(
      env,
      scope('t1'),
      google.fetcher,
      new Date('2026-12-14T01:30:00Z'),
    );
    expect(result).toMatchObject({ ok: true, pruned: 3 });
    const names = google.backups(folder);
    expect(names.filter((n) => n.startsWith('rodinne-finance-t1-'))).toEqual([
      ...[4, 5, 6, 7, 8, 9, 10].map(
        (d) => `rodinne-finance-t1-2026-11-${String(d).padStart(2, '0')}.rfbak`,
      ),
      'rodinne-finance-t1-2026-12-14T013000Z.rfbak',
    ]);
    expect(names).toContain('poznamky.txt');
    expect(names).toContain('rodinne-finance-t2-2026-10-01.rfbak');
  });

  it('prunes by creation time and never deletes the backup just uploaded', async () => {
    const folder = google.add({
      name: 'x',
      parents: [],
      mimeType: 'application/vnd.google-apps.folder',
      trashed: false,
    });
    const old: string[] = [];
    for (let minute = 1; minute <= 10; minute++) {
      const mm = String(minute).padStart(2, '0');
      old.push(
        google.add({
          name: `rodinne-finance-t1-2026-12-14T00${mm}00Z.rfbak`,
          createdTime: `2026-12-14T00:${mm}:00.000Z`,
          parents: [folder],
          mimeType: 'application/octet-stream',
          trashed: false,
        }),
      );
    }
    // Two files with the same createdTime and name differ only by id.
    old.push(
      google.add({
        name: 'rodinne-finance-t1-2026-12-14T001000Z.rfbak',
        createdTime: '2026-12-14T00:10:00.000Z',
        parents: [folder],
        mimeType: 'application/octet-stream',
        trashed: false,
      }),
    );
    // Clock skew: the new upload looks older than everything else.
    google.uploadCreatedTime = '2026-12-13T23:00:00.000Z';
    await connect('t1', { folderId: folder });
    const result = await runDriveBackup(
      env,
      scope('t1'),
      google.fetcher,
      new Date('2026-12-14T01:30:00Z'),
    );
    expect(result).toMatchObject({ ok: true, pruned: 4 });
    const current = (await state('t1'))!.last_file_id as string;
    expect(google.files.has(current)).toBe(true);
    const left = [...google.files.keys()].filter((id) => old.includes(id));
    // Newest 7 by createdTime (minutes 05–10 plus the duplicate of minute 10) stay.
    expect(left.sort()).toEqual(old.slice(4).sort());
  });

  it('uses a resumable upload for large files', async () => {
    const folder = google.add({
      name: 'x',
      parents: [],
      mimeType: 'application/vnd.google-apps.folder',
      trashed: false,
    });
    const big = new Uint8Array(MULTIPART_LIMIT + 1);
    const id = await uploadFile(google.resumable, 'at-x', folder, 'big.rfbak', big);
    expect(google.calls).toContain('PUT session');
    expect((google.files.get(id)!.body as Uint8Array).byteLength).toBe(MULTIPART_LIMIT + 1);
  });

  it('backs up only connected families that are due and isolates failures', async () => {
    const now = new Date('2026-12-14T01:30:00Z');
    await connect('t1'); // never backed up
    await connect('t2', { lastSuccess: '2026-12-12T01:30:00.000Z' }); // recent
    await connect('t3', { refreshToken: 'rt-revoked', lastSuccess: '2026-12-05T01:30:00.000Z' });
    await connect('t4', { lastSuccess: '2026-12-07T01:30:05.000Z' }); // exactly a week ago
    google.invalid.add('rt-revoked');
    const result = await runDriveBackups(env, google.fetcher, now);
    expect(result).toEqual({ t1: 'ok', t3: 'failed', t4: 'ok' });
    const t3 = (await state('t3'))!;
    expect(t3.refresh_token_enc).toBeNull();
    expect(t3.refresh_token_iv).toBeNull();
    expect(t3.last_error).toMatch(/Připojte Disk znovu/);
    expect(t3.consecutive_failures).toBe(1);
    expect((await state('t2'))!.last_success_at).toBe('2026-12-12T01:30:00.000Z');
    // A disconnected family is skipped on the next run.
    expect(await runDriveBackups(env, google.fetcher, new Date('2026-12-15T01:30:00Z'))).toEqual(
      {},
    );
  });

  it('skips archived families', async () => {
    await connect('t1');
    await env.DB.prepare(
      "UPDATE tenants SET archived_at = '2026-12-01T00:00:00.000Z' WHERE id = 't1'",
    ).run();
    expect(await runDriveBackups(env, google.fetcher, new Date('2026-12-14T01:30:00Z'))).toEqual(
      {},
    );
  });

  it('records upload errors and keeps the connection', async () => {
    await connect('t1');
    google.failUploads = true;
    const result = await runDriveBackup(env, scope('t1'), google.fetcher);
    expect(result).toMatchObject({ ok: false, disconnected: false });
    const row = (await state('t1'))!;
    expect(row.refresh_token_enc).not.toBeNull();
    expect(row.last_error).toMatch(/Nahrání zálohy/);
    expect(row.consecutive_failures).toBe(1);
  });

  it('does not clear a connection replaced while the backup was running', async () => {
    await connect('t1', { refreshToken: 'rt-old' });
    google.invalid.add('rt-old');
    const replacement = await sealToken(KEY, 't1', 'rt-new');
    const fetcher: Fetcher = async (input, init) => {
      if (String(input) === 'https://oauth2.googleapis.com/token') {
        await env.DB.prepare(
          'UPDATE drive_backups SET refresh_token_iv = ?2, refresh_token_enc = ?3 WHERE tenant_id = ?1',
        )
          .bind('t1', replacement.iv, replacement.ciphertext)
          .run();
      }
      return google.fetcher(input, init);
    };
    const result = await runDriveBackup(env, scope('t1'), fetcher);
    expect(result).toMatchObject({ ok: false, disconnected: true });
    const row = (await state('t1'))!;
    expect(row.refresh_token_enc).toBe(replacement.ciphertext);
    expect(row.consecutive_failures).toBe(0);
    expect((await runDriveBackup(env, scope('t1'), google.fetcher)).ok).toBe(true);
  });

  it('stops when the connecting user is no longer the owner', async () => {
    await connect('t1');
    await env.DB.prepare(
      "UPDATE memberships SET role = 'member' WHERE tenant_id = 't1' AND user_id = 'owner'",
    ).run();
    const result = await runDriveBackup(env, scope('t1'), google.fetcher);
    expect(result).toMatchObject({ ok: false, disconnected: true });
    expect(google.revoked).toEqual(['rt-t1']);
    expect(google.calls.some((c) => c.includes('upload'))).toBe(false);
    expect((await state('t1'))!.refresh_token_enc).toBeNull();
  });

  it('does nothing without DRIVE_TOKEN_KEY', async () => {
    await connect('t1');
    const withoutKey = { ...env };
    delete withoutKey.DRIVE_TOKEN_KEY;
    expect(await runDriveBackups(withoutKey, google.fetcher)).toEqual({});
    expect(google.calls).toEqual([]);
  });

  it('nightly cron still writes the R2 backup when Drive fails', async () => {
    await connect('t1');
    vi.stubGlobal('fetch', async () => {
      throw new Error('network down');
    });
    const waits: Promise<unknown>[] = [];
    await worker.scheduled!({ cron: '30 1 * * *', scheduledTime: Date.now(), noRetry() {} }, env, {
      waitUntil: (p: Promise<unknown>) => waits.push(p),
      passThroughOnException() {},
      props: {},
    } as unknown as ExecutionContext);
    await Promise.allSettled(waits);
    const date = new Date().toISOString().slice(0, 10);
    expect(await env.FILES.head(`backups/${date}/manifest.json`)).not.toBeNull();
    expect((await state('t1'))!.last_error).toBeTruthy();
  });
});

describe('drive page and OAuth', () => {
  it('is only for the current owner', async () => {
    expect((await request('/t/t1/zaloha', { user: 'member' })).status).toBe(403);
    expect(
      (await request('/t/t1/zaloha/pripojit', { user: 'member', method: 'POST' })).status,
    ).toBe(403);
    expect((await request('/t/t1/zaloha/odpojit', { user: 'member', method: 'POST' })).status).toBe(
      403,
    );
    expect((await request('/t/t2/zaloha', { user: 'owner' })).status).toBe(404);
    const settings = await (await request('/t/t1/domacnost')).text();
    expect(settings).toContain('/t/t1/zaloha');
    expect(await (await request('/t/t1/domacnost', { user: 'member' })).text()).not.toContain(
      '/t/t1/zaloha',
    );
  });

  it('works without DRIVE_TOKEN_KEY and says so', async () => {
    const bindings = { DRIVE_TOKEN_KEY: undefined };
    const res = await request('/t/t1/zaloha', { bindings });
    expect(res.status).toBe(200);
    const html = await res.text();
    expect(html).toContain('Záloha na Disk není na serveru nastavená');
    expect(html).not.toContain('/zaloha/pripojit');
    expect(res.headers.get('content-security-policy')).toMatch(/form-action 'self'(;|$)/);
    expect(
      formError(await request('/t/t1/zaloha/pripojit', { method: 'POST', bindings })),
    ).toContain('není na serveru nastavená');
  });

  it('lets the connect form redirect to the Google consent', async () => {
    const res = await request('/t/t1/zaloha');
    expect(await res.text()).toContain('/zaloha/pripojit');
    expect(res.headers.get('content-security-policy')).toMatch(
      /form-action 'self' https:\/\/accounts\.google\.com(;|$)/,
    );
  });

  it('starts the Drive consent with PKCE, offline access and only drive.file', async () => {
    const { location, cookie } = await startConnect();
    expect(location.origin).toBe('https://accounts.google.com');
    const q = location.searchParams;
    expect(q.get('scope')).toBe(`openid ${DRIVE_SCOPE}`);
    expect(q.get('redirect_uri')).toBe(`${BASE}/auth/callback`);
    expect(q.get('access_type')).toBe('offline');
    expect(q.get('prompt')).toBe('consent');
    expect(q.get('include_granted_scopes')).toBe('false');
    expect(q.get('code_challenge_method')).toBe('S256');
    expect(q.get('login_hint')).toBe('o@example.com');
    expect(cookie).toMatch(/drive_connect=.+/);
  });

  it('connects, shows the private key once and stores only encrypted secrets', async () => {
    vi.stubGlobal('fetch', google.fetcher);
    const { location, cookie } = await startConnect();
    const res = await request(
      `/auth/callback?code=c1&state=${location.searchParams.get('state')}`,
      {
        extraCookie: cookie,
      },
    );
    expect(res.status).toBe(200);
    expect(res.headers.get('cache-control')).toBe('no-store');
    const html = await res.text();
    expect(html).toContain('Aplikace ho nemá');
    const jwk = JSON.parse(
      /<textarea[^>]*>([\s\S]*?)<\/textarea>/.exec(html)![1]!.replace(/&#34;/g, '"'),
    ) as JsonWebKey;
    expect(jwk.d).toBeTruthy();

    const row = (await state('t1'))!;
    expect(row.connected_by).toBe('owner');
    expect(row.google_account).toBe('google-sub-1');
    const dump = JSON.stringify(row);
    expect(dump).not.toContain('rt-secret-from-google');
    expect(dump).not.toContain(jwk.d!);
    const audit = await env.DB.prepare(
      "SELECT * FROM audit_log WHERE entity = 'drive_backups'",
    ).all();
    expect(audit.results).toHaveLength(1);
    expect(JSON.stringify(audit.results)).not.toContain('rt-secret-from-google');
    expect(JSON.stringify(audit.results)).not.toContain(jwk.d!);

    // The key shown matches the stored public key: a backup opens with it.
    keys.t1 = {
      privateJwk: jwk,
      publicKey: row.public_key as string,
      fingerprint: row.key_fingerprint as string,
    };
    const run = await runDriveBackup(env, scope('t1'), google.fetcher);
    expect(run.ok).toBe(true);
    const file = google.files.get((await state('t1'))!.last_file_id as string)!;
    expect((await decrypt('t1', file.body!)).header.tenant).toBe('t1');

    // Reconnecting keeps the key and does not show a private key again.
    const again = await startConnect();
    const res2 = await request(
      `/auth/callback?code=c2&state=${again.location.searchParams.get('state')}`,
      {
        extraCookie: again.cookie,
      },
    );
    expect(res2.status).toBe(303);
    expect((await state('t1'))!.key_fingerprint).toBe(row.key_fingerprint);
  });

  it('refuses a grant without a refresh token or without drive.file', async () => {
    vi.stubGlobal('fetch', google.fetcher);
    for (const response of [
      { access_token: 'at', scope: DRIVE_SCOPE },
      { access_token: 'at', refresh_token: 'rt', scope: 'openid email' },
    ]) {
      google.codeResponse = response;
      const { location, cookie } = await startConnect();
      const res = await request(
        `/auth/callback?code=c&state=${location.searchParams.get('state')}`,
        {
          extraCookie: cookie,
        },
      );
      expect(res.status).toBe(400);
      expect(await state('t1')).toBeNull();
    }
  });

  it('refuses a callback for a user who is not the owner from the cookie', async () => {
    vi.stubGlobal('fetch', google.fetcher);
    const { location, cookie } = await startConnect();
    const res = await request(`/auth/callback?code=c&state=${location.searchParams.get('state')}`, {
      user: 'member',
      extraCookie: cookie,
    });
    expect(res.status).toBe(403);
    // Owner demoted between start and callback.
    const second = await startConnect();
    await env.DB.prepare(
      "UPDATE memberships SET role = 'member' WHERE tenant_id = 't1' AND user_id = 'owner'",
    ).run();
    const res2 = await request(
      `/auth/callback?code=c&state=${second.location.searchParams.get('state')}`,
      {
        extraCookie: second.cookie,
      },
    );
    expect(res2.status).toBe(403);
    expect(await state('t1')).toBeNull();
    expect(google.calls).toEqual([]);
  });

  it('leaves the login flow alone when the state belongs to the login', async () => {
    const { cookie } = await startConnect();
    const res = await request('/auth/callback?code=c&state=other', { extraCookie: cookie });
    expect(res.status).toBe(400);
    expect(await res.text()).toContain('Přihlášení vypršelo');
  });

  it('disconnects, revokes the token and keeps Drive files', async () => {
    vi.stubGlobal('fetch', google.fetcher);
    await connect('t1', { refreshToken: 'rt-live', folderId: 'folder-1' });
    // Odpojení je nevratné: bez výslovného potvrzení se nic nestane.
    const unconfirmed = await request('/t/t1/zaloha/odpojit', { method: 'POST' });
    expect(unconfirmed.status).toBe(303);
    expect(toastFrom(unconfirmed)).toMatchObject({ kind: 'error' });
    expect(google.revoked).toEqual([]);
    expect(await state('t1')).not.toBeNull();
    const page = await (await request('/t/t1/zaloha')).text();
    expect(page).toContain('<details class="confirm"><summary class="button danger">');
    expect(page).toContain('name="potvrzeno" value="1"');
    const res = await request('/t/t1/zaloha/odpojit', { method: 'POST', form: CONFIRM });
    expect(res.status).toBe(303);
    expect(toastFrom(res)).toMatchObject({ kind: 'info' });
    expect(google.revoked).toEqual(['rt-live']);
    expect(await state('t1')).toBeNull();
    expect(google.calls.filter((c) => c.startsWith('DELETE'))).toEqual([]);
    const audit = await env.DB.prepare(
      "SELECT action FROM audit_log WHERE entity = 'drive_backups' AND tenant_id = 't1'",
    ).all();
    expect(audit.results).toEqual([{ action: 'delete' }]);
  });

  it('does not revoke when the same Google account backs up another family', async () => {
    vi.stubGlobal('fetch', google.fetcher);
    await connect('t1', { googleAccount: 'shared-sub', refreshToken: 'rt-a' });
    await connect('t3', { googleAccount: 'shared-sub', refreshToken: 'rt-b' });
    expect((await request('/t/t1/zaloha/odpojit', { method: 'POST', form: CONFIRM })).status).toBe(
      303,
    );
    expect(google.revoked).toEqual([]);
    expect(await state('t1')).toBeNull();
    expect((await runDriveBackup(env, scope('t3'), google.fetcher)).ok).toBe(true);
    // The last connection of the account revokes.
    expect((await request('/t/t3/zaloha/odpojit', { method: 'POST', form: CONFIRM })).status).toBe(
      303,
    );
    expect(google.revoked).toEqual(['rt-b']);
  });

  it('does not revoke a token of an unknown Google account', async () => {
    vi.stubGlobal('fetch', google.fetcher);
    await connect('t1', { googleAccount: null });
    expect((await request('/t/t1/zaloha/odpojit', { method: 'POST', form: CONFIRM })).status).toBe(
      303,
    );
    expect(google.revoked).toEqual([]);
    expect(await state('t1')).toBeNull();
  });

  it('keeps the shared account authorised when ownership of one family is lost', async () => {
    await connect('t1', { googleAccount: 'shared-sub' });
    await connect('t3', { googleAccount: 'shared-sub' });
    await env.DB.prepare(
      "UPDATE memberships SET role = 'member' WHERE tenant_id = 't1' AND user_id = 'owner'",
    ).run();
    expect(await runDriveBackup(env, scope('t1'), google.fetcher)).toMatchObject({
      ok: false,
      disconnected: true,
    });
    expect(google.revoked).toEqual([]);
    expect((await state('t1'))!.refresh_token_enc).toBeNull();
    expect((await runDriveBackup(env, scope('t3'), google.fetcher)).ok).toBe(true);
  });

  it('reads the Google account only from a matching id_token', async () => {
    expect(accountFromIdToken(idToken({ sub: 's1' }), 'test-client')).toBe('s1');
    expect(accountFromIdToken(idToken({ sub: 's1', aud: 'other' }), 'test-client')).toBeNull();
    expect(
      accountFromIdToken(idToken({ sub: 's1', iss: 'https://evil.test' }), 'test-client'),
    ).toBeNull();
    expect(accountFromIdToken(idToken({}), 'test-client')).toBeNull();
    expect(accountFromIdToken('garbage', 'test-client')).toBeNull();
    expect(accountFromIdToken(undefined, 'test-client')).toBeNull();
  });

  it('shows the status and runs a backup on demand', async () => {
    vi.stubGlobal('fetch', google.fetcher);
    await connect('t1');
    const run = await request('/t/t1/zaloha/spustit', { method: 'POST' });
    expect(run.headers.get('location')).toBe('/t/t1/zaloha');
    const html = await (await request('/t/t1/zaloha', { extraCookie: flashCookie(run) })).text();
    expect(html).toContain('Připojeno uživatelem o@example.com');
    expect(html).toContain('Záloha je nahraná na Disk');
    expect(html).toContain('rodinne-finance-t1-');
    expect(html).toContain(keys.t1!.fingerprint);
  });

  it('creates a new key on request and shows it once', async () => {
    await connect('t1');
    const old = keys.t1!.fingerprint;
    const res = await request('/t/t1/zaloha/klic', { method: 'POST' });
    expect(res.status).toBe(200);
    const fp = (await state('t1'))!.key_fingerprint;
    expect(fp).not.toBe(old);
    expect(await res.text()).toContain(fp as string);
  });
});

describe('document originals on Drive', () => {
  async function original(tenantId: string, bytes: Uint8Array, store = true) {
    const sha = await hash(bytes);
    const id = 'up-' + sha.slice(0, 8);
    await env.DB.batch([
      env.DB.prepare(
        `INSERT INTO document_uploads (id, tenant_id, user_id, client_id, name, expected_hash, size, next_part,
           state, mime, document_id, expires_at)
         VALUES (?1, ?2, 'owner', ?1, 'Syntetická účtenka.pdf', ?3, ?4, 1, 'verified', 'application/pdf', ?5, '2999-01-01')`,
      ).bind(id, tenantId, sha, bytes.length, 'doc-' + id),
      env.DB.prepare(
        `INSERT INTO documents (id, tenant_id, upload_id, name, sha256, size, mime)
         VALUES (?1, ?2, ?3, 'Syntetická účtenka.pdf', ?4, ?5, 'application/pdf')`,
      ).bind('doc-' + id, tenantId, id, sha, bytes.length),
    ]);
    if (store) await env.FILES.put(`document-originals/${tenantId}/${sha}`, bytes);
    return sha;
  }
  const rfdocs = () =>
    [...google.files.values()].filter((f) => f.name.endsWith('.rfdoc')).map((f) => f);

  it('copies each original once, encrypted, and again only under a new key or folder', async () => {
    const bytes = new TextEncoder().encode('%PDF-1.4\nsyntetický doklad A\n%%EOF\n');
    const sha = await original('t1', bytes);
    const missing = await original('t1', new TextEncoder().encode('chybí v R2'), false);
    await connect('t1');
    const first = await runDriveBackup(env, scope('t1'), google.fetcher);
    expect(first).toMatchObject({ ok: true, originals: { copied: 1, failed: 1, remaining: 1 } });
    const [copy] = rfdocs();
    expect(copy!.name).toBe(`rodinne-finance-t1-doklad-${sha}-${keys.t1!.fingerprint}.rfdoc`);
    expect(new TextDecoder().decode(copy!.body!)).not.toContain('syntetický doklad A');
    const { header, document } = (await decryptBackup(
      copy!.body!,
      JSON.stringify(keys.t1!.privateJwk),
    )) as { header: { sha256: string; mime: string }; document: Uint8Array };
    expect(document).toEqual(bytes);
    expect(header).toMatchObject({ sha256: sha, mime: 'application/pdf' });

    const second = await runDriveBackup(env, scope('t1'), google.fetcher);
    expect(second).toMatchObject({ ok: true, originals: { copied: 0, failed: 1, remaining: 1 } });
    expect(rfdocs()).toHaveLength(1);

    const page = await request('/t/t1/zaloha');
    expect(await page.text()).toContain('1 z 2 na Disku');

    const rotated = await generateBackupKeyPair();
    await env.DB.prepare(
      'UPDATE drive_backups SET public_key = ?2, key_fingerprint = ?3 WHERE tenant_id = ?1',
    )
      .bind('t1', rotated.publicKey, rotated.fingerprint)
      .run();
    await runDriveBackup(env, scope('t1'), google.fetcher);
    expect(rfdocs().map((f) => f.name)).toContain(
      `rodinne-finance-t1-doklad-${sha}-${rotated.fingerprint}.rfdoc`,
    );
    expect(rfdocs()).toHaveLength(2);
    expect(missing).not.toBe(sha);
  });

  it("never copies another family's originals", async () => {
    await original('t2', new TextEncoder().encode('%PDF-1.4\ncizí doklad\n%%EOF\n'));
    await connect('t1');
    expect(await runDriveBackup(env, scope('t1'), google.fetcher)).toMatchObject({
      ok: true,
      originals: { copied: 0, failed: 0, remaining: 0 },
    });
    expect(rfdocs()).toHaveLength(0);
  });
});
