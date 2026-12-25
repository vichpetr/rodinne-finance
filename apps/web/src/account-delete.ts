import type { TenantScope } from './tenancy';

/** Pohyby účtu jako poddotaz; `?1` tenant, `?2` účet. */
const ACCOUNT_TX = 'SELECT id FROM transactions WHERE tenant_id = ?1 AND account_id = ?2';

/**
 * Data mimo účet, která na něj nebo na jeho pohyby odkazují. Smazání účtu je nepřepojí ani nesmaže:
 * vlastník je musí nejdřív zrušit v jejich modulu, aby smazání účtu nezměnilo předplatná, úvěry, doklady apod.
 */
export const ACCOUNT_DELETE_BLOCKERS: readonly { label: string; sql: string }[] = [
  {
    label: 'investiční produkty',
    sql: 'SELECT 1 FROM investment_products WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'mapování investic',
    sql: 'SELECT 1 FROM investment_mapping_rules WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'investiční toky',
    sql: `SELECT 1 FROM investment_flows WHERE tenant_id = ?1
      AND (transaction_id IN (${ACCOUNT_TX}) OR pair_transaction_id IN (${ACCOUNT_TX}))`,
  },
  {
    label: 'náklady investic ze snímků účtu',
    sql: `SELECT 1 FROM investment_costs WHERE tenant_id = ?1 AND valuation_id IN
      (SELECT id FROM valuations WHERE tenant_id = ?1 AND account_id = ?2)`,
  },
  {
    label: 'předplatná',
    sql: `SELECT 1 FROM subscriptions WHERE (tenant_id = ?1 AND account_id = ?2)
      OR (source_tenant_id = ?1 AND source_account_id = ?2)`,
  },
  {
    label: 'úhrady předplatných',
    // Úhrada předplatného jiné spravované rodiny může ležet na pohybu této rodiny (RFIN-32).
    sql: `SELECT 1 FROM subscription_payments WHERE (tenant_id = ?1 AND account_id = ?2)
      OR (transaction_tenant_id = ?1 AND transaction_id IN (${ACCOUNT_TX}))`,
  },
  {
    label: 'platby účastníků',
    sql: `SELECT 1 FROM subscription_participant_payments WHERE tenant_id = ?1
      AND (account_id = ?2 OR transaction_id IN (${ACCOUNT_TX}))`,
  },
  {
    label: 'mapování nemovitosti',
    sql: 'SELECT 1 FROM rental_property_mappings WHERE tenant_id = ?1 AND account_id = ?2',
  },
  {
    label: 'obálky',
    sql: 'SELECT 1 FROM envelope_allocations WHERE tenant_id = ?1 AND account_id = ?2',
  },
  { label: 'úvěry', sql: 'SELECT 1 FROM loans WHERE tenant_id = ?1 AND account_id = ?2' },
  {
    label: 'splátky',
    sql: `SELECT 1 FROM loan_payments WHERE tenant_id = ?1
      AND (account_id = ?2 OR transaction_id IN (${ACCOUNT_TX}))`,
  },
  {
    label: 'úhrady smluv',
    sql: `SELECT 1 FROM contract_payments WHERE tenant_id = ?1
      AND (account_id = ?2 OR transaction_id IN (${ACCOUNT_TX}))`,
  },
  {
    label: 'dorovnání opatrovnictví',
    sql: `SELECT 1 FROM guardianship_settlements WHERE tenant_id = ?1
      AND (account_id = ?2 OR transaction_id IN (${ACCOUNT_TX}))`,
  },
  {
    label: 'doklady u pohybů',
    sql: `SELECT 1 FROM document_links WHERE tenant_id = ?1 AND transaction_id IN (${ACCOUNT_TX})
      UNION ALL SELECT 1 FROM document_expectations WHERE tenant_id = ?1 AND transaction_id IN (${ACCOUNT_TX})`,
  },
  {
    label: 'hotovost navázaná na výběr',
    sql: `SELECT 1 FROM cash_entries WHERE tenant_id = ?1 AND withdrawal_transaction_id IN (${ACCOUNT_TX})`,
  },
  {
    label: 'pravidla',
    sql: "SELECT 1 FROM rules WHERE tenant_id = ?1 AND json_extract(conditions, '$.accountId') = ?2",
  },
];

/**
 * Sloupce mazaných tabulek pro snímek `before` v auditu. Test je porovná se schématem,
 * takže nový sloupec v migraci se do snímku musí doplnit.
 */
