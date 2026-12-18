# Detekce pravidelných plateb (RFIN-21)

Automaticky odvozuje pravidelnost pohybů (`transactions.recurrence`: měsíční, čtvrtletní, roční, nahodilá,
jednorázová) ze skutečných pohybů a vede přehled rozpoznaných řad (`recurring_series`) jako podklad pro
předplatná (RFIN-32) a souhrny. Nevytváří žádné očekávané ani plánované pohyby; příjmy a výdaje počítají dál jen
skutečné pohyby.

Kód: čistá logika `apps/web/src/recurrence/detect.ts` (bez přístupu k datům, unit testy), běh nad D1
`recurrence/run.ts`, stránka `recurrence/routes.ts`, MCP `mcp/read-recurrence.ts`. Migrace 0025.

## Kdy běží

- Každou noc v cronu `30 1 * * *` po zálohách a párování vlastních převodů (`runRecurrenceDetection` v
  `maintenance.ts`). Archivované domácnosti vynechá; chyba jedné rodiny nezastaví ostatní.
- Vlastník může spustit přepočet tlačítkem „Přepočítat teď“ v Nastavení na `/t/:tenantId/pravidelne-platby`.
- Jeden běh změní nejvýš `MAX_CHANGES_PER_RUN` = 2000 pohybů na rodinu (ruční přepočet 1000) v sadách po
  `CHANGE_SET_SIZE` = 200, nejnovější pohyby první (aktuální platby se označí hned, historie postupně); zbytek
  dorovnají další běhy. Pohyby čte po účtech po stránkách 5000 řádků (keyset
  `booked_at, id`). Opakovaný běh bez nových dat nezapíše nic (ani audit, ani řady).

## Seskupení

Skupinu tvoří vždy jedna rodina a jeden účet, dále směr (znaménko částky), měna a spolehlivá identita protistrany:

1. číslo protiúčtu (normalizované stejně jako při importu; účet z nul se nepočítá), jinak
2. název protistrany po normalizaci (bez diakritiky, malá písmena, interpunkce na mezery), pokud má aspoň tři písmena.

Pohyby bez identity, s nulovou částkou a vlastní převody (`internal_transfer`, `tenant_transfer`) se neurčují.
Různé protistrany, měny ani směry se nikdy nesčítají, i kdyby společně dávaly pravidelný vzor. Pokud skupina
obsahuje stálé variabilní symboly (nejvýš jeden různý VS na tři platby), rozdělí se podle VS (dvě smlouvy u
téhož dodavatele); měnící se symboly (čísla faktur) skupinu nedělí. Data jiných rodin se nikdy nečtou.

## Pravidelný interval a podobná částka

Pojmenované konstanty v `detect.ts`:

| Konstanta                                        | Hodnota         | Význam                                                                                 |
| ------------------------------------------------ | --------------- | -------------------------------------------------------------------------------------- |
| `DAY_TOLERANCE`                                  | 5 / 7 / 10 dní  | odchylka od kalendářně posunutého data předchozí platby (měsíčně / čtvrtletně / ročně) |
| `MIN_PAYMENTS`                                   | 3 / 3 / 2       | nejmenší počet plateb s podobnou částkou                                               |
| `MAX_SKIPPED_PERIODS`                            | 1 / 0 / 0       | vynechaná období v jedné mezeře (jen měsíčně jeden měsíc)                              |
| `MAX_SKIP_SHARE`                                 | 25 %            | podíl mezer s vynechaným obdobím                                                       |
| `MAX_NOISE_SHARE`                                | 25 %            | jiné platby skupiny s podobnou částkou uvnitř řady, vůči délce řady                    |
| `AMOUNT_TOLERANCE_RATIO`, `AMOUNT_TOLERANCE_MIN` | 5 %, 1 jednotka | podobná částka dvou po sobě jdoucích plateb                                            |
| `MAX_AMOUNT_LEVELS`                              | 3               | cenové hladiny (nejvýš dvě změny ceny)                                                 |
| `ONE_OFF_BELOW`                                  | 3               | méně plateb za pokrytý rok = jednorázová                                               |

