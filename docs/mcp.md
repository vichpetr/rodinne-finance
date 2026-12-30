# Rodinné finance přes MCP

Server používá OAuth připojení z RFIN-23; čtení potřebuje `mcp:read`. Žádný nástroj nepřijímá
SQL, název tabulky ani sloupce. Aktuální členství, role, modul, úroveň, stáří a zrušení připojení
se ověřují při každém volání. Změna role/modulů/úrovně platí i pro již vydaný token. Čtecí
nástroje nemění doménová data; kvóta a audit provozních metadat se zapisují. Schvalované zápisy
jsou popsány níže.

## Připojení a domácnosti (RFIN-69)

Připojení patří uživateli, ne domácnosti. U každé domácnosti, kde je uživatel členem, má
připojení jednu úroveň (`mcp_connection_households`):

| Úroveň                     | Co smí                                                                                   | Kdo ji může zvolit                     |
| -------------------------- | ---------------------------------------------------------------------------------------- | -------------------------------------- |
| bez přístupu (žádný řádek) | nic, domácnost se ani nevypíše                                                           | každý                                  |
| `read`                     | číst data povolených modulů                                                              | vlastník, člen, host (jen jeho moduly) |
| `propose`                  | navíc zápisové nástroje (návrhy sad, nahrání výpisu či dokladu); schvaluje se v aplikaci | vlastník                               |
| `apply`                    | navíc `apply_changes`, `reject_changes`, `revert_changes`                                | vlastník                               |

- Úroveň se vždy omezí aktuální rolí (nevlastník jen `read`) a scope tokenu. Volitelné zúžení
  modulů (`modules`, null = vše, co dovolí role) platí pro nástroje i pro `TenantScope.can`
  uvnitř nich, takže kontext jiného modulu se neukáže.
- Souhlas ukáže všechny nearchivované domácnosti s předvyplněným „Čtení“; povolit jde jen
  připojení s aspoň jednou domácností. Domácnost, do které uživatel získá přístup později,
  je bez přístupu. Vlastník domácnosti dostane scope `mcp:write` jako strop; skutečný zápis
  určuje úroveň.
- Úrovně a moduly mění uživatel bez nového připojení na `/pripojene-aplikace` (Můj účet ›
  Připojené aplikace), tam připojení i zruší (pro všechny domácnosti). Na
  `/t/:tenantId/pripojeni` vidí vlastník připojení všech členů k domácnosti a smí přístup
  jen odebrat, nikdy zvýšit. Každá změna je v `audit_log` dotčené domácnosti.
- `list_households` vrátí povolené domácnosti (`householdId`, název, role, úroveň, moduly).
  Každý doménový nástroj má volitelný `householdId`; bez něj projde, jen když je povolená
  právě jedna domácnost, jinak chyba vyjmenuje možnosti. Volání nikdy nepracuje s víc
  domácnostmi; cizí ID sady změn vrací totéž co neexistující.
- Token nese jen uživatele a připojení. Starší tokeny s `tenantId` fungují dál, domácnost
  se bere z D1 (migrace 0040 převedla každé připojení na jednu domácnost s úrovní `apply`
  při `mcp:write`, jinak `read`).
