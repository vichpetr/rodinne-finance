# Katalog kategorií

Pohyb má jednu hlavní kategorii nebo žádnou. `/t/:tenantId/kategorie` umožní vlastníkovi připravit aktivní katalog (strom do 5 úrovní) a výslovné mapování původní → cílová kategorie. Samotné vytvoření návrhu nic nepřesune. Skutečné rodinné názvy a mapování jsou soukromá data, ne seed ani deploy-time migrace.

## Strom kategorií a jednotlivé úpravy (RFIN-54)

`/t/:tenantId/kategorie` je strom kategorií po druzích (výdaje, příjmy, převody, investice) s počtem pohybů a součtem v Kč za 12 měsíců (rodič ukazuje součet včetně podkategorií). Vlastník tu dělá jednotlivé úpravy: přejmenování v řádku, přesun pod jinou kategorii stejného druhu, novou kategorii a smazání. Smazání kategorie s pohyby se zeptá na cílovou kategorii stejného druhu nebo „bez kategorie“; podkategorie se posunou o úroveň výš. Smazaná kategorie se archivuje (kvůli auditu a vrácení), prázdné archivované kategorie se ve stromu neukazují.

Přejmenování a přesun (změna nadřazené kategorie) mění jen jeden řádek `categories`; pohyby i pravidla odkazují na kategorii přes ID. Proto jsou jednou okamžitě provedenou auditovanou sadou (`applyChanges`, `source: ui`, jediná operace `update categories` s `name` nebo `parent_id`), ne katalogovým návrhem. Server ověří totéž co katalog: název po NFKC normalizaci neprázdný (nejvýš 200 znaků) a unikátní bez rozlišení velikosti písmen mezi aktivními kategoriemi pod stejným rodičem (v kořeni napříč druhy), shoda se smazanou (archivovanou) sestrou pod stejným rodičem se odmítne kvůli DB unikátnosti; rodič musí být aktivní kategorie stejného druhu, ne ona sama ani její podkategorie, a strom nesmí mít víc než 5 úrovní. Archivovanou kategorii upravit nejde. Ve stejné D1 dávce jsou guard aktuálního vlastníka a otisk struktury celého katalogu (ID, rodič, název, druh, archivace), takže souběžná změna stromu úpravu odmítne. Uložení beze změny sadu nevytvoří. Změna řádku zvýší katalogový revision (triggery migrace 0020), takže pending katalogový návrh vytvořený dřív už nejde provést; dokud nějaký pending katalogový návrh čeká, rychlé úpravy se odmítnou jako dosud. „Vrátit“ u přímé sady ověří, že kategorie má pořád hodnotu po úpravě, zkontroluje vrácení stejnými pravidly a provede `revertChangeSet` (sada `source: system`) se stejným guardem struktury. Starší přejmenování a přesuny provedené katalogovým návrhem se dál vracejí čerstvou katalogovou inverse sadou.

Nová kategorie a smazání (přemapuje pohyby a pravidla) dál sestaví celý aktuální katalog s jedinou změnou a projdou `proposeCatalog` → `applyProposed` jako hromadná přestavba, tedy s neměnným review, guardy a auditem. Odeslání formuláře vlastníkem je výslovné potvrzení konkrétní úpravy, proto se návrh hned provede. Když apply selže, server zjistí stav sady: provedená sada je úspěch, pending návrh zkusí až třikrát odmítnout. Pokud ani to nejde, vlastník dostane čitelnou chybu, že návrh zůstal v „Ke schválení“ a má ho tam odmítnout. Ostatní selhání se zobrazí jako srozumitelná chyba (409), ne jako HTTP 500. Hromadná přestavba (mapování dnešní kategorie → kam patří po přestavbě) zůstává na `/kategorie/hromadne`.

## Rozhodnutí a význam

Aktivní cíl má stabilní ID, název, dosavadní účetní `kind` a pořadí. Název se normalizuje NFKC, oříznutím a sjednocením mezer; unikátnost cílových názvů se kontroluje i bez rozlišení velikosti písmen. Není to automatické významové slučování: rozdílné druhy se sloučit nesmějí a každý zdroj musí být výslovně pokrytý. Existující aktivní cíl mapuje sám na sebe; řetězce a cykly v mapování jsou odmítnuté. Cíle tvoří strom: každý má volitelně jeden `parentId`, a to jiný aktivní cíl stejného druhu. Cykly a hloubka nad 5 úrovní se odmítnou a název musí být unikátní pod stejným rodičem. Archivovaná podkategorie, jejíž název by pod stejným rodičem kolidoval s cílem, se přesune do kořene a undo ji vrátí. UI, náhled i MCP `list_categories` ukazují celou cestu „Nadřazená › … › Kategorie“. Zdrojové kategorie se nemažou, pouze archivují po přesměrování operativních referencí.

