# Předplatná (RFIN-32)

Evidence služby, ceny a měny, frekvence, plátce, platícího účtu nebo karty, účastníků a podílů, platnosti a další
očekávané platby. Očekávaná platba se vždy počítá z definice a nikdy se neukládá: není to zaplacený pohyb a
nevstupuje do příjmů a výdajů. Úhradou je jen skutečný bankovní pohyb, který vlastník výslovně potvrdí.

Kód: čistá logika `apps/web/src/subscriptions/schedule.ts` (frekvence, cenová historie, podíly, párování, bez
přístupu k datům), čtení `subscriptions/read.ts`, návrhy změn `subscriptions/domain.ts` a `schema.ts`, guardy
zdrojové rodiny `subscriptions/external.ts`, stránka `subscriptions/routes.ts` (`/t/:tenantId/predplatna`), MCP
`subscriptions/tools.ts`. Migrace 0026, politika `mcp_subscriptions_v1` (`subscriptions/policy.ts`).

## Model (migrace 0026)

Všechny tabulky mají klíč `(tenant_id, id)`, takže ID zvolené klientem nekoliduje s jinou rodinou. Částky jsou
celé nejmenší jednotky uvedené měny (bezpečný integer), zobrazení přes BigInt podle desetinných míst měny.

- `subscriptions`: `name`, `frequency` (monthly/quarterly/yearly), `status` (active/paused/ended), `valid_from`
  (první splatnost), `valid_to` (poslední den platnosti, u ukončeného povinný), `pauses` (JSON `[{from, to|null}]`,
  nejvýš 50), `payer_person_id`, platící účet buď vlastní `account_id`, nebo `source_tenant_id` +
  `source_account_id` (účet či karta jiné spravované rodiny), identita protistrany `counterparty_account`,
  `counterparty_name`, `counterparty_key` (normalizovaná stejně jako `recurring_series.counterparty_key`), `vs`, `note`.
- `subscription_prices`: `valid_from`, `amount` (> 0), `currency`. Jen insert/delete, nikdy update: změna ceny je
  nový řádek s pozdějším datem, jeden řádek na den. Cena platí od data do další ceny, takže nová cena nepřepočítá
  dřívější období. Smazání řádku je jen oprava chyby a je vidět v auditu.
- `subscription_participants`: `name` (volný text, i člověk mimo domácnost, bez přihlášení), volitelně `person_id`,
  podíl buď přesný zlomek `share_numerator/share_denominator` (0 < n ≤ d ≤ 1 000 000), nebo pevná částka
  `share_amount` + `currency`; `valid_from`/`valid_to`. Součet poměrných podílů v žádném dni nepřesáhne celek
  (kontrola přesně BigInt zlomky; každý řádek předplatného, ceny, účastníka i úhrady smí sada změnit nejvýš jednou,
  což hlídá návrh i plánovač, při návrhu i znovu při schválení a vrácení nad aktuálními účastníky; otisk kolekce
  účastníků ve stejné D1 dávce odmítne souběžnou změnu). Stejně se změna rozvrhu (konec, přerušení, frekvence,
  začátek) při schválení i vrácení ověří proti aktuálně spárovaným úhradám s otiskem jejich kolekce: úhrada
  spárovaná po návrhu nesmí zůstat mimo očekávané období. Totéž platí pro změnu platící rodiny či účtu: každá
  spárovaná úhrada musí pocházet z nového platícího účtu. Naopak každá vkládaná úhrada (nové párování i obnova
  vrácením sady) musí sedět do aktuálního rozvrhu a platícího účtu předplatného; CAS jeho rozvrhových sloupců je
  ve stejné dávce. Vlastní pohyb spárovaný jako úhrada se ve stejné dávce
  ověří, že není `internal_transfer`/`tenant_transfer` (pohyb jiné rodiny hlídá `externalGuards`). Pevné podíly a zbytek se nesčítají napříč měnami.
