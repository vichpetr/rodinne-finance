import { describe, expect, it } from 'vitest';
import { formatMinorAmount } from '../src/change-routes';
import { checkedRule, patchJson, validateProposal } from '../src/mcp/write-validation';
const classification = {
  kind: 'classify_transaction',
  transactionId: 'tx',
  changes: { recurrence: null },
};
const rule = {
  kind: 'create_rule',
  name: 'Syntetické pravidlo',
  conditions: { keyword: 'Obchod *' },
  actions: { type: 'expense' },
};
describe('approved MCP input', () => {
  it('renders exact cents and currency at the safe integer boundary', () => {
    expect(formatMinorAmount(9007199254740991, 'CZK')).toBe('90 071 992 547 409,91 CZK');
    expect(formatMinorAmount(-1, 'EUR')).toBe('−0,01 EUR');
  });
  it('accepts 1/500 operations and rejects 0/501, metadata overrides and unsupported operation/action/fields', async () => {
    for (const n of [1, 500])
      expect(
        (
          await validateProposal({
            reason: 'Doložená oprava',
            operations: Array.from({ length: n }, () => classification),
          })
        ).operations,
      ).toHaveLength(n);
    for (const input of [
      { reason: 'x', operations: [] },
      { reason: 'x', operations: Array.from({ length: 501 }, () => classification) },
      { reason: 'x', operations: [classification], tenantId: 'foreign' },
      { reason: 'x', operations: [{ ...classification, source: 'system' }] },
      { reason: 'x', operations: [{ ...classification, action: 'delete' }] },
      { reason: 'x', operations: [{ ...classification, changes: { amount: 1 } }] },
      { reason: 'x', operations: [{ ...classification, changes: { classified_by: 'mcp' } }] },
      { reason: 'x', operations: [{ ...classification, changes: { categoryId: '****abcd' } }] },
      { reason: 'x', operations: [{ ...classification, changes: { type: 'rent' } }] },
      { reason: 'x', operations: [{ ...classification, changes: { recurrence: 'daily' } }] },
      { reason: 'x', operations: [{ kind: 'upload_statement' }] },
      { reason: 'x', operations: [{ ...rule, learned: true }] },
      { reason: 'x', operations: [{ ...rule, priority: -1000001 }] },
      { reason: 'x', operations: [{ ...rule, priority: 1000001 }] },
      JSON.parse(
        '{"reason":"x","operations":[{"kind":"classify_transaction","transactionId":"tx","changes":{"constructor":"x"}}]}',
      ),
      {
        reason: 'x',
        operations: [{ ...classification, changes: Object.create({ personId: 'foreign' }) }],
      },
    ])
      await expect(validateProposal(input)).rejects.toThrow();
  });
  it('rejects any proposal that would set a movement or rule person with a clear message', async () => {
    for (const op of [
      { ...classification, changes: { personId: 'p1' } },
      { ...classification, changes: { personId: null } },
      { ...rule, actions: { type: 'expense', personId: 'p1' } },
      { kind: 'edit_rule', ruleId: 'r', changes: { actionsPatch: { personId: 'p1' } } },
    ])
      await expect(validateProposal({ reason: 'x', operations: [op] })).rejects.toThrow(
        'určuje ji vlastník účtu',
      );
    const removal = {
      kind: 'edit_rule',
      ruleId: 'r',
      changes: { actionsPatch: { personId: null } },
    };
    expect((await validateProposal({ reason: 'x', operations: [removal] })).operations).toEqual([
      removal,
    ]);
    expect(() => checkedRule({ keyword: 'x' }, { type: 'expense', personId: 'p1' })).toThrow(
      'určuje ji vlastník účtu',
    );
  });
  it('preserves null/omitted semantics and merchant stars, rejects redacted exact-account replacements and malformed JSON rules', async () => {
    expect(
      (await validateProposal({ reason: 'x', operations: [classification, rule] })).operations,
    ).toHaveLength(2);
    for (const op of [
      { ...rule, conditions: { counterpartyAccount: '****7890/0000' } },
      { ...rule, conditions: { pattern: '[' } },
      { ...rule, conditions: { pattern: '^(a+)+$' } },
      { kind: 'edit_rule', ruleId: 'r', changes: { conditionsPatch: { pattern: '^(a+)+$' } } },
      { ...rule, actions: { type: 'expense', created_by: 'owner' } },
      { ...rule, actions: { categoryId: 'x'.repeat(161) } },
      { ...rule, conditions: { amountMin: 2, amountMax: 1 } },
    ])
      await expect(validateProposal({ reason: 'x', operations: [op] })).rejects.toThrow();
    const patched = patchJson(
      '{"counterpartyAccount":"000000-1234567890/0000","keyword":"původní"}',
      { keyword: 'nové *', vs: '0' },
    );
    expect(patched).toEqual({
      counterpartyAccount: '000000-1234567890/0000',
      keyword: 'nové *',
      vs: '0',
    });
    expect(patchJson(JSON.stringify(patched), { keyword: null })).not.toHaveProperty('keyword');
    expect(() => checkedRule({ keyword: 'x' }, JSON.parse('{"constructor":"x"}'))).toThrow();
    expect(() => checkedRule({ keyword: 'x'.repeat(1001) }, { type: 'expense' })).toThrow();
  });
});
