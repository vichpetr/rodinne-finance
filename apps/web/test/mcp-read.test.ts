import { describe, expect, it } from 'vitest';
import {
  calendarDate,
  clipOutput,
  readText,
  minor,
  paged,
  pagination,
  period,
  transactionWhere,
} from '../src/mcp/read-common';
import { parseRuleJson } from '../src/mcp/read-catalog';
import { holdingSourceText } from '../src/mcp/read-investments';
import { maskAccounts, maskText } from '../src/mcp/mask';
import { FAMILY_TOOLS } from '../src/mcp/server';

describe('MCP read contracts', () => {
  it('accepts actual calendar dates including leap years, rejecting rollover and invalid periods', () => {
    for (const date of ['2024-02-29', '2025-01-01', '2000-02-29'])
      expect(calendarDate(date)).toBe(true);
    for (const date of [
      '2025-02-29',
      '2024-04-31',
      '2025-13-01',
      '2025-1-01',
      '0000-01-01',
      '1900-02-29',
    ])
      expect(calendarDate(date)).toBe(false);
    expect(() => period('2025-02-01', '2025-01-31')).toThrow('Neplatné datum');
  });
  it('bounds pagination and distinguishes a final page from the offset ceiling', () => {
    expect(pagination({})).toEqual({ limit: 50, offset: 0 });
    for (const args of [
      { limit: 0 },
      { limit: 101 },
      { limit: 1.1 },
      { offset: -1 },
      { offset: 10001 },
      { offset: 0.5 },
    ])
      expect(() => pagination(args)).toThrow();
    expect(paged([1, 2, 3], { limit: 2 })).toMatchObject({
      items: [1, 2],
      hasMore: true,
      nextOffset: 2,
    });
    expect(paged([1, 2], { limit: 1, offset: 10000 })).toMatchObject({
      hasMore: true,
      nextOffset: null,
      offsetLimitReached: true,
    });
    expect(paged([], {})).toMatchObject({ items: [], hasMore: false, nextOffset: null });
  });
  it('keeps cents and decimal strings exact; null differs from zero and unsafe integers fail closed', () => {
    expect(minor(-12345)).toBe(-12345);
    expect(minor(null)).toBeNull();
    expect(minor(0)).toBe(0);
    for (const amount of [1.1, Number.MAX_SAFE_INTEGER + 1, Infinity, NaN])
      expect(() => minor(amount)).toThrow();
    for (const value of [
      '0',
      '0001.230000000000000001',
      '-0.00000000000001',
      '1 234,5600',
      '',
      'EUR 1.234,56',
      null,
    ])
      expect(holdingSourceText(value)).toBe(value);
    for (const value of [' '.repeat(1001)]) expect(() => holdingSourceText(value)).toThrow();
  });
  it('masks PAN even after numeric punctuation, including ambiguous fractional source text', () => {
    for (const value of ['1,4111111111111111', '2026.4111 1111 1111 1111'])
      expect(maskText(value)).not.toContain('4111');
    const card = ['4111', '1111', '1111', '1111'].join(' ');
    expect(maskText(card)).toBe('****1111');
    expect(maskText(`Cena 1.1234567890123456, karta ${card}`)).toBe(
      'Cena 1.****3456, karta ****1111',
    );
    const account = ['000000', '1234567890'].join('-') + '/0000';
    expect(maskAccounts({ id: account, number: account })).toEqual({
      id: '****7890/0000',
      number: '****7890/0000',
    });
  });
  it('keeps canonical UUIDs whose last group looks like an IBAN, but still masks accounts around them', () => {
    const id = ['019b2345', '6789', '7abc', '8def', 'ab1234567890'].join('-');
    expect(maskText('ab1234567890')).toBe('****7890');
    expect(maskText(id)).toBe(id);
    expect(maskAccounts({ changeSetId: id })).toEqual({ changeSetId: id });
    const account = ['000000', '1234567890'].join('-') + '/0000';
    expect(maskText(`${id} ${account}`)).toBe(`${id} ****7890/0000`);
  });
  it('parameterizes wildcard searches and separates missing category from missing type', () => {
    const w = transactionWhere({
      search: "_%' OR 1=1 --",
      personId: 'p',
      categoryMissing: true,
      typeMissing: false,
      direction: 'out',
    });
    expect(w.params).toEqual(['p', "_%' OR 1=1 --"]);
    expect(w.sql()).toContain('t.category_id IS NULL');
    expect(w.sql()).toContain('t.type IS NOT NULL');
    expect(w.sql()).not.toContain('OR 1=1');
    expect(() => transactionWhere({ type: 'expense', typeMissing: true })).toThrow();
  });
  it('bounds DB lookahead and refuses to truncate masked quantity/price into a different value', () => {
    expect(readText('t.message')).toContain(
      'CASE WHEN length(t.message) > 1064 THEN NULL ELSE substr(t.message, 1, 1064) END AS message',
    );
    expect(readText('t.message')).toContain('AS message_text_omitted');
    expect(readText('t.id')).toContain(
      'CASE WHEN length(t.id) > 160 THEN NULL ELSE substr(t.id, 1, 160) END AS id',
    );
    expect(() => clipOutput({ price: 'x'.repeat(1001) })).toThrow('překračuje limit');
    expect(clipOutput({ message: 'x'.repeat(1001) })).toEqual({ message: 'x'.repeat(1000) });
    expect(() => clipOutput({ id: 'y'.repeat(161) })).toThrow('Identifikátor');
    expect(clipOutput({ id: 'ž'.repeat(160) })).toEqual({ id: 'ž'.repeat(160) });
  });
  it('rejects malformed or unknown rule JSON without returning raw data', () => {
    const good = parseRuleJson(
      '{"counterpartyExact":"Fiktivní obchod","amountMin":-100}',
      '{"type":"expense"}',
    );
    expect(good?.actions).toEqual({ type: 'expense' });
    for (const [conditions, actions] of [
      ['not json', '{}'],
      ['[]', '{}'],
      ['{}', '{}'],
      ['{"raw":"secret"}', '{"type":"expense"}'],
      ['{"keyword":"x"}', '{"constructor":"x"}'],
      ['{"keyword":"x"}', '{"recurrence":"unknown"}'],
      ['{"amountMin":9007199254740992}', '{"type":"expense"}'],
      ['{"keyword":"' + 'x'.repeat(8193) + '"}', '{"type":"expense"}'],
    ])
      expect(parseRuleJson(conditions!, actions!)).toBeNull();
  });
  it('marks only rule JSON with unsupported ID lengths invalid before final formatting', () => {
    for (const length of [160, 161]) {
      const id = 'x'.repeat(length);
      for (const [conditions, actions] of [
        [{ accountId: id }, { type: 'expense' }],
        [{ keyword: 'x' }, { categoryId: id }],
        [{ keyword: 'x' }, { personId: id }],
      ]) {
        expect(parseRuleJson(JSON.stringify(conditions), JSON.stringify(actions)) !== null).toBe(
          length === 160,
        );
      }
    }
  });
  it('exposes strict closed schemas, only registered read tools and no tenant or raw query inputs', () => {
    expect(FAMILY_TOOLS.filter((tool) => tool.access === 'write').map((tool) => tool.name)).toEqual(
      [
        'propose_changes',
        'apply_changes',
        'reject_changes',
        'revert_changes',
        'upload_statement',
        'propose_category_catalog',
        'propose_category_catalog_undo',
        'start_document_upload',
        'upload_document_part',
        'finalize_document_upload',
        'get_document_upload',
        'propose_document_changes',
        'register_document_facts',
        'propose_investment_changes',
        'propose_investment_history_import',
        'propose_investment_matches',
        'propose_subscription_changes',
        'propose_subscription_matches',
        'propose_participant_payment_matches',
        'propose_networth_changes',
        'propose_contract_changes',
        'propose_contract_matches',
        'propose_guardianship_changes',
      ],
    );
    for (const tool of FAMILY_TOOLS) {
      const schema = tool.inputSchema['~standard'].jsonSchema.input({ target: 'draft-2020-12' });
      expect(schema).toMatchObject({ type: 'object', additionalProperties: false });
      expect(Object.keys(schema.properties as object)).not.toContain('tenantId');
      expect(Object.keys(schema.properties as object)).not.toContain('sql');
    }
  });
});
