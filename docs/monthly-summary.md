# Měsíční souhrn e-mailem (RFIN-29)

Souhrn dostupných dat rodiny za jeden kalendářní měsíc (Europe/Prague) jako náhled v aplikaci
(`/t/:tenantId/souhrn`) a volitelně e-mail vybraným členům. Náhled i e-mail vznikají ze stejného generátoru.

Kód: data `apps/web/src/summary/data.ts`, vykreslení textu a HTML `summary/render.ts`, nastavení a příjemci
`summary/settings.ts`, odesílání a cron `summary/send.ts`, stránka `summary/routes.ts`. Migrace 0031. Testy
`test/summary-render.test.ts` (měsíce, maskování, escapování, konfigurace) a `test/summary.test.ts` (D1).

## Obsah

Generátor nic nezapisuje a jen znovu používá stávající read modely; sekce sestaví pro konkrétního čtenáře
(`TenantScope` s jeho rolí a moduly). Bez `transactions:read` se souhrn nesestaví a člověk ho nedostane.

| Sekce                             | Zdroj                                                                           | Poznámka                                                                                                             |
| --------------------------------- | ------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------- |
| Stav podkladů                     | `statement_expectations` (RFIN-28), nahrané výpisy                              | Jen očekávání, jejichž kalendářní období končí v měsíci; pokrytí je sjednocení výpisů jako na Ke kontrole.           |
| Bilance                           | `monthComparison` v `reports.ts` (stejný výpočet jako Přehledy, RFIN-26)        | Měsíc a stejný měsíc o rok dříve, rozdíly stejně jako Přehledy. Hotovost přes `LEDGER_SQL`.                          |
| Největší výdaje                   | `LEDGER_SQL`, typ výdaj, 5 nejvyšších podle Kč                                  | Kč = uložený přepočet ČNB, u cizí měny i původní částka a měna. Výdaje bez přepočtu se jen spočítají.                |
| Výdaje podle pravidelnosti        | `bucketStatement` z Rozpočtu (RFIN-27)                                          | Skutečné výdaje, ne očekávané platby; odhad detekce je označený.                                                     |
| Nové pravidelné platby, změny cen | `recurring_series` (RFIN-21), `subscriptions` a `subscription_prices` (RFIN-32) | Předplatná jen plnému čtenáři (vlastník, člen). Řady se posuzují k měsíci z jejich plateb, ne z aktuálního stavu.    |
| Obálky                            | `loadOverview` z `envelopes/read.ts` (RFIN-34)                                  | Stav ke dni sestavení, ne k měsíci; nedostatečné/neověřitelné krytí nebo starý zůstatek = „neúplné“.                 |
| Výročí a lhůty                    | `deadlinesOverview` a `reconcileAll` z `contracts/read.ts` (RFIN-38)            | Termíny smluv na 60 dní od sestavení s podkladem a úhrady se splatností v měsíci ke kontrole; bez modulu nedostupné. |
| Vyúčtování                        | –                                                                               | Označené jako **nedostupné**, nikdy jako nulové.                                                                     |
| Ke kontrole                       | `GROUPS` z `review/read.ts` (RFIN-28) s filtrem měsíce                          | Jen nenulové skupiny, které čtenář smí vidět; skupiny bez filtru období to řeknou.                                   |

**Úplnost.** Souhrn je úplný, jen když existuje aspoň jedno očekávání výpisu, všechny očekávané výpisy jsou
nahrané a měsíc nemá chybějící přepočet měn, pohyb bez typu ani předběžnou platbu z oznámení banky. Jinak má
předmět „(neúplný)“, úvod říká, že částky jsou známý mezisoučet, a dotčené sekce jsou označené „neúplné“.

**Co e-mail neobsahuje:** čísla účtů, IBAN, karty (všechny volné texty – názvy účtů, protistran, kategorií,
předplatných, domácnosti – projdou `maskText` jako MCP a zkrátí se), VS, text bankovní zprávy, klíče R2, tokeny,
data jiné rodiny. Odkazy jsou jen relativní cesty `/t/…` doplněné o `APP_URL`; jiný odkaz vykreslení odmítne.
Text i HTML mají stejné odstavce a položky; HTML vše escapuje (`escape`), bez inline skriptů.

