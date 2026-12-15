# Smlouvy a pojistky s výročím (RFIN-38)

Stránka `/t/:tenantId/smlouvy` (menu Přehledy › Smlouvy a pojistky) a detail `/smlouvy/:id`. Čte každý s modulem
`contracts` (vlastník, člen, host s modulem „smlouvy a pojistky“); zapisuje jen aktuální vlastník schválenými sadami.

Kód: čistý výpočet `apps/web/src/contracts/compute.ts` (testy `test/contracts-compute.test.ts`), čtení
`contracts/read.ts`, návrhy `contracts/domain.ts` + `contracts/schema.ts`, politika `contracts/policy.ts`, otisk
hromadného párování `contracts/fingerprint.ts`, stránky `contracts/routes.ts`, MCP `contracts/tools.ts`, D1/MCP/HTTP
testy `test/contracts.test.ts`. Migrace 0035, expand only bez backfillu. Žádný nový secret, binding ani cron.

## Evidence

- `contracts`: název, druh (`insurance`, `energy`, `telecom`, `lease`, `service`, `other`), poskytovatel, číslo
  smlouvy/pojistky (`contract_identifier`), osoba, měna, frekvence plateb (`monthly`, `quarterly`, `semiannual`,
  `yearly`, `one_off`) s první splatností, klíče párování (protiúčet, název příjemce, VS), platnost od–do, druh
  trvání (`fixed` = do `valid_to`, `renewing` = obnovuje se po období, `indefinite`), délka smluvního období
  v kalendářních měsících, výroční den, výpovědní lhůta (počet + `days`/`weeks`/`months`), povinný zdroj údajů
  a volitelný doklad. Smlouva se nemaže; konec je `valid_to`.
- `contract_amounts`: částka jedné platby od data (v měně smlouvy) se zdrojem; platí do další změny. Jedna na smlouvu
  a den. Historie se nepřepisuje, takže minulé splatnosti se hodnotí částkou platnou k nim.
- `contract_deadlines`: potvrzený přesný konec období ze smlouvy či od poskytovatele a volitelně poslední den pro
  výpověď (≤ konec období). Jeden na smlouvu a konec období.
- `contract_payments`: skutečná úhrada splatnosti bankovním pohybem rodiny (kopie účtu, dne a absolutní částky).

**Neznámé není nula:** chybějící částka, frekvence, druh trvání, období, lhůta nebo klíče zůstávají `NULL` a smlouva
je „neúplná“ s výčtem chybějících podkladů (`gaps`). Bez částky se úhrada neověří (stav `unverifiable`), bez
frekvence se nepočítá rozvrh (jen evidované úhrady), bez lhůty se neodhaduje termín výpovědi.

## Termíny

- **Kalendářní měsíce:** posun o N měsíců dá stejný den v cílovém měsíci, jinak jeho poslední den (31. 1. + 1 =
  28./29. 2.). Bez „lepení“ na konec měsíce (28. 2. + 1 = 28. 3.). Řady (splatnosti, výročí) se počítají vždy od
  kotvy (`kotva + k·N`), takže 31. se po únoru vrací na 31.
- **Přestupný rok:** výročí 29. 2. připadne v nepřestupném roce na 28. 2. a v přestupném zpět na 29. 2.
- **Výročí** = výroční den (`anniversary_on`, jinak začátek platnosti) + celá smluvní období, jen uvnitř platnosti
  (po začátku, nejvýš `valid_to`); řada končí hranicí platnosti dřív, než zpracuje další výskyt.
- **Odhad posledního dne pro výpověď** (jen `renewing`): konec období (výroční den) minus lhůta. Dny a týdny (= 7 dní)
  po dnech, kalendářní měsíce posunem o měsíce; měsíc se nikdy nepřevádí na 30 dní. Počítá se od výročního dne,
  takže je o den opatrnější než počítání od posledního dne období.
- **Přednost potvrzeného:** potvrzený konec období nahradí nejbližší dopočtené výročí (při stejné vzdálenosti
  dřívější). Potvrzený termín výpovědi nahradí odhad; bez něj se odhad počítá od potvrzeného konce.
  Odhady výpovědi v přehledu se hledají od konců období až do konce měsíce `to` + lhůta (31. 3. minus měsíc je 28. 2., takže přehled končící 28. 2. ho najde).
- Každý termín má podklad (`basis`): `confirmed` (potvrzeno), `contract` (konec platnosti ze smlouvy), `computed`
  (dopočtené výročí), `estimate` (odhad výpovědi), zdroj a vysvětlení. Přehled má vždy období `{from, to}` a výčet
  smluv bez podkladů pro termíny.

Termíny jsou podklad z evidence, ne právní závěr; o platnosti výpovědi rozhoduje smlouva. Aplikace nic neodesílá
poskytovatelům ani třetím stranám.

## Úhrady

Splatnosti v období (od první splatnosti po celých obdobích frekvence, uvnitř platnosti) se porovnají se
skutečnými pohyby rodiny. **Kandidát** je volný odchozí pohyb v měně smlouvy, který sedí na všechny vyplněné klíče
(protiúčet normalizovaný jako u importu, VS bez úvodních nul, název příjemce bez diakritiky a velikosti písmen)
a má den v toleranci od splatnosti (měsíčně ±7, čtvrtletně ±10, pololetně ±14, ročně a jednorázově ±21 dní).
Volný = ne už spárovaný jinou smlouvou, jako splátka úvěru, úhrada předplatného, platba účastníka ani investiční tok.
Konkurenční splatnosti se hledají i mimo požadované období (o dvojnásobek největší tolerance na obě strany,
u všech smluv), takže pohyb sedící i splatnosti těsně za hranicí období je `ambiguous`; vrací se jen splatnosti
z období.

