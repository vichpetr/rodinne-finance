# Přehledy dostupných pohybů

`/t/:tenantId/prehledy` vyžaduje čtení modulu pohybů. Výchozí měsíc je aktuální měsíc v Europe/Prague. Filtry od/do zahrnují celé kalendářní měsíce, účet a osobu podle společného `PERSON_SQL`: aktuální vlastník účtu (historický `transactions.person_id` se ignoruje; „Vlastník účtu neznámý“ = účet bez vlastníka). Změna vlastníka účtu se projeví zpětně ve všech obdobích. Neaktivní osoby a archivované kategorie zůstávají čitelné. Použitelnost kategorií podle směru je samostatná práce.

Výběr musí mít 1–240 měsíců ve vzestupném pořadí, roky 0002–9999. Neplatný rozsah vrací českou chybu HTTP 400. Srovnání obsahuje stejné kalendářní měsíce o rok dříve, se stejným účtem a osobou. Rozsah předchozího období může začínat rokem 0001. Hranice dne je včetně; navazující výpis pohybů zachová i konec dne s časem. Tabulka celých dostupných roků je samostatný rozsah se stejným účtem a osobou, po 20 řádcích, nezávislý na vybraných měsících. Není náhradou meziročního srovnání a aktuální rok může být neúplný.

Příjmy, výdaje, investice a mimořádné pohyby vycházejí z typu pohybu. Vlastní převody a převody mezi rodinami nepatří do běžných příjmů a výdajů. Předběžné alerty zůstávají zahrnuté. Bilance je podepsaný součet příjmů a výdajů; výdaje a investice se zobrazují s obráceným znaménkem. Čistá vratka je záporný výdaj, storno příjmu je záporný příjem. Kategorie používají přesný typový drilldown, aby sdílená kategorie nepřimíchala jiný typ pohybu. Odkazy zachovávají období, účet a osobu; výběr jiné osoby nahradí pouze osobní filtr.

Peníze jsou celé haléře, zobrazení zachovává haléře. Jen měsíční průměry se zaokrouhlují na nejbližší haléř (polovina od nuly); procenta jsou orientační s jedním desetinným místem. Vratky mohou vytvořit záporný podíl či podíl nad 100 %. Jednotlivé peněžní vstupy i zobrazené agregáty musí být bezpečná celá čísla JavaScriptu. Přesná celočíselná aritmetika zachovává haléře i při rušení velkých hodnot; nepodporované vstupy či přetečení SQL/součtů vedou k HTTP 422 bez částek. Příliš velký rozdíl mezi obdobími se samostatně označí jako nezobrazitelný.

Graf po měsících skládá investice (zelená) do jednoho sloupce nad výdaje, aby šlo porovnat příjmy s tím, co se utratilo a co se odložilo. Je to jen zobrazení: investice nevstupují do výdajů, bilance ani míry úspor. Měsíc, kdy se z investic čistě vybralo, má zelenou část pod osou.

Přepočet do Kč používá uložené `amount_czk`, jinak původní částku u CZK. Cizí měna bez přepočtu není nula: příslušný součet, bilance a měsíční průměr jsou označené jako známý mezisoučet. Grafy ukazují pouze známé částky; dostupné hodnoty a chybějící přepočty jsou také v měsíční tabulce. Míra úspor se nevyčísluje při chybějícím přepočtu příjmu/výdaje, chybějícím typu nebo nekladném příjmu. Meziroční rozdíl se nevyčísluje při neúplném příslušném typu, neurčených typech nebo prázdném období. Ani jinak nejde o potvrzení úplné historie.

## Rozdělené pohyby (RFIN-62)

Platně rozdělený pohyb (docs/splits.md) vstupuje do `LEDGER_SQL` po částech: každá část nese svou kategorii a
podepsanou částku, Kč se dělí z `amount_czk` pohybu rozdílem zaokrouhlených kumulativních podílů (součet částí je
přesně Kč pohybu). Typ pohybu se rozdělením nemění, takže příjmy, výdaje a bilance zůstanou stejné; mění se jen
rozložení do kategorií včetně stromu. Počty pohybů se počítají `count(DISTINCT id)`, rozdělený pohyb je jeden.
Neplatný rozpad (součet nesedí, např. po opravě částky) se ignoruje a pohyb se počítá celý ve své kategorii.