## Spuštění

Noční cron (`30 1 * * *`, po detekci pravidelných plateb) pro každou nearchivovanou rodinu se zapnutým souhrnem:

1. Výsledek starší než 30 minut ve stavu `sending` změní na `uncertain`.
2. Cílový měsíc je **jen poslední ukončený měsíc** podle pražského data. Starší měsíce se nikdy nedoposílají,
   takže nasazení ani zapnutí nespustí lavinu historických souhrnů.
3. Chybí-li očekávaný výpis a od konce měsíce neuplynulo `wait_days` (0–20, výchozí 10), čeká se do další noci.
   Po lhůtě se souhrn pošle jako neúplný s výčtem chybějících výpisů. Lhůta je nejvýš 20 dní, takže měsíc se vždy
   pošle dřív, než skončí následující.
4. Příjemce = řádek `monthly_summary_recipients`, aktuální členství, nezakázaný uživatel, bez odhlášení
   (`monthly_summary_optouts`) a s `transactions:read`. Vše se ověřuje při každém odeslání.

## Záznam odeslání a souběh

`monthly_summary_sends` je auditní záznam bez těla zprávy: rodina, měsíc, uživatel a adresa v okamžiku odeslání,
verze obsahu (`SUMMARY_VERSION`), spuštění (`cron`/`manual`), stav, počet pokusů, úplnost, krátký kód chyby
(bez adresy a textu chyby), id zprávy služby, u ručního odeslání vysvětlení a kdo ho vyžádal. Řádky se nemažou.

- **Claim:** `UNIQUE (tenant_id, month, user_id, generation)`; automatické odeslání je `generation = 0` a vzniká
  `INSERT … ON CONFLICT DO NOTHING`, takže souběžné běhy pošlou každému nejvýš jednou.
- **Stavy:** `sending` → `sent` (služba zprávu přijala) | `failed` (služba odmítla nebo vyhodila chybu).
  `failed` se opakuje v dalších nocích podmíněným `UPDATE` (atomický claim), nejvýš 3 pokusy celkem.
  `sending`, který nedoběhl (pád po předání službě), se po 30 minutách stane `uncertain` a **automaticky se nikdy
  znovu neposílá** – e-mail mohl odejít.
- **Ruční opětovné odeslání:** jen aktuální vlastník (`currentOwnerGuard` ve stejné D1 dávce jako claim), CSRF
  přes globální `csrf()` (Origin), povinné vysvětlení 5–300 znaků, jen pro měsíc a příjemce, kterému už něco
  odešlo. Formulář nese další `generation`; druhé odeslání téhož formuláře nic nepošle. Respektuje členství
  i odhlášení. Obsah se sestaví z dnešních dat.

## Nastavení a oprávnění

- Stránku i náhled otevře každý s `transactions:read` (náhled podle svého přístupu). Host bez modulu pohybů 403,
  položku v menu nevidí (Přehledy › Měsíční souhrn).
- Vlastník: zapnutí pro domácnost a čekání na výpisy (`monthly_summary_settings`), příjemci z aktuálních členů
  (`monthly_summary_recipients`), historie a ruční odeslání. Každá změna je sada `applyChanges` (`source: 'ui'`,
  popisy `SUMMARY_DESCRIPTIONS`) s auditem, CAS a undo (`POST /souhrn/sady/:id/vratit`).
- Odhlášení a opětovné přihlášení odběru dělá sám uživatel (i člen či host); zápis + řádek `audit_log` v jedné
  dávce, bez sady vlastníka. Odhlášení má přednost před výběrem vlastníka.

## Odesílání je výchozí vypnuté

Bez všech čtyř hodnot aplikace nic neposílá (stránka to vlastníkovi řekne, náhled funguje):