| Stav             | Význam                                                                                    |
| ---------------- | ----------------------------------------------------------------------------------------- |
| `paid`           | evidovaná úhrada odpovídá částce (nebo je částka neznámá)                                 |
| `paid_different` | evidovaná úhrada jinou částkou; `differenceMinor` = zaplaceno − očekáváno                 |
| `unique`         | jediný kandidát s přesnou částkou, který nesedí jiné splatnosti ani smlouvě (k potvrzení) |
| `ambiguous`      | víc kandidátů s přesnou částkou, nebo kandidát sedí i jinde – ke kontrole                 |
| `different`      | jen kandidáti s jinou částkou – ke kontrole                                               |
| `unverifiable`   | kandidáti, ale částka smlouvy k datu je neznámá – ke kontrole                             |
| `missing`        | po splatnosti + toleranci v importovaných pohybech nenalezeno (může chybět výpis)         |
| `no_keys`        | po splatnosti, ale smlouva nemá klíče párování                                            |
| `pending`        | ještě není po splatnosti + toleranci                                                      |

Nevytvářejí se žádné pohyby ani očekávané platby; chybějící a odlišná platba se jen ukáže.

**Párování** je vždy návrh ke schválení. Ručně (detail nebo `link_contract_payment`) jen ke splatnosti podle rozvrhu
(při neznámém rozvrhu k libovolnému dni nejvýš rok od pohybu). Hromadně (`propose_contract_matches`, tlačítko
v přehledu a detailu) jen stavy `unique`, nejvýš 20 v sadě – další shody se navrhnou další sadou po schválení.
Hromadný návrh nese otisk odchozích pohybů v okně, klíčů, rozvrhů, částek a spárovaných úhrad
(`kind: 'contract_moves'`); změní-li se do schválení (např. nový import), schválení se odmítne.

**Jeden pohyb jednou:** `UNIQUE (tenant_id, transaction_id)`, `UNIQUE (tenant_id, contract_id, due_on)`, trigger
shody s pohybem (účet, den, absolutní částka, měna smlouvy, odchozí) a triggery v obou směrech proti
`loan_payments`, `subscription_payments`, `subscription_participant_payments` a `investment_flows`. Platí pro
schválení, souběžné schválení, vrácení sady i každého dalšího zapisovatele.

## Oprávnění a výstup

- Modul `contracts` je v uzavřeném seznamu `MODULES` (štítek „smlouvy a pojistky“). Host jen s ním vidí smlouvy,
  částky, termíny a podklady, ale ne klíče párování (protiúčet, VS, název příjemce), úhrady ani kandidáty – ty
  vyžadují `transactions:read`. Doklad (ID a název) jen s `documents:read`; smlouva nikdy nevydává odkaz ke stažení,
  originál je dostupný jen přes modul Doklady s jeho ochranami (RFIN-35). Odkaz na dokument musí být doklad téže
  rodiny (cizí klíč `(tenant_id, document_id)` a kontrola návrhu).
- **Maskování:** `contractIdentifier` / `contract_identifier` je obecné číslo smlouvy, ne platební účet: MCP výstup
  ho nemaskuje vzory čísla účtu, předčíslí ani karty (jen IBAN). Protiúčet plateb (`paymentCounterpartyAccount`,
  `payment_counterparty_account`) se maskuje podle názvu pole (`****3210/0100`). Testy ověřují přesný výstup.
- Zápisy jen aktuální vlastník: formuláře i MCP `propose_contract_changes` vytvoří neměnný návrh politiky
  `mcp_contracts_v1` (před/po, snapshoty odkazů a CAS), který vlastník potvrdí v náhledu `/zmeny/:id` nebo přes
  `apply_changes`; audit a vrácení ve stejné D1 dávce. Odebrání částky, termínu či úhrady si uloží měnu smlouvy;
  vrácení po změně měny se odmítne (měnu smlouvy s částkami či úhradami nejde změnit ani triggerem).

## Měsíční souhrn (RFIN-29)

Sekce „Výročí a lhůty“: termíny všech smluv na 60 dní od sestavení s podkladem (potvrzeno, dopočteno, odhad)
a s modulem pohybů úhrady se splatností v souhrnném měsíci ve stavu ke kontrole. Bez čísla smlouvy, VS a účtů;
bez modulu smluv „nedostupné“. Neúplné podklady sekci označí jako neúplnou.

## Nasazení a rollback

Migrace 0035 jen přidá prázdné tabulky a triggery (včetně nových `BEFORE INSERT`/`UPDATE` triggerů na
`subscription_payments`, `subscription_participant_payments`, `loan_payments` a `investment_flows`, které odmítnou
pohyb už použitý jako úhrada smlouvy – dokud úhrady nejsou, nic nemění). Rollback Workeru může schéma ponechat:
starší Worker tabulky ignoruje a sady `mcp_contracts_v1` neobslouží (neznámá politika, zůstanou čekat). Test
simulace staré migrace 0019 proto odebere i triggery 0035, které odkazují na investiční tabulky.

## Odloženo

- Příjmové smlouvy (rodina je příjemcem, např. pronajímatel) – párují se jen odchozí platby.
- Částečné úhrady jedné splatnosti víc pohyby (jedna úhrada na splatnost; jinak `paid_different`).
- Upozornění mimo měsíční souhrn (e-mail k termínu) a export termínů do kalendáře.
- Automatické vyčtení údajů ze smlouvy (PDF) – údaje zadává vlastník nebo MCP návrh se zdrojem.
