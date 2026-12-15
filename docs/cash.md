# Evidence hotovosti (RFIN-22)

Stránka `/t/:tenantId/hotovost` (`apps/web/src/cash/`, menu Transakce › Hotovost). Číst smí každý s
`transactions:read` (vlastník, člen, host s modulem pohybů; host bez něj 403 a položku v menu nevidí). Zapisuje jen
aktuální vlastník. Žádná externí AI, žádné nové přihlašování ani secret.

## Zápis jednou větou

1. Vlastník napíše větu (např. „Jana 250 Kč zmrzlina“, „včera Petr 1 200 Kč nákup na trhu“, „+500 Kč prodej kola
   Jana“, „kapesné pro Aničku od Petra 200 Kč“) a volitelně datum. `GET ?veta=&datum=` jen ukáže náhled, nic nezapíše.
2. Náhled ukáže typ, částku, osobu (u předání dárce a příjemce), účel a datum, nebo seznam konkrétních českých chyb.
   Vlastník zvolí kategorii (výchozí je kategorie posledního záznamu se stejným účelem) a u výdaje případný výběr
   z bankomatu.
3. `POST /hotovost` větu rozloží znovu a porovná výsledek s otiskem z náhledu (`ocekavano`); liší-li se (změnily se
   osoby, datum), nic neuloží a pošle zpět na náhled.

Rozklad (`cash/parse.ts`, čistá funkce, testy v `test/cash-parse.test.ts`):

- **Částka**: právě jedna. Číslo s měnou před ní nebo za ní (`Kč`, `Kc`, `CZK`, `korun`, `,-`, `EUR`, `€`, `USD`, `$`, `GBP`, `£`; např. „$20“, „EUR 20“, „20 €“) má přednost před
  ostatními čísly („3 rohlíky 45 Kč“ → 45 Kč, účel „3 rohlíky“). Bez měny smí být ve větě jen jedno číslo, jinak chyba.
  Desetinná čárka i tečka s 1–2 místy (99,90 = 99.90 = 9990 haléřů). Mezera jako oddělovač tisíců jen s měnou
  („1 200 Kč“); „1 200“ bez měny je nejednoznačné. Tři číslice za tečkou/čárkou („1.500“) jsou nejednoznačné.
  Nula, víc než 2 desetinná místa a víc než 10 000 000 jsou chyby. Nezlomitelné mezery se berou jako mezery. Dvě různé měny u jedné částky, značka měny mimo částku (`\p{Sc}`) a nepodporovaný kód vedle čísla (PLN, CHF, zł…) jsou chyby, nikdy koruny. V poli opravy smí být jen měna záznamu; oprava měnu nemění.
  Výsledek je celé číslo v setinách měny (haléře, centy); bez měny CZK.
- **Osoba**: jen aktivní osoby rodiny (`persons`), porovnání bez diakritiky a velikosti písmen, s běžnými pády
  křestního jména (Anička/Aničku/Aničce, Petr/Petra/Petrovi, Marek/Markovi, Jiří/Jiřímu, Marie/Marii). Celé jméno
  (všechna slova jména) rozliší osoby se stejným křestním jménem. Slovo, které odpovídá tvarům víc osob („Jana“ = Jana
  i 2. pád od Jan), je chyba s výzvou napsat celé jméno. Žádná osoba ve větě je chyba (aplikace nedoplní přihlášeného
  uživatele). Víc než dvě osoby je chyba.
- **Typ**: výchozí výdaj; příjem při `+` nebo slovech příjem/dostal(a)/prodej/prodal(a)/vratka (s `-` je to rozpor =
  chyba). Dvě osoby jsou předání hotovosti jen se slovem kapesné/předal(a)/dal(a) nebo předložkou „od“; kdo dával, určí
  „od X“, kdo dostal „pro X“ nebo 3. pád (Aničce, Petrovi). Jinak chyba. Kapesné s jednou osobou je chyba (chybí
  dárce).
- **Datum**: z pole, z věty (`dnes`, `včera`, `předevčírem`, `12. 3.`, `12. 3. 2026`, `2026-03-12`) nebo dnešek
  (Europe/Prague). Rozpor pole a věty, neexistující datum, budoucnost a datum před rokem 2000 jsou chyby. „20. 12.“
  bez roku, které by bylo v budoucnu, se neposouvá do minulého roku, ale je chyba.