- `mcp_tool_calls.tenant_id` je domácnost, se kterou volání pracovalo; `list_households` a
  volání bez platné domácnosti ho mají prázdné. Kvóta zůstává na uživatele.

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
  `categoryMissing`, `typeMissing`, `type`, `recurrence`, `direction`, `search`, `tagIds` a stránkování.
  `tagIds` (nejvýš 10) vrací jen pohyby se všemi uvedenými tagy (AND, `EXISTS`, každý pohyb jednou); stejný filtr
  mají `list_unclassified` a `summarize_transactions`. Každý pohyb má `tags: [{id, name, archived}]` (RFIN-53,
  docs/tags.md); názvy tagů se maskují jako ostatní texty.
  `categoryMissing`/`typeMissing`: true pouze chybějící, false pouze vyplněné. True nelze
  kombinovat s konkrétním ID/typem stejné dimenze. `direction`: `in` (>0), `out` (<0),
  `zero` (=0). Pořadí `bookedAt DESC, id ASC`. Vrací také `personId` = aktuální vlastník
  účtu (`personSource: 'account_owner'`, null = vlastník neznámý; dřívější
  `effectivePersonId` a historický sloupec `transactions.person_id` se nevydávají), samostatné indikátory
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
  `groupId=null` bez group_id v omittedFields je skutečně chybějící osoba (účet bez
  vlastníka)/kategorie. Filtr `personId` i `groupBy=person` používají vlastníka účtu jako UI a přehledy;
  označené null znamená vynechaný nepodporovaný identifikátor. Skupiny se řadí vzestupně
  podle původního ID a neslučují se kvůli vynechání.
  Strom kategorií (RFIN-61, docs/reports.md): `includeDescendants=true` u `list_transactions` a
  `summarize_transactions` rozšíří filtr `categoryId` na celou větev (bez `categoryId` je to chyba, kromě
  `groupBy=category` v souhrnu). `summarize_transactions` s `groupBy=category` a `includeDescendants=true` vrací pro
  každou kategorii součet celé její větve a `parentId`; skupiny se překrývají (`groupsOverlap: true`), jejich součet
  není `totals`. `groupBy=categoryRoot` seskupí každý pohyb pod kořen jeho větve (bez překryvu). Výchozí chování
  bez těchto voleb je beze změny; výstup prochází stejným maskováním. `list_unclassified` volbu nepřijímá.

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

- `list_recurring_series` (RFIN-21): automaticky rozpoznané pravidelné řady, filtry `status`
  (`active`/`ended`), `accountId`, stránkování (limit 50, max. 100), pořadí `lastBookedAt DESC, id`. Vrací interval
  (`recurrence`), počet plateb, první/poslední datum, informativní `nextExpectedAt`, podepsané částky
  `typicalAmountMinor`/`lastAmountMinor`/`previousAmountMinor`, `amountChanged`, `amountChangedAt`, `status` a
  `conflicts`. `counterpartyAccount` je maskovaný. Odvozený noční přehled, nikoli očekávané platby; pravidelnost
  jednotlivých pohybů je v `list_transactions.recurrence`. Zápis pravidelnosti přes MCP (pravidlo nebo klasifikace)
  ji označí jako výslovnou a detekce ji pak nemění (docs/recurrence.md).

- `list_envelopes` (RFIN-34): obálky (rezerva, velké akce) s cílem, vyčleněnou částkou, plánem (`state`,
  `remainingMinor`, `contributionMinor`, počet a rozsah měsíčních termínů), krytím a přidělením po účtech (jen
  `accountId`), doložené zůstatky (`verification`, `stale`, `laterTransactions`) a podklad rezervy (`reserveBasis`).
  Volitelně `includeArchived`. Jen čtení modulu transactions; zápis obálek přes MCP zatím není (docs/envelopes.md).

### Rozdělené pohyby (RFIN-62)

`list_transactions` vrací u každého pohybu `split` (`null` bez rozdělení, jinak `state` valid/invalid,
`usedInTotals` a části `position`, `categoryId`, `amountMinor`, `note` přes sdílené maskování). Platně rozdělený
pohyb `summarize_transactions` sčítá po částech v jejich kategoriích a `categoryId` filtr najde pohyb podle
platné části; počty jsou pohyby, ne části. `list_split_templates` čte šablony rozdělení. Zápis je operace
`split_transaction` v `propose_changes` (úplné `parts`, prázdné pole zruší rozdělení, nebo `templateId`); stejná
pravidla a guardy jako v UI, viz docs/splits.md.

## Lookupy a pravidla — modul transactions

- `list_accounts`: `active` vynecháno = všechny, true = neuzavřené, false = uzavřené;
  dále `tracked`, `kind`, stránkování. Pole používají názvy DB (`id`, `owner_person_id`,
  `closed_at` apod.). `number`/`iban` jsou maskované display-only. Pořadí name, id.
