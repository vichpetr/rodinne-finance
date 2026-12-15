# Hotovost (RFIN-22, RFIN-65)

Hotovost je okrajová část aplikace, proto nemá vlastní stránku ani položku v menu. **Výběr z bankomatu i vklad
hotovosti na účet jsou běžné bankovní pohyby** (jsou navázané na účet) a nic se k nim nepáruje ani nevyúčtovává.
Ručně se zapisuje jen hotovost, která účtem neprošla (např. dárek, útrata z peněženky), jako hotovostní pohyb
v Pohybech. Žádná externí AI, žádné nové přihlašování ani secret. MCP nástroj pro hotovost zatím není.

## Hotovostní pohyb v Pohybech

- Stará adresa `/t/:tenantId/hotovost` i její podstránky přesměrují na `/t/:tenantId/pohyby` (GET 302, jiné metody
  303, nic se nezapíše). Členství v rodině hlídá stejný middleware jako jinde (cizí rodina 404).
- Vlastník (`transactions:write`) má v Pohybech tlačítko **Přidat hotovostní pohyb** → `GET /pohyby/hotovost/novy`
  (`apps/web/src/cash/routes.ts`). Formulář: výdaj/příjem (přepínač odkazem `?smer=vydaj|prijem`, bez JS), částka,
  měna (CZK výchozí, dále EUR, USD, GBP), datum (výchozí dnešek, ne budoucí, ne před rokem 2000), kategorie (jen
  aktivní a se směrem, který sedí k výdaji/příjmu, RFIN-52), popis (povinný, nejvýš 200 znaků) a osoba (výchozí osoba
  přihlášeného uživatele podle `persons.user_id`, jinak „neuvedena“; jen aktivní osoba rodiny).
- `POST /pohyby/hotovost` ověří vstup a zapíše sadu; při chybě vrátí na formulář s vyplněnými poli a českou hláškou.
  Po uložení vede na Pohyby s hláškou „Vrátit“.
- Oprava `GET/POST /pohyby/hotovost/:id` (datum, částka, popis, kategorie, osoba – volba „neuvedena“ osobu
  odebere, chybějící pole ji nemění; směr a měna se nemění) a smazání
  `POST /pohyby/hotovost/:id/smazat` (za `confirmAction`). Vrácení `POST /pohyby/hotovost/sady/:id/vratit` přijme jen
  sadu s popisem hotovosti. Člen ani host formuláře neotevře (403).
- Částku čte `parseMoneyInput`: desetinná čárka i tečka (nejvýš 2 místa), mezera jako oddělovač tisíců, volitelně
  značka měny, která musí sedět se zvolenou měnou. „1.500“ je nejednoznačné, nula a víc než 10 000 000 jsou chyby.
- Zápis větou (RFIN-22) je zrušený. Předání hotovosti mezi členy (kapesné) a propojení s výběrem se nově nezakládají;
  starší záznamy se dál zobrazují, opravují a počítají stejně.

## Seznam Pohybů

`/pohyby` spojuje bankovní pohyby (`transactions`) a hotovost (`cash_entries`) jedním dotazem `UNION ALL` přes
`TenantScope.prepare` (obě větve s `tenant_id = ?1` a sdílenými číslovanými parametry filtru), seřazeným podle
`datum DESC, zdroj, id`, takže stránkování je deterministické. Hotovostní řádek má štítek **Hotovost** ve sloupci
Účet, popis ve sloupci Zpráva, osobu záznamu (u předání „dárce → příjemce“) a vlastník u něj vidí odkaz Upravit
místo automatického ukládání kategorie. Člen hotovost vidí, ale neupravuje.

Filtry: účet (volba „Hotovost“ = jen hotovost, konkrétní účet hotovost vylučuje), kategorie (i „bez kategorie“
a „nesedí ke směru“), osoba (u hotovosti osoba záznamu, „neznámá“ = bez osoby), směr, typ (výdaj/příjem podle
znaménka, předání = vlastní převod; „bez typu“ a ostatní bankovní typy hotovost vylučují), od/do (`occurred_at`),
hledání v popisu a `id`. Filtr kontroly výpisu hotovost vylučuje. Součty pod filtrem zahrnují hotovost v CZK
(předání ne) a používají stejný odečet propojených útrat od výběru i stejný Kč přepočet hotovosti jako `LEDGER_SQL`
(sdílené `cash/ledger.ts`), takže výběr s propojenou útratou dává v Pohybech i Přehledech stejný výdaj. Nepropojená
hotovost v cizí měně Kč hodnotu nemá a do součtu nevstupuje.

## Data a audit

`cash_entries` (migrace 0003, rozšířená 0028): `amount` se znaménkem z pohledu osoby (výdaj a předání záporně,
příjem kladně), `currency`, `occurred_at` (skutečné datum), `person_id`, `category_id`, `note` (popis),
`withdrawal_transaction_id` (výběr z bankomatu) a nově `recipient_person_id` (jen předání). Osoba hotovosti se
neomezuje jako osoba bankovního pohybu (RFIN-51).

- Vytvoření, oprava a smazání jsou sady `applyChanges` (`source: 'ui'`, popisy `CASH_DESCRIPTIONS`) s auditem,
  `currentOwnerGuard` a CAS snímky (záznam, aktivní osoba, aktivní kategorie se stejným směrem) ve stejné D1 dávce.
  Vrácení používá `revertChangeSet` (konflikt = chyba, nic se nezmění); přijme i starší sady propojení.