- **Účel**: zbytek věty bez částky, data, jmen a jejich předložek; povinný (u předání výchozí „Předání hotovosti“),
  nejvýš 200 znaků.

Známá omezení: skloňování pokrývá běžné vzory, ne všechny (přezdívky, nepravidelné tvary). Slovo shodné se jménem
osoby (např. obchod „Albert“ při osobě Albert) se bere jako osoba. „3 100 Kč“ je 3 100 Kč, ne tři položky po 100.
Neznámé slovo, které vypadá jako jméno, aplikace nepozná; pokud ve větě není jiná známá osoba, je to chyba „Chybí
osoba“.

## Data a audit

`cash_entries` (migrace 0003, rozšířená 0028): `amount` se znaménkem z pohledu osoby (výdaj a předání záporně,
příjem kladně), `currency`, `occurred_at` (skutečné datum), `person_id`, `category_id`, `note` (účel),
`withdrawal_transaction_id` (výběr z bankomatu) a nově `recipient_person_id` (jen předání). Osoba hotovosti se
neomezuje jako osoba bankovního pohybu (RFIN-51).

- Vytvoření, oprava, propojení, zrušení propojení a smazání jsou sady `applyChanges` (`source: 'ui'`, popisy
  `CASH_DESCRIPTIONS`) s auditem, `currentOwnerGuard` a CAS snímky (záznam, aktivní osoba, aktivní kategorie se
  stejným směrem) ve stejné D1 dávce. Vrácení `POST /hotovost/sady/:id/vratit` přijme jen sadu s popisem hotovosti
  a používá `revertChangeSet` (konflikt = chyba, nic se nezmění). Po uložení nabídne hláška „Vrátit“.
- Kategorie musí být aktivní a její `direction` sedět ke znaménku (RFIN-52); předání kategorii nemá.
- **Opakované odeslání**: náhled vloží náhodné `pozadavek`; uložení vloží řádek `cash_entry_requests`
  (`PRIMARY KEY (tenant_id, request_id)`) ve stejné dávce jako záznam. Druhé odeslání téhož formuláře (i souběžné
  nebo po vrácení sady) neprojde a uživatel dostane hlášku, že záznam už je uložený. Řádky se nemažou ani undo, jsou
  součástí zálohy rodiny. Propojení hlídá CAS (`withdrawal_transaction_id IS NULL`), takže druhé odeslání neprojde.
- Opravy existujících záznamů se ukládají automaticky (`data-autosave-form`, docs/ui.md); bez JS tlačítkem.
- **Zastaralý formulář**: každý formulář existujícího záznamu (oprava, propojení, zrušení propojení, smazání) nese
  povinný snímek `stav` (všechna pole záznamu, jak je stránka zobrazila). Server ho porovná s aktuálním záznamem a
  stejný snímek je CAS guardem v D1 dávce zápisu, takže druhá karta s původním stavem nic nepřepíše (ani změnu mezi
  čtením a zápisem) a dostane českou chybu „…se mezitím změnily, třeba v jiné kartě…“. Odpověď autosave vrací
  `fields.stav` se stavem po uložení a skript ho zapíše do všech skrytých polí se stejným `data-state-key`
  (`hotovost:<id>`: oprava, propojení, zrušení propojení i smazání), takže další akce téže karty navazují.
  Oprava mění jen pole, která se od snímku liší.

## Propojení s výběrem z bankomatu

- **Doložený výběr** je odchozí bankovní pohyb rodiny, který banka popsala jako výběr hotovosti: `kind`,
  `bank_category`, `message` nebo `counterparty_name` (malá písmena A–Z, hranicí slova je cokoli mimo a–z) obsahuje
  slovo začínající „bankomat“ nebo „hotovost“, samostatné „ATM“ nebo „cash withdrawal“ („bezhotovostní“ se nepočítá).
  Vzory `ATM_GLOBS` sdílí SQL (GLOB, filtruje se ještě před LIMIT) i JS predikát a test ověřuje jejich shodu. Nově
  propojit lze jen výběr typu výdaj, vlastní převod nebo bez typu.
