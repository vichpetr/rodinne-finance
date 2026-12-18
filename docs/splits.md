# Rozpad plateb (RFIN-62)

Jednu bankovní platbu (např. platbu správci domu, která zahrnuje zálohy, fond oprav a správu) jde rozdělit na
části, každou s vlastní kategorií, podepsanou částkou a volitelnou poznámkou. Bankovní údaje pohybu (částka,
měna, datum, protistrana), jeho kategorie, typ, provenance ani učení pravidel se tím nemění.

## Pravidla

- Dělí se jen v rámci stejného druhu: části mají kategorie, které typ pohybu nezmění (`typeForCategory`), výdaj
  se dělí jen do výdajových kategorií, příjem do příjmových. Jiný druh se odmítne. Rozpad splátky na jistinu a
  úrok sem nepatří (RFIN-37).
- 2–20 částí, každá nenulová se stejným znaménkem jako pohyb a s kategorií, která sedí ke směru (RFIN-52).
  Součet částí musí být přesně částka pohybu v nejmenších jednotkách jeho měny; nic se nedorovnává.
- Pohyb bez typu ani výběr se starší vazbou hotovostních útrat (`withdrawal_transaction_id`) rozdělit nejde.
- Poměr vždy zadává vlastník (ručně nebo šablonou); aplikace ho nikdy neodhaduje z popisu ani z historie.
- Kategorie pohybu zůstává uložená, ale dokud je rozpad platný, součty ji nepoužívají. Kategorii ani typ
  rozděleného pohybu nejde měnit (formulář, autosave i MCP odmítnou s vysvětlením, `plan()` to hlídá pro každého
  zapisovatele včetně undo); nejdřív se upraví nebo zruší rozdělení. Pravidla a párování vlastních převodů
  rozdělené pohyby přeskakují.

## Data (migrace 0039)

- `transaction_splits (tenant_id, id, transaction_id, position 1–20, amount ≠ 0, category_id, note ≤ 200)`,
  `UNIQUE (tenant_id, transaction_id, position)`, složené FK na pohyb i kategorii téže rodiny. Trigger
  `transaction_splits_sign` odmítne část s jiným znaménkem než pohyb (i u undo).
- `split_templates (name, currency, valid_from, valid_to, archived)` a `split_template_lines (position, category_id,
mode fixed|percent|remainder, amount, percent_bp, note)`; CHECK hlídá hodnoty podle režimu, částečný unikátní
  index nejvýš jeden zbytek. Šablony se nemažou, jen archivují.
- Součet přes řádky trigger neuhlídá, proto ho hlídá dávka sady: `splitGuards` v `plan()` přidá ke každé sadě,
  která sahá na rozpad nebo šablonu, postcondition ve stejné D1 dávce (rozpad je prázdný nebo platný; mimo undo
  i druh a směr všech částí; šablona má 2–20 řádků, právě jeden zbytek a procenta pod 100 %).
- Expand-only migrace bez backfillu. Záloha D1 i týdenní záloha rodiny tabulky zahrnují (mají `tenant_id`).

## Platnost a změna částky

Rozpad je platný (`splitValidSql`), když má aspoň 2 části, jejich součet se rovná aktuální částce pohybu, všechny
mají jeho znaménko a pohyb nemá starší vazbu hotovosti. Když se částka pohybu později změní (oprava výpisu),
uložené části se nepřepočítávají: rozpad je neplatný, pohyb se v součtech počítá celý ve své kategorii, v Pohybech
je označený a filtr `rozdeleni=nesedi` i skupina Ke kontrole „Rozdělené platby, které nesedí“ ho ukáží (stejná
podmínka pro počet i seznam). Vlastník rozpad upraví nebo zruší.

## Šablony

Řádky šablony se počítají deterministicky v celých nejmenších jednotkách (BigInt): nejdřív pevné částky, z toho,
co zbude, procenta (setiny procenta, zaokrouhleno dolů) a nakonec jediný řádek „zbytek“, který nese i
zaokrouhlovací rozdíly. Pevné částky nad částku pohybu nebo nulová část jsou chyba, nic se tiše neupravuje.
Šablona má jednu měnu a volitelnou platnost od–do (včetně); jinou měnu, pohyb mimo platnost ani archivovanou
šablonu nejde použít. Použití šablony jen předvyplní části; uloží se až potvrzením (UI) nebo schválením (MCP)
jako konkrétní částky. Úprava šablony uložená rozdělení nemění.

## Zápisy

Jen aktuální vlastník (`transactions:write`), vždy sadou `applyChanges` s auditem a undo:

- UI editor `/t/:tenantId/pohyby/:id/rozdeleni` (přidat/odebrat řádek, kategorie, částka, poznámka, použít
  šablonu, zrušit rozdělení). Uložení nahradí celý rozpad (smazání starých částí + vložení nových) s CAS na otisk
  pohybu i částí, který vlastník viděl, a snapshot guardy pohybu, částí a kategorií ve stejné dávce. Otisk nese
  každé odeslání včetně mezikroků (Přidat řádky, Odebrat, Použít šablonu, chyba validace); nesedí-li s aktuálním
  stavem, server úpravy odmítne (409), ukáže aktuální stav a nic neuloží. Hláška nabízí Vrátit (`/rozdeleni/sady/:id/vratit`).
