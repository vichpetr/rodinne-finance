import { describe, expect, it } from 'vitest';
import { pragueDate } from '../src/recurrence/run';
import { finishedMonth, monthName, safeText, type MonthlySummary } from '../src/summary/data';
import { summaryFragment, summaryHtml, summaryText } from '../src/summary/render';
import { errorCode, summaryConfig } from '../src/summary/send';
import type { Bindings } from '../src/types';

const summary = (over: Partial<MonthlySummary> = {}): MonthlySummary => ({
  version: 1,
  tenantId: 't1',
  month: '2026-11',
  subject: 'Měsíční souhrn – listopad 2026 (neúplný) – Alfa',
  heading: 'Měsíční souhrn za listopad 2026',
  complete: false,
  sections: [
    {
      key: 'vydaje',
      title: 'Největší <výdaje>',
      status: 'incomplete',
      paragraphs: ['Odstavec "s" uvozovkami & ampersandem'],
      items: ['<script>alert(1)</script> Obchod: 1 000 Kč'],
      links: [{ label: 'Pohyby', path: '/t/t1/pohyby?od=2026-11-01&do=2026-11-30' }],
    },
    {
      key: 'obalky',
      title: 'Obálky',
      status: 'unavailable',
      paragraphs: ['Modul obálek zatím není k dispozici; není to nulový stav.'],
      items: [],
      links: [],
    },
  ],
  ...over,
});

describe('months in Europe/Prague', () => {
  it('takes the last finished calendar month by the Prague date', () => {
    expect(finishedMonth(pragueDate(new Date('2026-11-30T22:59:00Z')))).toBe('2026-10');
    expect(finishedMonth(pragueDate(new Date('2026-11-30T23:00:00Z')))).toBe('2026-11');
    expect(finishedMonth(pragueDate(new Date('2026-12-31T23:30:00Z')))).toBe('2026-12');
    expect(finishedMonth(pragueDate(new Date('2027-01-15T10:00:00Z')))).toBe('2026-12');
    // Letní čas: půlnoc v Praze je 22:00 UTC.
    expect(finishedMonth(pragueDate(new Date('2026-07-31T22:30:00Z')))).toBe('2026-07');
  });

  it('names months in Czech and rejects invalid months', () => {
    expect(monthName('2026-02')).toBe('únor 2026');
    expect(() => monthName('2026-13')).toThrow();
  });
});

describe('safe text', () => {
  it('masks account numbers, cards and IBANs and strips control characters', () => {
    const out = safeText(
      'Platba 000000-1234567890/0100 karta 4111 1111 1111 1111\u0007 cz00 0000 0000 0000 0000 1234',
    );
    expect(out).not.toContain('1234567890');
    expect(out).not.toContain('4111 1111');
    expect(out).not.toContain('0000 0000 0000');
    expect(out).not.toContain('\u0007');
    expect(safeText('x'.repeat(200), 20)).toHaveLength(20);
  });
});

describe('rendering', () => {
  it('escapes HTML and keeps the same content in text and HTML', () => {
    const s = summary();
    const html = summaryHtml(s, 'https://app.test');
    const text = summaryText(s, 'https://app.test');
    expect(html).not.toContain('<script>');
    expect(html).toContain('&#60;script&#62;');
    expect(html).toContain('&#34;s&#34;');
    expect(text).toContain('<script>alert(1)</script> Obchod: 1 000 Kč');
    expect(text).toContain('Největší <výdaje> (neúplné)');
    expect(text).toContain('Obálky (nedostupné)');
    expect(html).toContain('(nedostupné)');
    expect(text).toContain('NEÚPLNÝ');
    expect(html).toContain('NEÚPLNÝ');
    for (const p of s.sections.flatMap((x) => x.paragraphs)) expect(text).toContain(p);
    expect(text).toContain('https://app.test/t/t1/pohyby?od=2026-11-01&do=2026-11-30');
    expect(html).toContain('href="https://app.test/t/t1/pohyby?od=2026-11-01&#38;do=2026-11-30"');
    expect(text).toContain('https://app.test/t/t1/souhrn');
  });

  it('marks a complete summary without the incomplete notice', () => {
    const html = summaryFragment(summary({ complete: true }));
    expect(html).not.toContain('NEÚPLNÝ');
    expect(html).toContain('href="/t/t1/pohyby');
  });

  it('refuses links outside the authenticated app', () => {
    const bad = summary({
      sections: [
        {
          key: 'x',
          title: 'X',
          status: 'ok',
          paragraphs: [],
          items: [],
          links: [{ label: 'Ven', path: 'https://evil.test/' }],
        },
      ],
    });
    expect(() => summaryText(bad, 'https://app.test')).toThrow();
    expect(() => summaryFragment(bad)).toThrow();
  });
});

describe('configuration', () => {
  const mailer = { send: async () => ({ messageId: 'm' }) } as unknown as SendEmail;
  const base = {
    MONTHLY_SUMMARY_SENDING: 'on',
    SUMMARY_EMAIL: mailer,
    MONTHLY_SUMMARY_FROM: 'souhrn@example.test',
    APP_URL: 'https://app.test/',
  } as Partial<Bindings>;

  it('is disabled by default and needs every setting', () => {
    expect(summaryConfig({} as Bindings).active).toBe(false);
    for (const key of Object.keys(base)) {
      const env = { ...base, [key]: undefined } as Bindings;
      expect(summaryConfig(env).active, key).toBe(false);
    }
    expect(summaryConfig({ ...base, MONTHLY_SUMMARY_SENDING: 'true' } as Bindings).active).toBe(
      false,
    );
    expect(summaryConfig({ ...base, APP_URL: 'http://app.test' } as Bindings).active).toBe(false);
    expect(summaryConfig({ ...base, MONTHLY_SUMMARY_FROM: 'nope' } as Bindings).active).toBe(false);
  });

  it('activates only with the explicit flag, binding, sender and https app URL', async () => {
    const sent: unknown[] = [];
    const binding = {
      send: async (m: unknown) => {
        sent.push(m);
        return { messageId: 'abc' };
      },
    } as unknown as SendEmail;
    const config = summaryConfig({ ...base, SUMMARY_EMAIL: binding } as Bindings);
    expect(config.active).toBe(true);
    if (!config.active) return;
    expect(config.origin).toBe('https://app.test');
    await expect(
      config.mailer.send({ to: 'a@example.test', subject: 's', text: 't', html: 'h' }),
    ).resolves.toEqual({ messageId: 'abc' });
    expect(sent[0]).toMatchObject({
      from: { email: 'souhrn@example.test' },
      to: 'a@example.test',
      text: 't',
      html: 'h',
    });
  });

  it('keeps only a short error code, never an address', () => {
    expect(errorCode(new Error('E_RECIPIENT_NOT_ALLOWED: x@example.test'))).toBe(
      'E_RECIPIENT_NOT_ALLOWED',
    );
    expect(errorCode(new Error('x@example.test is not verified'))).toBe('send_failed');
    expect(errorCode('???')).toBe('send_failed');
  });
});