Archivované kategorie nejsou implicitní „Bez kategorie“. Web je zobrazí samostatně pouze ke čtení a běžný rename zachová jejich historické self-mapování i přiřazení. Výslovné přemapování historie lze navrhnout přes MCP. Existující archivované ID se nestává novým aktivním cílem; pro nový cíl se použije nové ID. Parent vazba historické kategorie se mění jen při výslovném přemapování jejího parent aliasu, jinak zůstane. Historické přiřazení je čitelné i v Pohybech a jejich filtru; při nesouvisející editaci se zachová vybraná archivovaná option. Nové přiřazení archivované/neexistující kategorie odmítne server i DB. Staré pravidlo s takovým odkazem se při klasifikaci přeskočí, nezahodí bankovní import.

Normalizace mění v bankovních i hotovostních řádcích **jen category_id**. Částka, měna, datum, účet, osoba, typ, pravidelnost, provenance, aktualizační datum, VS, párování a ID zůstávají. `bank_category` je původní bankovní text a nepřepisuje se. `rules.actions.categoryId` a `rule_suggestions.actions.categoryId` se mění strukturovaně, ostatní podmínky/akce, priority, enabled a learned zůstávají. Null cíl odstraní jen kategorii; rule/suggestion bez jediné zbývající akce se odmítne. Historické audit/review JSON se nepřepisují.

Refundace zůstává podepsaná a původní typy převodů, investic a mimořádných pohybů se nemění. Tagy ani deduplikace plateb nejsou součástí katalogu.

## Použitelnost podle směru (RFIN-52)

`categories.direction` je `income` (příjem), `expense` (výdaj) nebo `both` (obojí). Je to samostatná vlastnost: není to účetní `kind` ani `transactions.type`. Kladná částka smí dostat kategorii income/both, záporná expense/both, nulová jen both; „Bez kategorie“ je vždy možné. Jediná implementace je `categoryFitsAmount` (a SQL `fitsSql`) v `src/category-direction.ts`.

- Migrace 0021 je expand: sloupec `NOT NULL DEFAULT 'both'` s CHECK, **bez backfillu** a bez odhadu podle názvu či kind (v reálných datech existují kategorie s oběma znaménky). Skutečné nastavení dělá vlastník.
- Vlastník mění použitelnost na `/t/:tenantId/kategorie` v sekci „Použitelnost podle směru“. U každé aktivní kategorie vidí počet kladných a záporných bankovních pohybů; kategorie s oběma znaménky je zvýrazněná. Uložení je jedna auditovaná sada změn (`source: ui`) s CAS na původní hodnotu; posledních pět změn lze vrátit (`revertChangeSet`). Změna nepřesouvá existující přiřazení ani nemění částky či typy a zvýší katalogový revision, takže dosavadní pending katalogový náhled je třeba vytvořit znovu.
- Výpis pohybů nabízí v řádku jen použitelné kategorie. Současná nesedící kategorie zůstane vybraná s označením „(nesedí ke směru)“ a upozorněním; filtr Kategorie → „kategorie nesedí ke směru“ je najde. Nesouvisející editace hodnotu zachová.
- Nové přiřazení nesedící kategorie odmítne formulář i autosave (HTTP 400), `applyChanges`/`plan` (`CategoryDirectionError`) i guard ve stejné D1 dávce pro souběžnou změnu směru. Undo dřívější sady historickou hodnotu obnovit smí.
- Pravidla: při zařazování se nesedící kategorie pravidla nepřiřadí, ostatní akce se použijí podle stávajícího skládání, pohyb zůstane nezařazený a import neselže. Totéž párování vlastních převodů u kategorie z `category_roles`. Naučený návrh, jehož kategorie už nesedí k jeho směru, nejde potvrdit; nové návrhy vznikají jen z povolených oprav.
- MCP: viz docs/mcp.md (RFIN-52). Pravidlo je kompatibilní, když jeho podmínky `direction`/`amountMin`/`amountMax` připouštějí aspoň jednu vhodnou částku.
- Stránka Pravidla (RFIN-58, docs/ui.md) zakládá a upravuje pravidla stejnou logikou jako MCP, takže kategorii proti směru odmítne stejnou chybou.
- `typeForCategory` dál odvozuje typ jen z `kind`: vratka v kategorii výdaje s `both` zůstává výdajem; převody, investice a mimořádné pohyby nepadají do běžných příjmů/výdajů.
- Katalog direction přenáší beze změny: `get_category_catalog` ho vrací spolu s počty znamének, normalizace ho nemění a nová kategorie z katalogu má `both`. Sloučení do cíle s užší použitelností se neodmítá; přesunuté nesedící pohyby jsou pak dohledatelné filtrem. Katalogové undo směr neporovnává ani neobnovuje.
- Záloha exportuje celé řádky, takže direction obsahuje; JSON restore ho obnoví. Rollback na starší Worker po nastavení direction je funkčně bezpečný jen v tom, že starý kód sloupec ignoruje (default zůstává platný), ale přestane omezení vynucovat; nová nesedící přiřazení pak najde filtr po návratu nové verze.

