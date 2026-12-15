import {
  idSchema,
  minor,
  paged,
  pagination,
  pageProperties,
  readTool,
  type PageInput,
} from './read-common';

type Input = PageInput & { status?: 'active' | 'ended'; accountId?: string };

type Row = {
  id: string;
  account_id: string;
  direction: string;
  currency: string;
  counterparty_name: string | null;
  counterparty_account: string | null;
  vs: string | null;
  recurrence: string;
  payments: number;
  first_booked_at: string;
  last_booked_at: string;
  next_expected_at: string;
  typical_amount: number;
  last_amount: number;
  previous_amount: number | null;
  amount_changed_at: string | null;
  amount_changed: number;
  status: string;
  conflicts: number;
};

export const listRecurringSeries = readTool<Input>(
  'list_recurring_series',
  'Automaticky rozpoznané pravidelné platby a příjmy (měsíční, čtvrtletní, roční) podle účtu, směru, měny a protistrany. Odvozený přehled přepočítávaný v noci, nikoli očekávané platby ani skutečné příjmy/výdaje. Částky jsou podepsané nejmenší jednotky; amountChanged = poslední platba se liší od doložené typické částky. conflicts = počet pohybů řady s jinak nastavenou pravidelností. Limit 50 (max. 100).',
  'transactions',
  {
    ...pageProperties,
    status: { type: 'string', enum: ['active', 'ended'] },
    accountId: idSchema,
  },
  async (args, { tenant }) => {
    const { limit, offset } = pagination(args);
    const rows = await tenant
      .prepare(
        `SELECT id, account_id, direction, currency, counterparty_name, counterparty_account, vs, recurrence, payments,
           first_booked_at, last_booked_at, next_expected_at, typical_amount, last_amount, previous_amount,
           amount_changed_at, amount_changed, status, conflicts
         FROM recurring_series WHERE tenant_id = ?1 AND (?2 IS NULL OR status = ?2) AND (?3 IS NULL OR account_id = ?3)
         ORDER BY last_booked_at DESC, id LIMIT ?4 OFFSET ?5`,
        args.status ?? null,
        args.accountId ?? null,
        limit + 1,
        offset,
      )
      .all<Row>();
    return {
      ...paged(
        rows.results.map((r) => ({
          id: r.id,
          accountId: r.account_id,
          direction: r.direction,
          currency: r.currency,
          counterpartyName: r.counterparty_name,
          counterpartyAccount: r.counterparty_account,
          vs: r.vs,
          recurrence: r.recurrence,
          payments: r.payments,
          firstBookedAt: r.first_booked_at,
          lastBookedAt: r.last_booked_at,
          nextExpectedAt: r.next_expected_at,
          typicalAmountMinor: minor(r.typical_amount),
          lastAmountMinor: minor(r.last_amount),
          previousAmountMinor: minor(r.previous_amount),
          amountChangedAt: r.amount_changed_at,
          amountChanged: r.amount_changed === 1,
          status: r.status,
          conflicts: r.conflicts,
        })),
        args,
      ),
      units: 'signed_minor_units',
    };
  },
);