- **Kandidát** pro útratu: stejná měna, výběr zaúčtovaný nejvýš 3 dny po útratě (posun zaúčtování) a nejdřív 60 dní
  před ní, nevyúčtovaný zbytek ≥ částka útraty. Jediný kandidát je v náhledu předvybraný a viditelný; víc kandidátů
  nic nepředvybere a uložení bez volby („Nepropojovat“ nebo konkrétní výběr) skončí chybou. Typ, měna, data i zbývající
  objem se filtrují v SQL; nabídne se nejvýš 50 nejnovějších kandidátů a delší seznam stránka výslovně označí jako
  zkrácený (nikdy „žádná shoda“). Bez kandidáta se útrata
  uloží bez propojení. Server kandidáta při uložení ověří znovu.
- **Objem** hlídá trigger `cash_entries_withdrawal_insert/update` (migrace 0028): útrata je záporná, výběr téže rodiny
  je záporný ve stejné měně, útrata není dřív než 3 dny před zaúčtováním výběru ani později než 60 dní po něm (stejné okno jako nabídka kandidátů, shodu s `LINK_DAYS_*` hlídá test; oprava data propojené útraty mimo okno skončí českou chybou s radou nejdřív zrušit propojení) a součet všech útrat z výběru
  nepřesáhne jeho částku. Trigger běží uvnitř D1 dávky se sadou a auditem, takže při souběhu projde jen tolik útrat,
  kolik se vejde, a neplatí jen pro formulář, ale i pro vrácení sady (např. obnovení smazané propojené útraty)
  a případné budoucí zapisovatele. Trigger `cash_entries_valid_*` hlídá tvar záznamu (celé nenulové haléře, předání
  jen záporně, bez kategorie a výběru, příjemce z téže rodiny a jiný než dárce).

## Přehledy: výdaj jen jednou

`LEDGER_SQL` v `reports.ts` (Přehledy i Aktuální měsíc na Přehledu domácnosti) sjednotí bankovní pohyby a hotovost:

- **Hotovostní řádek**: datum `occurred_at`, osoba záznamu, kategorie záznamu, účet = účet propojeného výběru (jinak
  žádný), typ `expense` (záporná), `income` (kladná) nebo `internal_transfer` (předání). Kč: koruny přímo, cizí měna
  kurzem propojeného výběru (`round(výběr.amount_czk × útrata / výběr.amount)`), jinak neznámá (počítá se jako
  chybějící přepočet).
- **Výběr z bankomatu s propojenými útratami**: má-li typ, který se sčítá (`expense`, `investment`, `extraordinary`),
  odečte se od něj součet propojených útrat (v měně i v Kč stejnými zaokrouhlenými hodnotami jako u útrat). Výdaj
  rodiny je tedy výběr − vyúčtované útraty + útraty = výběr; útraty jsou navíc rozepsané do svých kategorií a osob.
  Nevyúčtovaný zbytek zůstává u výběru (v kategorii a u osoby výběru, tj. vlastníka účtu) a stránka Hotovost ho ukazuje
  jako „nevyúčtováno“.
- **Výběr vedený jako vlastní převod** (`internal_transfer`, „převod do peněženky“): výběr se nepočítá, propojené
  útraty jsou výdaj. Nevyúčtovaný zbytek je hotovost v peněžence, ne výdaj.
- **Kapesné** (předání) je převod mezi osobami: do příjmů ani výdajů se nepočítá; útrata, kterou pak dítě zaplatí, je
  výdaj (a může být propojená s původním výběrem rodiče). Tím nevznikne dvojí náklad.
- **Filtr osoby**: bankovní pohyb patří vlastníkovi účtu, hotovost osobě záznamu, předání dárci. Součet výdajů přes
  osoby = výdaj rodiny. **Filtr účtu**: bankovní pohyby účtu a hotovost propojená s výběrem z účtu; nepropojená
  hotovost k účtu nepatří.
- Kvalita podkladů uvádí počet hotovostních záznamů. Proklik z kategorie na Pohyby ukazuje jen bankovní pohyby.

Omezení metody (uvádí je i nápověda stránky): nepropojená hotovostní útrata zaplacená z výběru typu výdaj se započte
dvakrát (u výběru i u útraty); stránka proto ukazuje počet a součet nepropojených výdajů. Změní-li se typ výběru po
propojení na neprovázaný typ (příjem, převod do jiné rodiny), odečet se neprovede. Hotovost v cizí měně bez propojení
nemá přepočet do Kč. MCP souhrny (`summarize_transactions`) hotovost zatím nezahrnují; zahrnout je má až MCP nástroj
pro hotovost.
