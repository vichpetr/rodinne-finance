# Čtení rodinných financí přes MCP

Server používá OAuth připojení z RFIN-23 a `mcp:read`. Rodina je pevně daná souhlasem; žádný
nástroj nepřijímá tenant ID, SQL, název tabulky ani sloupce. Aktuální členství, role, modul,
stáří a zrušení připojení se ověřují při každém volání. Změna role/modulů platí i pro již
vydaný token. Nástroje nemění doménová data; kvóta a audit provozních metadat se zapisují.

## Společný kontrakt

Výsledek je JSON v MCP textovém obsahu, bez HTML. Vstup je uzavřený JSON objekt:
neznámé parametry jsou chyba. Identifikátory mají 1–160 znaků. Cizí a neexistující ID při
filtraci shodně vracejí prázdný seznam. Datum je skutečné kalendářní `YYYY-MM-DD`, hranice
`from` i `to` včetně; obrácené období je chyba. Textový `search` má nejvýš 100 znaků a
vyhledává doslovný substring (včetně `%`/`_`/`\`) pomocí `instr`/`lower`
(s nerozlišováním velikosti pouze ASCII písmen) v protistraně, protiúčtu, zprávě a VS.

Stránkování: `limit` je celé číslo 1–100, výchozí 50; `offset` je celé číslo 0–10000,
výchozí 0. Seznam vrací `items`, `limit`, `offset`, `hasMore`, `nextOffset` a
`offsetLimitReached`. `nextOffset=null` při konci nebo dosažení hranice offsetu;
`offsetLimitReached=true` znamená, že je třeba zúžit filtry. Pořadí je deterministické,
při souběžné změně dat mezi voláními se však neposkytuje snapshot. Po importu či opravě
měnící filtr (zejména kategorizaci list_unclassified přes budoucí zápisy) začněte znovu
na offset=0; jinak lze přeskočit řádky zmenšeného seznamu. Chybějící skupiny
nejsou syntetické nulové záznamy. Souhrn s nulou a `count=0` znamená prázdné období,
nikoli existující nenalezený produkt.

Výstup jednoho volání má nejvýš 256 KiB UTF-8 po maskování a finálním omezení textu. Při překročení vrátí
bezpečnou chybu a klient musí snížit limit nebo zúžit filtry. SQL vrací celý popisný text pouze do bezpečného limitu 1064 znaků. Delší text vynechá
jako null a konkrétní pole uvede v řádkovém omittedFields (názvy zdrojových SQL polí).
Toto null neznamená, že hodnota chybí v DB. Identifikátor delší než 160 znaků se také
vynechá a označí, nikdy se nezkrátí na jiné použitelně se tvářící ID.
Teprve celý společně zamaskovaný text se omezuje na viditelných 1000 znaků (ID na 160); pravidlový JSON nad 8192 znaků v každém poli je nevalidní.
Uložené texty množství/cen nad 1000 znaků se odmítnou (SQL čte nejvýš 1001 znaků),
nezkracují se na jinou hodnotu. Pokud maskování prodlouží tento text nad limit, také se odmítne.
Chyba DB se nikdy nevrací klientovi. Částka mimo bezpečný celočíselný rozsah JavaScriptu
se odmítne bezpečnou chybou; totéž platí pro příliš velký agregovaný součet.

Všechny výstupy procházejí společným maskováním účtů, IBANů a karet včetně textů,
JSON pravidel i bankovních identifikátorů. Běžné UUID a ostatní nebankovní ID zůstávají
použitelné pro filtry. Identifikátor změněný na `****…` je pouze pro zobrazení a nelze ho
použít k identifikaci původního záznamu. Účtová čísla nejsou určena pro zápis. I číselný source text připomínající kartu se může zamaskovat; to je výslovně označeno
indikátorem sourceTextRedacted a takový text je pouze pro zobrazení.

## Pohyby a souhrny — modul transactions

- `list_transactions`: filtry `from`, `to`, `accountId`, `personId`, `categoryId`,
  `categoryMissing`, `typeMissing`, `type`, `recurrence`, `direction`, `search` a stránkování.
  `categoryMissing`/`typeMissing`: true pouze chybějící, false pouze vyplněné. True nelze
  kombinovat s konkrétním ID/typem stejné dimenze. `direction`: `in` (>0), `out` (<0),
  `zero` (=0). Pořadí `bookedAt DESC, id ASC`. Vrací také explicitní `personId`,
  `effectivePersonId` (explicitní osoba, jinak vlastník účtu), samostatné indikátory
  chybějící kategorie/typu, původ klasifikace a reconciliationState (viz níže). Nevydává bankovní raw payload, bank_tx_id,
  statement R2 key ani auditní before/after.
- `list_unclassified`: stejné filtry bez kategorií/typů a jejich missing přepínačů;
  místo nich `missing=category` (výchozí), `type` nebo `either`. Category missing
  zahrnuje i typované převody, pokud nemají kategorii. Type missing odpovídá pohybům,
  které se neúčastní typových souhrnů. Filtr se aplikuje před stránkováním.
- `summarize_transactions`: stejné filtry jako pohyby, `groupBy=month` (výchozí),
  `category`, `person` nebo `account`. Nejvýš 3660 dnů rozdílu mezi hranicemi. Výchozí
  `to` je dnešní UTC datum, `from` první den měsíce o 11 měsíců dříve vzhledem k `to`.
  Vrací souhrn celého filtrovaného období v `totals` a stránkované `groups`.
  `groupId=null` bez group_id v omittedFields je skutečně chybějící osoba/kategorie;
  označené null znamená vynechaný nepodporovaný identifikátor. Skupiny se řadí vzestupně
  podle původního ID a neslučují se kvůli vynechání.

`type`: `income`, `expense`, `internal_transfer`, `investment`, `extraordinary`,
`tenant_transfer`. `recurrence`: `one_off`, `monthly`, `quarterly`, `yearly`, `irregular`.

`amountMinor`, `amountCzkMinor` a souhrny jsou podepsaná celá čísla v nejmenších jednotkách
měny (u CZK haléře). Záporný výdaj se nepřevrací na kladný. Nativní měny se nesčítají:
CZK souhrn používá existující `amount_czk`, jinak pouze nativní CZK `amount`. Jde o uložený
přepočet pohybu vztahovaný ke dni zaúčtování, nikoli nově počítaný nebo dnešní kurz.
`czkSource` rozlišuje uložený přepočet, nativní CZK a chybějící hodnotu. Transakční
`amountCzkMinor=null` znamená chybějící přepočet.

Souhrny `income`, `expense`, `investment`, `extraordinary` zůstávají oddělené jako
v Přehledech. `householdBalance` zahrnuje jen income+expense; oba druhy převodů a
neurčený typ jsou vyloučené a mají samostatné počty. Každý typ/bilance uvádí
`knownSubtotalMinor`, `totalMinor`, `count`, `knownCount`, `missingFxCount`, `complete`.
Při chybějícím FX je `totalMinor=null`, `complete=false`; známý mezisoučet není vydáván
za úplný součet. Nula v úplném součtu je známá nula. Kategorie filtruje přesné ID,
nezahrnuje automaticky potomky.

Zdrojová kvalita je oddělená od FX. `reconciliationState` v obou výpisech pohybů má hodnoty
`confirmed` (pohyb je navázán na výpis), `waiting` (alert čeká na výpis), `missing`
(alert není spárovaný ani po pokrytí celého časového tolerančního okna zkontrolovanými
výpisy stejného účtu a rodiny) nebo `legacy_unlinked` (starší/jiný pohyb bez vazby na
výpis a bez alertového původu). Poslední stav není potvrzený ani automaticky předběžný.
Význam odpovídá společné kontrole výpisů v UI, bez zpřístupnění interních dedup klíčů.

`totals.sourceQuality` a každá skupina uvádí `confirmedCount`, `waitingCount`,
`missingCount`, `legacyUnlinkedCount`. `countScope=matched_transactions_including_excluded_types`
znamená všechny filtrované pohyby, tedy i typově vyloučené převody a neurčené typy.
`includesPreliminary=true` znamená přítomnost waiting/missing v tomto výběru;
předběžné částky se účastní peněžních součtů, pokud má pohyb počítaný typ a dostupný FX.
`allMatchedStatementLinked=true` znamená, že neprázdný výběr obsahuje jen navázané pohyby.
`statementCoverageVerified=false` platí vždy: tato metadata nejsou novou nezávislou
kontrolou úplnosti všech výpisů nebo zůstatků. `confirmed` samotné znamená pouze vazbu.
Dosavadní `complete` v částkových souhrnech nadále hodnotí jen dostupnost FX;
může být true i při waiting/missing nebo legacy_unlinked. Peněžní částky se kvůli
zdrojovým metadatům nevyřazují ani neupravují.

## Lookupy a pravidla — modul transactions

- `list_accounts`: `active` vynecháno = všechny, true = neuzavřené, false = uzavřené;
  dále `tracked`, `kind`, stránkování. Pole používají názvy DB (`id`, `owner_person_id`,
  `closed_at` apod.). `number`/`iban` jsou maskované display-only. Pořadí name, id.
- `list_persons`: `active=true` výchozí; false archivované. Jen id, name, active;
  bez e-mailů či vazby na uživatele. Pořadí name, id.
- `list_categories`: `archived=false` výchozí, volitelně `kind`; parent_id,
  parent_name a UI štítek `Nadřazená › Kategorie`. Celý strom lze sestavit přes parent_id
  a stránkované lookupy včetně archivovaných. Pořadí sort, name, id.
- `list_rules`: volitelně `enabled` (vynecháno = všechny), priority, enabled, learned,
  hits, last_matched_at, created_at, podmínky/akce. Pořadí priority, created_at, id.
  Podmínky a akce mají whitelist známých klíčů; neznámý/nevalidní JSON znamená
  `dataValid=false`, ne zveřejnění raw textu. Stejně se po řádku odmítne accountId,
  categoryId nebo personId nad 160 znaků uvnitř pravidlového JSON; zbytek stránky zůstane čitelný. `displayOnly=true` vždy: výstup se nesmí
  poslat zpět jako plná náhrada originálního pravidla. `redacted` označuje maskované
  podmínky/akce; další pole se maskují také.
- `list_rule_suggestions`: `status=pending` výchozí (také accepted/rejected), `ruleId`,
  stránkování. Pořadí created_at DESC, id. Stejný display-only JSON kontrakt; obsahuje
  stav a confirmations, nikdy evidence, origin_transaction_id či původní platby.

## Ocenění — modul investments

- `list_valuations`: `from`/`to` filtrují datum ocenění asOf, dále `accountId`, `personId`
  (vlastník oceněného účtu), `currency`, `source=statement|manual|mcp`, `valuationId`
  a stránkování. Pořadí asOf DESC, valuationId ASC. Zachovává samostatné snímky
  účet+datum+měna+zdroj; nevybírá potichu jeden zdroj ani nesčítá historii snímků.
  `source`, `statementId`, `createdAt` poskytují provenienci bez odkazu na uložený výpis.
- `list_valuation_holdings`: povinné `valuationId`, stejné ostatní filtry a stránkování;
  pořadí position ASC. Měna, datum a zdroj patří ke konkrétnímu snímku.

`valueMinor` je celá hodnota snímku v jeho měně. Holdings jsou složky této hodnoty,
nikoli další příspěvek do portfolia. `cashMinor` a `costsMinor`: null = neznámé,
0 = známá nula. Žádné kombinování měn, XIRR nebo dopočet nákladů/výnosů.

Holdings `units` a `price` jsou uložené texty z parseru výpisu. Parser již mohl odstranit
mezery; nejde o bajtově původní výpis. Desetinný oddělovač se nenormalizuje a MCP text
nepřevádí na floating-point ani neodhaduje oddělovače. Zachovávají čárku, mezery, prázdný text i neznámý formát;
null zůstává null. `sourceTextFormat=stored_parser_text_not_normalized`, `sourceTextDisplayOnly=true`
a `sourceTextRedacted.units/price` upozorňují na význam a případné maskování. Nejde o
kanonické číselné hodnoty a klient z neznámého/redigovaného formátu nesmí počítat.
`priceDate` může být null a nemusí být stejný jako asOf.

Host s investments může číst kontext účtu/osoby pouze spojený s povoleným oceněním;
nezíská tím list_accounts/list_persons ani transakce. Cizí účet/osoba se do kontextu
nikdy nepřipojí. Obecné lookupy zůstávají v transactions modulu.

## Rozšíření a současné limity

Produktový registr a další investiční výpočty přijdou v RFIN-30/31, předplatná v RFIN-32/33,
obálky v RFIN-34, dokumenty v RFIN-35 a smlouvy v RFIN-38. Tyto nástroje
se nyní neinzerují a nevracejí smyšlená prázdná portfolia ani nuly. Hotová část RFIN-24
pokrývá existující model; úplný projektový rozsah se doplní s těmito doménovými úkoly.

Další nástroj se přidá do `FAMILY_TOOLS` v `apps/web/src/mcp/server.ts` přes
`registerFamilyTool`, s konkrétním modulem, striktním schématem a `TenantScope.prepare`.
U budoucího sdíleného předplatného nestačí členství hosta v modulu: bude nutný řádkový
filtr účastníka uvnitř rodiny. Zápisy patří do samostatného RFIN-25 a musí používat
existující změnové sady, nikoli zobrazovací výstup pravidel jako autoritativní vstup.
