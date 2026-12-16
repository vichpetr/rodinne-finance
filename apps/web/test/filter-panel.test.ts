import { describe, expect, it } from 'vitest';
import { filterPanel, filterSummary, periodField } from '../src/filter-panel';
import { formatPeriodDate, periodLabel, periodPresets, type PeriodMode } from '../src/period';

const ranges = (today: string, mode: PeriodMode, opts?: Parameters<typeof periodPresets>[2]) =>
  Object.fromEntries(periodPresets(today, mode, opts).map((p) => [p.label, [p.from, p.to]]));

describe('předvolby období (RFIN-67)', () => {
  it('počítá kalendářní měsíce, kvartály a rok k danému dni', () => {
    expect(ranges('2026-12-15', 'day', { allTime: true })).toEqual({
      'Tento měsíc': ['2026-12-01', '2026-12-31'],
      'Minulý měsíc': ['2026-11-01', '2026-11-30'],
      'Tento kvartál': ['2026-10-01', '2026-12-31'],
      'Minulý kvartál': ['2026-07-01', '2026-09-30'],
      'Posledních 12 měsíců': ['2025-12-16', '2026-12-15'],
      Letos: ['2026-01-01', '2026-12-31'],
      'Celá doba': ['', ''],
    });
  });

  it('v lednu sahá minulý měsíc i kvartál do předchozího roku', () => {
    const r = ranges('2026-01-10', 'day');
    expect(r['Minulý měsíc']).toEqual(['2025-12-01', '2025-12-31']);
    expect(r['Minulý kvartál']).toEqual(['2025-10-01', '2025-12-31']);
    expect(r['Tento kvartál']).toEqual(['2026-01-01', '2026-03-31']);
    expect(r['Posledních 12 měsíců']).toEqual(['2025-01-11', '2026-01-10']);
    expect(r['Celá doba']).toBeUndefined();
  });

  it('zvládne přestupný rok', () => {
    const r = ranges('2024-02-29', 'day');
    expect(r['Tento měsíc']).toEqual(['2024-02-01', '2024-02-29']);
    expect(r['Minulý měsíc']).toEqual(['2024-01-01', '2024-01-31']);
    expect(r['Posledních 12 měsíců']).toEqual(['2023-03-01', '2024-02-29']);
    expect(ranges('2025-03-10', 'day')['Minulý měsíc']).toEqual(['2025-02-01', '2025-02-28']);
    expect(ranges('2025-02-28', 'day')['Posledních 12 měsíců']).toEqual([
      '2024-02-29',
      '2025-02-28',
    ]);
  });

  it('respektuje hranici kvartálu', () => {
    expect(ranges('2025-03-31', 'day')['Tento kvartál']).toEqual(['2025-01-01', '2025-03-31']);
    expect(ranges('2025-04-01', 'day')['Tento kvartál']).toEqual(['2025-04-01', '2025-06-30']);
    expect(ranges('2025-04-01', 'day')['Minulý kvartál']).toEqual(['2025-01-01', '2025-03-31']);
  });

  it('v měsících může kvartál a rok končit aktuálním měsícem', () => {
    expect(ranges('2026-05-20', 'month')).toEqual({
      'Tento měsíc': ['2026-05', '2026-05'],
      'Minulý měsíc': ['2026-04', '2026-04'],
      'Tento kvartál': ['2026-04', '2026-06'],
      'Minulý kvartál': ['2026-01', '2026-03'],
      'Posledních 12 měsíců': ['2025-06', '2026-05'],
      Letos: ['2026-01', '2026-12'],
    });
    const capped = ranges('2026-05-20', 'month', { capAtCurrentMonth: true });
    expect(capped['Tento kvartál']).toEqual(['2026-04', '2026-05']);
    expect(capped.Letos).toEqual(['2026-01', '2026-05']);
    expect(ranges('2026-01-05', 'month')['Minulý kvartál']).toEqual(['2025-10', '2025-12']);
  });
});

describe('název období a souhrn filtru', () => {
  const presets = periodPresets('2026-12-15', 'day', { allTime: true });

  it('pojmenuje předvolbu, vlastní rozsah i prázdné období', () => {
    expect(periodLabel('', '', presets)).toBe('Celá doba');
    expect(periodLabel('2026-11-01', '2026-11-30', presets)).toBe('Minulý měsíc');
    expect(periodLabel('2024-01-01', '2024-12-31', presets)).toBe('01. 01. 2024 – 31. 12. 2024');
    expect(periodLabel('2024-01-05', '', presets)).toBe('od 05. 01. 2024');
    expect(periodLabel('', '2024-01-05', presets)).toBe('do 05. 01. 2024');
    expect(periodLabel('2024-01', '2024-03', [])).toBe('leden 2024 – březen 2024');
    expect(formatPeriodDate('2024-12')).toBe('prosinec 2024');
  });

  it('skládá souhrn a bez filtrů hlásí „Bez filtru“', () => {
    expect(filterSummary([])).toBe('Bez filtru');
    expect(filterSummary(['', false, null])).toBe('Bez filtru');
    expect(filterSummary([periodLabel('2024-01-01', '2024-12-31', presets)])).toBe(
      '01. 01. 2024 – 31. 12. 2024',
    );
    expect(
      filterSummary([
        periodLabel('2026-12-01', '2026-12-31', presets),
        'Kategorie: Bydlení (včetně podkategorií)',
        'Hledat: „xyz“',
      ]),
    ).toBe('Tento měsíc · Kategorie: Bydlení (včetně podkategorií) · Hledat: „xyz“');
  });

  it('panel je sbalený, souhrn escapuje a pole období nese jména od/do', () => {
    const html = filterPanel({
      action: '/t/t1/pohyby',
      summary: filterSummary(['Hledat: „<b>&x“']),
      active: true,
      fields: [periodField({ mode: 'day', from: '2026-12-01', to: '2026-12-31', presets })],
    });
    expect(html).toMatch(/^<details class="filter-panel">/);
    expect(html).toContain('Hledat: „&#60;b&#62;&#38;x“');
    expect(html).not.toContain('<b>&x');
    expect(html).toContain('name="od" value="2026-12-01"');
    expect(html).toContain('name="do" value="2026-12-31"');
    expect(html).toContain('<span data-period-label>Tento měsíc</span>');
    expect(html).toContain('data-label="Tento měsíc" aria-pressed="true"');
    expect(html).toContain('Zrušit filtry');
    expect(
      filterPanel({ action: '/x', summary: 'Bez filtru', active: false, fields: [] }),
    ).not.toContain('Zrušit filtry');
  });
});