- `subscription_payments`: potvrzená úhrada období `period` (datum splatnosti) skutečným pohybem
  `transaction_tenant_id` + `transaction_id` se zmrazeným podkladem `account_id`, `booked_at`, `amount` (< 0),
  `currency`. `UNIQUE (transaction_tenant_id, transaction_id)` platí globálně: jedna platba se započte jen jednou,
  i napříč rodinami. Trigger při každém insertu (i při vrácení sady) ověří, že pohyb existuje se stejným účtem,
  částkou, měnou a datem; pohyb jiné rodiny nemá cizí klíč. Období smí mít víc úhrad (např. doplatek).

Kód neobsahuje žádné názvy služeb, protistran ani částky; všechna data jsou v D1.

## Očekávání

- Splatnost i-tého období je kalendářní posun první splatnosti o i × 1/3/12 měsíců (`shiftMonths` z RFIN-21, drží
  konec měsíce a přestupné roky), vždy od první splatnosti.
- Splatnost se očekává v `[valid_from, valid_to]`, mimo přerušení `[from, to)`. Ukončené předplatné po `valid_to`
  a přerušené od začátku otevřeného přerušení nic neočekávají; další očekávaná platba (`nextDue`) je u nich vždy
  žádná. Výpočet vrací nejvýš 240 období.
- Cena období je cena s nejpozdějším `valid_from` ≤ splatnost; bez ní je období „bez ceny“ (nikoli nula).

## Párování

Kandidát je skutečný odchozí pohyb (záporná částka, ne `internal_transfer`/`tenant_transfer`) z platícího účtu
předplatného (rodina i účet; pohyb z jiného účtu se nikdy nenabídne), se
stejnou spolehlivou identitou protistrany (`counterpartyKey` z RFIN-21: protiúčet, jinak název aspoň se třemi
písmeny) a stejným VS, je-li zadaný (bez vedoucích nul), zaúčtovaný v toleranci splatnosti ±5 (měsíčně), ±7
(čtvrtletně) nebo ±10 (ročně) dní (`DAY_TOLERANCE` z RFIN-21). Bez identity protistrany se automaticky nepáruje.
Pohyb už započtený v kterékoli dosažitelné rodině (vlastní rodina i zdrojová rodina), se nenabízí.

Stavy období: `paid` (má úhradu), `unique` (právě jeden volný kandidát ve stejné měně, který nesedí do jiného
období ani předplatného), `ambiguous` (víc kandidátů, nebo kandidát sedí jinam), `review` (kandidát jen v jiné
měně), `pending` (okno ještě neskončilo), `missing`. Jednoznačnost se posuzuje vždy i vůči ostatním předplatným
rodiny placeným ze stejného účtu, i když se zobrazuje nebo páruje jen jejich výběr, a vůči splatnostem těsně
mimo zvolené období, jejichž okno párování se překrývá s okny splatností v období; vrací se jen období v rozsahu. Hromadný návrh (`proposeMatches`, tlačítko „Navrhnout
párování jednoznačných plateb“, MCP `propose_subscription_matches`) obsahuje jen `unique` a nejvýš 200 operací;
při načtení víc než 5000 pohybů účtu se jednoznačnost nehlásí. Nejednoznačné a měnové shody vlastník páruje
jednotlivě (`link_payment`). Nic se nepřiřadí bez schválení konkrétní sady. Hromadný návrh si v review uloží kontext každého
platícího účtu, ze kterého páruje (`matchContexts`, přečtený před vyhodnocením shod): otisk všech předplatných rodiny
placených z účtu (rozvrh, stav, identita protistrany a VS, platící účet), jejich cen a úhrad, a otisk odchozích pohybů
účtu v okně párování (rozsah ± nejširší tolerance splatnosti). Návrh i schválení ho ověří ve stejné D1 dávce; nové,
změněné či odstraněné soupeřící předplatné, cena, úhrada nebo pohyb v okně schválení odmítne a párování je třeba
navrhnout znovu. Ruční `link_payment` vybírá vlastník výslovně (podklad pohybu hlídá snapshot, typ a rozvrh guardy,
kontrola částky je jen informativní), proto kontext účtu nehlídá.