## Výjimka z pravidla jednorázových plateb (RFIN-21)

`categories.recurrence_exempt` nastavuje vlastník na stránce Pravidelné platby (auditovaná sada `ui`, CAS, undo).
Katalog ji stejně jako `direction` přenáší beze změny, neporovnává ji při inverse a neobnovuje; nová kategorie z
katalogu ji nemá. Význam v docs/recurrence.md.

## Naučené návrhy a převody

Learned identita je canonical hash tenant+conditions/actions. Když se změní kategorie akce, learned suggestion se auditovaně přesune na nový canonical ID; odkaz na existující learned rule zůstane. Evidence, stav, rule_id a čas původního návrhu se zachovají. Změny katalogu samy **nespouštějí učení**, přesto mají skutečný auditní source ui/mcp. Rozhoduje pevná serverová policy, nikoli klientský boolean.

Dvě pending definice, které se po sjednocení shodují a nemají předchozí rule_id ani nedoložené potvrzení, se sloučí pod canonical ID s množinovým sjednocením nezávislých transaction IDs. Pokud canonical řádek už existuje, upraví se a odstraní se jen ostatní. Catalog merge je neakceptuje automaticky. Původní řádky zůstávají v auditu a inverse je obnoví. Odlišná rozhodnutí accepted/rejected, neslučitelné důkazy, sloučené důkazy delší než 65 536 znaků (inverse by je nepřečetla) nebo jiná ID kolize se výslovně odmítnou; vlastník musí nejprve rozhodnout jednotlivé návrhy nebo změnit mapování. Žádné tiché zahození dřívějšího odmítnutí. Další ruční korekce používá stejnou canonical identitu jako před normalizací.

Před změnou se zachytí dosavadní volba kategorií vlastních sledovaných/nesledovaných převodů. `category_roles` pak drží výslovné ID místo opakovaného odhadu z přejmenovaných názvů. Původně odlišné role nelze sloučit ani zahodit; záznamy s oběma null se nevytvářejí, aby zůstalo možné pozdější založení převodové kategorie. Pairing zachová tenant_transfer a extraordinary. Tato změna neopravuje ostatní pravidla bankovního párování.

## Bounded návrh a audit

Návrh zachytí tenantový revision **před všemi čteními**. Triggery ho mění při operativních zápisech categories, category_roles, transactions, cash_entries, rules a rule_suggestions. Návrhový D1 batch ověří current-owner/disabled, epoch a řádkové snapshoty, vloží immutable change_set, zmrazí konkrétní bank/cash ID+before/after/context a uzavře je sealem. Neexistuje viditelný proposed set s nedokončeným stagingem. Pozdější INSERT/UPDATE do uzavřených řádků odmítnou triggery.

Limity:

- Nejvýš 200 současných i 200 cílových kategorií, 300 souvisejících rules a 100 souvisejících suggestions. Načítají se změněné reference a možné definicové kolize, nikoli nesouvisející suggestion historie. Překročení pojmenuje konkrétní mez, nepoužije LIMIT podmnožinu.
- Nejvýš 500 řídicích operací a dosavadních 1 500 000 UTF-8 bajtů operations+review. Globální klasifikační limit 500 se nezvyšuje. Bank/cash přesuny jsou setové SQL, nikoli desetitisíce Operation/JS objektů.
- Nejvýš **50 000 bankovních+hotovostních referencí dohromady**. 50 001 odmítne celý návrh před stagingem.
- Kontext má nejvýš **4 KiB na řádek a 10 MiB v součtu**. ID pohybu nejvýš 160 znaků. Kontext a zmrazená ID dohromady nejvýš **16 MiB**. SQL agregáty počítají skutečné UTF-8 bajty před vytvořením sady; totéž se kontroluje při uzavření/apply a z auditového zdroje při inverse. Počet 50 000 platí současně s byte limity, nikoli místo nich.
- Celý finanční inventář nejvýš 200 000 bank/cash řádků a 2 000 skupin. Jednotlivé peněžní vstupy musí být integer v bezpečném JS rozsahu, i když by se později vyrušily. SQL integer SUM se převádí na přesný text, další slučování používá BigInt. Příliš velký SQLite signed64 výsledek se odmítne. Nevzniká Float ani FX odhad.
- Atomicky nejvýš **jeden pending katalog na rodinu**. Vlastník starý návrh výslovně odmítne před novým.

Apply má unconditional status/current-owner/epoch/row/seal/count/byte guardy ve stejném D1 batchi s auditem. INSERT SELECT audit i UPDATE používají stejný frozen selector. Nová tx/cash/rule/suggestion/child/role mezi náhledem a potvrzením odmítne celý zastaralý plán. Není plošný retry. Serverový execution marker existuje jen uvnitř této dávky a umožňuje přesně obnovit i historické archivované hodnoty. Po jeho odstranění se znovu ověří všech šest druhů referencí na nově archivované/odstraněné kategorie a přesné finanční skupiny; chyba vrací status, audit, marker, staging cleanup i všechny přesuny.

## Náhled, čtení a potvrzení

Webový náhled zobrazuje old→new, počty, přesné podepsané částky s měnou po typech, výsledné skupiny a konkrétní zmrazené řádky. Měny se nikdy nesčítají. Dlouhé názvy jsou celé dostupné v posuvných/fokusovatelných blocích; tabulky mají vlastní vodorovný posuv. Technické detaily jsou sekundární. Všechny názvy jsou escapované.

MCP používá společný OAuth/scope/current-membership/module wrapper a maskování před clipem. Doménové nástroje mají uzavřená schémata, klient neposílá tenant, SQL/table, source, autora, policy, learned ani evidence. Zapisuje pouze aktuální vlastník; inventář/náhled je také jen pro vlastníka.

- `get_category_catalog {limit?,offset?}`: paginovaný aktuální katalog/počty a nativní baseline. Živý výpis, nikoli immutable návrh.
- `propose_category_catalog {reason,categories:[{id,name,kind,sort}],mapping:[{sourceId,targetId}]}`: vytvoří neměnný konkrétní návrh; null target odstraní jen kategorii. V prázdné rodině lze výslovně vytvořit nový katalog s prázdným mapping, nikdy se nic nekopíruje automaticky z jiné rodiny.
- `get_change_set` / `list_change_sets` rozpoznají pevnou catalog policy. Catalog mapping/baseline/expected mají stejné limit/offset stránkování jako regular operace; klient musí zobrazit celý relevantní rozsah, ne jen první řádek návrhu. Nativní `amountMinorText` je přesný serverový text nejmenších jednotek, ale MCP výstup je maskovaný display-only; redigovaný finanční text není použitelný k výpočtu. Owner SSR a serverové kontroly pracují s původními hodnotami.
- `list_category_catalog_references {changeSetId,limit?,afterRow?}`: keyset stránkování všech zmrazených bank/cash ID, ne offset omezený na 10 000. Vrací nextCursor s číselným `afterRow`, který maskování nezmění a pošle se beze změny. Kontext nemá raw bank JSON ani R2 klíče. Před apply pochází z uzavřeného stagingu, po apply z append-only auditu.
- `apply_changes` nebo výslovné SSR tlačítko v úplném katalogovém náhledu provede konkrétní sadu až po kontrole a potvrzení uživatelem. Obecná stránka `/zmeny/:id` je pro katalog jen ke čtení a rozhodnutí přesměruje do úplného náhledu. OAuth souhlas, zadání mapování ani modelový boolean nejsou souhlas s přesunem dat.

