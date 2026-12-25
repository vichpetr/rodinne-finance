import type { Context } from 'hono';
import { escape, tenantPage } from '../layout';
import { calendarDate } from '../mcp/read-common';
import { ToolError } from '../mcp/tools';
import { FormError } from '../networth/routes';
import { TenantAccessError, type TenantScope } from '../tenancy';
import type { AppEnv } from '../types';
import { callout } from '../ui';
import { proposeInvestment } from './domain';

export type Form = Record<string, string | File | (string | File)[]>;
export const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');
export const opt = (v: unknown) => str(v) || null;
export const investmentBase = (scope: TenantScope) =>
  `/t/${encodeURIComponent(scope.tenantId)}/investice`;

/** „1 234,56“ na kanonický text „1234.56“; prázdné pole je neznámé (`null`). */
export function decimalField(raw: unknown, label: string, signed = false): string | null {
  const text = str(raw).replace(/\s/g, '').replace('−', '-').replace(',', '.');
  if (!text) return null;
  const m = /^(-?)0*(\d+)(\.\d+)?$/.exec(text);
  if (!m || (m[1] && !signed)) throw new FormError(`${label}: zadejte číslo, např. 12,5.`);
  return `${m[1]}${m[2]}${m[3] ?? ''}`;
}
export function dateField(raw: unknown, label: string): string {
  const text = str(raw);
  if (!calendarDate(text)) throw new FormError(`${label}: zadejte platné datum.`);
  return text;
}
export function currencyField(raw: unknown, label: string): string | null {
  const text = str(raw).toUpperCase();
  if (!text) return null;
  if (!/^[A-Z]{3}$/.test(text)) throw new FormError(`${label}: zadejte kód měny, např. EUR.`);
  return text;
}
export const selectOptions = (
  values: readonly string[],
  labels: Record<string, string>,
  selected: string | null | undefined,
  empty?: string,
) =>
  `${empty === undefined ? '' : `<option value="">${escape(empty)}</option>`}${values
    .map(
      (v) =>
        `<option value="${escape(v)}"${v === selected ? ' selected' : ''}>${escape(labels[v] ?? v)}</option>`,
    )
    .join('')}`;

export function requireFormOwner(scope: TenantScope) {
  if (scope.membership.role !== 'owner') throw new TenantAccessError('owner required');
  scope.require('investments', 'write');
}

/** Formulář vlastníka vytvoří neměnný návrh a otevře jeho náhled; bez potvrzení se nic nezapíše. */
export async function proposeForm(
  c: Context<AppEnv>,
  build: () => { reason: string; operations: Record<string, unknown>[] },
  back: string,
) {
  const scope = c.get('tenant');
  requireFormOwner(scope);
  try {
    const id = await proposeInvestment(scope, c.get('user').id, build(), undefined, 'ui');
    return c.redirect(
      `/t/${encodeURIComponent(scope.tenantId)}/zmeny/${encodeURIComponent(id)}`,
      303,
    );
  } catch (error) {
    if (!(error instanceof ToolError || error instanceof FormError)) throw error;
    return c.html(
      await tenantPage(
        c,
        'Investice',
        `<h1>Návrh nelze vytvořit</h1>${callout('error', `<p>${escape(error.message)}</p>`, true)}<p><a href="${escape(back)}">← Zpět</a></p>`,
      ),
      400,
    );
  }
}