- `list_persons`: `active=true` výchozí; false archivované. Jen id, name, active;
  bez e-mailů či vazby na uživatele. Pořadí name, id.
- `list_categories`: `archived=false` výchozí, volitelně `kind`; parent_id,
  parent_name, `direction` (použitelnost podle znaménka, viz níže) a UI štítek `Nadřazená › Kategorie`. Celý strom lze sestavit přes parent_id
  a stránkované lookupy včetně archivovaných. Pořadí sort, name, id.
- `list_tags`: katalog tagů (RFIN-53), `archived=false` výchozí; id, name, archived a `transactionCount`.
  Pořadí podle názvu bez rozdílu velikosti písmen. Zápis tagů přes MCP zatím není (spravuje vlastník v UI).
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

Produktový registr, schvalované snímky, doložené toky a plány jsou popsané v [investičním kontraktu](investments.md), včetně importu historie z Google Sheets (`preview_investment_history_import`, `propose_investment_history_import`). Předplatná (RFIN-32) jsou v [kontraktu předplatných](subscriptions.md); další investiční výpočty přijdou v RFIN-31, vyúčtování předplatných v RFIN-33,
obálky v RFIN-34 a smlouvy v RFIN-38. Tyto nástroje
se nyní neinzerují a nevracejí smyšlená prázdná portfolia ani nuly. Hotová část RFIN-24
pokrývá existující model; úplný projektový rozsah se doplní s těmito doménovými úkoly.

Další nástroj se přidá do `FAMILY_TOOLS` v `apps/web/src/mcp/server.ts` přes
`registerFamilyTool`, s konkrétním modulem, striktním schématem a `TenantScope.prepare`.
U budoucího sdíleného předplatného nestačí členství hosta v modulu: bude nutný řádkový
filtr účastníka uvnitř rodiny. Schvalované zápisy níže používají existující změnové sady, nikoli zobrazovací výstup pravidel jako autoritativní vstup.

## Schvalované zápisy — modul transactions

`propose_changes`, `apply_changes`, `reject_changes` a `revert_changes` potřebují `mcp:write`
a aktuálního vlastníka; `apply_changes`, `reject_changes` a `revert_changes` navíc úroveň
`apply` u domácnosti. `list_change_sets` a `get_change_set` potřebují `mcp:read`, ale také
vlastníka. Role, modul, úroveň, uživatel a domácnost volání se ověřují znovu při každém volání;
vlastnické oprávnění se kontroluje i uvnitř atomické dávky. Souhlas s OAuth není souhlas
s finanční změnou. Modelový přepínač typu humanConfirmed se nepřijímá a nepovažoval by se
za důkaz lidského rozhodnutí.

1. `propose_changes` přijme `{reason, operations}`. `reason` je neprázdný text do 1000 znaků,
   `operations` má 1–500 uživatelských operací. Uloží neměnné konkrétní před/po, kontext,
   reference a stabilní ID nových pravidel. Nezařadí pohyby, nevytvoří pravidlo, nezačne
   učení a nezapíše obchodní audit. Provozní kvóta, metadata návrhu a volání se zapisují.
   Vrátí ID, stav, důvod, autora, počet, URL a první operaci náhledu; další lze načíst.
2. `get_change_set {changeSetId, limit?, offset?}` vrací konkrétní uložený náhled,
   stránkované operace, relevantní názvy referencí, rozhodnutí a auditní počet. Výchozí
   limit je 25, obecný limit 1–100 a offset 0–10000. `list_change_sets` má stejné obecné
   stránkování (výchozí 50), volitelný stav proposed/applied/rejected/reverted. Zobrazuje
   pouze podporované schvalované MCP sady, nikoli libovolné importy či historii bez důkazu.
