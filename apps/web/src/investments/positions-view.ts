import { escape, formatDate } from '../layout';
import { infoTip, sectionCard } from '../ui';
import { money, unit } from './dashboard-view';
import {
  multiplyMinor,
  positionValue,
  priceChange,
  type Holdings,
  type Position,
  type SnapshotDetail,
} from './positions';
import { pct } from './routes';

const num = (text: string | null | undefined) => escape((text ?? '').replace('.', ','));
const identity = (p: { ticker?: string | null; isin?: string | null }) =>
  [p.ticker, p.isin]
    .filter(Boolean)
    .map((t) => escape(t!))
    .join(' · ');
const TOP = 10;

/** Tituly napříč portfoliem a jejich koncentrace. Jen skládá doložené hodnoty posledních rozpisů. */
export function holdingsSection(
  h: Holdings,
  link: (productId: string) => string,
  names: ReadonlyMap<string, string>,
) {
  if (!h.titles.length) return '';
  const tile = (label: string, value: string, note: string) =>
    `<div class="tile"><div class="tile-label">${label}</div><div class="hero">${value}</div><div class="muted small">${note}</div></div>`;
  const whole = h.titles.filter((t) => t.wholeProduct).length;
  const unknown = '<span class="iv-unknown">neznámé</span>';
  const missing = h.unknown ? `u ${h.unknown} titulů chybí hodnota nebo kurz` : '';
  const tiles = `<div class="tiles iv-tiles">${tile('Největší titul', h.largest === null ? unknown : escape(pct(h.largest)), missing || escape(h.titles[0]!.name))}${tile('Pět největších', h.topFive === null ? unknown : escape(pct(h.topFive)), missing || 'podíl na součtu')}${tile('Odpovídá počtu stejných titulů', h.effectiveCount === null ? unknown : escape(h.effectiveCount.toLocaleString('cs-CZ', { maximumFractionDigits: 1 })), missing || `ze ${h.titles.length} evidovaných`)}</div>`;
  const row = (t: Holdings['titles'][number]) =>
    `<tr><th scope="row">${escape(t.name)}${identity(t) ? `<br><span class="muted">${identity(t)}</span>` : ''}${t.wholeProduct ? '<br><span class="muted">celý produkt, bez rozpisu</span>' : ''}</th><td>${t.productIds.map((id) => `<a href="${escape(link(id))}">${escape(names.get(id) ?? id)}</a>`).join('<br>')}</td><td>${t.valueMinor === null ? unknown : `${escape(money(t.valueMinor, h.currency))}${t.derived ? '<br><span class="muted">kusy × cena</span>' : ''}`}</td><td>${t.share === null || h.unknown ? '–' : escape(pct(t.share))}</td><td>${escape(formatDate(t.oldestDate))}</td></tr>`;
  const table = (rows: Holdings['titles']) =>
    `<div class="table-wrap" tabindex="0" role="region" aria-label="Tituly v portfoliu"><table><thead><tr>${['Titul', 'Produkt', `Hodnota v ${unit(h.currency)}`, 'Podíl', 'Údaj k'].map((x) => `<th scope="col">${escape(x)}</th>`).join('')}</tr></thead><tbody>${rows.map(row).join('')}</tbody></table></div>`;
  const rest = h.titles.slice(TOP);
  return sectionCard(
    'iv-tituly',
    `Tituly a koncentrace ${infoTip('iv-tituly-tip', 'Tituly z posledního známého rozpisu každého produktu (kusy a ceny u snímku, jinak pozice z výpisu). Stejný ISIN ve více produktech se sčítá. Produkt bez rozpisu je jeden titul, i když uvnitř drží desítky cenných papírů. Údaje mohou být z různých dnů, proto se součet může lišit od hodnoty portfolia nahoře.', 'Jak se tituly počítají')}`,
    `${tiles}${table(h.titles.slice(0, TOP))}${rest.length ? `<details class="iv-data"><summary>Dalších ${rest.length} titulů</summary>${table(rest)}</details>` : ''}<p class="muted">${h.uncoveredMinor ? `Nerozepsaná část rozepsaných produktů (např. hotovost): ${escape(money(h.uncoveredMinor, h.currency))}. ` : ''}${whole ? `Bez rozpisu: ${whole} z ${h.titles.length} položek.` : ''}</p>`,
  );
}

const crossCheck = (d: SnapshotDetail, p: Position) => {
  if (d.source !== 'product' || !p.quantity || !p.price || !p.priceCurrency) return '–';
  const computed = multiplyMinor(p.quantity, p.price, p.priceCurrency);
  if (computed === null) return '–';
  const own = p.valueMinor ?? null;
  const difference =
    own !== null && p.currency === p.priceCurrency && own !== computed
      ? `<br><span class="muted">rozdíl proti hodnotě ${escape(money(own - computed, p.priceCurrency))}</span>`
      : '';
  return `${escape(money(computed, p.priceCurrency))}${difference}`;
};

/** Kusy a ceny jednoho produktu: poslední rozpis a změna ceny mezi snímky. */
export function productPositions(
  latest: SnapshotDetail | undefined,
  history: SnapshotDetail[],
  ownerHint: string,
) {
  if (!latest)
    return `<h3>Kusy a ceny</h3><p class="muted">Počet kusů ani cena za kus nejsou zapsané.${ownerHint}</p>`;
  const key = (p: Position) => p.isin ?? p.ticker ?? p.name;
  const prices = new Map<string, { date: string; price: string; currency: string }[]>();
  for (const d of history)
    for (const p of d.positions)
      if (p.price && p.priceCurrency)
        prices.set(key(p), [
          ...(prices.get(key(p)) ?? []),
          { date: d.asOf, price: p.price, currency: p.priceCurrency },
        ]);
  const rows = latest.positions
    .map((p) => {
      const value = positionValue(p);
      const change = priceChange(prices.get(key(p)) ?? []);
      return `<tr><th scope="row">${escape(p.name)}${identity(p) ? `<br><span class="muted">${identity(p)}</span>` : ''}</th><td>${p.quantity ? `${num(p.quantity)} ${escape(p.unit ?? '')}` : 'neznámé'}</td><td>${p.price ? `${num(p.price)} ${escape(p.priceCurrency ?? '')}` : 'neznámá'}</td><td>${crossCheck(latest, p)}</td><td>${value ? `${escape(money(value.valueMinor, value.currency))}${value.derived ? '<br><span class="muted">kusy × cena</span>' : ''}` : 'neznámá'}</td><td>${change ? `${change.change > 0 ? '+' : ''}${escape(pct(change.change))}<br><span class="muted">od ${escape(formatDate(change.from))}</span>` : '–'}</td></tr>`;
    })
    .join('');
  return `<h3>Kusy a ceny</h3><p>K ${escape(formatDate(latest.asOf))}, ${latest.source === 'statement' ? 'pozice z výpisu' : `zdroj: ${escape(latest.sourceRef ?? 'neuveden')}`}.${ownerHint}</p><div class="table-wrap" tabindex="0" role="region" aria-label="Kusy a ceny titulů"><table><thead><tr>${['Titul', 'Kusy', 'Cena za kus', 'Kusy × cena', 'Hodnota', 'Změna ceny mezi snímky'].map((h) => `<th scope="col">${h}</th>`).join('')}</tr></thead><tbody>${rows}</tbody></table></div><p class="muted">Změna ceny nezahrnuje dividendy ani poplatky a není to výnos. Rozdíl mezi hodnotou a kusy × cena může být poplatek, hotovost, kurz nebo jiný den ceny.</p>`;
}