Ruční `link_payment` ověří: období je očekávaná splatnost, pohyb je odchozí platba z platícího účtu, nejvýš jedno
celé období od splatnosti, není v sadě dvakrát a není už započtený. Souběžné návrhy na stejný pohyb projdou
nejvýš jednou (unikátní index ve stejné D1 dávce jako audit); pohyb započtený v rodině, kterou uživatel nevidí,
odmítne až schválení.

Kontrola částky (`amountCheck`): `ok`, `differs` (jiná částka ve stejné měně – podklad pro změnu ceny, ukazuje
očekávanou, zaplacenou částku a rozdíl s měnou), `fx_unknown` (úhrada v jiné měně: kurz se neodhaduje a nejde o
změnu ceny), `no_price`. Rozpoznaná pravidelná řada (`recurring_series` se stejným účtem, směrem out, klíčem a VS)
se v detailu ukazuje jako další podklad včetně `amount_changed`; kandidáti v řadě mají příznak.

## Zápisy (politika `mcp_subscriptions_v1`)

Každá změna je neměnný návrh (`proposeChanges` s review před/po a snapshoty), který vlastník výslovně potvrdí
v náhledu `/t/:tenantId/zmeny/:id` (seznam Ke schválení) nebo přes MCP `apply_changes`; odmítnutí a vrácení jsou
stejný engine jako u RFIN-25. Formuláře v UI také jen vytvářejí návrh (`source: ui`) a přesměrují na náhled.
Zapisuje jen aktuální vlastník (owner CAS ve stejné dávce), modul `subscriptions`.

Operace (vstup 1–50, hromadné párování z UI až 200): `set_subscription` (úplná definice, ID volí klient),
`set_price`, `remove_price`, `set_participant`, `remove_participant`, `set_status` (active/paused/ended k datu),
`link_payment`, `unlink_payment`, `remove_subscription` (v jedné sadě smaže úhrady, účastníky, ceny a předplatné;
pohyby se nemění; undo vše vrátí).

Pravidla stavů: přerušit jde jen aktivní (nová otevřená pauza), obnovit přerušené (uzavře pauzu) nebo ukončené
(mezera mezi koncem a obnovením se stane pauzou), ukončit aktivní či přerušené (`valid_to`). Předplatné se
spárovanými úhradami nemůže změnit frekvenci, první splatnost ani rodinu plátce a konec, přerušení ani ukončení
nesmí předcházet spárovanému období. Snapshoty v review hlídají definici předplatného, osoby, účty a bankovní
fakta pohybu (účet, datum, částka, měna, protistrana, VS); změna mezi návrhem a schválením schválení odmítne.

## Sdílené předplatné placené z jiné rodiny

Platba kartou nebo z účtu jiné spravované rodiny je výslovná vazba `source_tenant_id`/`source_account_id`. Nastavit
ji, párovat její platby a rozhodovat o takových sadách lze jen ve vlastnickém UI a jen uživatel, který je
aktuálním vlastníkem obou rodin (`TenantScope.forMembership` přes jeho vlastní členství). Účty a pohyby zdrojové
rodiny se čtou jen přes její `TenantScope`; `externalGuards` přidá do stejné D1 dávky owner guard zdrojové rodiny
pro každou operaci na předplatném, jeho ceně, účastníkovi nebo úhradě, která před změnou nebo po ní míří do jiné
rodiny nebo patří předplatnému placenému jinou rodinou (i přerušení, odpárování či smazání), a u nové vazby kontrolu pohybu/účtu přes její scope, při návrhu, schválení i vrácení.
Kdo vlastnictví zdrojové rodiny ztratí, takové předplatné neupraví ani nesmaže; musí to udělat vlastník obou rodin.
MCP připojení je pevně k jedné rodině (RFIN-23), proto MCP takovou vazbu nenavrhne, nespáruje a sadu, která se
týká jiné rodiny (i jen ceny či účastníka takového předplatného), nevypíše (`list_change_sets`), nepřečte (`get_change_set`), nepotvrdí, neodmítne ani nevrátí;
úplný náhled je jen v aplikaci. Kanál rozhodnutí (`ChangeMeta.channel`) se nese i do schválení a vrácení (vrácení má
source `system`), takže MCP nevrátí ani dřívější sadu, jejíž předplatné mezitím začala platit jiná rodina; podmínku
hlídá i guard ve stejné D1 dávce. Rodina předplatného si ukládá jen zmrazenou částku, datum a měnu úhrady; ID pohybu a účtu jiné
rodiny se v MCP ani členům bez přístupu ke zdrojové rodině neukazují.

