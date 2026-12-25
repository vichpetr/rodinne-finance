import { isIsin } from '../investments/isin';

/** Maskování čísel účtů, IBANů a karet ve všem, co MCP vrací klientovi. Zůstávají poslední 4 znaky. */

const ACCOUNT_KEY = /(^|_)(number|account|iban|card|account_number|counterparty_account)$/i;
const ACCOUNT_CAMEL_KEY = /(Account|AccountNumber|CardNumber)$/;
// Číslo smlouvy či pojistky (RFIN-38) je obecný identifikátor, ne platební účet; maskuje se jen jako IBAN.
const CONTRACT_ID_KEY = /^contract_?[Ii]dentifier$/;
// DIČ (RFIN-80) se MCP nevrací vůbec: u fyzické osoby z něj jde poznat rodné číslo.
const VAT_ID_KEY = /^(counterparty_?[Vv]at_?[Ii]d|vat_?[Ii]d)$/;

// Se seskupením po čtyřech (jen číslice, nebo velká písmena), jinak vcelku.
const IBAN =
  /(?<![A-Za-z0-9])(?:[A-Za-z]{2}\d{2}(?:[ \u00a0]?\d{4}){2,7}(?:[ \u00a0]?\d{1,3})?|[A-Z]{2}\d{2}(?:[ \u00a0]?[A-Z0-9]{4}){2,7}(?:[ \u00a0]?[A-Z0-9]{1,3})?|[A-Za-z]{2}\d{2}[A-Za-z0-9]{11,30})(?![A-Za-z0-9])/g;
const CZ_ACCOUNT =
  /(?<!\d)(\d{1,6}[ \u00a0]?-[ \u00a0]?)?(\d{2,10})([ \u00a0]?\/[ \u00a0]?)(\d{4})(?!\d)/g;
const PREFIXED = /(?<![\w-])\d{1,6}-\d{6,10}(?![\w-])/g;
const CARD =
  /(?<![\w-])(?:(?:\d{4}[ \u00a0-]?){3}\d{1,7}|\d{4}[ \u00a0-]?\d{6}[ \u00a0-]?\d{5})(?![\w-])/g;

const lastFour = (value: string) => `****${value.replace(/[^A-Za-z0-9]/g, '').slice(-4)}`;

// Kanonické UUID je identifikátor, ne účet; poslední skupina by jinak mohla vypadat jako IBAN („ab1234567890“).
const UUID = /([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?![0-9a-z])/i;

export function maskText(text: string): string {
  return text
    .split(UUID)
    .map((part, i) => (i % 2 === 1 ? part : maskPart(part)))
    .join('');
}

function maskPart(text: string): string {
  return (
    text
      // ISIN s číselným kódem (12 znaků) vypadá jako začátek IBANu; IBAN je vždy delší.
      .replace(IBAN, (m) => (m.replace(/\D/g, '').length >= 10 && !isIsin(m) ? lastFour(m) : m))
      .replace(CZ_ACCOUNT, (m, prefix: string | undefined, number: string, _s, code: string) => {
        // „12/2026“ je měsíc a rok, ne účet.
        if (!prefix && number.length <= 2 && /^(19|20|21)/.test(code)) return m;
        return `${lastFour(number)}/${code}`;
      })
      .replace(PREFIXED, lastFour)
      .replace(CARD, lastFour)
  );
}

function maskAccountValue(value: string): string {
  const masked = maskText(value);
  if (masked !== value) return masked;
  // Název účtu („Běžný“) zůstává, maskuje se jen hodnota s číslem.
  return value.replace(/\D/g, '').length > 4 ? lastFour(value) : value;
}

function walk(value: unknown, key: string): unknown {
  const account = ACCOUNT_KEY.test(key) || ACCOUNT_CAMEL_KEY.test(key);
  if (VAT_ID_KEY.test(key) && value !== null && value !== undefined) return 'skryto';
  if (typeof value === 'string') {
    if (CONTRACT_ID_KEY.test(key))
      return value.replace(IBAN, (m) => (m.replace(/\D/g, '').length >= 10 ? lastFour(m) : m));
    return account ? maskAccountValue(value) : maskText(value);
  }
  if (typeof value === 'number') return account ? maskAccountValue(String(value)) : value;
  if (Array.isArray(value)) return value.map((v) => walk(v, key));
  if (value === null || typeof value !== 'object') return value;
  return Object.fromEntries(Object.entries(value).map(([k, v]) => [maskText(k), walk(v, k)]));
}

export function maskAccounts(value: unknown): unknown {
  const plain: unknown = value === undefined ? null : JSON.parse(JSON.stringify(value));
  return walk(plain, '');
}