3. Klient MUSÍ před `apply_changes {changeSetId}` ukázat náhled a získat výslovný souhlas
   uživatele s touto konkrétní sadou. Nikdy automaticky po návrhu ani v rámci OAuth souhlasu.
   Alternativou je české SSR rozhraní: vlastník má seznam na `/t/:tenantId/ke-schvaleni`, konkrétní
   náhled před→po (`/t/:tenantId/zmeny/:id`) s částkou/měnou a názvy, výslovné potvrzení/odmítnutí a audit. Stránka
   zobrazuje 25 operací; technický JSON je až doplňující detail. Původní čísla smí vidět jen
   přihlášený vlastník v aplikaci, MCP vrací maskovaný display-only výstup.
   V klientovi s MCP Apps (RFIN-98) má `get_change_set` navíc náhled `ui://rodinne-finance/change-set.html`
   (`mcp/change-set-view.ts`). Je to statické HTML bez dat, sítě a úložiště; dostává jen zamaskovaný výstup
   nástroje. Tlačítka volají stávající `apply_changes`/`reject_changes`, takže platí stejná úroveň, role
   i kontrola stavu. Nabídnou se jen u navržené sady `mcp_classification_v1`, až po načtení všech operací,
   a rozhodnutí potvrzuje druhé kliknutí. Ostatní politiky odkáže do aplikace. Server kliknutí od volání
   modelem nerozliší, náhled proto není důkaz lidského rozhodnutí a předchozí pravidlo platí dál.
4. `reject_changes {changeSetId}` odmítne stále navrženou sadu. `revert_changes {changeSetId}`
   po výslovném uživatelském potvrzení vrátí podporovanou provedenou sadu jako novou
   auditovanou systémovou inverzi s aktuálním uživatelem. Učení, jeho evidence a vytvořené
   pravidlo jsou součástí stejného vrácení. Undo další učení nespouští. Import s vloženými
   bankovními pohyby nebo nepodporovanými entitami není nabízen jako toto undo.

Náhled uvádí `units=signed_minor_units`: `context.amount` je podepsané celé číslo
v nejmenších jednotkách `context.currency`, nikoli částka v hlavních jednotkách.
`ruleAmountBoundsCurrency=native_transaction_currency` vyjadřuje také význam amountMin/amountMax
v pravidlech: nativní měna odpovídajícího pohybu, nikoli přepočet na CZK.

Externí operace jsou uzavřené objekty; nepřijímají tenant, autora, zdroj, SQL, libovolný
název entity/sloupce, amount/amount_czk, importní fakta, learned/evidence, audit, provenance
ani čítače. Povoleno je jen:

- `{kind:'classify_transaction', transactionId, changes}`; changes obsahuje categoryId,
  type, recurrence (alespoň jedno). Null znamená vymazání explicitní hodnoty,
  neuvedené pole se zachová. Nová kategorie odvodí typ přes stejný helper jako UI;
  explicitní typ musí odpovídat kategorii. Expense připouští extraordinary a transfer
  tenant_transfer. Vymazání samotné kategorie zachová typ jako stávající UI. Skutečná
  ruční oprava zruší rule_id a označí MCP původ; vymazaná kategorie má původ null.
  Osoba bankovního pohybu se nenavrhuje: určuje ji vlastník účtu (RFIN-51). `personId`
  v changes, v actions nového pravidla nebo s hodnotou v actionsPatch odmítne celý návrh
  srozumitelnou chybou; `actionsPatch.personId: null` jen odebere osobu ze staršího pravidla.
  Starší pravidlo s osobou nejde jinak upravit, dokud ji neodebere.
- `{kind:'create_rule', name, priority?, enabled?, conditions, actions}`; název 1–200 znaků,
  výchozí priorita 100, zapnuto. Povolený rozsah priorit −1000000 až 1000000 ponechává rezervu
  pro pozdější učená pravidla. Podmínky/akce používají známé klíče klasifikátoru, bezpečná
  celočíselná rozmezí a výčty čtecího kontraktu. Nová kategorie pravidla odvodí typ, pokud
  ho klient nepošle; výslovný neslučitelný typ je chyba. Pravidlo vzniká ruční, nikoli learned.