## Čtení a přístup

- Vlastník a člen čtou vše (stránka, `list_subscriptions`, `get_subscription`). Host jen předplatná, kde je
  účastníkem, a jen své vyúčtování (viz Přístup hostů).
- Kandidátní pohyby a rozpoznané řady jen při čtení pohybů v rodině, ze které se platí. MCP výstup prochází
  globálním maskováním; `counterpartyAccount` je maskovaný podle názvu pole.
- `get_subscription`: rozsah `from`/`to` (výchozí posledních 12 měsíců, nejvýš 3660 dní). `list_subscriptions`:
  stránkování 1–100, souhrn posledních 12 měsíců.

## Vyúčtování mezi účastníky (RFIN-33)

Kód: čistý výpočet `subscriptions/settlement.ts`, čtení a přístup `settlement-read.ts`, zobrazení
`settlement-views.ts`, stránka `/t/:tenantId/predplatna/vyuctovani`. Migrace 0027.

- **Podíl** vzniká ke dni splatnosti každého očekávaného období (stejné `expectations` jako u předplatného) v době
  účasti `[valid_from, min(valid_to, dnes)]`. Roční předplatné je tedy splatné jednou ročně celým ročním podílem,
  nerozpočítává se na měsíce; čtvrtletní čtvrtletně. Poměrný podíl je `floor(cena × n / d)` z ceny platné k
  splatnosti (`ratioAmount`), zbytek po zaokrouhlení nese plátce; pevný podíl je pevná částka v jeho měně. Období
  bez ceny nic nedluží a ukáže se jako „bez ceny“.
- **Dluh** vzniká splatností, bez ohledu na to, zda už je spárovaná odchozí úhrada služby (`subscription_payments`):
  plátce službu platit má a účastník mu dluží svůj podíl.
- **Plátce** (`payer_person_id`) je věřitel. Účastník se stejnou osobou jako plátce nedluží nic a jeho platby se
  nepárují.
- **Zůstatek** = všechny splatné podíly (bez zobrazovacího limitu 240 období) − všechny započtené platby, zvlášť pro každou měnu (kladný = účastník dluží plátci,
  záporný = přeplatek). Kurz se nikdy neodhaduje a částky v různých měnách se nesčítají. Souhrn „kdo komu
  dluží“ sčítá zůstatky přes předplatná podle dlužníka (osoba, jinak jméno), plátce a měny; nuly vynechá.
- **Měsíční přehled** (`month` = YYYY-MM): podíly se splatností v měsíci, platby zaúčtované v měsíci a zůstatek ke
  konci měsíce. Budoucí měsíce se nezobrazují.
- **Platba účastníka** je jen skutečný příchozí pohyb vlastní rodiny (kladná částka, ne
  `internal_transfer`/`tenant_transfer`) v měně, kterou účastník dluží (pevný podíl v jeho měně, poměrný v měnách cen
  platných k očekávaným obdobím jeho účasti, nejdál rok dopředu). `subscription_participant_payments`
  (`subscription_id`, `participant_id`, `transaction_id`, zmrazené `account_id`, `booked_at`, `amount` > 0,
  `currency`); `UNIQUE (tenant_id, transaction_id)` brání dvojímu započtení (i dvěma čekajícím sadám), trigger při
  každém insertu (i při vrácení sady) ověří, že pohyb existuje se stejným účtem, částkou, měnou a datem a že
  účastník patří předplatnému. Platba se neváže na období: zůstatek je průběžný jako ve Splitwise.