- Šablony `/t/:tenantId/pohyby/sablony-rozdeleni` (založit, upravit s CAS na otisk šablony, který hlídá i mezikroky formuláře, archivovat/obnovit, Vrátit).
- MCP: operace `split_transaction` v `propose_changes` (politika `mcp_classification_v1`, entita
  `transaction_splits`) s úplným `parts` (prázdné pole = zrušení) nebo `templateId`. Server spočte konkrétní části
  při návrhu; náhled sady (UI i `get_change_set`, pole `splitPayments`) ukazuje rozdělovanou platbu (datum, účet,
  částka, protistrana) a části v její měně, snapshot pohybu tyto údaje hlídá i při schválení, review je neměnné a apply hlídá stejné snapshoty. Na jeden pohyb jedna operace a ne zároveň
  `classify_transaction`. Šablony MCP jen čte (`list_split_templates`).

## Rozpad z položek dokladu (RFIN-78)

Když je na pohyb aktivně vázaný doklad s položkami (RFIN-77, `document_items`), vlastník může části spočítat
z položek: v editoru rozdělení sekce „Rozdělit podle položek dokladu“ (kategorie ke každé položce zboží a ke
spropitnému, dopravě, poplatkům a zálohám na obaly), přes MCP `split_transaction` s `fromDocument`
(`documentId`, `items[{position,categoryId}]`, volitelně `tipCategoryId`, `deliveryCategoryId`, `feeCategoryId`,
`depositCategoryId`). Pravidla (`splits/document.ts`, rozhodl vlastník 18. 12. 2026):

- Zboží jde do kategorií zvolených vlastníkem; spropitné, doprava, poplatky a zálohy na obaly do vlastní zvolené
  kategorie (bez ní se rozpad odmítne). Nic se neodhaduje z názvu položky.
- Sleva se rozpočítá poměrně podle součtu zboží v jednotlivých kategoriích v celých nejmenších jednotkách
  (zaokrouhleno dolů, zbylé jednotky dostanou největší zbytky, při shodě dřívější kategorie). Sleva vyšší než
  zboží nebo kategorie s nulou či zápornou částkou je chyba.
- Součet položek musí přesně sedět na částku pohybu a položky musí být v jeho měně; jinak se rozpad odmítne
  (dílčí platby ani rozdíly se nedorovnávají). Jedna výsledná kategorie není rozpad, nad 20 částí je chyba.
- Výsledek jsou konkrétní části, které projdou stejnou validací a zápisem jako ruční rozpad (UI je jen předvyplní,
  uloží se potvrzením; MCP návrh se zapíše až schválením). Doklad přes MCP potřebuje i modul Doklady.

## Automatický návrh podle šablony (RFIN-81)

- Šablona může mít pravidlo (migrace 0049): `match_account` (protiúčet v tvaru `normAccount`) a/nebo `match_vs`
  (VS bez úvodních nul). Nastavuje ho vlastník ve formuláři šablony stejnou sadou s auditem a undo jako zbytek
  šablony; hodnoty jsou jen v D1, nikdy v kódu.
- Noční údržba (`runTemplateSplits`, `splits/auto.ts`) a tlačítko „Navrhnout rozdělení plateb teď“ projdou platby
  za posledních 60 dní bez rozdělení, v měně a platnosti šablony, kde sedí všechny vyplněné podmínky. Pohyb, na který
  sedí víc šablon, se nenavrhne. Každý pohyb dostane vlastní neměnný návrh `split_transaction` v politice
  `mcp_classification_v1` (sada `ui` bez autora), který vlastník schválí nebo zamítne v Ke schválení; nic se
  nezapíše bez schválení. Nejvýš 20 návrhů na rodinu a běh.
- `split_rule_proposals` je provozní záznam „návrh už vznikl“ (claim před návrhem, při chybě se uvolní): pohyb se
  podruhé nenavrhne ani po zamítnutí. Pohyb, který teď rozdělit nejde (např. bez typu), se zkusí další noc.

## Čtení

- `LEDGER_SQL` rozbalí platně rozdělený pohyb na části (kategorie a částka části; Kč dělí `amount_czk` pohybu
  rozdílem zaokrouhlených kumulativních podílů, takže součet je přesně Kč pohybu). Přehledy, Rozpočet, obálky,
  měsíční souhrn i strom kategorií (`CATEGORY_CLOSURE_CTE`) tak vidí části. Počty pohybů jsou `count(DISTINCT id)`.
- Pohyby ukazují rozdělený pohyb jednou, se štítkem „Rozděleno“ a rozbalitelným seznamem částí. Filtr kategorie
  (i s podkategoriemi, bez kategorie a nesedící směr) najde pohyb, když ho splní některá platná část, jinak jeho
  kategorie; součty filtru sčítají jen odpovídající části. Hotovost se filtruje dál svou kategorií; filtr
  `rozdeleni` hotovost vylučuje.
- MCP `list_transactions` vrací `split` (`state`, `usedInTotals`, části s poznámkou přes sdílené maskování),
  `summarize_transactions` sčítá části a filtr `categoryId` funguje stejně jako v Pohybech.
- Párování úhrad (předplatné, smlouvy, investice, splátky, opatrovnictví, doklady) zůstává na celý pohyb.

## Follow-up

- Katalogová normalizace (`docs/categories.md`) části nepřemapuje; vyřazení kategorie použité v části nebo
  šabloně se odmítne, dokud ji vlastník v rozdělení nenahradí.
- Zápis šablon přes MCP.