- `{kind:'edit_rule', ruleId, changes}`; jen ručně spravované pravidlo. Changes smí name,
  priority, enabled, conditionsPatch, actionsPatch. Patche mění jen uvedené klíče, null
  klíč odstraní. Neuvedené i maskované klientovi nezpřístupněné podmínky zůstávají na serveru.
  Maskovaný protiúčet nebo identifikátor nelze uložit jako náhradu; hvězdička ve skutečném
  názvu obchodníka/keywordu je dovolená. Výstup list_rules není plná náhrada originálu.

Nový nebo změněný `pattern` se přes MCP nepřijímá: omezení délky není ochranou nativního
RegExp před backtrackingem. Existující pattern se při jiném patchi zachová, `pattern:null`
v conditionsPatch jej odstraní. Globální matcher ani starší UI se tím nemění.
Stránka Pravidla (RFIN-58) volá stejnou validaci a review s `source: 'ui'` a vlastník sadu
potvrdí hned odesláním formuláře; stejná pravidla pro pattern, osobu i směr kategorie platí i tam.

Všechny nové reference musí patřit do stejné rodiny: kategorie nearchivovaná,
pravidlový účet neuzavřený. Staré reference pro náhled mohou zůstat historické. Celá sada
se ověří ještě před uložením. Cizí/neexistující ID mají stejnou bezpečnou chybu bez odhalení
existence rodiny. Pro plný náhled je kontext omezený a součet uložených operations+review
nejvýš 1500000 UTF-8 bajtů (pod limitem řádku D1); příliš velkou sadu je třeba zmenšit.
Raw bank JSON ani R2 klíče se do návrhu nekopírují. Peněžní hodnoty a ID se nekrátí.

Apply/undo mají statusový CAS a očekávaná data ve stejné D1 transakci jako všechny změny,
audit a učení. Opakování/souběh tak nezdvojí zápisy. Při změně zkontrolovaného kontextu/reference
se sada odmítne; obnovte náhled, ověřte aktuální stav a vytvořte nový návrh. Nepřepisuje se
sama na aktuální data. Undo zachová pozdější nezávislé hodnoty jiných polí, ale konflikt
v obnovených polích či referencích odmítne. Stav proposed/applied/rejected/reverted je
trvalý; při neznámé síťové chybě nejdřív načtěte stav podle ID, neopakujte vytvoření naslepo.
Nové návrhy bez bezpečného review nejsou přípustné; staré návrhy bez review se neuplatní
ani nezobrazují jako nové schvalovatelné sady.

Migrace 0015 je aditivní: nullable review/rozhodnutí a trigger neměnnosti, bez backfillu
nebo změny applied historie. CI ji aplikuje před Workerem. Rollback staršího Workeru může
ponechat nové sloupce i návrhy; starší verze nemá nové MCP nástroje/SSR schválení. Nové
sady se potom obslouží až znovunasazením podporující verze. Není potřeba nový secret ani
binding. Produkční stav a bod obnovy před nasazením ověřuje release koordinátor.

RFIN-51: osoba bankovního pohybu je napříč UI, přehledy, pravidly i MCP aktuální vlastník
účtu. Zápis `transactions.person_id` odmítá datová vrstva (`applyChanges`, autosave, návrhy)
pro všechny zdroje kromě vrácení dříve provedené sady, které smí obnovit historickou hodnotu.
Dříve uložený pending návrh se změnou osoby se při apply (MCP i SSR) celý odmítne bez zápisu
a je třeba ho odmítnout a případně vytvořit nový bez osoby. Existující pravidla s osobou se
při klasifikaci ignorují a vlastníka nepřepíší. Hotovost (`cash_entries.person_id`) zůstává
samostatně editovatelná.

