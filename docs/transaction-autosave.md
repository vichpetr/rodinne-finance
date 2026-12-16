# Automatické ukládání pohybů

Vlastník mění v existujícím bankovním pohybu kategorii přímo ve výpisu. Osoba pohybu je jen ke čtení: vždy aktuální vlastník účtu, u účtu bez vlastníka „vlastník účtu neznámý“ (RFIN-51). Změny se po 300 ms bez dalšího výběru odešlou; odchod z pole nebo Enter odešle čekající volbu ihned. Úprava nevytváří bankovní platbu. Hotovostní pohyby jsou ve stejném seznamu, ale opravují se na vlastní stránce (docs/cash.md).

Řádek rozlišuje čekání, probíhající uložení, potvrzené uložení a neuloženou chybu (společný indikátor Ukládám… / Uloženo / Neuloženo, viz docs/ui.md). Zelené oznámení (společný toast vpravo dole) přijde až po platném potvrzení serveru; zmizí po pěti sekundách, při najetí nebo fokusu se čas pozastaví. Chybu je nutné zavřít ručně; zavření oznámení neodstraní chybový stav řádku. Oznámení neberou fokus, tlačítko Zavřít funguje z klávesnice; Escape zavírá pouze oznámení, uvnitř kterého je fokus.

Výpis se nepřenačítá: filtry, stránka, fokus a scroll zůstávají. Řádek může po úpravě přestat odpovídat filtru, přesto zůstává viditelný do obnovení. Historická archivovaná kategorie má vlastní vybranou volbu. Nově vybrat lze pouze aktivní hodnotu. Bez JavaScriptu jsou editační pole vypnutá a stránka to vysvětluje.

Každý řádek má nezávislou frontu a nejvýš jeden probíhající požadavek. Novější volba zůstává ve formuláři i při starší odpovědi. Po přerušení spojení uživatel volí Zkusit znovu: nejprve se vyřeší původní pokus, až potom se odešle případná novější volba. Při konfliktu, vypršení přihlášení či oprávnění je nutné obnovit stránku a porovnat aktuální stav. Automatické převzetí cizího stavu ani opakování s novým klíčem se nekoná. Prohlížeč varuje před odchodem s neuloženou či nepotvrzenou volbou; stránka chrání i vlastní odkazy a odesílání filtrů. Obnova z historie porovnává obnovené volby s potvrzeným stavem. Prohlížeč může systémové varování při ukončení procesu nebo na mobilu potlačit; volby se neukládají do localStorage.

## HTTP a souběh

`POST /t/:tenantId/pohyby/:id/ulozit` přijímá nejvýš 8 KiB JSON a vyžaduje stejný explicitní Origin, session aktuálního vlastníka a shodný očekávaný user ID. Body má přesně `requestId`, `userId`, `base` a `patch`. `base` obsahuje kategorii, historický sloupec `person_id`, typ, classified_by, rule_id a recurrence (tvar snapshotu i hash receiptů zůstávají kvůli kompatibilitě); `patch` obsahuje pouze změněné `category_id`. Patch s `person_id` (starší otevřená stránka) se odmítne HTTP 400 s vysvětlením, že osobu určuje vlastník účtu; nic se nezapíše ani neuloží receipt. Měny, částky a bankovní údaje nejsou zapisovatelné. Odvozený typ a provenance se nastaví na serveru podle nynějšího modelu kategorií. Nová kategorie musí sedět ke znaménku částky podle `categories.direction` (RFIN-52, viz docs/categories.md); jinak HTTP 400 s vysvětlením a bez zápisu i receiptu. Výběr v řádku nabízí jen použitelné kategorie, současná nesedící hodnota zůstane vybraná s označením „nesedí ke směru“ a jinou editací se nemaže. Řádek kategorie je součástí CAS snapshotu včetně `direction`.

Původní stav klienta a aktuální aktivita vybraných referencí se kontrolují uvnitř stejné atomické D1 dávky jako aktuální vlastník/disabled, change set, audit, odvozené učení a receipt. Nesouvisející systémový přepočet na CZK zůstane zachovaný. Kolidující úprava jiné klasifikační dimenze vrací 409. Nezměněná volba se v UI neodesílá; externí no-op uloží pouze receipt, bez změnové sady, auditu nebo učení. Počet potvrzení návrhu pravidla stále vyžaduje různé pohyby; osoba se neučí. Undo zahrnuje interní naučenou evidenci stejně jako ostatní UI opravy.