- Kategorie musí být aktivní a její `direction` sedět ke znaménku (RFIN-52); předání kategorii nemá.
- **Opakované odeslání**: formulář vloží náhodné `pozadavek`; uložení vloží řádek `cash_entry_requests`
  (`PRIMARY KEY (tenant_id, request_id)`) ve stejné dávce jako záznam. Druhé odeslání téhož formuláře (i souběžné
  nebo po vrácení sady) neprojde a uživatel dostane hlášku, že záznam už je uložený. Řádky se nemažou ani undo, jsou
  součástí zálohy rodiny.
- Opravy existujících záznamů se ukládají automaticky (`data-autosave-form`, docs/ui.md); bez JS tlačítkem.
- **Zastaralý formulář**: každý formulář existujícího záznamu (oprava, smazání) nese
  povinný snímek `stav` (všechna pole záznamu, jak je stránka zobrazila). Server ho porovná s aktuálním záznamem a
  stejný snímek je CAS guardem v D1 dávce zápisu, takže druhá karta s původním stavem nic nepřepíše (ani změnu mezi
  čtením a zápisem) a dostane českou chybu „…se mezitím změnily, třeba v jiné kartě…“. Odpověď autosave vrací
  `fields.stav` se stavem po uložení a skript ho zapíše do všech skrytých polí se stejným `data-state-key`
  (`hotovost:<id>`: oprava i smazání), takže další akce téže karty navazují.
  Oprava mění jen pole, která se od snímku liší.

## Starší vazba na výběr z bankomatu (RFIN-22)

Sloupec `withdrawal_transaction_id` a triggery `cash_entries_withdrawal_insert/update` (migrace 0028) zůstávají;
aplikace vazbu nově nenabízí ani nevyžaduje. Trigger dál u každého zapisovatele (i při vrácení sady) hlídá, že
propojená útrata je záporná, ve stejné měně jako výběr téže rodiny, nejdřív 3 dny před a nejpozději 60 dní po jeho
zaúčtování (`LINK_DAYS_*`) a součet útrat nepřesáhne výběr. Oprava data propojeného záznamu mimo okno skončí českou
chybou (záznam je pak třeba smazat a zapsat znovu). Trigger `cash_entries_valid_*` hlídá tvar záznamu (celé nenulové
haléře, předání jen záporně, bez kategorie a výběru, příjemce z téže rodiny a jiný než dárce).

## Přehledy: výdaj jen jednou

`LEDGER_SQL` v `reports.ts` (Přehledy i Aktuální měsíc na Přehledu domácnosti) sjednotí bankovní pohyby a hotovost:

- **Hotovostní řádek**: datum `occurred_at`, osoba záznamu, kategorie záznamu, účet = účet propojeného výběru (jinak
  žádný), typ `expense` (záporná), `income` (kladná) nebo `internal_transfer` (předání). Kč: koruny přímo, cizí měna
  kurzem propojeného výběru (`round(výběr.amount_czk × útrata / výběr.amount)`), jinak neznámá (počítá se jako
  chybějící přepočet).
- **Výběr z bankomatu s propojenými útratami**: má-li typ, který se sčítá (`expense`, `investment`, `extraordinary`),
  odečte se od něj součet propojených útrat (v měně i v Kč stejnými zaokrouhlenými hodnotami jako u útrat). Výdaj
  rodiny je tedy výběr − vyúčtované útraty + útraty = výběr; útraty jsou navíc rozepsané do svých kategorií a osob.
  Zbytek zůstává u výběru (v kategorii a u osoby výběru, tj. vlastníka účtu). Bez propojení (u nových záznamů vždy)
  je výběr z bankomatu prostě bankovní pohyb svého typu.
- **Výběr vedený jako vlastní převod** (`internal_transfer`, „převod do peněženky“): výběr se nepočítá, propojené
  útraty jsou výdaj. Nevyúčtovaný zbytek je hotovost v peněžence, ne výdaj.
- **Kapesné** (předání) je převod mezi osobami: do příjmů ani výdajů se nepočítá; útrata, kterou pak dítě zaplatí, je
  výdaj (a může být propojená s původním výběrem rodiče). Tím nevznikne dvojí náklad.
- **Filtr osoby**: bankovní pohyb patří vlastníkovi účtu, hotovost osobě záznamu, předání dárci. Součet výdajů přes
  osoby = výdaj rodiny. **Filtr účtu**: bankovní pohyby účtu a hotovost propojená s výběrem z účtu; nepropojená
  hotovost k účtu nepatří.
- Kvalita podkladů uvádí počet hotovostních záznamů. Proklik z kategorie na Pohyby ukazuje bankovní
  i hotovostní pohyby.

Omezení metody: hotovostní útrata zaplacená z výběru typu výdaj se započte dvakrát (u výběru i u útraty). Proto se
hotovostním pohybem zapisuje jen hotovost, která účtem neprošla; výběr z bankomatu je výdajem sám o sobě. Změní-li se typ výběru po
propojení na neprovázaný typ (příjem, převod do jiné rodiny), odečet se neprovede. Hotovost v cizí měně bez propojení
nemá přepočet do Kč. MCP souhrny (`summarize_transactions`) hotovost zatím nezahrnují; zahrnout je má až MCP nástroj
pro hotovost.