RFIN-52: kategorie má `direction` `income`/`expense`/`both` (výchozí `both`, bez backfillu),
oddělené od `kind` i typu pohybu. Kladná částka smí dostat jen income/both, záporná jen
expense/both, nulová jen both; „bez kategorie“ je vždy možné. `propose_changes` odmítne
klasifikaci s nesedící novou kategorií a pravidlo, jehož podmínky (`direction`,
`amountMin`/`amountMax`) nepřipouštějí žádnou vhodnou částku. Apply dříve uloženého návrhu
kontroluje směr znovu proti aktuální kategorii a nesedící sadu (klasifikaci i pravidlo)
odmítne celou bez zápisu. Undo dřívější sady smí obnovit historickou, dnes nesedící kategorii.
Nesouvisející úprava (typ, pravidelnost) existující nesedící kategorii zachová. Směr do
snapshotů kategorií v review nepatří, aby změna použitelnosti nezablokovala undo; ověřuje se
při apply i guardem ve stejné D1 dávce. Tento kontrakt jinak používá nynější nasazený model. Produkty a investiční zápisy mají samostatnou politiku v [investičním kontraktu](investments.md). Smlouvy a
čisté jmění dále čekají na RFIN-38/37; nahrávání výpisů popisuje oddíl níže (RFIN-13).

## Nahrání výpisu — modul transactions

`upload_statement {fileName, base64, contentType?}` (RFIN-13) potřebuje `mcp:write` a aktuálního vlastníka; člen,
host, čtecí grant ani archivovaná domácnost nenahrají nic. Spouští tutéž funkci `importStatement` jako nahrání
v aplikaci a příjem e-mailem: rozpoznání formátu (PDF podle obsahu, CSV/XLSX podle přípony a obsahu) a banky,
uložení originálu do R2, kontrolu zůstatků, deduplikaci pohybů, zápis přes změnovou sadu s auditem
(`change_sets.source = 'import'` jako u ostatních importů) a následné zařazení pravidly a párování převodů.
Výpis má `statements.source = 'mcp'`. Druhý nový pipeline neexistuje.

- `fileName` 1–200 znaků bez lomítek a řídicích znaků; přípona rozhoduje u CSV/XLSX.
- `base64` je standardní base64 celého souboru, nejvýš 700 KiB po dekódování: base64 s JSON-RPC obálkou se musí
  vejít do pevného 1 MiB limitu MCP těla (větší tělo odmítne brána 413). Větší výpis se nahraje v aplikaci nebo
  e-mailem (limit 10 MB). Dělený upload dokladů se pro výpisy nepoužívá: přijímá jen PDF/PNG, odmítá aktivní PDF
  prvky a ukládá originál jako doklad.
- `contentType` (volitelně `application/pdf`, `text/csv`, XLSX) musí odpovídat rozpoznanému formátu.
- Heslo k PDF se nepředává: zamčené PDF se zkusí otevřít hesly uloženými v aplikaci (`PDF_PASSWORD_KEY`), stejně
  jako v UI.

Výsledek: `statementId`, `status` (`imported`, `duplicate`, `needs_review`, `failed`), `duplicateFile`, `format`,
`bank`/`bankName`, `accountId`/`accountName`, období, `firstUploadedVia` (zdroj prvního nahrání), počet pohybů ve
výpisu, `importedCount` (nově zapsané), `alreadyRecordedCount` (pohyby, které rodina už měla), `message` a relativní
`reviewUrl` na `/t/:tenantId/vypisy?id=…`. Stejný soubor (SHA-256) podruhé vrátí `duplicate` s původním ID, i když
byl poprvé nahrán v aplikaci nebo e-mailem. Výpis bez evidovaného účtu nebo s nesedícím zůstatkem zůstane
`needs_review` a nepřečtený `failed`; obojí vlastník dořeší v aplikaci a opakované nahrání je zpracuje znovu.
Výstup i chybové texty procházejí společným maskováním (čísla účtů v hlášce i v názvu souboru). Volání má řádek
v `mcp_tool_calls` (bez obsahu, názvu souboru i výsledku); chybný vstup se odmítne dřív, než se cokoli uloží.

