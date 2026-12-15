export const SUBSCRIPTION_POLICY = 'mcp_subscriptions_v1' as const;
export const SUBSCRIPTION_ENTITIES = {
  subscriptions: {
    module: 'subscriptions' as const,
    columns: [
      'name',
      'frequency',
      'status',
      'valid_from',
      'valid_to',
      'pauses',
      'payer_person_id',
      'account_id',
      'source_tenant_id',
      'source_account_id',
      'counterparty_account',
      'counterparty_name',
      'counterparty_key',
      'vs',
      'note',
    ],
  },
  // Cena se nepřepisuje: změna je nový řádek s pozdější platností.
  subscription_prices: {
    module: 'subscriptions' as const,
    columns: ['subscription_id', 'valid_from', 'amount', 'currency'],
    actions: ['insert', 'delete'] as const,
  },
  subscription_participants: {
    module: 'subscriptions' as const,
    columns: [
      'subscription_id',
      'name',
      'person_id',
      'share_numerator',
      'share_denominator',
      'share_amount',
      'currency',
      'valid_from',
      'valid_to',
    ],
  },
  subscription_payments: {
    module: 'subscriptions' as const,
    columns: [
      'subscription_id',
      'period',
      'transaction_tenant_id',
      'transaction_id',
      'account_id',
      'booked_at',
      'amount',
      'currency',
    ],
    actions: ['insert', 'delete'] as const,
  },
};
