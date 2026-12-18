import type { Hono } from 'hono';
import { formatMinorAmount } from '../change-routes';
import { escape, formatDate } from '../layout';
import { ToolError } from '../mcp/tools';
import type { AppEnv } from '../types';
import { button } from '../ui';
import {
  aiConfig,
  aiEnabled,
  processRead,
  readRow,
  requestRead,
  setAiEnabled,
  type AiRead,
  type ReadRow,
} from './ai';
import { proposeDocuments } from './domain';
import { boundedBody } from './files';

const KIND_LABELS: Record<AiRead['documentKind'], string> = {
  receipt: 'účtenka',
  invoice: 'faktura',
  other: 'jiný doklad',
};

/** Předvyplnění formuláře údajů k párování z hotového čtení; vždy jen návrh k odeslání vlastníkem. */
export type FactsPrefill = { amount: string; currency: string; date: string; vs: string };
export function factsPrefill(read: AiRead): FactsPrefill | null {
  if (read.totalMinor === null || read.totalMinor <= 0 || !read.currency) return null;
  const minor = read.totalMinor;
  return {
    amount: `${Math.trunc(minor / 100)},${String(minor % 100).padStart(2, '0')}`,
    currency: read.currency,
    date: read.dueDate ?? read.issueDate ?? '',
    vs: read.vs ?? '',
  };
}

export function readSummary(read: AiRead): string {
  const parts = [
    KIND_LABELS[read.documentKind],
    read.supplierName,
    read.totalMinor !== null && read.currency
      ? formatMinorAmount(read.totalMinor, read.currency)
      : 'částka nepřečtena',
    read.issueDate ? `vystaveno ${formatDate(read.issueDate)}` : null,
    read.vs ? `VS ${read.vs}` : null,
    read.items.length ? `${read.items.length} položek` : null,
  ].filter((p): p is string => !!p);
  return `${escape(parts.join(' · '))}${read.warnings.length ? `<br><span class="muted">${escape(read.warnings.join(' '))}</span>` : ''}`;
}

/** Stav čtení u ověřeného nahrávání; tlačítko jen se souhlasem rodiny a nastaveným klíčem. */
export function readStatus(
  base: string,
  uploadId: string,
  row: Pick<ReadRow, 'status' | 'error'> | null,
  available: boolean,
): string {
  const action = (label: string) =>
    `<form method="post" action="${base}/ai/precist"><input type="hidden" name="uploadId" value="${escape(uploadId)}">${button(label, { variant: 'secondary', icon: 'search' })}</form>`;
  if (!row) return available ? action('Přečíst přes AI') : '';
  if (row.status === 'running') return '<p class="muted">Doklad se právě čte přes AI.</p>';
  if (row.status === 'pending')
    return `<p class="muted">Čtení přes AI čeká na zpracování (běží každou hodinu).</p>${available ? action('Přečíst teď') : ''}`;
  if (row.status === 'failed')
    return `<p class="muted">Čtení přes AI selhalo: ${escape(row.error ?? 'neznámá chyba')}</p>${available ? action('Zkusit znovu') : ''}`;
  return '';
}

export function aiSettings(base: string, configured: boolean, enabled: boolean): string {
  if (!configured)
    return '<section class="card"><h2>Čtení dokladů přes AI</h2><p class="muted">Není zapnuté na serveru (chybí klíč ke službě AI).</p></section>';
  return `<section class="card"><h2>Čtení dokladů přes AI</h2><p>${enabled ? 'Zapnuto.' : 'Vypnuto.'} Originály nahraných dokladů se posílají ke čtení modelu Claude přes službu OpenRouter. Přečtené údaje jen předvyplní formuláře; párování, položky ani daňové údaje nevzniknou bez vašeho potvrzení.</p><form method="post" action="${base}/ai/nastaveni"><input type="hidden" name="enabled" value="${enabled ? '0' : '1'}">${button(enabled ? 'Vypnout čtení přes AI' : 'Zapnout čtení přes AI', { variant: 'secondary' })}</form></section>`;
}

const form = async (c: { req: { raw: Request } }) =>
  new URLSearchParams(new TextDecoder().decode(await boundedBody(c.req.raw, 4096)));

export function aiRoutes(app: Hono<AppEnv>): void {
  app.post('/ai/nastaveni', async (c) => {
    const scope = c.get('tenant');
    if (scope.membership.role !== 'owner') return c.text('Nastavení mění jen vlastník.', 403);
    if (!aiConfig(c.env)) return c.text('Čtení přes AI není na serveru zapnuté.', 409);
    const enabled = (await form(c)).get('enabled') === '1';
    await setAiEnabled(scope, c.get('user').id, enabled);
    return c.redirect(`/t/${encodeURIComponent(scope.tenantId)}/doklady`, 303);
  });

  app.post('/ai/precist', async (c) => {
    const scope = c.get('tenant'),
      config = aiConfig(c.env);
    if (scope.membership.role !== 'owner') return c.text('Číst přes AI může jen vlastník.', 403);
    if (!config || !(await aiEnabled(scope)))
      return c.text('Čtení přes AI není v této domácnosti zapnuté.', 409);
    const upload = await scope
      .prepare(
        `SELECT expected_hash AS sha FROM document_uploads WHERE tenant_id=?1 AND id=?2 AND state='verified'`,
        (await form(c)).get('uploadId') ?? '',
      )
      .first<{ sha: string }>();
    if (!upload) return c.text('Nahraný doklad nebyl nalezen.', 404);
    await requestRead(scope, c.get('user').id, upload.sha);
    await processRead(scope, c.env.FILES, config, upload.sha);
    return c.redirect(`/t/${encodeURIComponent(scope.tenantId)}/doklady`, 303);
  });

  app.post('/ai/polozky', async (c) => {
    const scope = c.get('tenant'),
      base = `/t/${encodeURIComponent(scope.tenantId)}`;
    if (scope.membership.role !== 'owner') return c.text('Položky navrhuje jen vlastník.', 403);
    const documentId = (await form(c)).get('documentId') ?? '';
    const doc = await scope
      .prepare('SELECT sha256 FROM documents WHERE tenant_id=?1 AND id=?2', documentId)
      .first<{ sha256: string }>();
    const read = doc ? (await readRow(scope, doc.sha256))?.result : null;
    if (!read?.items.length || !read.currency)
      throw new ToolError('Pro tento doklad nejsou přečtené položky.');
    const existing = await scope
      .prepare(
        'SELECT count(*) AS n FROM document_items WHERE tenant_id=?1 AND document_id=?2',
        documentId,
      )
      .first<{ n: number }>();
    if (existing?.n) throw new ToolError('Doklad už položky má; přečtené položky je nenahradí.');
    const id = await proposeDocuments(
      scope,
      { userId: c.get('user').id },
      {
        reason: 'Položky dokladu přečtené přes AI, potvrzuje vlastník',
        operations: [
          {
            kind: 'set_document_items',
            documentId,
            currency: read.currency,
            items: read.items.map((i) => ({
              name: i.name,
              quantity: i.quantity,
              totalMinor: i.totalMinor,
              vatRate: i.vatRate,
              kind: i.kind,
            })),
          },
        ],
      },
      'ui',
    );
    return c.redirect(`${base}/zmeny/${encodeURIComponent(id)}`, 303);
  });
}