## Doklady — modul documents

Upload PDF/PNG přes `start_document_upload`, `upload_document_part`, `finalize_document_upload`, `get_document_upload`; schvalované `propose_document_changes`, čtení `list_documents`, `list_missing_documents` a `create_document_download`. Přesný upload, formátový, auditní, module/guest a krátký autentizovaný odkazový kontrakt je v [docs/documents.md](documents.md). Pevný MCP1MiB request limit se nemění. Upload není zveřejnění ani schválení. Dokumentové sady používají stejný seznam/náhled/apply/reject/revert s pevnou serverovou policy; klasifikační kontrakt výše zůstává.

## Bezpečný katalog kategorií

`get_category_catalog`, `propose_category_catalog`, `list_category_catalog_references` a `propose_category_catalog_undo` rozšiřují transakční modul pouze pro vlastníka. Přesný old→new, finanční, learned identity, phantom/CAS,50k/bytebudget, ephemeral backup a fresh-inverse kontrakt je v [docs/categories.md](categories.md). `apply_changes` katalog provede až po výslovném potvrzení konkrétního review. Katalogové `revert_changes` jen vytvoří novou proposedRevertId pro další kontrolu/potvrzení. Katalog vrací u kategorie `direction` a počty kladných/záporných bankovních pohybů, ale směr nemění ani neodhaduje; nová kategorie z katalogu má `both`. Žádný direction backfill ani tagy.

## Předplatná — modul subscriptions

`list_subscriptions` a `get_subscription` (čtení, vlastník a člen; host ani s modulem nic) a schvalované
`propose_subscription_changes` a `propose_subscription_matches` (mcp:write, aktuální vlastník) s politikou
`mcp_subscriptions_v1`. Sady se potvrzují, odmítají a vracejí stejnými `apply_changes`/`reject_changes`/`revert_changes`;
sadu týkající se jiné domácnosti jen v aplikaci. Očekávání nejsou zaplacené pohyby, hromadné párování navrhne jen
jednoznačné shody. Kontrakt v [docs/subscriptions.md](subscriptions.md).

## Čisté jmění — modul networth

`get_net_worth {date?}` (stav k datu po měnách, Kč kurzem ČNB, úplnost, položky s datem/stářím/zdrojem, nezapočtené
s důvodem), `get_net_worth_history {months?}` (konce měsíců, 1–36), `list_loans`, `get_loan {loanId}` (jistiny,
sazby, splátky, refinanční podklad, neověřený kalendář s předpoklady) a `list_networth_assets` čte každý s modulem
`networth`; bankovní a investiční detail jen s modulem `transactions`, resp. `investments`, jinak souhrn po měnách.
Schvalovaný `propose_networth_changes` (mcp:write, aktuální vlastník, nejvýš 20 operací) s politikou `mcp_networth_v1`;
potvrzení, odmítnutí a vrácení stejnými `apply_changes`/`reject_changes`/`revert_changes`. Kontrakt v
[docs/net-worth.md](net-worth.md).

## Smlouvy a pojistky — modul contracts

`list_contracts`, `get_contract {contractId, from?, to?}` (údaje se zdrojem, historie částek, potvrzené termíny,
termíny na 12 měsíců s podkladem a s modulem `transactions` stav úhrad po splatnostech s kandidáty) a
`list_contract_deadlines {days?}` (výročí, konce období a poslední dny pro výpověď s obdobím a podkladem) čte každý
s modulem `contracts`. `contractIdentifier` (číslo smlouvy) se nemaskuje jako účet, jen jako IBAN; protiúčet plateb
ano. Schvalované `propose_contract_changes` a `propose_contract_matches` (mcp:write, aktuální vlastník, nejvýš 20
operací) s politikou `mcp_contracts_v1`; potvrzení, odmítnutí a vrácení stejnými
`apply_changes`/`reject_changes`/`revert_changes`. Kontrakt v [docs/contracts.md](contracts.md).