export const SNAPSHOT_COLUMNS: Record<string, readonly string[]> = {
  accounts: [
    'id',
    'name',
    'bank_code',
    'number',
    'iban',
    'kind',
    'currency',
    'owner_person_id',
    'tracked',
    'opened_at',
    'closed_at',
    'created_at',
    'contract_number',
  ],
  statements: [
    'id',
    'account_id',
    'r2_key',
    'sha256',
    'source',
    'format',
    'period_from',
    'period_to',
    'opening_balance',
    'closing_balance',
    'status',
    'error',
    'received_at',
    'processed_at',
    'bank',
    'statement_no',
    'filename',
    'transaction_count',
    'imported_count',
    'balance_difference',
    'change_set_id',
  ],
  transactions: [
    'id',
    'account_id',
    'statement_id',
    'bank_tx_id',
    'dedup_key',
    'booked_at',
    'value_at',
    'amount',
    'currency',
    'amount_czk',
    'counterparty_name',
    'counterparty_account',
    'vs',
    'ks',
    'ss',
    'message',
    'raw',
    'category_id',
    'type',
    'person_id',
    'recurrence',
    'pair_id',
    'rule_id',
    'classified_by',
    'created_at',
    'updated_at',
    'kind',
    'bank_category',
    'recurrence_source',
  ],
  transaction_tags: ['id', 'transaction_id', 'tag_id', 'created_at'],
  split_rule_proposals: ['transaction_id', 'template_id', 'change_set_id', 'created_at'],
  transaction_splits: [
    'id',
    'transaction_id',
    'position',
    'amount',
    'category_id',
    'note',
    'created_at',
  ],
  valuations: [
    'id',
    'account_id',
    'product_id',
    'as_of',
    'value',
    'currency',
    'cash',
    'costs',
    'source',
    'statement_id',
    'change_set_id',
    'created_at',
    'state',
    'source_date',
    'source_ref',
    'source_key',
    'verification',
    'verified_on',
    'quantity',
    'price',
    'price_currency',
    'unit',
    'resolved_sources',
    'selected',
    'positions',
    'detail_source',
  ],
  valuation_holdings: [
    'valuation_id',
    'position',
    'name',
    'isin',
    'units',
    'price',
    'price_date',
    'value',
  ],
  statement_expectations: ['id', 'account_id', 'frequency', 'tracking_from', 'grace_days'],
};

/** Řádky každé mazané tabulky, které patří účtu (`x` je alias tabulky). */
const OWNED: Record<string, { where: string; entityId: string }> = {
  transaction_tags: { where: `x.transaction_id IN (${ACCOUNT_TX})`, entityId: 'x.id' },
  split_rule_proposals: {
    where: `x.transaction_id IN (${ACCOUNT_TX})`,
    entityId: 'x.transaction_id',
  },
  transaction_splits: { where: `x.transaction_id IN (${ACCOUNT_TX})`, entityId: 'x.id' },
  valuation_holdings: {
    where: 'x.valuation_id IN (SELECT id FROM valuations WHERE tenant_id = ?1 AND account_id = ?2)',
    entityId: "x.valuation_id || ':' || x.position",
  },
  valuations: { where: 'x.account_id = ?2', entityId: 'x.id' },
  transactions: { where: 'x.account_id = ?2', entityId: 'x.id' },
  statements: { where: 'x.account_id = ?2', entityId: 'x.id' },
  statement_expectations: { where: 'x.account_id = ?2', entityId: 'x.id' },
  accounts: { where: 'x.id = ?2', entityId: 'x.id' },
};

/** Pořadí mazání: nejdřív řádky, které odkazují na pozdější. */
const DELETE_ORDER = [
  'transaction_tags',
  'split_rule_proposals',
  'transaction_splits',
  'valuation_holdings',
  'valuations',
  'transactions',
  'statements',
  'statement_expectations',
  'accounts',
] as const;

export interface AccountDeleteSummary {
  statements: number;
  transactions: number;
  valuations: number;
}

export async function accountDeleteBlockers(
  tenant: TenantScope,
  accountId: string,
): Promise<string[]> {
  const results = await tenant.batch(
    ACCOUNT_DELETE_BLOCKERS.map((b) => tenant.prepare(`${b.sql} LIMIT 1`, accountId)),
  );
  return ACCOUNT_DELETE_BLOCKERS.filter((_, i) => results[i]!.results.length > 0).map(
    (b) => b.label,
  );
}

export async function accountDeleteSummary(
  tenant: TenantScope,
  accountId: string,
): Promise<AccountDeleteSummary> {
  const row = await tenant
    .prepare(
      `SELECT (SELECT count(*) FROM statements WHERE tenant_id = ?1 AND account_id = ?2) AS statements,
         (SELECT count(*) FROM transactions WHERE tenant_id = ?1 AND account_id = ?2) AS transactions,
         (SELECT count(*) FROM valuations WHERE tenant_id = ?1 AND account_id = ?2) AS valuations`,
      accountId,
    )
    .first<AccountDeleteSummary>();
  return row!;
}

