import { alreadyDecided, approvalReturn, approvalsHref } from './approval-routes';
import { investmentMoney } from './investments/money';
import { claimFlash, setFlash, toastOf, type Toast } from './flash';
import type { IconName } from './icons';
import { button, type ButtonVariant } from './ui';
import { Hono, type Context } from 'hono';
import {
  decideApproved,
  getApprovedPreview,
  loadApprovedSet,
  requireOwner,
} from './mcp/approved-changes';
import { escape, formatDate, formatDateTime, tenantPage } from './layout';
import { ToolError } from './mcp/tools';
import type { AppEnv } from './types';
import type { Row } from './changes';

type Preview = Awaited<ReturnType<typeof getApprovedPreview>>;
const STATES: Record<string, string> = {
  proposed: 'K potvrzení',
  applied: 'Provedeno',
  rejected: 'Odmítnuto',
  reverted: 'Vráceno',
};
const LABELS: Record<string, string> = {
  upload_id: 'Ověřené nahrávání',
  document_id: 'Doklad',
  transaction_id: 'Pohyb',
  active: 'Aktivní vazba',
  expected: 'Doklad očekáván',
  note: 'Poznámka',
  position: 'Pořadí části',
  sha256: 'SHA-256 originálu',
  size: 'Velikost (bajty)',
  mime: 'Detekovaný formát',
  insurance_evidence: 'Doklad rozpisu pojistného',
  allInvestment: 'Celá platba je doložená investiční složka',
  planId: 'Potvrzený plán',
  counterAmountMinor: 'Částka cílového produktu',
  counterCurrency: 'Měna cílového produktu',
  product_id: 'Produkt',
  productId: 'Produkt',
  counterProductId: 'Cílový produkt',
  platform: 'Platforma',
  asset_type: 'Typ aktiva',
  currency: 'Měna',
  account_id: 'Účet',
  as_of: 'Datum ocenění',
  value: 'Hodnota',
  state: 'Stav údaje',
  source_ref: 'Zdrojový důkaz',
  source_date: 'Datum zdroje',
  verification: 'Ověření',
  verified_on: 'Datum ověření',
  quantity: 'Přesné množství',
  price: 'Přesná cena za jednotku',
  price_currency: 'Měna ceny za jednotku',
  unit: 'Jednotka',
  selected: 'Vybraný snímek',
  occurred_at: 'Datum toku',
  amount: 'Nativní rozpočet platby',
  allocations: 'Doložený rozpis',
  amountMinor: 'Částka produktu',
  bankAmountMinor: 'Částka bankovního rozpočtu',
  pair_transaction_id: 'Druhá strana převodu',
  evidence_state: 'Úplnost důkazu',
  fx_evidence: 'FX důkaz',
  fxSourceRef: 'Zdroj FX',
  fxSourceDate: 'Datum FX',
  sourceRef: 'Zdroj',
  sourceDate: 'Datum zdroje',
  starts_on: 'Platnost od',
  ends_on: 'Platnost do',
  valid_from: 'Platnost od',
  valid_to: 'Platnost do',
  closed_at: 'Uzavřeno k datu',
  aliases: 'Historické názvy',
  isin: 'ISIN',
  ticker: 'Ticker',
  positions: 'Rozpis titulů',
  detail_source: 'Zdroj kusů a cen',
  priceCurrency: 'Měna ceny',
  valueMinor: 'Hodnota',
  fee_type: 'Druh nákladu',
  value_state: 'Hodnota sazby',
  percent: 'Procento',
  calculation_base: 'Základ výpočtu',
  frequency: 'Frekvence',
  charge_method: 'Způsob úhrady',
  discount_percent: 'Sleva (%)',
  discount_note: 'Poznámka ke slevě',
  discount_amount: 'Uplatněná sleva',
  found_on: 'Datum nalezení',
  source_kind: 'Druh zdroje',
  source_locator: 'Strana / řádek zdroje',
  share_class: 'Třída podílů',
  review_note: 'Ke kontrole',
  granularity: 'Položka nebo souhrn',
  certainty: 'Skutečnost / odhad',
  period_from: 'Období od',
  period_to: 'Období do',
  valuation_id: 'Účetní snímek výpisu',
  flow_id: 'Doložený tok',
  source_key: 'Klíč zdroje',
  parent_id: 'Nadřazená kategorie',
  archived: 'Archivovaná',
  sort: 'Pořadí',
  origin_transaction_id: 'Důkazový pohyb',
  confirmations: 'Nezávislá potvrzení',
  status: 'Stav návrhu',
  decision_note: 'Poznámka k rozhodnutí',
  evidence: 'Důkazy',
  created_at: 'Původní datum vytvoření',
  category_id: 'Kategorie',
  categoryId: 'Kategorie',
  person_id: 'Dřívější ruční osoba (nepoužívá se)',
  personId: 'Osoba (starší pravidlo, ignoruje se)',
  type: 'Typ',
  recurrence: 'Pravidelnost',
  recurrence_source: 'Původ pravidelnosti',
  recurrence_exempt: 'Výjimka z jednorázových plateb',
  optional_cost: 'Mimo nutné náklady',
  name: 'Název',
  priority: 'Priorita',
  enabled: 'Zapnuto',
  conditions: 'Podmínky',
  actions: 'Zařazení',
  rule_id: 'Pravidlo',
  classified_by: 'Původ zařazení',
  learned: 'Naučené pravidlo',
  id: 'Identifikátor',
  accountId: 'Účet',
  direction: 'Směr',
  counterparty: 'Protistrana obsahuje',
  counterpartyExact: 'Přesná protistrana',
  counterpartyAccount: 'Protiúčet',
  vs: 'Variabilní symbol',
  keyword: 'Text obsahuje',
  pattern: 'Stávající vzor',
  kind: 'Druh bankovního pohybu',
  bankCategory: 'Kategorie banky',
  amountMin: 'Částka od (nejmenší jednotky měny pohybu)',
  amountMax: 'Částka do (nejmenší jednotky měny pohybu)',
  from: 'Od',
  to: 'Do',
};
const SUBSCRIPTION_LABELS: Record<string, string> = {
  name: 'Název',
  frequency: 'Frekvence',
  status: 'Stav předplatného',
  valid_from: 'Platnost od',
  valid_to: 'Platnost do',
  pauses: 'Přerušení',
  payer_person_id: 'Plátce',
  account_id: 'Platící účet',
  source_tenant_id: 'Platí jiná domácnost',
  source_account_id: 'Účet jiné domácnosti',
  counterparty_account: 'Protiúčet',
  counterparty_name: 'Protistrana',
  counterparty_key: 'Identita protistrany pro párování',
  vs: 'Variabilní symbol',
  note: 'Poznámka',
  subscription_id: 'Předplatné',
  amount: 'Částka',
  currency: 'Měna',
  person_id: 'Osoba v domácnosti',
  share_numerator: 'Podíl – čitatel',
  share_denominator: 'Podíl – jmenovatel',
  share_amount: 'Pevný podíl',
  period: 'Splatnost období',
  transaction_tenant_id: 'Domácnost pohybu',
  transaction_id: 'Pohyb',
  booked_at: 'Datum pohybu',
  participant_id: 'Účastník',
};
const NETWORTH_LABELS: Record<string, string> = {
  name: 'Název',
  kind: 'Druh',
  currency: 'Měna',
  owner_person_id: 'Vlastník (prázdné = společné)',
  rental_property_id: 'Pronajímaná nemovitost',
  acquired_on: 'Pořízeno',
  disposed_on: 'Prodáno / vyřazeno',
  note: 'Poznámka',
  archived: 'Archivované',
  asset_id: 'Aktivum',
  as_of: 'K datu',
  value: 'Ocenění',
  source_ref: 'Zdroj',
  source_date: 'Datum zdroje',
  verification: 'Ověření',
  document_id: 'Doklad',
  direction: 'Směr',
  counterparty: 'Protistrana',
  person_id: 'Osoba v domácnosti',
  account_id: 'Bankovní účet',
  product_id: 'Investiční produkt (pohledávka)',
  opened_on: 'Založeno',
  maturity_on: 'Splatnost',
  fixation_end_on: 'Konec fixace',
  original_principal: 'Původní jistina',
  installment_amount: 'Pravidelná splátka',
  installment_day: 'Den splatnosti',
  installment_source: 'Zdroj splátky',
  rental_share_numerator: 'Podíl na nemovitosti – čitatel',
  rental_share_denominator: 'Podíl na nemovitosti – jmenovatel',
  rental_share_evidence: 'Doklad podílu',
  closed_on: 'Splaceno / uzavřeno',
  loan_id: 'Úvěr',
  principal: 'Jistina',
  valid_from: 'Platnost od',
  valid_to: 'Platnost do',
  rate: 'Sazba % p. a.',
  paid_on: 'Datum platby',
  amount: 'Celá splátka',
  transaction_id: 'Bankovní pohyb',
  interest: 'Úrok',
  fees: 'Poplatky',
  split_source_ref: 'Doklad rozpisu',
};
const CONTRACT_LABELS: Record<string, string> = {
  name: 'Název',
  kind: 'Druh',
  provider: 'Poskytovatel',
  contract_identifier: 'Číslo smlouvy / pojistky',
  person_id: 'Osoba',
  currency: 'Měna',
  payment_frequency: 'Frekvence plateb',
  payment_anchor_on: 'První splatnost',
  payment_counterparty_account: 'Protiúčet příjemce',
  payment_counterparty_name: 'Název příjemce',
  payment_vs: 'Variabilní symbol',
  valid_from: 'Platnost od',
  valid_to: 'Platnost do',
  term_kind: 'Trvání',
  period_months: 'Smluvní období (měsíce)',
  anniversary_on: 'Výroční den',
  notice_value: 'Výpovědní lhůta',
  notice_unit: 'Jednotka lhůty',
  source_ref: 'Zdroj',
  document_id: 'Doklad',
  note: 'Poznámka',
  contract_id: 'Smlouva',
  amount: 'Částka platby',
  term_end_on: 'Konec období (potvrzený)',
  notice_deadline_on: 'Poslední den pro výpověď (potvrzený)',
  due_on: 'Splatnost',
  transaction_id: 'Bankovní pohyb',
  account_id: 'Bankovní účet',
  paid_on: 'Datum úhrady',
};
const CONTRACT_TITLES: Record<string, string> = {
  contracts: 'Smlouva nebo pojistka',
  contract_amounts: 'Částka platby smlouvy',
  contract_deadlines: 'Potvrzený termín smlouvy',
  contract_payments: 'Úhrada smlouvy skutečným pohybem',
};
const CONTRACT_VALUES: Record<string, string> = {
  insurance: 'Pojištění',
  energy: 'Energie',
  telecom: 'Telefon a internet',
  lease: 'Nájem',
  service: 'Služba',
  other: 'Ostatní',
  monthly: 'Měsíčně',
  quarterly: 'Čtvrtletně',
  semiannual: 'Pololetně',
  yearly: 'Ročně',
  one_off: 'Jednorázově',
  fixed: 'Na dobu určitou',
  renewing: 'S automatickou obnovou',
  indefinite: 'Na dobu neurčitou',
  days: 'dny',
  weeks: 'týdny',
  months: 'kalendářní měsíce',
};
const GUARDIANSHIP_TITLES: Record<string, string> = {
  guardianship_settings: 'Nastavení opatrovnictví',
  guardianship_lines: 'Řádek podkladu k vyúčtování',
  guardianship_line_mappings: 'Mapování kategorie na řádek podkladu',
  guardianship_costs: 'Náklad hrazený opatrovníkem',
  guardianship_settlements: 'Dorovnání skutečným pohybem',
  guardianship_allocations: 'Přiřazení dorovnání k nákladu',
  guardianship_narratives: 'Slovní část zprávy',
};
const GUARDIANSHIP_LABELS: Record<string, string> = {
  enabled: 'Zapnuto',
  ward_label: 'Označení opatrovance pro tisk',
  case_ref: 'Spisová značka',
  note: 'Poznámka',
  kind: 'Druh',
  name: 'Název',
  sort: 'Pořadí',
  archived: 'Archivováno',
  line_id: 'Řádek podkladu',
  category_id: 'Kategorie',
  incurred_on: 'Datum nákladu',
  purpose: 'Účel',
  amount: 'Částka',
  currency: 'Měna',
  payer: 'Plátce',
  payer_person_id: 'Plátce (osoba)',
  source_ref: 'Doklad / zdroj',
  document_id: 'Doklad',
  transaction_id: 'Bankovní pohyb',
  account_id: 'Bankovní účet',
  paid_on: 'Datum pohybu',
  settlement_id: 'Dorovnání',
  cost_id: 'Náklad',
  year: 'Rok',
  title: 'Nadpis',
  body: 'Text',
};
const GUARDIANSHIP_VALUES: Record<string, string> = {
  income: 'Příjem',
  expense: 'Výdaj',
  cost: 'Náklad',
  travel: 'Cestovní náhrada (doložená částka)',
};
const NETWORTH_TITLES: Record<string, string> = {
  networth_assets: 'Aktivum',
  networth_asset_values: 'Ocenění aktiva',
  loans: 'Úvěr nebo pohledávka',
  loan_balances: 'Doložená jistina',
  loan_rates: 'Úroková sazba',
  loan_payments: 'Splátka',
};
const NETWORTH_VALUES: Record<string, string> = {
  real_estate: 'Nemovitost',
  vehicle: 'Vozidlo',
  other: 'Ostatní',
  liability: 'Úvěr (dlužíme)',
  receivable: 'Pohledávka (dluží nám)',
  regular: 'Pravidelná splátka',
  extra: 'Mimořádná úhrada',
  verified: 'Ověřeno',
  unverified: 'Neověřeno',
};
const CANDIDATE_LABELS: Record<string, string> = {
  name: 'Název',
  asset_type: 'Typ',
  exchange: 'Burza',
  region: 'Region',
  focus: 'Zaměření',
  currency: 'Měna',
  ter: 'Průběžné náklady (TER) % ročně',
  dividend_policy: 'Dividendy',
  fund_size_millions: 'Velikost fondu (miliony)',
  fund_size_currency: 'Měna velikosti fondu',
  risk_class: 'Riziko (SRI 1–7)',
  perf_1y: 'Výkonnost 1 rok %',
  perf_3y: 'Výkonnost 3 roky % ročně',
  perf_5y: 'Výkonnost 5 let % ročně',
  perf_as_of: 'Výkonnost k datu',
  status: 'Stav sledování',
  note: 'Poznámka',
  candidate_id: 'Sledovaný titul',
  as_of: 'K datu',
  price: 'Cena za kus',
};
const SUBSCRIPTION_TITLES: Record<string, string> = {
  subscriptions: 'Definice předplatného',
  subscription_prices: 'Cena předplatného',
  subscription_participants: 'Účastník předplatného',
  subscription_payments: 'Úhrada období předplatného',
  subscription_participant_payments: 'Platba účastníka předplatného',
};
const VALUES: Record<string, string> = {
  linked: 'Spárováno',
  dismissed: 'Odmítnuto',
  waiting: 'Čeká na platbu',
  review: 'Ke kontrole',
  pending: 'Čeká na vyhodnocení',
  principal_deposit: 'Vklad vlastní jistiny',
  principal_withdrawal: 'Výběr jistiny',
  dividend: 'Vyplacená dividenda',
  interest: 'Vyplacený úrok',
  coupon: 'Vyplacený kupón',
  reinvestment: 'Reinvestice',
  third_party: 'Příspěvek třetí strany',
  fee: 'Poplatek',
  tax: 'Daň',
  insurance_risk: 'Riziková složka pojistného',
  purchase_within_account: 'Nákup uvnitř účtu',
  unresolved: 'Nevyřešeno',
  valid: 'Platný údaj',
  missing: 'Chybějící údaj',
  invalid: 'Poškozený údaj',
  closed: 'Uzavření',
  verified: 'Ověřeno',
  unverified: 'Neověřeno',
  disputed: 'Sporné',
  complete: 'Úplný rozpis',
  incomplete: 'Neúplný rozpis',
  fund: 'Fond',
  etf: 'ETF',
  watch: 'Sleduji',
  rejected: 'Vyřazeno',
  bought: 'Koupeno',
  accumulating: 'Reinvestuje (akumulační)',
  distributing: 'Vyplácí (distribuční)',
  none: 'Bez dividendy',
  detected: 'Detekce',
  explicit: 'Výslovně nastaveno',
  stock: 'Akcie',
  bond: 'Dluhopis',
  metal: 'Kov',
  savings: 'Spoření',
  insurance: 'Pojištění',
  receivable: 'Pohledávka',
  other: 'Jiné',
  income: 'Příjem',
  expense: 'Výdaj',
  investment: 'Investice',
  extraordinary: 'Mimořádný pohyb',
  internal_transfer: 'Převod mezi vlastními účty',
  tenant_transfer: 'Převod mezi rodinami',
  one_off: 'Jednorázově',
  monthly: 'Měsíčně',
  quarterly: 'Čtvrtletně',
  yearly: 'Ročně',
  irregular: 'Nepravidelně',
  active: 'Aktivní',
  paused: 'Přerušené',
  ended: 'Ukončené',
  in: 'Příchozí',
  out: 'Odchozí',
  rule: 'Pravidlem',
  user: 'Ručně',
  mcp: 'MCP',
  import: 'Import',
  entry: 'Vstupní',
  exit: 'Výstupní',
  transaction: 'Obchodní (transakční)',
  management: 'Správní / úschova',
  ongoing: 'Průběžné náklady fondu (TER/OCF)',
  performance: 'Výkonnostní',
  total: 'Celkem bez daní',
  known: 'Známá',
  unknown: 'Neznámá (není nula)',
  item: 'Položka',
  summary: 'Souhrn za období',
  actual: 'Skutečný náklad',
  estimate: 'Odhad',
  deducted_in_portfolio: 'Strženo v portfoliu',
  paid_outside: 'Placeno mimo produkt',
  included_in_price: 'Zahrnuto v ceně (NAV)',
  statement: 'Výpis',
  contract: 'Smlouva',
  kid: 'KID',
  price_list: 'Sazebník',
  per_transaction: 'Za obchod',
  continuous: 'Průběžně',
  invested_amount: 'Investovaná částka',
  transaction_amount: 'Objem obchodu',
  redemption_amount: 'Odkupovaná částka',
  average_assets: 'Průměrný majetek',
  nav: 'Hodnota podílů (NAV)',
  outperformance: 'Výkon nad měřítko',
  per_item: 'Za položku',
};
const offset = (raw: string | undefined) => {
  const n = Number(raw ?? 0);
  return Number.isInteger(n) && n >= 0 && n <= 10000 ? n : 0;
};
const json = (value: unknown) =>
  `<pre class="change-json">${escape(JSON.stringify(value, null, 2))}</pre>`;