| Hodnota                   | Typ                                  | V repu                                          |
| ------------------------- | ------------------------------------ | ----------------------------------------------- |
| `SUMMARY_EMAIL`           | binding `send_email`                 | ne – přidá provozovatel                         |
| `MONTHLY_SUMMARY_FROM`    | proměnná, adresa odesílatele         | ne                                              |
| `MONTHLY_SUMMARY_SENDING` | proměnná, musí být přesně `on`       | ne                                              |
| `APP_URL`                 | proměnná, `https://` adresa aplikace | ano (veřejná adresa Workeru, sama nic nezapíná) |

Navíc musí vlastník domácnosti souhrn zapnout a vybrat příjemce. Žádný secret ani přihlašovací údaj.

### Kroky provozovatele pro zapnutí

1. Odesílací doména: v Cloudflare zapnout Email Sending pro doménu odesílatele (např. doména z `EMAIL_DOMAIN`):
   `npx wrangler email sending enable <doména>` nebo v dashboardu (Email Service › Email Sending), a nechat
   ověřit DNS (SPF/DKIM). Pokud účet Email Sending nemá, funguje jen Email Routing: pak lze posílat **jen na
   ověřené cílové adresy** – každou adresu příjemce přidat v Email Routing › Destination addresses
   (`npx wrangler email routing addresses create <adresa>`) a nechat ji příjemcem potvrdit.
2. Do `apps/web/wrangler.jsonc` přidat binding, ideálně s omezením odesílatele:
   `"send_email": [{ "name": "SUMMARY_EMAIL", "allowed_sender_addresses": ["souhrn@<doména>"] }]`
   (při Email Routing lze navíc `allowed_destination_addresses`; skutečné adresy do repa nepatří, proto je
   případně nastavit mimo repo nebo spoléhat na ověřené cílové adresy).
3. Do `vars` přidat `"MONTHLY_SUMMARY_FROM": "souhrn@<doména>"` a teprve při skutečném zapnutí
   `"MONTHLY_SUMMARY_SENDING": "on"`. Nasadit běžným PR (migrace 0031 musí být aplikovaná).
4. Vlastník domácnosti na `/t/:id/souhrn` zapne souhrn, nastaví čekání a vybere příjemce. První e-mail odejde
   v noci za poslední ukončený měsíc (nejpozději po lhůtě), dřívější měsíce ne.

Vypnutí: odebrat `MONTHLY_SUMMARY_SENDING` (nebo jinou hodnotu než `on`) – cron ani ruční odeslání pak nic nepošle.

## Nasazení a rollback

Migrace 0031 jen přidá čtyři prázdné tabulky; nic se nebackfilluje. Starší Worker je ignoruje a sady s entitami
`monthly_summary_*` nevrátí (neznámá entita). Tabulky jsou v nočním exportu D1 i v záloze rodiny na Disk
(nastavení, příjemci, odhlášení a historie odeslání s adresami příjemců patří k datům rodiny).

## Meze

- Souhrn je přehled dostupných dat, ne potvrzení úplné historie; ruční odeslání staršího měsíce ukáže dnešní data.
- Řady pravidelných plateb se posuzují k souhrnnému měsíci z jejich plateb (`transaction_ids`, jen do konce měsíce),
  ne z aktuálního stavu řady, který může mezitím posunout pozdější platba: „nově rozpoznaná“ = v měsíci přišla
  platba, kterou řada poprvé dosáhla minimálního počtu plateb (`MIN_PAYMENTS`); „změna částky“ = platba v měsíci se
  od předchozí platby řady liší nad toleranci detekce (`similarAmount`). Které pohyby do řady patří, určuje aktuální
  detekce. Změny cen předplatných se berou podle data platnosti ceny (neměnné řádky), tedy také k měsíci.
- Vyúčtování předplatných je v aplikaci (Předplatná), v souhrnu zatím jen jako nedostupná sekce s odkazem.
- `failed` znamená, že služba odeslání odmítla nebo vyhodila chybu; doručení do schránky aplikace nesleduje.