Receipty jsou v nové tenantové tabulce `transaction_save_receipts`, nejvýš 2000 na uživatele a rodinu. Klíč UUIDv7 nese čas v prvních 48 bitech, který server přijme pouze do jedné hodiny a nejvýše 60 sekund do budoucnosti. Prohlížeč zohledňuje čas serveru z SSR. D1 znovu ověří stáří klíče při commitu. Čas je součástí identity klíče: změna časové části je jiný požadavek. Není to autorizační token.

Receipt váže klíč na uživatele, rodinu, pohyb a hash kanonického původního stavu/patche, ukládá potvrzenou klasifikaci a ID sady. Ve stejné dávce se mažou pouze receipty rodiny starší než 24 hodin; při nečinnosti mohou zůstat déle. Replay vždy znovu vyžaduje aktuální oprávnění. Opakování shodného klíče/payloadu vrací uložený výsledek a také současnou klasifikaci, bez nového auditu/učení. Jiný payload se stejným klíčem je konflikt. Souběžné shodné pokusy se po neúspěšné dávce ověřují přes uložený receipt. Ostatní selhání se automaticky neopakují; explicitní retry zachová původní klíč i base.

Commit → undo → replay vrátí historicky uloženou a odlišnou současnou klasifikaci; klient vyžádá porovnání, nikdy ji znovu automaticky neprovede. Po odstranění starého receiptu už jeho původní klíč server odmítne kvůli stáří. Není zaručeno doručení odpovědi ani neomezené exactly-once chování. Nová výslovná volba s novým klíčem je nová oprava. Session či HTML odpověď nikdy neznamená potvrzené uložení; klient vyžaduje JSON, `ok:true`, shodný request ID a úplnou klasifikaci.

## Tagy (RFIN-53)

`POST /t/:tenantId/pohyby/:id/tagy` používá stejný kontrakt: nejvýš 8 KiB JSON, explicitní stejný Origin, aktuální
vlastník, očekávaný user ID a UUIDv7 `requestId` se stejnou časovou kontrolou. Body má přesně `requestId`, `userId`,
`base` a `patch`, kde `base` i `patch` jsou `{tag_ids: [...]}` (seřazená množina, bez duplicit, nejvýš 20). Server
porovná `base` s aktuální množinou tagů pohybu (jinak 409 s `current`), nově přidané tagy musí existovat v rodině a
nebýt archivované (jinak 400) a z rozdílu vytvoří vložení/smazání řádků `transaction_tags`. Ve stejné D1 dávce jsou
guard aktuálního vlastníka, CAS celé množiny tagů (počet i členství), snapshot `archived = 0` přidaných tagů, sada
„Úprava tagů pohybu“ s auditem a receipt v `transaction_save_receipts` (hash obsahuje doménu `tags`, takže klíč
nelze zaměnit s uložením kategorie). Kategorie, typ, provenance ani učení se nemění. Replay, limit receiptů a
chování klienta (fronta na řádek, Zkusit znovu, Obnovit a porovnat, varování při odchodu) jsou stejné jako u
kategorie; klientský model porovnává množiny hodnotou. Undo vazeb nabízí stránka Tagy. Detail v docs/tags.md.

## Rozdělené pohyby (RFIN-62)

Kategorii pohybu, který má uložené rozdělení na části, autosave neuloží: server vrátí 409 se současnou klasifikací
a vysvětlením, že se kategorie mění v editoru rozdělení (nebo se rozdělení nejdřív zruší). Totéž platí pro
formulář kategorie i MCP `classify_transaction`; `plan()` změnu kategorie či typu rozděleného pohybu odmítne pro
každého zapisovatele. Řádek rozděleného pohybu v Pohybech výběr kategorie nenabízí. Detail v docs/splits.md.

## Migrace a provoz

`0017_transaction_autosave.sql` pouze přidává receipt tabulku, index stáří a limitující trigger. Existující pohyby, audit, pravidla ani jejich hodnoty nepřepisuje, není potřeba backfill. Tenant/user delete odstraní provozní receipty kaskádou. Před nasazením ověřit, že namespace nekoliduje s vlastními objekty; migrace se nasadí před novým Workerem. Záloha zahrnuje receipty stejným mechanismem jako ostatní tenantové tabulky. Při návratu ke staršímu Workeru tato aditivní tabulka nevadí, ale otevřená nová stránka přestane ukládat a bude potřebovat obnovení. Obnova databáze má stejné existující omezení pro OAuth jako ostatní restore a neprovádí se automaticky kvůli autosave.