- Kalendářní posun drží konce měsíců: z posledního dne měsíce vede na poslední den cílového (31. 1. → 28./29. 2.
  → 31. 3.), jinak se den ořízne na délku měsíce. Roční posun respektuje přestupné roky.
- Řada se staví hladově po sobě jdoucích platbách. Platba, která časově nesedí, ale je v dosahu řady, se odloží
  (např. jednorázová kauce u pronajímatele), takže řadu nerozbije; zůstane pro pravidlo jednorázových plateb.
- Řada je pravidelná, když má dost plateb, sedí mezery a částky tvoří nejvýš tři hladiny, prostřední aspoň po dvou
  platbách, a v hladinách po dvou a více platbách je aspoň `MIN_PAYMENTS` plateb. Jiné platby skupiny s jasně
  odlišnou částkou se smějí prolínat (druhá smlouva); s podobnou částkou nejvýš `MAX_NOISE_SHARE` (časté nákupy
  stejné částky tak měsíční řadu neudělají).
- Roční řada vyžaduje platby v různých letech (12 měsíců ± 10 dní); jediná platba nic neprokazuje.
- Časově pravidelná řada s velmi odlišnými částkami (proměnlivé vyúčtování) zůstane neurčená.
- Dvě platby po měsíci či čtvrtletí s podobnou částkou nejsou důkazem pravidelnosti ani jednorázovosti.
- Hledání se ve skupině opakuje nejvýš `MAX_PASSES` = 3× pro každý interval (prolínající se řady).

## Jednorázové a nahodilé platby

Platí jen pro pohyby skupiny, které nepatří do pravidelné ani časově pravidelné řady, a jen v **pokrytém roce**:
uzavřený kalendářní rok (před letoškem podle pražského data), ve kterém má účet pohyb v každém z 12 měsíců.
Neúplné roky se neurčují.

- méně než 3 takové platby skupiny v roce → `one_off`; výjimka (níže) → `irregular`; dvě platby po měsíci viz výše
  → neurčeno,
- 3 a více → `irregular`.

### Výjimky podle kategorií

`categories.recurrence_exempt` (migrace 0025, výchozí 0) označuje kategorie, které se pravidlem jednorázových
plateb neřídí (typicky potraviny, restaurace, hotovost, doprava, úklid) a dostanou místo `one_off` hodnotu
`irregular`. V kódu nejsou žádné názvy kategorií: bez nastavení se nic nevyjímá. Nastavuje jen vlastník na
`/t/:tenantId/pravidelne-platby` v Nastavení, sekce „Výjimky z pravidla jednorázových plateb“; uložení je auditovaná sada
`source: ui` s CAS na původní hodnotu, posledních pět změn lze vrátit. Projeví se dalším přepočtem. Katalog
kategorií výjimku nemění ani neobnovuje (stejně jako `direction`); nová kategorie z katalogu ji nemá.

## Původ pravidelnosti a co detekce nepřepíše

`transactions.recurrence_source` (migrace 0025):

- `detected` – hodnotu zapsala detekce; smí ji při dalším běhu upravit nebo stáhnout (např. jednorázová → roční,
  když přibude důkaz, nebo zpět na prázdnou, když pohyb začne být vlastním převodem),
- `explicit` – hodnotu zapsalo pravidlo, naučené pravidlo, MCP nebo ruční úprava; detekce ji nikdy nemění,
- NULL – žádný známý původ. Detekce smí doplnit jen prázdnou pravidelnost; starší vyplněnou hodnotu nemění.

`plan()` v `changes.ts` doplní `recurrence_source: 'explicit'` ke každému zápisu `recurrence`, který ho sám nenese
(mimo vrácení sady), takže to platí pro všechny stávající i budoucí zapisovatele a je to v auditu. Sloupec je
systémový: UI ani MCP ho přímo zapsat nemohou, vrácení sady ho obnoví. Naučené pravidlo, které jinak doplňuje jen
prázdné hodnoty, smí nahradit odhad detekce.