- **Identita účastníka** (`counterparty_account`, `counterparty_name`, `counterparty_key`, volitelně `vs`) slouží
  k rozpoznání příchozích plateb stejně jako u předplatného (`counterpartyKey`). Bez ní se automaticky nepáruje.
  Kandidát je pohyb s touto identitou (a VS), v dlužené měně, nejdřív 31 dní před začátkem a nejpozději 92 dní po
  konci účasti. Jednoznačný je, když sedí jedinému účastníkovi rodiny (mimo plátce), nebo mezi více jen jedinému
  s přesnou částkou podílu k datu platby; jinak je nejednoznačný a nikdy se nepřiřadí hromadně. Nad 5000
  příchozích pohybů v okně se jednoznačnost nehlásí.
- **Zápisy** jdou politikou `mcp_subscriptions_v1` jako neměnné návrhy: `link_participant_payment`,
  `unlink_participant_payment`, identita v `set_participant`; schvaluje aktuální vlastník, audit a undo ve stejné
  dávce. Snapshot pohybu, účastníka (podíl, platnost, osoba, jméno) a předplatného se ověří při schválení; typ
  pohybu hlídá guard ve stejné dávce. Každá vkládaná platba účastníka (ruční, hromadná i obnova vrácením sady) se
  při návrhu, schválení i vrácení znovu ověří nad aktuálním plátcem, cenami a účastníkem (není plátce, dluží v měně
  platby) a jejich otisk je ve stejné dávce. Hromadné párování (`propose_participant_payment_matches`, tlačítko na
  stránce vyúčtování) ukládá otisk všech účastníků, cen, předplatných a spárovaných plateb rodiny a příchozích
  pohybů v okně; jakákoli změna mezi návrhem a schválením schválení odmítne. Účastníka se spárovanými platbami
  nejde odebrat; odstranění předplatného je odebere s ním (vratně). Platbu účastníka předplatného placeného jinou
  rodinou navrhne a rozhodne jen vlastnické UI (stejně jako ostatní operace takového předplatného).

### Přístup hostů

- Host vidí předplatná jen s modulem `subscriptions` a jen ta, kde je účastníkem: osoba rodiny propojená s jeho
  přihlášením (`persons.user_id`, nastavuje vlastník na stránce Domácnost) je `person_id` některého účastníka.
  Ostatní předplatná jsou pro něj neexistující (404, MCP „nebylo nalezeno“), seznam je prázdný.
- Z předplatného dostane jen název, frekvenci, stav, platnost, aktuální cenu a jméno plátce, a jen své účastníky:
  podíl, splatné podíly, data a částky svých započtených plateb a zůstatky. Nikdy účet, kartu, protistranu, VS,
  identitu pro párování, ID pohybů, ostatní účastníky ani jejich platby, kandidátní pohyby, rozpoznané řady ani
  sady změn. Platí to i pro hosta s modulem pohybů.
- Host je jen ke čtení (stránky, `list_subscriptions`, `get_subscription`, `get_subscription_settlement`); každý
  zápis i návrh vyžaduje aktuálního vlastníka.

## Čtení a přístup – nástroje

- `get_subscription_settlement`: vyúčtování, souhrn dluhů a měsíční přehled; vlastník a člen s přístupem k
  pohybům navíc nespárované příchozí platby účastníků v období `from`/`to` se stavem unique/ambiguous.
- `propose_participant_payment_matches`: návrh jen jednoznačných plateb účastníků v období (aktuální vlastník,
  `mcp:write`). Jednotlivou platbu navrhne `propose_subscription_changes` s `link_participant_payment`.

## Nasazení a rollback

Migrace 0026 jen přidá prázdné tabulky, index a trigger; migrace 0027 přidá k účastníkům prázdné sloupce identity a
prázdnou tabulku `subscription_participant_payments` s triggerem. Existující data se nemění a nic se
nebackfilluje. Není nový secret ani binding. Rollback Workeru může schéma ponechat: Worker před 0026 nové tabulky
ignoruje a sady politiky `mcp_subscriptions_v1` neobslouží. Worker RFIN-32 (před 0027) nezná platby účastníků:
sady s nimi neobslouží, odstranění předplatného se spárovanými platbami účastníků odmítne cizí klíč (celá dávka se
vrátí) a hostům předplatná znovu skryje. Down migrace se nespouští.