export type DeleteAccountResult =
  | { status: 'deleted'; summary: AccountDeleteSummary }
  | { status: 'not_found' }
  | { status: 'blocked'; blockers: string[] };

/**
 * Smaže účet se všemi jeho výpisy (i originály v R2), pohyby, jejich tagy, rozpady a záznamy automatických
 * návrhů rozpadu, snímky hodnoty a očekávanými
 * výpisy. Jedna sada `ui` nese audit `delete` se snímkem každého smazaného řádku. Odvozené řady pravidelných
 * plateb a potvrzení autosave pohybů se smažou bez auditu, návrhům pravidel se jen odpojí původní pohyb.
 * Guard ve stejné dávce zastaví vše, když na účet mezitím přibyla vazba z jiného modulu. Bez undo.
 */
export async function deleteAccount(
  tenant: TenantScope,
  files: R2Bucket,
  userId: string,
  accountId: string,
): Promise<DeleteAccountResult> {
  tenant.require('transactions', 'write');
  const account = await tenant
    .prepare('SELECT name FROM accounts WHERE tenant_id = ?1 AND id = ?2', accountId)
    .first<{ name: string }>();
  if (!account) return { status: 'not_found' };
  const blockers = await accountDeleteBlockers(tenant, accountId);
  if (blockers.length) return { status: 'blocked', blockers };
  const summary = await accountDeleteSummary(tenant, accountId);
  const keys = await tenant
    .prepare(
      'SELECT DISTINCT r2_key FROM statements WHERE tenant_id = ?1 AND account_id = ?2',
      accountId,
    )
    .all<{ r2_key: string }>();

  const changeSetId = crypto.randomUUID();
  const audit = (table: string) => {
    const cols = SNAPSHOT_COLUMNS[table]!;
    const owned = OWNED[table]!;
    return tenant.prepare(
      `INSERT INTO audit_log (tenant_id, change_set_id, user_id, source, entity, entity_id, action, before)
       SELECT ?1, ?3, ?4, 'ui', '${table}', ${owned.entityId}, 'delete',
         json_object(${cols.map((c) => `'${c}', x.${c}`).join(', ')})
       FROM ${table} x WHERE x.tenant_id = ?1 AND ${owned.where}`,
      accountId,
      changeSetId,
      userId,
    );
  };
  const remove = (table: string) =>
    tenant.prepare(
      `DELETE FROM ${table} AS x WHERE x.tenant_id = ?1 AND ${OWNED[table]!.where}`,
      accountId,
    );
  try {
    await tenant.batch([
      tenant.prepare(
        `INSERT INTO change_sets (tenant_id, id, source) SELECT ?1, ?3, NULL WHERE ${ACCOUNT_DELETE_BLOCKERS.map(
          (b) => `EXISTS (${b.sql})`,
        ).join(' OR ')}`,
        accountId,
        crypto.randomUUID(),
      ),
      tenant.prepare(
        `INSERT INTO change_sets (id, tenant_id, author_user_id, source, description, status, applied_at)
         VALUES (?2, ?1, ?3, 'ui', ?4, 'applied', strftime('%Y-%m-%dT%H:%M:%fZ', 'now'))`,
        changeSetId,
        userId,
        `Smazání účtu ${account.name} (výpisů ${summary.statements}, pohybů ${summary.transactions})`,
      ),
      ...DELETE_ORDER.map(audit),
      tenant.prepare(
        `UPDATE rule_suggestions SET origin_transaction_id = NULL
         WHERE tenant_id = ?1 AND origin_transaction_id IN (${ACCOUNT_TX})`,
        accountId,
      ),
      tenant.prepare(
        `DELETE FROM transaction_save_receipts WHERE tenant_id = ?1 AND transaction_id IN (${ACCOUNT_TX})`,
        accountId,
      ),
      tenant.prepare(
        'DELETE FROM recurring_series WHERE tenant_id = ?1 AND account_id = ?2',
        accountId,
      ),
      ...DELETE_ORDER.map(remove),
    ]);
  } catch (err) {
    const now = await accountDeleteBlockers(tenant, accountId);
    if (now.length) return { status: 'blocked', blockers: now };
    throw err;
  }
  for (const { r2_key } of keys.results) {
    const reused = await tenant
      .prepare('SELECT 1 FROM statements WHERE tenant_id = ?1 AND r2_key = ?2', r2_key)
      .first();
    if (!reused) await files.delete(r2_key);
  }
  return { status: 'deleted', summary };
}
