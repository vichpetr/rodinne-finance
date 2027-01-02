import type { ChangeMeta } from '../changes';
import { formatDate } from '../layout';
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
import { CSAS_CARD_ALERT_KIND, type ParsedAlert } from './alerts';
import {
  ALERT_DATE_TOLERANCE_DAYS,
  matchAlertTransactions,
  type AlertCandidate,
} from './alert-matching';
import { loadPasswords } from './passwords';
import { parseTabularStatement, statementFormat, verifyXlsxArchive } from './tabular';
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
 * Uloží výpis do R2, rozparsuje ho, ověří zůstatky a vloží pohyby, které v účtu ještě nejsou.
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
    /** Secret PDF_PASSWORD_KEY; s ním se zamčené PDF zkusí otevřít uloženými hesly rodiny. */
    passwordKey?: string | undefined;
    /** Rozdíl zůstatků v haléřích, který vlastník u výpisu výslovně přijal; jiný rozdíl výpis dál zastaví. */
    acceptDifference?: number | undefined;
  },
  extract: (data: Uint8Array, passwords?: string[]) => Promise<Line[]> = extractLines,
): Promise<ImportResult> {
  scope.require('transactions', 'write');
  const { data } = input;
  if (data.byteLength === 0 || data.byteLength > MAX_STATEMENT_BYTES) {
    throw new StatementInputError('Soubor je prázdný nebo větší než 10 MB');
  }
  const format = statementFormat(data, input.filename);
  if (!format) throw new StatementInputError('Soubor není podporované PDF, CSV nebo XLSX');
  const storedInput = { ...input, format };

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
  const r2Key = `statements/${scope.tenantId}/${sha}.${format}`;
  const contentType =
    format === 'pdf'
      ? 'application/pdf'
      : format === 'csv'
        ? 'text/csv'
        : 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
  await files.put(r2Key, data, { httpMetadata: { contentType } });

  let parsed: ParsedStatement;
  try {
    if (format !== 'pdf') {
      if (format === 'xlsx') await verifyXlsxArchive(data);
      parsed = parseTabularStatement(data, input.filename!);
    } else {
      let lines: Line[];
      try {
        lines = await extract(data);
      } catch (err) {
        if (!(err instanceof PdfPasswordError) || !input.passwordKey) throw err;
        const passwords = await loadPasswords(scope, input.passwordKey);
        if (passwords.length === 0) throw err;
        lines = await extract(data, passwords);
      }
      parsed = parseStatement(lines);
    }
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
      storedInput,
      null,
      null,
      'failed',
      message,
      null,
    );
    return { statementId, status: 'failed', imported: 0, skipped: 0, message };
  }

  const { account, otherCurrency } = await findAccount(
    scope,
    parsed.accountNumber,
    parsed.currency,
  );
  const balance = checkBalance(parsed);
  let problem: string | null = null;
  if (!account) {
    problem = missingAccountMessage(
      parsed.accountNumber,
      missingCurrency(parsed.accountNumber, parsed.currency, otherCurrency),
    );
  } else if (balance.status === 'mismatch' && balance.difference !== input.acceptDifference) {
    problem = `${MISMATCH_PREFIX} (rozdíl ${differenceText(balance.difference!, parsed.currency)})`;
  } else {
    for (const v of parsed.valuations ?? []) {
      // Snímek jen s celkovou hodnotou (bez fondů a hotovosti) nemá s čím porovnat.
      if (v.holdings.length === 0 && v.cash === null) continue;
      const diff = v.value - v.holdings.reduce((sum, h) => sum + h.value, v.cash ?? 0);
      if (diff !== 0) {
        problem = `Fondy a hotovost nesedí s hodnotou portfolia (rozdíl ${(diff / 100).toFixed(2)} ${v.currency})`;
      }
    }
  }
  if (problem || !account) {
    await insertStatement(
      scope,
      statementId,
      sha,
      r2Key,
      storedInput,
      parsed,
      account?.id ?? null,
      'needs_review',
      problem,
      balance.difference,
    );
    return { statementId, status: 'needs_review', imported: 0, skipped: 0, message: problem };
  }

  const accepted =
    balance.status === 'mismatch'
      ? `Nahráno i přes rozdíl zůstatků ${differenceText(balance.difference!, parsed.currency)}`
      : null;
  const { fresh, fromAlerts } = await newTransactions(scope, account.id, parsed);
  const changeSetId = crypto.randomUUID();
  const meta: ChangeMeta = {
    source: 'import',
    userId: input.userId,
    description: `Import výpisu ${parsed.bank} ${parsed.accountNumber} ${formatDate(parsed.periodFrom)}–${formatDate(parsed.periodTo)}${accepted ? ` (${accepted.toLowerCase()})` : ''}`,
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
      storedInput,
      parsed,
      account.id,
      'imported',
      accepted,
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
  const valuationNotes: string[] = [];
  for (const valuation of parsed.valuations ?? []) {
    const known = await scope
      .prepare(
        `SELECT 1 FROM valuations WHERE tenant_id = ?1 AND account_id = ?2 AND as_of = ?3 AND source = 'statement' AND currency = ?4`,
        account.id,
        valuation.asOf,
        valuation.currency,
      )
      .first();
    valuationNotes.push(
      `${(valuation.value / 100).toFixed(2)} ${valuation.currency}${known ? ' (už evidovaná)' : ''}`,
    );
    if (known) continue;
    const valuationId = crypto.randomUUID();
    writes.push(
      scope.prepare(
        `INSERT INTO valuations (tenant_id, id, account_id, as_of, value, currency, cash, costs, source, statement_id, change_set_id)
         VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, 'statement', ?9, ?10)`,
        valuationId,
        account.id,
        valuation.asOf,
        valuation.value,
        valuation.currency,
        valuation.cash,
        valuation.costs,
        statementId,
        changeSetId,
      ),
      ...valuation.holdings.map((h, i) =>
        scope.prepare(
          `INSERT INTO valuation_holdings (tenant_id, valuation_id, position, name, isin, units, price, price_date, value)
           VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9)`,
          valuationId,
          i,
          h.name,
          h.isin,
          h.units,
          h.price,
          h.priceDate,
          h.value,
        ),
      ),
      scope.prepare(
        `INSERT INTO audit_log (tenant_id, change_set_id, user_id, source, entity, entity_id, action, after)
         VALUES (?1, ?2, ?3, ?4, 'valuations', ?5, 'insert', ?6)`,
        changeSetId,
        meta.userId,
        meta.source,
        valuationId,
        JSON.stringify({
          account_id: account.id,
          as_of: valuation.asOf,
          value: valuation.value,
          currency: valuation.currency,
        }),
      ),
    );
  }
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
  // Pohyb už zapsaný z e-mailového upozornění převezme údaje z výpisu, který je úplnější.
  for (const { tx, row } of fromAlerts) {
    writes.push(
      scope.prepare(
        `UPDATE transactions SET statement_id = ?3, bank_tx_id = ?4, booked_at = ?5, value_at = ?6,
           counterparty_name = COALESCE(?7, counterparty_name), counterparty_account = COALESCE(?8, counterparty_account),
           vs = COALESCE(?9, vs), ks = COALESCE(?10, ks), ss = COALESCE(?11, ss), message = COALESCE(?12, message),
           kind = ?13, bank_category = ?14, raw = ?15
         WHERE tenant_id = ?1 AND id = ?2`,
        row.id,
        statementId,
        tx.bankTxId,
        tx.bookedAt,
        tx.valueAt,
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
      scope.prepare(
        `INSERT INTO audit_log (tenant_id, change_set_id, user_id, source, entity, entity_id, action, before, after, reason)
         VALUES (?1, ?2, ?3, ?4, 'transactions', ?5, 'update', ?6, ?7, 'doplněno z výpisu')`,
        changeSetId,
        meta.userId,
        meta.source,
        row.id,
        JSON.stringify({ booked_at: row.booked_at }),
        JSON.stringify({ statement_id: statementId, booked_at: tx.bookedAt }),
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
    message: valuationNotes.length
      ? `Hodnota portfolia k ${formatDate(parsed.valuations![0]!.asOf)}: ${valuationNotes.join(', ')}`
      : (parsed.summary ?? null),
  };
}

export const ALERT_PREFIX = 'alert:';

export interface AlertResult {
  notificationKey: string | null;
  transactionId: string | null;
  status: 'imported' | 'duplicate' | 'needs_review';
  imported: number;
  skipped: number;
  message: string | null;
}

const LOCKED = new PdfPasswordError().message;

/**
 * Chyba výpisu bez účtu. Měna je ve zprávě, když rodina účet s tímto číslem má, ale v jiné měně
 * (měnový podúčet se stejným číslem je samostatný účet).
 */
export const missingAccountMessage = (accountNumber: string, currency?: string | null) =>
  `Účet ${accountNumber}${currency ? ` v měně ${currency}` : ''} není v této rodině evidovaný`;

/**
 * Měna do zprávy o chybějícím účtu: vždy, když účet s číslem existuje v jiné měně, a u bankovního účtu
 * (čtyřmístný kód banky) v jiné měně než CZK, aby nový účet z výpisu vznikl ve správné měně.
 */
function missingCurrency(accountNumber: string, currency: string | null, otherCurrency: boolean) {
  if (!currency) return null;
  if (otherCurrency) return currency;
  return currency !== 'CZK' && /\/\d{4}$/.test(accountNumber) ? currency : null;
}

const MISSING_ACCOUNT =
  /^Účet (\S+)\/([0-9A-Z-]+)(?: v měně ([A-Z]{3}))? není v této rodině evidovaný$/;

export interface MissingAccount {
  accountNumber: string;
  number: string;
  bankCode: string;
  currency: string | null;
}

/** Číslo, kód banky a případně měna účtu, který výpisu chybí, podle chybové zprávy importu. */
export function missingAccountOf(error: string | null): MissingAccount | null {
  const m = MISSING_ACCOUNT.exec(error ?? '');
  return m
    ? {
        accountNumber: `${m[1]}/${m[2]}`,
        number: m[1]!,
        bankCode: m[2]!,
        currency: m[3] ?? null,
      }
    : null;
}

/**
 * Znovu zpracuje výpisy, které nešly otevřít kvůli heslu, třeba po přidání nového hesla.
 * Vrací, kolik jich bylo a kolik se teď podařilo otevřít.
 */
export async function retryLockedStatements(
  scope: TenantScope,
  files: R2Bucket,
  passwordKey: string,
  userId: string | null,
  extract?: (data: Uint8Array, passwords?: string[]) => Promise<Line[]>,
): Promise<{ locked: number; opened: number }> {
  const results = await reprocessStatements(scope, files, passwordKey, userId, 'locked', extract);
  return {
    locked: results.length,
    opened: results.filter((r) => r.message !== LOCKED).length,
  };
}

/** Nejvýš tolik výpisů zpracuje jedno „Zpracovat znovu“ (limit CPU jednoho požadavku). */
export const REPROCESS_LIMIT = 50;

/**
 * Znovu zpracuje uložené výpisy, které skončily chybou nebo ke kontrole, třeba po opravě čtečky
 * nebo doplnění účtu. `locked` vezme jen ty, které nešly otevřít kvůli heslu, `accountNumber` ty,
 * kterým chyběl právě tento účet.
 */
export const MISMATCH_PREFIX = 'Pohyby nesedí se zůstatky';

function differenceText(difference: number, currency: string): string {
  return `${(difference / 100).toFixed(2)} ${currency}`;
}

/**
 * Nahraje výpis ke kontrole kvůli zůstatkům, jehož rozdíl vlastník přijal. Rozdíl musí být přesně ten, který
 * viděl; výpis pak zůstane neověřený (nenulová balance_difference), takže z něj nic nebere ověřený zůstatek.
 */
export async function acceptStatementDifference(
  scope: TenantScope,
  files: R2Bucket,
  passwordKey: string | undefined,
  userId: string | null,
  statementId: string,
  difference: number,
  extract?: (data: Uint8Array, passwords?: string[]) => Promise<Line[]>,
): Promise<ImportResult | null> {
  scope.require('transactions', 'write');
  const row = await scope
    .prepare(
      `SELECT r2_key, filename, source FROM statements
       WHERE tenant_id = ?1 AND id = ?2 AND status = 'needs_review' AND account_id IS NOT NULL
         AND balance_difference = ?3 AND error LIKE ?4`,
      statementId,
      difference,
      `${MISMATCH_PREFIX} (%`,
    )
    .first<{ r2_key: string; filename: string | null; source: StatementSource }>();
  if (!row) return null;
  const object = await files.get(row.r2_key);
  if (!object) return null;
  return importStatement(
    scope,
    files,
    {
      data: new Uint8Array(await object.arrayBuffer()),
      filename: row.filename,
      source: row.source,
      userId,
      passwordKey,
      acceptDifference: difference,
    },
    extract,
  );
}

export async function reprocessStatements(
  scope: TenantScope,
  files: R2Bucket,
  passwordKey: string | undefined,
  userId: string | null,
  which: 'locked' | 'unfinished' | Pick<MissingAccount, 'accountNumber' | 'currency'>,
  extract?: (data: Uint8Array, passwords?: string[]) => Promise<Line[]>,
): Promise<ImportResult[]> {
  const query =
    typeof which === 'object'
      ? scope.prepare(
          `SELECT r2_key, filename, source FROM statements
           WHERE tenant_id = ?1 AND status = 'needs_review' AND error = ?2 ORDER BY received_at LIMIT ?3`,
          missingAccountMessage(which.accountNumber, which.currency),
          REPROCESS_LIMIT,
        )
      : which === 'locked'
        ? scope.prepare(
            `SELECT r2_key, filename, source FROM statements
           WHERE tenant_id = ?1 AND status = 'failed' AND error = ?2 ORDER BY received_at LIMIT ?3`,
            LOCKED,
            REPROCESS_LIMIT,
          )
        : scope.prepare(
            `SELECT r2_key, filename, source FROM statements
           WHERE tenant_id = ?1 AND status IN ('failed', 'needs_review') ORDER BY received_at LIMIT ?2`,
            REPROCESS_LIMIT,
          );
  const rows = await query.all<{
    r2_key: string;
    filename: string | null;
    source: StatementSource;
  }>();
  const results: ImportResult[] = [];
  for (const row of rows.results) {
    const object = await files.get(row.r2_key);
    if (!object) continue;
    results.push(
      await importStatement(
        scope,
        files,
        {
          data: new Uint8Array(await object.arrayBuffer()),
          filename: row.filename,
          source: row.source,
          userId,
          passwordKey,
        },
        extract,
      ),
    );
  }
  return results;
}

/**
 * Zapíše pohyb z e-mailového upozornění banky. Pohyb, který účet už má z výpisu nebo jiného zdroje,
 * přeskočí; měsíční výpis pak pohyby z upozornění doplní a zkontroluje zůstatky.
 */
export async function importAlert(
  scope: TenantScope,
  alert: ParsedAlert,
  userId: string | null,
): Promise<AlertResult> {
  scope.require('transactions', 'write');
  const { account, otherCurrency } = await findAccount(
    scope,
    alert.accountNumber,
    alert.transaction.currency,
  );
  if (!account) {
    return {
      notificationKey: null,
      transactionId: null,
      status: 'needs_review',
      imported: 0,
      skipped: 0,
      message: missingAccountMessage(
        alert.accountNumber,
        missingCurrency(alert.accountNumber, alert.transaction.currency, otherCurrency),
      ),
    };
  }
  const tx = alert.transaction;
  const key = tx.bankTxId
    ? `${ALERT_PREFIX}${account.id}:${tx.bankTxId}`
    : [
        `${ALERT_PREFIX}${account.id}`,
        tx.bookedAt,
        tx.amount,
        tx.counterpartyAccount ?? '',
        tx.vs ?? '',
        tx.message ?? '',
        // Karetní oznámení nemá protiúčet ani zprávu; dvě platby téže částky odliší obchodník.
        ...(tx.kind === CSAS_CARD_ALERT_KIND && tx.counterpartyName ? [tx.counterpartyName] : []),
      ].join(':');
  const previous =
    (await scope
      .prepare(
        'SELECT id, amount, currency FROM transactions WHERE tenant_id = ?1 AND account_id = ?2 AND dedup_key = ?3',
        account.id,
        key,
      )
      .first<{ id: string; amount: number; currency: string }>()) ??
    (await scope
      .prepare(
        `SELECT t.id, t.amount, t.currency FROM inbound_emails e
       CROSS JOIN json_each(coalesce(e.result, '[]')) r
       CROSS JOIN transactions t ON t.tenant_id = ?1 AND t.id = json_extract(r.value, '$.transactionId')
       WHERE e.tenant_id = ?1 AND t.account_id = ?2 AND json_extract(r.value, '$.notificationKey') = ?3
       ORDER BY e.received_at, e.id LIMIT 1`,
        account.id,
        key,
      )
      .first<{ id: string; amount: number; currency: string }>());
  if (previous) {
    if (previous.amount !== tx.amount || previous.currency !== tx.currency) {
      return {
        notificationKey: key,
        transactionId: previous.id,
        status: 'needs_review',
        imported: 0,
        skipped: 0,
        message: 'Stejné oznámení už má jinou částku nebo měnu; zkontrolujte pohyb proti výpisu',
      };
    }
    return {
      notificationKey: key,
      transactionId: previous.id,
      status: 'duplicate',
      imported: 0,
      skipped: 1,
      message: 'Pohyb už je evidovaný',
    };
  }
  const rows = await scope
    .prepare(
      `SELECT id, booked_at, amount, dedup_key, statement_id, bank_tx_id, value_at, currency, counterparty_account, counterparty_name, vs, ks, ss FROM transactions
       WHERE tenant_id = ?1 AND account_id = ?2
         AND (booked_at BETWEEN ?3 AND ?4 OR value_at BETWEEN ?3 AND ?4 OR (?6 IS NOT NULL AND bank_tx_id = ?6))
         AND (dedup_key NOT LIKE 'alert:%' OR dedup_key = ?5)
         AND (?6 IS NULL OR bank_tx_id IS NULL OR bank_tx_id = ?6)`,
      account.id,
      addDays(tx.bookedAt, -DATE_TOLERANCE_DAYS),
      addDays(tx.bookedAt, DATE_TOLERANCE_DAYS),
      key,
      tx.bankTxId,
    )
    .all<ExistingRow>();
  const matched = matchAlertTransactions(rows.results, [tx]).get(tx);
  if (matched) {
    return {
      notificationKey: key,
      transactionId: matched.id,
      status: 'duplicate',
      imported: 0,
      skipped: 1,
      message: 'Pohyb už je evidovaný',
    };
  }

  const changeSetId = crypto.randomUUID();
  const txId = crypto.randomUUID();
  const results = await scope.batch([
    scope.prepare(
      `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, applied_at)
       SELECT ?2, ?1, ?3, 'import', ?4, 'applied', strftime('%Y-%m-%dT%H:%M:%fZ', 'now')
       WHERE NOT EXISTS (SELECT 1 FROM transactions WHERE tenant_id = ?1 AND account_id = ?5 AND dedup_key = ?6)`,
      changeSetId,
      userId,
      `Upozornění ${alert.bank} ${alert.accountNumber} ${formatDate(tx.bookedAt)}`,
      account.id,
      key,
    ),
    scope.prepare(
      `INSERT INTO transactions (tenant_id, id, account_id, dedup_key, booked_at, amount, currency,
         counterparty_name, counterparty_account, vs, ks, ss, message, raw, bank_tx_id, kind)
       VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?16)
       ON CONFLICT (tenant_id, dedup_key) DO NOTHING`,
      txId,
      account.id,
      key,
      tx.bookedAt,
      tx.amount,
      tx.currency,
      tx.counterpartyName,
      tx.counterpartyAccount,
      tx.vs,
      tx.ks,
      tx.ss,
      tx.message,
      JSON.stringify(tx),
      tx.bankTxId,
      tx.kind,
    ),
    scope.prepare(
      `INSERT INTO audit_log (tenant_id, change_set_id, user_id, source, entity, entity_id, action, after)
       SELECT ?1, ?2, ?3, 'import', 'transactions', ?4, 'insert', ?5
       WHERE EXISTS (SELECT 1 FROM transactions WHERE tenant_id = ?1 AND id = ?4)`,
      changeSetId,
      userId,
      txId,
      JSON.stringify({
        account_id: account.id,
        booked_at: tx.bookedAt,
        amount: tx.amount,
        source: 'alert',
      }),
    ),
  ]);
  if (results[1]!.meta.changes === 0) {
    const stored = await scope
      .prepare(
        'SELECT id FROM transactions WHERE tenant_id = ?1 AND account_id = ?2 AND dedup_key = ?3',
        account.id,
        key,
      )
      .first<{ id: string }>();
    if (!stored) throw new Error('Notification transaction is missing after deduplication');
    return {
      notificationKey: key,
      transactionId: stored.id,
      status: 'duplicate',
      imported: 0,
      skipped: 1,
      message: 'Pohyb už je evidovaný',
    };
  }
  await classifyUnclassified(scope, userId);
  await pairInternalTransfers(scope, userId);
  return {
    notificationKey: key,
    transactionId: txId,
    status: 'imported',
    imported: 1,
    skipped: 0,
    message: null,
  };
}

/**
 * Účet výpisu podle čísla (nebo čísla smlouvy) a kódu banky. Bankovní účet (čtyřmístný kód banky) musí mít
 * i měnu výpisu: měnový podúčet se stejným číslem je samostatný účet a výpis v jiné měně k účtu nepatří
 * (`otherCurrency`). Ostatním účtům (portfolia, investiční společnosti) měna jen určí pořadí.
 */
async function findAccount(
  scope: TenantScope,
  accountNumber: string,
  currency: string | null,
): Promise<{ account: AccountRow | null; otherCurrency: boolean }> {
  const rows = await scope
    .prepare(
      'SELECT id, number, bank_code, contract_number, currency FROM accounts WHERE tenant_id = ?1 AND (number IS NOT NULL OR contract_number IS NOT NULL)',
    )
    .all<AccountRow & { contract_number: string | null; currency: string }>();
  const byNumber = rows.results.filter(
    (a) =>
      a.number !== null &&
      (parseAccount(`${a.number}/${a.bank_code}`) === accountNumber ||
        `${a.number}/${a.bank_code}` === accountNumber),
  );
  const matches = byNumber.length
    ? byNumber
    : rows.results.filter(
        (a) =>
          a.contract_number !== null && `${a.contract_number}/${a.bank_code}` === accountNumber,
      );
  const sameCurrency = matches.find((a) => a.currency === currency);
  if (sameCurrency || !currency)
    return { account: sameCurrency ?? matches[0] ?? null, otherCurrency: false };
  const bank = matches.filter((a) => /^\d{4}$/.test(a.bank_code ?? ''));
  if (bank.length) return { account: null, otherCurrency: true };
  return { account: matches[0] ?? null, otherCurrency: false };
}

/** Kolik dní se může datum téhož pohybu lišit mezi zdroji (zaúčtování vs. provedení). */
const DATE_TOLERANCE_DAYS = ALERT_DATE_TOLERANCE_DAYS;

/**
 * Pohyby, které v účtu ještě nejsou. Pohyb je už evidovaný, když účet obsahuje stejnou částku
 * se stejným kódem transakce banky, ve stejný den, případně do 3 dnů od zaúčtování nebo valuty
 * (jiný zdroj může brát datum provedení místo zaúčtování). Kolem hranic období se hledají jen
 * pohyby, které nepatří jinému výpisu. Každý evidovaný pohyb se spáruje nejvýš s jedním z výpisu.
 */
interface ExistingRow extends AlertCandidate {
  id: string;
  booked_at: string;
  amount: number;
  dedup_key: string;
  statement_id: string | null;
  bank_tx_id: string | null;
}

async function newTransactions(
  scope: TenantScope,
  accountId: string,
  parsed: ParsedStatement,
): Promise<{
  fresh: { tx: ParsedTransaction; key: string }[];
  fromAlerts: { tx: ParsedTransaction; row: ExistingRow }[];
}> {
  if (parsed.transactions.length === 0) return { fresh: [], fromAlerts: [] };
  const dates = parsed.transactions
    .flatMap((t) => (t.valueAt ? [t.bookedAt, t.valueAt] : [t.bookedAt]))
    .sort();
  const first = parsed.periodFrom && parsed.periodFrom < dates[0]! ? parsed.periodFrom : dates[0]!;
  const last =
    parsed.periodTo && parsed.periodTo > dates[dates.length - 1]!
      ? parsed.periodTo
      : dates[dates.length - 1]!;
  const rows = await scope
    .prepare(
      `SELECT id, booked_at, amount, dedup_key, statement_id, bank_tx_id, value_at, currency, counterparty_account, counterparty_name, vs, ks, ss, kind FROM transactions
       WHERE tenant_id = ?1 AND account_id = ?2 AND booked_at BETWEEN ?3 AND ?4
         AND (statement_id IS NULL OR booked_at BETWEEN ?5 AND ?6)`,
      accountId,
      addDays(first, -DATE_TOLERANCE_DAYS),
      addDays(last, DATE_TOLERANCE_DAYS),
      first,
      last,
    )
    .all<ExistingRow>();
  const matched = alreadyRecorded(
    rows.results.filter((r) => !r.dedup_key.startsWith(ALERT_PREFIX)),
    parsed.transactions,
  );
  const fromNotifications = matchAlertTransactions(
    rows.results.filter((r) => r.dedup_key.startsWith(ALERT_PREFIX)),
    parsed.transactions.filter((tx) => !matched.has(tx)),
  );
  for (const [tx, row] of fromNotifications) matched.set(tx, row);
  const fromAlerts: { tx: ParsedTransaction; row: ExistingRow }[] = [];
  const seen = new Map<string, number>();
  const out: { tx: ParsedTransaction; key: string }[] = [];
  for (const tx of parsed.transactions) {
    const slot = `${tx.bookedAt}:${tx.amount}`;
    const n = (seen.get(slot) ?? 0) + 1;
    seen.set(slot, n);
    const row = matched.get(tx);
    if (row) {
      if (row.dedup_key.startsWith(ALERT_PREFIX)) fromAlerts.push({ tx, row });
      continue;
    }
    const id = tx.bankTxId ?? [tx.counterpartyAccount ?? '', tx.vs ?? '', n].join(':');
    out.push({ tx, key: `pdf:${accountId}:${slot}:${id}` });
  }
  return { fresh: out, fromAlerts };
}

/**
 * Pohyby výpisu, ke kterým účet už má evidovaný protějšek: nejdřív podle kódu transakce banky,
 * pak stejná částka ve stejný den, nakonec nejbližší datum do 3 dnů od zaúčtování nebo valuty.
 */
export function alreadyRecorded<
  R extends { booked_at: string; amount: number; dedup_key?: string; bank_tx_id?: string | null },
>(existing: R[], transactions: ParsedTransaction[]): Map<ParsedTransaction, R> {
  const pool = existing.map((row) => ({ row, used: false }));
  const distance = (row: R, tx: ParsedTransaction) =>
    Math.min(
      daysBetween(row.booked_at, tx.bookedAt),
      tx.valueAt ? daysBetween(row.booked_at, tx.valueAt) : Infinity,
    );
  const passes: ((row: R, tx: ParsedTransaction) => boolean)[] = [
    (row, tx) => !!tx.bankTxId && !!row.dedup_key?.endsWith(`:${tx.bankTxId}`),
    (row, tx) => row.booked_at === tx.bookedAt,
    (row, tx) => distance(row, tx) <= DATE_TOLERANCE_DAYS,
  ];
  const matched = new Map<ParsedTransaction, R>();
  for (const pass of passes) {
    for (const tx of transactions) {
      if (matched.has(tx)) continue;
      const best = pool
        .filter(
          (e) =>
            !e.used &&
            e.row.amount === tx.amount &&
            pass(e.row, tx) &&
            (!e.row.dedup_key?.startsWith(ALERT_PREFIX) ||
              !e.row.bank_tx_id ||
              !tx.bankTxId ||
              e.row.bank_tx_id === tx.bankTxId),
        )
        .sort((a, b) => distance(a.row, tx) - distance(b.row, tx))[0];
      if (best) {
        best.used = true;
        matched.set(tx, best.row);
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
  input: { filename: string | null; source: StatementSource; format?: string },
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
     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?20, ?7, ?8, ?9, ?10, ?11, ?12, strftime('%Y-%m-%dT%H:%M:%fZ', 'now'),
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
    input.format ?? 'pdf',
  );
}

async function insertStatement(
  ...args: [
    TenantScope,
    string,
    string,
    string,
    { filename: string | null; source: StatementSource; format?: string },
    ParsedStatement | null,
    string | null,
    'needs_review' | 'failed',
    string | null,
    number | null,
  ]
): Promise<void> {
  await statementInsert(...args, null, null).run();
}

export async function sha256Bytes(data: Uint8Array): Promise<string> {
  const digest = await crypto.subtle.digest('SHA-256', data);
  return [...new Uint8Array(digest)].map((b) => b.toString(16).padStart(2, '0')).join('');
}