Zápisy detekce jsou sady `source: system`, popis „Detekce pravidelných plateb“, se CAS na původní
`recurrence`/`recurrence_source` ve stejné dávce; souběžná úprava zruší jen danou sadu a dorovná ji další běh.
**Vrácení** takové sady na stránce změn je odmítnutí odhadu: detekce dotčené pohyby už nikdy nezmění (pozná je
podle vrácených sad s tímto popisem). Pravidelnost jim lze dál nastavit pravidlem nebo přes MCP.

Spor: když rozpoznaná řada nesouhlasí s výslovnou či starší pravidelností některého svého pohybu, nic se nemění;
řada má `conflicts` > 0, stránka to ukáže ve sloupci Stav, filtr „s ručně odlišnou pravidelností“ a Přehled
domácnosti v „Vyžaduje pozornost“. Nesouhlas u jednorázových/nahodilých odhadů se neukazuje (výslovná hodnota
prostě platí).

Každý zápis `transactions` zvyšuje katalogový revision, takže noční běh, který něco změní, zneplatní případný
čekající katalogový náhled (stejně jako párování převodů); je třeba ho vytvořit znovu.

## Přehled řad (`recurring_series`)

Odvozený read model přepočítávaný při každém běhu: změněné řady se přepíší (`updated_at`), zmizelé smažou,
nezměněné zůstanou. Nenese rozhodnutí uživatele, proto se nezapisuje přes sady změn (stejně jako `rules.hits`);
zálohuje se s ostatními daty rodiny. Řádek je jedna pravidelná řada: `account_id`, `direction` (in/out), `currency`,
`counterparty_key` (normalizovaná identita), poslední `counterparty_name`/`counterparty_account`, `vs` (jen při
rozdělení podle VS), `recurrence` (monthly/quarterly/yearly), `payments`, `first_booked_at`, `last_booked_at`,
`next_expected_at` (jen informativně), `typical_amount` (medián poslední doložené hladiny), `last_amount`,
`previous_amount` a `amount_changed_at` (poslední změna ceny), `amount_changed` (poslední platba se liší od doložené
částky = upozornění), `status` (`active`, dokud nepřekročí jedno období + toleranci, u měsíčních dvě; jinak
`ended`), `conflicts` a `transaction_ids` (JSON pole pohybů řady). Částky jsou podepsané nejmenší jednotky měny.

`id` je hash účtu a klíče řady (směr, měna, identita, VS, interval); je stabilní, dokud se tyto údaje nezmění. Pokud
má stejná skupina víc řad téhož intervalu (přerušené předplatné), nejnovější má základní id a ostatní id s první
platbou.

## Stránka Pravidelné platby: měsíční náklady

`/t/:tenantId/pravidelne-platby` (čtení s `transactions:read`) odpovídá na otázku, kolik v daném měsíci pravidelně
odchází na cizí účty, tedy kolik je potřeba vydělat. Kód: čistý výpočet `recurrence/costs.ts` (testy
`test/recurrence-costs.test.ts`), skládání zdrojů `recurrence/costs-read.ts`, stránka `recurrence/routes.ts`.

- **Měsíc** `mesic=YYYY-MM`: 12 měsíců zpět až 11 dopředu od aktuálního (Europe/Prague), jinak HTTP 400. Výchozí je
  aktuální měsíc; tabulka „Příštích 12 měsíců“ ukazuje součty po měsících.
- **Nic se nerozpočítává**: čtvrtletní a roční platba je celou částkou v měsíci, kdy odchází (Petrovo rozhodnutí 17. 12. 2026). Součet se proto mezi měsíci liší.
- **Řady** (`recurring_series`): jen `direction = 'out'`. V měsíci se započtou skutečné platby řady zaúčtované v něm
  (stav zaplaceno, i u skončené řady); jinak u probíhající řady v aktuálním či budoucím měsíci další splatnost
  posunem `shiftMonths` od poslední platby o celé intervaly s obvyklou částkou (očekává se; po datu „zatím
  nezaplaceno“). Minulý měsíc bez platby je prázdný, nic se nedopočítává.