## Kategorie jako strom (RFIN-61)

Tabulky „Výdaje/Příjmy podle kategorií“ ukazují strom katalogu (nejvýš 5 úrovní, docs/categories.md). Kořenový řádek nese součet celé větve: pohyby přímo v kategorii i ve všech podkategoriích; pohyb se na každé úrovni započte právě jednou (uzávěr předků `CATEGORY_CLOSURE_CTE` v `apps/web/src/category-tree.ts` s `DISTINCT`). Rozbalení je SSR `<details>` (výchozí sbalené) bez JavaScriptu; uvnitř je řádek „Přímo v kategorii …“ (jen pohyby přímo v rodiči) a podkategorie se součty svých větví, takže přímé pohyby + podkategorie = rodič. Pohyby se čtou dál přes `LEDGER_SQL` (hotovost podle stejných pravidel, nic dvakrát). Archivované kategorie zůstávají pod svou nadřazenou s poznámkou „(archivovaná)“. Neznámý přepočet měny zůstává známým mezisoučtem i v součtu větve, nikdy nulou. Sloupec „Stejné měsíce loni“ je součet téže větve za stejné kalendářní měsíce o rok dříve se stejným účtem, osobou a typem; kategorie s pohyby jen v jednom z obou období se zobrazí také. Období se mohou překrývat (výběr delší než 12 měsíců), proto se počítají odděleně (`UNION ALL`).

Odkaz z rodiče vede na Pohyby s `kategorie=<id>&podkategorie=1` (zaškrtávátko „včetně podkategorií“), z listu a z řádku „Přímo v kategorii“ jen na `kategorie=<id>`. Filtr podkategorií používá `subtreeSql`, stejnou podmínku pro bankovní pohyby i hotovost, pro výpis, počet i součty. Strom se chrání proti cyklu nebo poškozeným datům: rekurze má mez 10 úrovní a kategorie, kterou nejde dosáhnout z kořene (cyklus), se ukáže samostatně jen se svými přímými pohyby, takže se nic nezapočte dvakrát. Bez kategorie a neznámá kategorie jsou samostatné kořenové řádky.

Chybějící typ a kategorie mají samostatné počty a odkazy. Určený typ bez kategorie v součtech zůstává; pohyb bez typu do typových součtů nevstupuje. Přesný filtr `typ=bez` na výpisu vybírá chybějící typ, `kategorie=bez` chybějící kategorii; platné hodnoty `typ` dále vybírají konkrétní existující typ pohybu.

Stav zdroje vychází ze společného `RECONCILIATION_SQL`. Navázání na výpis znamená pouze vazbu, nikoli novou kontrolu všech zůstatků nebo přítomnosti všech výpisů. Čekající alert a nespárovaný alert po pokrytí výpisem jsou předběžné; starší pohyb bez vazby má neprokázaný zdrojový stav a není automaticky předběžný ani potvrzený. Zdrojové počty zahrnují všechny filtrované pohyby včetně převodů a chybějících typů. Úplnost přepočtů a stav zdrojů jsou oddělené informace. Měsíc bez dostupných pohybů není důkaz nulové aktivity; očekávaná četnost výpisů se neodhaduje.

Agregace, seznamy účtů a osob se načítají v jedné readonly D1 batch přes `TenantScope`. Další navigace čte aktuální data, nejde o trvale zmrazený report. Společný SQL výběr peněžních bucketů a zdrojových počtů sdílí UI s MCP; veřejný MCP kontrakt se nemění. Žádná migrace, nový binding ani secret není potřeba. Ověření skutečné úplnosti soukromé historie a nastavení očekávaných výpisů zůstává samostatná provozní práce.

Tabulky ponechávají čitelnou šířku identity a posouvají se uvnitř obalu. Dlouhé názvy se zalamují v omezeném posouvatelném poli. Řádkové stavy jsou kompaktní počty; jejich společný význam je vysvětlen jednou nad grafy. Osy malých částek používají Kč nebo haléře, větších částek tisíce a miliony, bez falešné záporné nuly. Prázdné období má nulové počty, nikoli neznámý počet.

Na úzkém displeji se graf posouvá vodorovně uvnitř vlastního obalu, aby popisky os zůstaly čitelné. Oblast grafu lze zaměřit i klávesnicí; stránka se kvůli šířce grafu neroztahuje.