const label = (key: string) => (Object.hasOwn(LABELS, key) ? LABELS[key]! : key);
export function formatMinorAmount(amount: number, currency: string): string {
  if (!Number.isSafeInteger(amount)) throw new ToolError('Částku nelze bezpečně zobrazit.');
  const value = BigInt(amount);
  const absolute = value < 0n ? -value : value;
  return `${value < 0n ? '−' : ''}${(absolute / 100n).toLocaleString('cs-CZ')},${(absolute % 100n).toString().padStart(2, '0')} ${currency}`;
}
/** Po potvrzení sady nabídne hláška odkaz Vrátit na stejný existující krok jako stránka sady. */
function changeToasts(c: Context<AppEnv>): Toast[] {
  const flash = claimFlash(c);
  if (!flash) return [];
  const toast = toastOf(flash);
  if (flash.k === 'change_applied' && flash.id && c.req.param('id') === flash.id)
    toast.action = `<form method="post" action="/t/${encodeURIComponent(c.get('tenant').tenantId)}/zmeny/${encodeURIComponent(flash.id)}/vratit"><button type="submit">Vrátit</button></form>`;
  return [toast];
}

const changePage = (c: Context<AppEnv>, title: string, body: string) =>
  tenantPage(c, title, `<div class="change-preview">${body}</div>`, { toasts: changeToasts(c) });