- **Vynechané řady** (seznam s důvodem pod tabulkami): platba bez čísla protiúčtu (karta; provozní nákupy patří do
  rozpočtu), převod na vlastní účet (`ownAccountIndex` nebo typ poslední platby vlastní převod), poslední platba
  spárovaná jako úhrada předplatného, smlouvy či splátka úvěru, a řada se stejnou identitou (`counterparty_key`, VS
  když ho evidence má) jako nezrušené předplatné rodiny nebo smlouva s platebními údaji. Takové platby se tak
  nezapočtou dvakrát.
- **Evidence**: předplatná jedním souhrnným řádkem po měnách (`subscriptionBudget` na kalendářní měsíc, bez ceny =
  neznámé), splatnosti smluv (`dueDates`, `amountAt`, úhrada podle `contract_payments`) a splátky úvěrů
  (`loanMonth` z RFIN-64, jen závazky). Každý zdroj jen s modulem čtenáře (předplatná ne pro hosta); chybějící modul
  stránka přizná.
- **Skupiny** podle typu a kategorie poslední platby řady: typ `investment` = Spoření a investice; kategorie
  s `categories.optional_cost` (migrace 0043, dědí se na podkategorie, mez proti cyklu) = Dary a další mimo nutné
  náklady; vše ostatní včetně evidence = Nutné náklady. Uvnitř skupiny se řádky seskupí podle kořene kategorie.
  Dlaždice: Nutné náklady, Spoření a investice, Dary a mimo nutné, Celkem odchází.
- Částky jsou kladné nejmenší jednotky, měny se nesčítají (zobrazí se „A Kč + B EUR“), neznámá částka se počítá
  zvlášť, nikdy jako nula.
- `optional_cost` nastavuje jen vlastník v Nastavení stránky auditovanou sadou `source: ui` s CAS (posledních pět
  změn lze vrátit), stejně jako výjimky. Katalog kategorií ho nemění ani neobnovuje; žádné názvy kategorií v kódu.
- Výkon: stránka čte jen `recurring_series` (desítky řádků) s poslední platbou přes `json_extract(…, '$[#-1]')`,
  platby řad v okně výběru přes `json_each` a malé tabulky evidence; tabulku pohybů neprochází.

### Rozhraní pro RFIN-32 (předplatná)

Použití je popsané v [kontraktu předplatných](subscriptions.md).

- Číst `recurring_series` přes `TenantScope.prepare` (`tenant_id = ?1`), typicky `status = 'active'` a
  `direction = 'out'`; pohyby řady přes `json_each(transaction_ids)`.
- Předplatné navazovat na identitu (`account_id`, `direction`, `currency`, `counterparty_key`, `vs`, `recurrence`),
  `id` použít jen jako odkaz na aktuální řádek: řada může zmizet nebo změnit id, když přibudou starší výpisy.
- `amount_changed`/`previous_amount`/`amount_changed_at` jsou podklad pro upozornění na zdražení.
- MCP: `list_recurring_series` (modul transactions, čtení, maskování podle názvu pole `counterpartyAccount`).
  Až budou sdílená předplatná pro hosty, je třeba je omezit i na jejich řádky (viz AGENTS.md).

## Meze

- Platby kartou bez protiúčtu se seskupují jen podle názvu obchodníka; různé pobočky s jiným názvem jsou různé
  skupiny.
- Dvě prolínající se řady se stejnou částkou u téže protistrany bez stálého VS se neurčí.
- Odlišná první platba (poměrná část) řadu nezkazí. Jediná odlišná částka uprostřed řady ve stejném termínu
  (jednorázový doplatek místo běžné platby) ale způsobí, že celá řada zůstane neurčená; platba navíc v jiném termínu
  (kauce) řadu nepřeruší.
- Starší ručně vymazaná pravidelnost (před migrací 0025) není odlišitelná od nikdy nevyplněné a detekce ji může
  doplnit.