## Čerstvý inverse a změny od náhledu

`propose_category_catalog_undo {changeSetId}` připraví novou konkrétní proposed inverse sadu, která vyžaduje **další výslovné potvrzení**. Stejně se chová katalogové `revert_changes`, které vrací proposedRevertId a původní sadu zatím nemění. Generický revertChangeSet katalog vždy odmítne, aby nikdy nenačítal 50 000 auditních řádků do JS ani nezpřístupnil obecné import undo.

Inverse se skládá setově z trvalého auditu. Zkontroluje původní after hodnoty, kontext bank/cash řádků a nové závislosti cíle ve všech šesti entitách. Očekávané finance počítá z CURRENT totals minus frozen after plus frozen before; nesouvisející pozdější nezařazený import se zachová. Konfliktní editace nebo nová závislost na odstraněném/archivovaném cíli vrácení odmítne. Návrh inverse má nový epoch/seal a při pozdější změně opět celý fail-closed. Původní sada dostane reverted až po úspěšném schválení inverse. Undo obnoví původní kategorie/hierarchii/archive i rule/suggestion identity a důkazy, bez dalšího učení.

Starší immutable classification návrh může po katalogové změně bezpečně odmítnout apply/undo kvůli změněnému kategorickému kontextu. Historie se neaktualizuje „na dnešní data“; je třeba nový konkrétní návrh. Bezpečné jiné operace mohou pokračovat, pokud jejich skutečný původní kontext zůstává splněný.

## Ephemeral lifecycle, záloha a nasazení

Staging je dočasný. Odmítnutí odstraní jeho řádky atomicky se změnou statusu. Úspěšný apply vloží plný frozen kontext do append-only money auditu a v témže batchi odstraní staging; malý seal header může zůstat. Applied detail a fresh inverse používají pouze audit. Nehromadí se trvalá duplicitní 50k kontextová kopie pro každý rejected/applied plán.

Noční backup explicitně vynechává **jen nové ephemeral category_catalog_rows a category_catalog_seals** (vedle dosavadních sessions/migration metadata). Applied audit a katalog/role se zálohují. Po JSON restore je pending katalog **vždy neaplikovatelný**, i rename-only s nula bank řádky: povinný seal chybí. Owner dostane čitelný pokyn explicitně odmítnout starý návrh a vytvořit nový z aktuálního stavu. Immutable review zůstává beze změny. Applied detail/inverse funguje po odstranění stagingu i obnově auditových dat. Backup komprimuje každou tabulku po stránkách, takže v paměti drží jen jednu stránku a gzip výstup; hromadné auditní řádky katalogu důvod neopakují, ten je jednou v popisu sady.

Obnova ze zálohy: guardy aktivních kategorií by odmítly historická přiřazení archivovaných kategorií. Operátor proto před importem tenantových řádků vloží `INSERT INTO category_catalog_restore(tenant_id) VALUES(…)` a po dokončení importu řádek smaže. Aplikace do této tabulky nikdy nezapisuje a backup ji vynechává.

Migrace 0020 je expand: technický revision counter, explicitní role, ephemeral staging/seal/execution a triggery. Není skutečný katalogový backfill. Tenant FK/cascades a NOT NULL zůstávají; tenant deletion odstraní jeho technická data bez ovlivnění druhé rodiny. Před nasazením koordinátor ověří aktuální preconditions a bod obnovy. [D1 limity](https://developers.cloudflare.com/d1/platform/limits/) platí pro každý statement i celý batch; testy používají setové operace pod limitem 100 bindů/100 KB SQL a celého 30s batch. Lokální test není náhrada skutečného vzdáleného D1 měření na syntetických datech.

Po skutečném catalog apply **nelze považovat aditivní schéma za automaticky bezpečný rollback starého Workeru**: ten ignoruje explicitní category_roles a podle přejmenovaných názvů může zvolit jinou pairing kategorii. Návrat vyžaduje kompatibilní schválený catalog inverse před starým Workerem nebo koordinovanou ověřenou obnovu dat/kódu. Žádná automatická down migrace či plošný restore. D1 Time Travel/JSON restore musí respektovat stávající OAuth caveat: starý D1 stav může obnovit zrušená připojení vůči KV; koordinátor řeší nové KV/nový souhlas podle existujícího MCP provozního kontraktu. Samotný tento katalog neprovádí produkční obnovu ani rotaci credentials.
