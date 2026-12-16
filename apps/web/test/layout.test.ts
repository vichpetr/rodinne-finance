import { describe, expect, it } from 'vitest';
import { formatDate, formatDateTime } from '../src/layout';

describe('date formatting', () => {
  it('formats dates as DD. MM. YYYY', () => {
    expect(formatDate('2026-03-05')).toBe('05. 03. 2026');
    expect(formatDate('2026-03-05T10:00:00Z')).toBe('05. 03. 2026');
    expect(formatDate(null)).toBe('');
    expect(formatDate('2026-03')).toBe('03/2026');
    expect(formatDate('jindy')).toBe('jindy');
  });

  it('formats moments in Prague time, winter and summer', () => {
    expect(formatDateTime('2026-12-13T21:13:05.123Z')).toBe('22:13 13. 12. 2026');
    expect(formatDateTime('2026-07-01T22:30:00Z')).toBe('00:30 02. 07. 2026');
    expect(formatDateTime('nonsense')).toBe('nonsense');
  });
});