/** Jen pole s datem; stejně vypadající text jinde (klíčové slovo pravidla, ID) zůstává doslovně. */
const DATE_KEY = /(_at|At|_on|On|[Dd]ate|_from|_to|From|To|as_?[Oo]f)$/;

function renderValue(
  key: string,
  value: unknown,
  refs: Preview['references'],
  currency?: string,
  bankCurrency = currency,
): string {
  if (
    typeof value === 'number' &&
    [
      'amount',
      'value',
      'cash',
      'costs',
      'amountMinor',
      'bankAmountMinor',
      'valueMinor',
      'counterAmountMinor',
      'share_amount',
      'discount_amount',
    ].includes(key) &&
    currency
  )
    return escape(
      investmentMoney(value, key === 'bankAmountMinor' ? (bankCurrency ?? currency) : currency),
    );
  if (key === 'kind' && value === 'internal_transfer') return 'Převod mezi produkty';
  if (value === null)
    return escape(
      key === 'category_id' || key === 'categoryId' || key === 'parent_id'
        ? 'Bez kategorie'
        : 'Nenastaveno',
    );
  if (['enabled', 'learned', 'active', 'expected', 'allInvestment', 'archived'].includes(key))
    return value ? 'Ano' : 'Ne';
  const entity =
    key === 'document_id'
      ? 'documents'
      : key === 'product_id' || key === 'productId' || key === 'counterProductId'
        ? 'investment_products'
        : key === 'candidate_id'
          ? 'investment_candidates'
          : key === 'category_id' || key === 'categoryId' || key === 'parent_id'
            ? 'categories'
            : key === 'person_id' || key === 'personId' || key === 'payer_person_id'
              ? 'persons'
              : key === 'accountId'
                ? 'accounts'
                : key === 'subscription_id'
                  ? 'subscriptions'
                  : key === 'participant_id' || key === 'participantId'
                    ? 'subscription_participants'
                    : null;
  if (entity) {
    const ref = refs.find((r) => r.entity === entity && r.id === value);
    return escape(ref ? String(ref.name) : `ID ${String(value)}`);
  }
  if (Array.isArray(value))
    return `<ol>${value.map((item, i) => `<li><strong>${key === 'allocations' ? 'Složka' : key === 'insurance_evidence' ? 'Doklad' : 'Položka'} ${i + 1}</strong>${renderValue('', item, refs, currency, bankCurrency)}</li>`).join('')}</ol>`;
  if (value && typeof value === 'object')
    return `<dl>${Object.entries(value)
      .map(
        ([field, v]) =>
          `<dt>${escape(label(field))}</dt><dd>${renderValue(field, v, refs, field === 'counterAmountMinor' && typeof (value as Record<string, unknown>).counterCurrency === 'string' ? String((value as Record<string, unknown>).counterCurrency) : typeof (value as Record<string, unknown>).currency === 'string' ? String((value as Record<string, unknown>).currency) : currency, bankCurrency)}</dd>`,
      )
      .join('')}</dl>`;
  if (typeof value === 'string' && DATE_KEY.test(key)) {
    if (/^\d{4}-\d{2}-\d{2}$/.test(value)) return escape(formatDate(value));
    if (/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}/.test(value)) return escape(formatDateTime(value));
  }
  return escape(
    typeof value === 'string' &&
      [
        'type',
        'recurrence',
        'recurrence_source',
        'direction',
        'classified_by',
        'kind',
        'asset_type',
        'state',
        'verification',
        'evidence_state',
        'frequency',
        'status',
        'fee_type',
        'value_state',
        'granularity',
        'certainty',
        'charge_method',
        'source_kind',
        'calculation_base',
        'dividend_policy',
      ].includes(key) &&
      Object.hasOwn(VALUES, value)
      ? VALUES[value]!
      : String(value),
  );
}
const ITEM_LABELS: Record<string, string> = {
  document_id: 'Doklad',
  position: 'Pořadí',
  name: 'Název položky',
  quantity: 'Množství',
  unit: 'Jednotka',
  total: 'Částka s DPH',
  currency: 'Měna',
  vat_rate: 'Sazba DPH (%)',
  vat_amount: 'DPH',
  kind: 'Druh položky',
  source: 'Původ',
  item_position: 'Položka dokladu (pořadí)',
  starts_on: 'Převzato dne',
  ends_on: 'Záruka do',
  basis: 'Druh záruky',
  note: 'Poznámka',
  direction: 'Plnění',
  regime: 'Režim DPH',
  counterparty_name: 'Protistrana',
  counterparty_vat_id: 'DIČ protistrany',
  document_number: 'Evidenční číslo',
  taxable_on: 'DUZP',
  business_share: 'Podíl podnikání (%)',
  tax_id: 'Daňové údaje',
  rate: 'Sazba DPH (%)',
  base: 'Základ (Kč)',
  vat: 'DPH (Kč)',
};
const ITEM_KINDS: Record<string, string> = {
  item: 'Položka',
  discount: 'Sleva',
  tip: 'Spropitné',
  delivery: 'Doprava',
  fee: 'Poplatek',
  deposit: 'Záloha na obal',
};
function operationCard(
  op: Preview['operations']['items'][number],
  index: number,
  result: Preview,
): string {
  const isDocument = op.entity.startsWith('document');
  const subscription = op.entity.startsWith('subscription');
  const contract = Object.hasOwn(CONTRACT_TITLES, op.entity);
  const guardianship = Object.hasOwn(GUARDIANSHIP_TITLES, op.entity);
  const item = [
    'document_items',
    'document_warranties',
    'document_tax',
    'document_tax_lines',
  ].includes(op.entity);
  const fieldLabel = (key: string) =>
    item && Object.hasOwn(ITEM_LABELS, key)
      ? ITEM_LABELS[key]!
      : op.entity.startsWith('investment_candidate') && Object.hasOwn(CANDIDATE_LABELS, key)
        ? CANDIDATE_LABELS[key]!
        : op.entity === 'transaction_splits' && key === 'amount'
          ? 'Částka části'
          : contract && Object.hasOwn(CONTRACT_LABELS, key)
            ? CONTRACT_LABELS[key]!
            : guardianship && Object.hasOwn(GUARDIANSHIP_LABELS, key)
              ? GUARDIANSHIP_LABELS[key]!
              : Object.hasOwn(NETWORTH_TITLES, op.entity) && Object.hasOwn(NETWORTH_LABELS, key)
                ? NETWORTH_LABELS[key]!
                : subscription && Object.hasOwn(SUBSCRIPTION_LABELS, key)
                  ? SUBSCRIPTION_LABELS[key]!
                  : label(key);
  const investment = op.entity.startsWith('investment_') || op.entity === 'valuations';
  const networth = Object.hasOwn(NETWORTH_TITLES, op.entity) || contract || guardianship;
  const values = contract ? CONTRACT_VALUES : guardianship ? GUARDIANSHIP_VALUES : NETWORTH_VALUES;
  const title = networth
    ? (contract ? CONTRACT_TITLES : guardianship ? GUARDIANSHIP_TITLES : NETWORTH_TITLES)[
        op.entity
      ]!
    : subscription
      ? SUBSCRIPTION_TITLES[op.entity]!
      : isDocument
        ? ({
            documents: 'Ověřený originál dokladu',
            document_links: 'Vazba dokladu na pohyb',
            document_expectations: 'Očekávání dokladu',
            document_intakes: 'Rozhodnutí o párování dokladu',
            document_items: 'Položka dokladu',
            document_warranties: 'Záruka',
            document_tax: 'Daňové údaje dokladu',
            document_tax_lines: 'Základ a DPH podle sazby',
          }[op.entity] ?? 'Doklad')
        : investment
          ? (
              {
                investment_products: 'Investiční produkt',
                valuations: 'Produktový snímek',
                investment_flows: 'Doložený tok a rozpis',
                investment_plans: 'Očekávaný plán',
                investment_mapping_rules: 'Přesné mapovací pravidlo',
                investment_fee_rates: 'Doložená sazba nákladu',
                investment_costs: 'Nákladová položka nebo souhrn',
                investment_candidates: 'Sledovaná investiční možnost',
                investment_candidate_quotes: 'Cena sledovaného titulu',
              } as Record<string, string>
            )[op.entity]!
          : op.entity === 'categories'
            ? 'Definice kategorie'
            : op.entity === 'category_roles'
              ? 'Role kategorie pro vlastní převody'
              : op.entity === 'rule_suggestions'
                ? 'Návrh naučeného pravidla'
                : op.entity === 'transactions'
                  ? 'Zařazení pohybu'
                  : op.entity === 'transaction_splits'
                    ? 'Část rozděleného pohybu'
                    : op.action === 'insert'
                      ? 'Nové ruční pravidlo'
                      : 'Úprava ručního pravidla';
  const context = op.context;
  const account = result.references.find(
    (r) => r.entity === 'accounts' && r.id === context.account_id,
  );
  const txid = op.after?.transaction_id ?? op.before?.transaction_id ?? context.transaction_id;
  const bank = result.transactionReferences.find((r) => r.id === txid);
  const bankAccount = bank
    ? result.references.find((r) => r.entity === 'accounts' && r.id === bank.account_id)
    : undefined;
  const payment =
    op.entity === 'transaction_splits'
      ? result.splitPayments.find((p) => p.transactionId === txid)
      : undefined;
  const heading = payment
    ? `<p>Rozdělovaná platba: ${escape(formatDate(String(payment.bookedAt)))}; účet: ${escape(String(payment.accountName))}.</p><p>Částka: <strong>${escape(formatMinorAmount(payment.amountMinor as number, String(payment.currency)))}</strong>; protistrana: ${escape(String(payment.counterpartyName ?? 'neuvedena'))}.</p>`
    : isDocument
      ? `<p>${escape(String(context.name ?? op.after?.name ?? 'Doklad nebo explicitní očekávání'))}</p>${bank ? `<p>Pohyb ${escape(formatDate(String(bank.booked_at)))}, ${escape(formatMinorAmount(bank.amount as number, String(bank.currency)))}; účet ${escape(String(bankAccount?.name ?? ''))}; protistrana ${escape(String(bank.counterparty_name ?? 'neuvedena'))}, ${escape(String(bank.counterparty_account ?? ''))}; variabilní symbol ${escape(String(bank.vs ?? 'neuveden'))}.</p>` : ''}`
      : op.entity === 'transactions'
        ? `<p>Datum zaúčtování: ${escape(formatDate(String(context.booked_at)))}; účet: ${escape(String(account?.name ?? context.account_id))}.</p><p>Částka: <strong>${escape(formatMinorAmount(context.amount as number, String(context.currency)))}</strong>; protistrana: ${escape(String(context.counterparty_name ?? 'neuvedena'))}.</p>`
        : subscription
          ? `<p>${escape(String(result.references.find((r) => r.entity === 'subscriptions' && r.id === (context.subscription_id ?? op.id))?.name ?? context.name ?? op.after?.name ?? (op.entity === 'subscriptions' ? title : `Předplatné ${String(context.subscription_id)}`)))}</p>`
          : `<p>${escape(String(context.name ?? op.after?.name ?? title))}</p>`;
  const parentId =
    op.after?.loan_id ??
    op.before?.loan_id ??
    op.after?.asset_id ??
    op.before?.asset_id ??
    op.after?.contract_id ??
    op.before?.contract_id;
  const parents = ['loans', 'networth_assets', 'contracts'];
  const parentCurrency = networth
    ? (result.references.find((r) => parents.includes(r.entity) && r.id === parentId)?.currency ??
      result.operations.items.find((o) => parents.includes(o.entity) && o.id === parentId)?.after
        ?.currency)
    : undefined;
  const cellValue = (key: string, row: Row): string =>
    item && (key === 'total' || key === 'vat_amount')
      ? row[key] === null
        ? 'Neuvedeno'
        : escape(investmentMoney(row[key] as number, String(row.currency)))
      : op.entity === 'document_tax_lines' && (key === 'base' || key === 'vat')
        ? escape(investmentMoney(row[key] as number, 'CZK'))
        : item && key === 'kind' && Object.hasOwn(ITEM_KINDS, String(row[key]))
          ? escape(ITEM_KINDS[String(row[key])]!)
          : item && key === 'vat_rate'
            ? row[key] === null
              ? 'Neuvedeno'
              : escape(String(row[key]).replace('.', ','))
            : networth &&
                typeof row[key] === 'string' &&
                key !== 'name' &&
                Object.hasOwn(values, String(row[key]))
              ? escape(values[String(row[key])]!)
              : networth &&
                  typeof row[key] === 'number' &&
                  [
                    'principal',
                    'interest',
                    'fees',
                    'original_principal',
                    'installment_amount',
                    'value',
                    'amount',
                  ].includes(key) &&
                  (row.currency ?? parentCurrency)
                ? escape(
                    investmentMoney(row[key] as number, String(row.currency ?? parentCurrency)),
                  )
                : networth && key === 'rate' && typeof row[key] === 'string'
                  ? `${escape(String(row[key]).replace('.', ','))} %`
                  : renderValue(
                      key,
                      row[key],
                      result.references,
                      String(row.currency ?? payment?.currency ?? context.currency ?? ''),
                    );
  const keys = [...new Set([...Object.keys(op.before ?? {}), ...Object.keys(op.after ?? {})])];
  const rows = keys
    .filter((key) => !['id', 'learned', 'source_key', 'resolved_sources'].includes(key))
    .map((key) => {
      const cell = (value: string, side: string) =>
        isDocument
          ? `<div class="document-cell-content" role="region" aria-label="${escape(side + ': ' + fieldLabel(key))}" tabindex="0">${value}</div>`
          : value;
      return `<tr><th>${escape(fieldLabel(key))}</th><td>${cell(op.before === null ? 'Záznam dosud neexistuje' : cellValue(key, op.before), 'Před')}</td><td>${cell(op.after === null ? 'Záznam se odstraní' : cellValue(key, op.after), 'Po')}</td></tr>`;
    })
    .join('');
  return `<section class="card${investment ? ' investment-change' : ''}"><h2>${index}. ${title}</h2>${heading}<p class="muted">Tabulku lze posouvat vodorovně, také klávesnicí po zaměření.</p><div class="table-wrap${isDocument ? ' document-review' : ''}${investment ? ' investment-review-scroll' : ''}" role="region" aria-label="Před a po" tabindex="0"><table><thead><tr><th>Pole</th><th>Před</th><th>Po</th></tr></thead><tbody>${rows}</tbody></table></div><details><summary>Technický náhled a identifikátor</summary>${json(op)}</details></section>`;
}
export function changeRoutes() {
  const app = new Hono<AppEnv>();
  app.use('*', async (c, next) => {
    requireOwner(c.get('tenant'));
    await next();
  });
  // Seznam sad je od RFIN-57 na stránce Ke schválení; starý odkaz zachová záložku podle stavu.
  app.get('/', (c) => {
    const stav = c.req.query('stav');
    return c.redirect(
      approvalsHref(
        c.get('tenant').tenantId,
        stav && stav !== 'proposed' && Object.hasOwn(STATES, stav) ? 'historie' : 'ceka',
        'claude',
      ),
      303,
    );
  });
  app.get('/:id', async (c) => {
    const tenant = c.get('tenant');
    const id = c.req.param('id');
    const start = offset(c.req.query('offset'));
    let result: Preview;
    try {
      result = await getApprovedPreview(tenant, id, { limit: 25, offset: start }, 'ui');
    } catch (error) {
      if (error instanceof ToolError) return c.text(error.message, 404);
      throw error;
    }
    const bankContext = result.bankReferences.length
      ? `<section class="card investment-change"><h2>Zmrazené bankovní podklady k této sadě</h2><p>Účet, datum, částka a protistrana byly zachycené při návrhu; při změně podkladu se schválení odmítne.</p>${result.bankReferences.map((bank) => `<div class="card"><p><strong>${escape(String(bank.accountName))}</strong> · ${escape(formatDate(String(bank.bookedAt)))} · <strong>${escape(investmentMoney(bank.amountMinor as number, String(bank.currency)))}</strong></p><p>Protistrana: ${escape(String(bank.counterpartyName ?? 'Název neuveden'))}; protiúčet: ${escape(String(bank.counterpartyAccount ?? 'Neuveden'))}; variabilní symbol: ${escape(String(bank.vs ?? 'Neuveden'))}.</p><details><summary>Identifikace bankovního pohybu</summary><p>${escape(bank.transactionId)}${bank.bankReference ? ` · bankovní reference ${escape(String(bank.bankReference))}` : ''}</p></details></div>`).join('')}</section>`
      : '';
    const candidates = result.valuationCandidates.length
      ? `<section class="card investment-change"><h2>Všechny zdroje rozřešené výběrem snímku</h2><p>Potvrzením se označí jako zkontrolované všechny zdroje níže.</p><table><thead><tr><th>Snímek</th><th>Den a stav</th><th>Hodnota</th><th>Zdroj</th></tr></thead><tbody>${result.valuationCandidates.map((v) => `<tr><td>${escape(v.valuationId)}</td><td>${escape(formatDate(String(v.asOf)))} · ${escape(String(v.state))}</td><td>${v.valueMinor === null || v.valueMinor === undefined ? 'Bez hodnoty' : escape(investmentMoney(v.valueMinor as number, String(v.currency)))}</td><td>${escape(String(v.sourceRef))} (${escape(formatDate(String(v.sourceDate)))}, ${escape(String(v.origin))}, ${escape(String(v.verification))})</td></tr>`).join('')}</tbody></table></section>`
      : '';
    const base = `/t/${encodeURIComponent(tenant.tenantId)}/zmeny/${encodeURIComponent(id)}`;
    const form = (action: string, text: string, variant: ButtonVariant, name: IconName) =>
      `<form method="post" action="${base}/${action}">${button(text, { variant, icon: name })}</form>`;
    const actions =
      result.previewUrl !== base
        ? `<p><a href="${escape(result.previewUrl)}">Potvrdit, odmítnout nebo vrátit změnu katalogu lze jen v jejím úplném náhledu</a></p>`
        : result.status === 'proposed'
          ? `<div class="actions">${form('potvrdit', 'Výslovně potvrdit tuto sadu', 'primary', 'check')}${form('odmitnout', 'Odmítnout tuto sadu', 'reject', 'close')}</div>`
          : result.status === 'applied'
            ? form('vratit', 'Potvrdit vrácení této sady', 'secondary', 'undo')
            : '';
    return c.html(
      await changePage(
        c,
        'Náhled změn',
        `<p><a href="/t/${encodeURIComponent(tenant.tenantId)}/ke-schvaleni">← Ke schválení</a></p><h1>Náhled konkrétní sady</h1><p>${escape(result.id)} – ${escape(STATES[result.status] ?? result.status)}</p><p>Důvod: ${escape(result.reason ?? '')}</p><p>Autor: ${escape(result.authorUserId ?? 'neznámý')}; vytvořeno ${escape(formatDateTime(result.createdAt))}; operací ${result.operationCount}.</p><p>Změny níže jsou neměnné. Při změně kontextu se schválení odmítne. Politika sady: ${result.policy === 'mcp_guardianship_v1' ? 'opatrovnictví; podklad jen z doložených údajů, odhad ani schválený nárok není platba a jeden pohyb se započte jen jednou' : result.module === 'contracts' ? 'smlouvy a pojistky; údaje jen se zdrojem, neznámé hodnoty nejsou nula, potvrzené termíny mají přednost před odhadem a jeden pohyb se započte jen jednou' : result.module === 'networth' ? 'čisté jmění; ocenění, jistina a sazby jen doložené, celá splátka není snížení jistiny a jeden pohyb se započte jen jednou' : result.module === 'subscriptions' ? 'předplatná; očekávaná platba není zaplacený pohyb a jedna úhrada se započte jen jednou' : result.module === 'investments' ? 'investiční evidence; změna hodnoty není výnos' : result.module === 'documents' ? 'doklady; odebrání vazby zachová originál a vrácení vazby neoživí staré přístupové odkazy' : 'klasifikace; potvrzené opravy se učí ve stejné auditované sadě'}.</p>${bankContext}${candidates}${result.operations.items.map((op, index) => operationCard(op, start + index + 1, result)).join('')}${result.referencesTruncated ? '<p>Část názvů odkazovaných záznamů není na této stránce zobrazena.</p>' : ''}${result.operations.nextOffset !== null ? `<a href="${base}?offset=${result.operations.nextOffset}">Další operace</a>` : ''}<p>Auditních záznamů: ${result.auditCount}. <a href="${base}/audit">Zobrazit audit</a></p>${actions}`,
      ),
    );
  });
  app.get('/:id/audit', async (c) => {
    const tenant = c.get('tenant');
    const id = c.req.param('id');
    try {
      await loadApprovedSet(tenant, id, 'ui');
    } catch (error) {
      if (error instanceof ToolError) return c.text(error.message, 404);
      throw error;
    }
    const start = offset(c.req.query('offset'));
    const entries = await tenant
      .prepare(
        `SELECT id,entity,entity_id,action,user_id,source,reason,created_at FROM audit_log WHERE tenant_id=?1 AND change_set_id=?2 ORDER BY id LIMIT 26 OFFSET ?3`,
        id,
        start,
      )
      .all<{
        id: number;
        entity: string;
        entity_id: string;
        action: string;
        user_id: string | null;
        source: string;
        reason: string | null;
        created_at: string;
      }>();
    const names: Record<string, string> = {
      transactions: 'Zařazení pohybu',
      rules: 'Pravidlo',
      rule_suggestions: 'Učení z oprav',
      transaction_splits: 'Část rozděleného pohybu',
    };
    return c.html(
      await changePage(
        c,
        'Audit změn',
        `<h1>Audit změn</h1><div class="table-wrap"><table><thead><tr><th>Záznam</th><th>Změna</th><th>Uživatel</th><th>Důvod</th><th>Čas</th></tr></thead><tbody>${entries.results
          .slice(0, 25)
          .map(
            (r) =>
              `<tr><td>${escape(names[r.entity] ?? r.entity)} (${escape(r.entity_id)})</td><td>${escape(({ insert: 'Vytvoření', update: 'Úprava', delete: 'Odstranění' } as Record<string, string>)[r.action] ?? r.action)}</td><td>${escape(r.user_id ?? 'neznámý')} (${escape(r.source)})</td><td>${escape(r.reason ?? '')}</td><td>${escape(formatDateTime(r.created_at))}</td></tr>`,
          )
          .join(
            '',
          )}</tbody></table></div>${entries.results.length > 25 ? `<a href="?offset=${start + 25}">Další</a>` : ''}`,
      ),
    );
  });
  for (const [path, action] of [
    ['potvrdit', 'apply'],
    ['odmitnout', 'reject'],
    ['vratit', 'revert'],
  ] as const)
    app.post(`/:id/${path}`, async (c) => {
      const tenant = c.get('tenant');
      const own = `/t/${encodeURIComponent(tenant.tenantId)}/zmeny/${encodeURIComponent(c.req.param('id'))}`;
      const full = await getApprovedPreview(
        tenant,
        c.req.param('id'),
        { limit: 1, offset: 0 },
        'ui',
      )
        .then((r) => r.previewUrl)
        .catch(() => own);
      if (full !== own) return c.redirect(full, 303);
      const body = await c.req.parseBody();
      // Vrácení nabízené v hlášce stránky Pravidla se vrací tam (pevná cesta, ne adresa z formuláře).
      const back =
        body.zpet === 'pravidla'
          ? `/t/${encodeURIComponent(tenant.tenantId)}/pravidla`
          : approvalReturn(tenant.tenantId, body);
      try {
        const decision = await decideApproved(
          tenant,
          c.req.param('id'),
          c.get('user').id,
          action,
          'ui',
        );
        if (decision.proposedRevertId)
          return c.redirect(
            `/t/${encodeURIComponent(tenant.tenantId)}/kategorie/zmeny/${encodeURIComponent(decision.proposedRevertId)}`,
            303,
          );
      } catch (error) {
        if (!(error instanceof ToolError)) throw error;
        // Opakované odeslání (dvojklik, druhá záložka): sada už je ve stavu, o který se žádalo.
        const done = await alreadyDecided(tenant, c.req.param('id'), action);
        if (!done) return c.text(error.message, 409);
        setFlash(c, done);
        return c.redirect(own, 303);
      }
      setFlash(
        c,
        action === 'apply'
          ? 'change_applied'
          : action === 'reject'
            ? 'change_rejected'
            : 'change_reverted',
        { id: c.req.param('id') },
      );
      return c.redirect(back ?? own, 303);
    });
  return app;
}
