import type { ChangeMeta } from '../changes';
import { pairInternalTransfers } from '../pairing';
import { classifyUnclassified } from '../rules';
import type { TenantScope } from '../tenancy';
import { addDays, parseAccount } from './common';
import {
  checkBalance,
  extractLines,
  parseStatement,
  PdfPasswordError,
  StatementFormatError,
} from './index';
import type { Line } from './pdf';
import type { ParsedStatement, ParsedTransaction } from './types';

export const MAX_STATEMENT_BYTES = 10 * 1024 * 1024;

export type StatementSource = 'email' | 'upload' | 'mcp';

export interface ImportResult {
  statementId: string;
  status: 'imported' | 'needs_review' | 'failed' | 'duplicate';
  imported: number;
  skipped: number;
  message: string | null;
}

interface AccountRow {
  id: string;
  number: string | null;
  bank_code: string | null;
}

export class StatementInputError extends Error {}

/**
 * Uloží PDF výpis do R2, rozparsuje ho, ověří zůstatky a vloží pohyby, které v účtu ještě nejsou.
 * Výpis, který nejde přečíst nebo nesedí, zůstane uložený se stavem k ruční kontrole.
 */
export async function importStatement(
  scope: TenantScope,
  files: R2Bucket,
  input: {
    data: Uint8Array;
    filename: string | null;
    source: StatementSource;
    userId: string | null;
  },
  extract: (data: Uint8Array) => Promise<Line[]> = extractLines,
): Promise<ImportResult> {
  scope.require('transactions', 'write');
  const { data } = input;
  if (data.byteLength === 0 || data.byteLength > MAX_STATEMENT_BYTES) {
    throw new StatementInputError('Soubor je prázdný nebo větší než 10 MB');
  }
  if (new TextDecoder().decode(data.subarray(0, 5)) !== '%PDF-') {
    throw new StatementInputError('Soubor není PDF');
  }

  const sha = await sha256Bytes(data);
  const existing = await scope
    .prepare('SELECT id, status FROM statements WHERE tenant_id = ?1 AND sha256 = ?2', sha)
    .first<{ id: string; status: string }>();
  // Nepřečtený nebo nezařazený výpis jde nahrát znovu, třeba po doplnění čtečky nebo účtu.
  if (existing && (existing.status === 'failed' || existing.status === 'needs_review')) {
    await scope
      .prepare('DELETE FROM statements WHERE tenant_id = ?1 AND id = ?2', existing.id)
      .run();
  } else if (existing) {
    return {
      statementId: existing.id,
      status: 'duplicate',
      imported: 0,
      skipped: 0,
      message: 'Tento soubor už byl nahrán',
    };
  }

  const statementId = crypto.randomUUID();
  const r2Key = `statements/${scope.tenantId}/${sha}.pdf`;
  await files.put(r2Key, data, { httpMetadata: { contentType: 'application/pdf' } });

  let parsed: ParsedStatement;
  try {
    parsed = parseStatement(await extract(data));
  } catch (err) {
    const message =
      err instanceof PdfPasswordError || err instanceof StatementFormatError
        ? err.message
        : 'Výpis se nepodařilo přečíst';
    await insertStatement(
      scope,
      statementId,
      sha,
      r2Key,
      input,
      null,
      null,
      'failed',
      message,
      null,
    );
    return { statementId, status: 'failed', imported: 0, skipped: 0, message };
  }

  const account = await findAccount(scope, parsed.accountNumber);
  const balance = checkBalance(parsed);
  let problem: string | null = null;
  if (!account) problem = `Účet ${parsed.accountNumber} není v této rodině evidovaný`;
  else if (balance.status === 'mismatch') {
    problem = `Pohyby nesedí se zůstatky (rozdíl ${(balance.difference! / 100).toFixed(2)} ${parsed.currency})`;
  }
  if (problem || !account) {
    await insertStatement(
      scope,
      statementId,
      sha,
      r2Key,
      input,
      parsed,
      account?.id ?? null,
      'needs_review',
      problem,
      balance.difference,
    );
    return { statementId, status: 'needs_review', imported: 0, skipped: 0, message: problem };
  }

  const fresh = await newTransactions(scope, account.id, parsed);
  const changeSetId = crypto.randomUUID();
  const meta: ChangeMeta = {
    source: 'import',
    userId: input.userId,
    description: `Import výpisu ${parsed.bank} ${parsed.accountNumber} ${parsed.periodFrom ?? ''}–${parsed.periodTo ?? ''}`,
  };
  const writes: D1PreparedStatement[] = [
    scope.prepare(
      `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, applied_at)
       VALUES (?2, ?1, ?3, ?4, ?5, 'applied', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
      changeSetId,
      meta.userId,
      meta.source,
      meta.description,
    ),
    statementInsert(
      scope,
      statementId,
      sha,
      r2Key,
      input,
      parsed,
      account.id,
      'imported',
      null,
      balance.difference,
      fresh.length,
      changeSetId,
    ),
    scope.prepare(
      `INSERT INTO audit_log (tenant_id, change_set_id, user_id, source, entity, entity_id, action, after)
       VALUES (?1, ?2, ?3, ?4, 'statements', ?5, 'insert', ?6)`,
      changeSetId,
      meta.userId,
      meta.source,
      statementId,
      JSON.stringify({
        bank: parsed.bank,
        account_id: account.id,
        imported: fresh.length,
        transactions: parsed.transactions.length,
      }),
    ),
  ];
  for (const { tx, key } of fresh) {
    writes.push(
      scope.prepare(
        `INSERT INTO transactions (tenant_id, id, account_id, statement_id, bank_tx_id, dedup_key, booked_at, value_at, amount, currency,
           counterparty_name, counterparty_account, vs, ks, ss, message, kind, bank_category, raw)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16, ?17, ?18, ?19)
         ON CONFLICT (tenant_id, dedup_key) DO NOTHING`,
        crypto.randomUUID(),
        account.id,
        statementId,
        tx.bankTxId,
        key,
        tx.bookedAt,
        tx.valueAt,
        tx.amount,
        tx.currency,
        tx.counterpartyName,
        tx.counterpartyAccount,
        tx.vs,
        tx.ks,
        tx.ss,
        tx.message,
        tx.kind,
        tx.bankCategory,
        JSON.stringify(tx),
      ),
    );
  }
  await scope.batch(writes);

  if (fresh.length > 0) {
    await classifyUnclassified(scope, input.userId);
    await pairInternalTransfers(scope, input.userId);
  }
  return {
    statementId,
    status: 'imported',
    imported: fresh.length,
    skipped: parsed.transactions.length - fresh.length,
    message: null,
  };
}

async function findAccount(scope: TenantScope, accountNumber: string): Promise<AccountRow | null> {
  const rows = await scope
    .prepare(
      'SELECT id, number, bank_code FROM accounts WHERE tenant_id = ?1 AND number IS NOT NULL',
    )
    .all<AccountRow>();
  return (
    rows.results.find((a) => parseAccount(`${a.number}/${a.bank_code}`) === accountNumber) ?? null
  );
}

/** Kolik dní se může datum téhož pohybu lišit mezi zdroji (zaúčtování vs. provedení). */
const DATE_TOLERANCE_DAYS = 3;

/**
 * Pohyby, které v účtu ještě nejsou. Pohyb je už evidovaný, když účet v období výpisu obsahuje
 * stejnou částku ve stejný den, případně do 3 dnů (jiný zdroj může brát datum provedení místo
 * zaúčtování). Každý evidovaný pohyb se spáruje nejvýš s jedním z výpisu.
 */
async function newTransactions(
  scope: TenantScope,
  accountId: string,
  parsed: ParsedStatement,
): Promise<{ tx: ParsedTransaction; key: string }[]> {
  if (parsed.transactions.length === 0) return [];
  const dates = parsed.transactions.map((t) => t.bookedAt).sort();
  const from = parsed.periodFrom ?? addDays(dates[0]!, -DATE_TOLERANCE_DAYS);
  const to = parsed.periodTo ?? addDays(dates[dates.length - 1]!, DATE_TOLERANCE_DAYS);
  const rows = await scope
    .prepare(
      `SELECT booked_at, amount FROM transactions
       WHERE tenant_id = ?1 AND account_id = ?2 AND booked_at BETWEEN ?3 AND ?4`,
      accountId,
      from < dates[0]! ? from : dates[0],
      to > dates[dates.length - 1]! ? to : dates[dates.length - 1],
    )
    .all<{ booked_at: string; amount: number }>();
  const matched = alreadyRecorded(rows.results, parsed.transactions);
  const seen = new Map<string, number>();
  const out: { tx: ParsedTransaction; key: string }[] = [];
  for (const tx of parsed.transactions) {
    const slot = `${tx.bookedAt}:${tx.amount}`;
    const n = (seen.get(slot) ?? 0) + 1;
    seen.set(slot, n);
    if (matched.has(tx)) continue;
    const id = tx.bankTxId ?? [tx.counterpartyAccount ?? '', tx.vs ?? '', n].join(':');
    out.push({ tx, key: `pdf:${accountId}:${slot}:${id}` });
  }
  return out;
}

/** Pohyby výpisu, ke kterým účet už má evidovaný protějšek (stejná částka, nejbližší datum). */
export function alreadyRecorded(
  existing: { booked_at: string; amount: number }[],
  transactions: ParsedTransaction[],
): Set<ParsedTransaction> {
  const pool = existing.map((r) => ({ ...r, used: false }));
  const matched = new Set<ParsedTransaction>();
  for (const exact of [true, false]) {
    for (const tx of transactions) {
      if (matched.has(tx)) continue;
      const best = pool
        .filter(
          (e) =>
            !e.used &&
            e.amount === tx.amount &&
            (exact
              ? e.booked_at === tx.bookedAt
              : daysBetween(e.booked_at, tx.bookedAt) <= DATE_TOLERANCE_DAYS),
        )
        .sort(
          (a, b) => daysBetween(a.booked_at, tx.bookedAt) - daysBetween(b.booked_at, tx.bookedAt),
        )[0];
      if (best) {
        best.used = true;
        matched.add(tx);
      }
    }
  }
  return matched;
}

function daysBetween(a: string, b: string): number {
  return Math.abs(Date.parse(a) - Date.parse(b)) / 86_400_000;
}

function statementInsert(
  scope: TenantScope,
  id: string,
  sha: string,
  r2Key: string,
  input: { filename: string | null; source: StatementSource },
  parsed: ParsedStatement | null,
  accountId: string | null,
  status: 'imported' | 'needs_review' | 'failed',
  error: string | null,
  difference: number | null,
  imported: number | null,
  changeSetId: string | null,
): D1PreparedStatement {
  return scope.prepare(
    `INSERT INTO statements (tenant_id, id, account_id, r2_key, sha256, source, format, period_from, period_to,
       opening_balance, closing_balance, status, error, processed_at, bank, statement_no, filename,
       transaction_count, imported_count, balance_difference, change_set_id)
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, 'pdf', ?7, ?8, ?9, ?10, ?11, ?12, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
       ?13, ?14, ?15, ?16, ?17, ?18, ?19)`,
    id,
    accountId,
    r2Key,
    sha,
    input.source,
    parsed?.periodFrom ?? null,
    parsed?.periodTo ?? null,
    parsed?.openingBalance ?? null,
    parsed?.closingBalance ?? null,
    status,
    error,
    parsed?.bank ?? null,
    parsed?.statementNo ?? null,
    input.filename,
    parsed?.transactions.length ?? null,
    imported,
    difference,
    changeSetId,
  );
}

async function insertStatement(
  ...args: [
    TenantScope,
    string,
    string,
    string,
    { filename: string | null; source: StatementSource },
    ParsedStatement | null,
    string | null,
    'needs_review' | 'failed',
    string | null,
    number | null,
  ]
): Promise<void> {
  await statementInsert(...args, null, null).run();
}

async function sha256Bytes(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
