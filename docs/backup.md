# Zálohy

Aplikace má dvě nezávislé zálohy:

1. **Noční export D1 do R2** (`apps/web/src/backup.ts`): všechny tabulky jako gzip NDJSON do
   `backups/YYYY-MM-DD/` v bucketu `FILES`, drží se 35 dní. Spolu s D1 Time Travel slouží k obnově celé
   databáze provozovatelem.
2. **Týdenní šifrovaná záloha rodiny na Google Disk vlastníka** (RFIN-9, `apps/web/src/drive/`): data
   jedné rodiny, která má vlastník u sebe i mimo Cloudflare.

## Noční export do R2

- Tabulky se čtou po stránkách omezených velikostí dat (`table-pages.ts`, asi 2 mil. znaků textu na stránku), ne
  počtem řádků: tisíc řádků `change_sets` s velkými review se do 128 MB paměti Workeru nevešlo (18. 12. 2026
  `exceededMemory`, záloha ani údržba neproběhly). Levný dotaz nejdřív změří délky sloupců, stránka se pak čte
  rozsahem `rowid` (bez OFFSET). Stejně stránkuje záloha rodiny na Disk.
- Chyba zálohy už nezastaví údržbu, detekci pravidelných plateb ani párování dokladů. Pád na paměť ale ukončí celý
  běh, proto se hlídá velikost stránky.
- Dohnání zmeškané noci: noční běh spustí každý cron kromě hodinového `20 * * * *`. Provozovatel přes Cloudflare API
  (`PUT /accounts/{id}/workers/scripts/rodinne-finance/schedules`) dočasně přidá jednorázový rozvrh (např.
  `45 9 18 12 *`), po doběhnutí vrátí `["30 1 * * *", "20 * * * *"]`. Záloha téhož dne přepíše objekty pod
  `backups/YYYY-MM-DD/`.

## Záloha na Google Disk

### Nastavení serveru

- Worker secret `DRIVE_TOKEN_KEY`: 32 náhodných bajtů v base64 (`openssl rand -base64 32 | wrangler secret put DRIVE_TOKEN_KEY`).
  Šifruje refresh tokeny v `drive_backups` (AES-256-GCM, AAD = `tenant_id`). Je to samostatný klíč, nikdy ne
  `PDF_PASSWORD_KEY`. Nový klíč uložené tokeny zneplatní: noční běh je označí jako odpojené a vlastníci musí Disk
  připojit znovu (zálohovací klíče se nemění).
- Bez `DRIVE_TOKEN_KEY` (nebo bez `GOOGLE_CLIENT_ID`/`GOOGLE_CLIENT_SECRET`) je funkce vypnutá: stránka ukáže
  „Záloha na Disk není na serveru nastavená“, POSTy vrací 503 a cron nic nedělá.
- Google Cloud konzole (stejný OAuth klient jako přihlášení): zapnout **Google Drive API** a na obrazovce souhlasu
  přidat scope `https://www.googleapis.com/auth/drive.file` (neomezený, „non-sensitive“ – aplikace vidí jen soubory,
  které sama vytvořila). Redirect URI zůstává jediné `/auth/callback`. Dokud je aplikace (typ External) v režimu „Testing“,
  refresh tokeny Googlu vyprší po 7 dnech; pro týdenní zálohu je potřeba aplikaci publikovat („In production“).

### Připojení (`/t/:tenantId/zaloha`, jen aktuální vlastník)

- „Připojit Google Disk“ (POST, same-origin CSRF) nastaví cookie `__Host-drive_connect` (state, PKCE verifier,
  rodina, uživatel; 10 minut) a přesměruje na Google se `scope=openid drive.file`, `access_type=offline`,
  `prompt=consent`, `include_granted_scopes=false`, PKCE S256 a `login_hint`.
- `/auth/callback` nejdřív zkusí připojení Disku: jen když cookie existuje a její state sedí s vráceným.
  Jinak pokračuje beze změny běžné přihlášení. Callback znovu ověří, že přihlášený uživatel je ten z cookie a je
  pořád vlastníkem rodiny; odpověď Googlu musí obsahovat `refresh_token` a scope `drive.file`, jinak chyba.
  Z `id_tokenu` v odpovědi token endpointu (přímo přes TLS, ověří se jen `iss` a `aud`) se uloží `sub` Google účtu
  do `drive_backups.google_account`; když chybí nebo nesedí, uloží se NULL. `openid` nepřidává žádné nové oprávnění.
- Při prvním připojení aplikace vygeneruje pár ECDH P-256 a **soukromý klíč ukáže jednou** (JWK ke zkopírování a
  stažení, `Cache-Control: no-store`). Uloží jen veřejný klíč (SPKI base64) a otisk (prvních 8 bajtů SHA-256 SPKI
  v hexu). Opětovné připojení klíč zachová. „Vytvořit nový klíč“ vymění pár; starší zálohy zůstanou na starém klíči.
- Připojení, odpojení a výměna klíče jdou do `audit_log` (`entity = 'drive_backups'`) jen s `connected_by`,
  otiskem klíče a id složky. Tokeny ani klíče nikdy.
- „Odpojit“ smaže řádek `drive_backups` (včetně veřejného klíče); soubory na Disku zůstanou. Google
  `oauth2.googleapis.com/revoke` ruší autorizaci celého Google účtu pro náš OAuth klient, ne jen jeden token. Proto
  se volá jen tehdy, když žádná jiná rodina nemá s tokenem připojený stejný `google_account` (systémový dotaz přes
  `env.DB` jen nad `tenant_id`, `google_account` a existencí tokenu). Při neznámém účtu (NULL) se neodvolává vůbec,
  token se jen zapomene. Přístup pak vlastník může odebrat v nastavení Google účtu.

### Běh

- Noční cron `30 1 * * *` po záloze do R2 projde rodiny s uloženým tokenem, jejichž `last_success_at` je starší
  než 7 dní (s hodinovou rezervou) nebo chybí. Selhání jedné rodiny neovlivní ostatní, R2 zálohu ani údržbu.
  Neúspěšná rodina se zkusí znovu další noc. „Zálohovat teď“ spustí zálohu hned.
- Před během se ověří, že uživatel, který Disk připojil, je pořád aktivním vlastníkem; jinak se připojení zruší
  (data rodiny nesmí dál odcházet na Disk bývalého vlastníka) a token se odvolá podle stejného pravidla jako při
  odpojení.
- Postup: refresh → access token, složka „Rodinné finance – zálohy“ (založí se znovu, když chybí, je v koši nebo
  vrací 404), export, šifrování, upload (`multipart` do 5 MiB, nad to `resumable`), zápis stavu, retence.
- Jméno souboru nese přesný UTC čas zálohy: `rodinne-finance-<rodina>-YYYY-MM-DDTHHMMSSZ.rfbak`.
- Retence: ve složce zůstane posledních 8 záloh této rodiny včetně právě nahrané, která se nikdy nemaže. Řadí se
  podle `createdTime` z Drive, při shodě podle jména a id; jiné soubory se nemažou. Selhání úklidu zálohu nezneplatní.
- `invalid_grant` (odvolaný přístup, vypršelý token) nebo nečitelný uložený token: token se smaže, stránka ukáže
  „Disk je odpojený“ s chybou a vlastník ho připojí znovu. Ostatní chyby se zapíší do `last_error`
  a `consecutive_failures`, připojení zůstává.

### Obsah

- Gzip NDJSON, řádek `{"table": "…", "row": {…}}`. Nejdřív řádek `tenants` rodiny, pak všechny tabulky se
  sloupcem `tenant_id` filtrované `WHERE tenant_id = ?1` (přes `TenantScope`), stránkované po 1000 řádcích.
- Vynechané: `sessions`, `pdf_passwords`, `drive_backups`, `drive_document_copies`, `document_grants`, `mcp_*`,
  `transaction_save_receipts`, `category_catalog_rows`, `category_catalog_seals`, `category_catalog_restore`,
  `category_catalog_execution`. Globální tabulky (`users`, kurzy) a originály bankovních výpisů z R2 v záloze nejsou;
  originály dokladů jdou vedle zálohy jako samostatné soubory (viz Originály dokladů). Tagy (`tags`, `transaction_tags`, RFIN-53) mají `tenant_id`, záloha je proto zahrnuje bez výjimky.
  Stejně rozpad plateb (`transaction_splits`, `split_templates`, `split_template_lines`, RFIN-62, docs/splits.md).
- Komprimovaná velikost nad 50 MiB se odmítne se srozumitelnou chybou.

### Originály dokladů (RFIN-76)

- Daňové doklady se uchovávají 10 let (§ 35 zákona o DPH), R2 je jen v Cloudflare. Po úspěšné záloze dat proto běh
  nahraje do stejné složky originály dokladů rodiny, které tam pod aktuálním klíčem ještě nejsou: zveřejněné
  doklady (`documents`) a doklady přijaté k párování (`document_intakes` s ověřeným nahráním). Každý originál je
  samostatný soubor `rodinne-finance-<rodina>-doklad-<sha256>-<otisk klíče>.rfdoc`, šifrovaný stejně jako záloha.
- Inkrementálně: `drive_document_copies` (migrace 0045) drží, co už leží v které složce pod kterým klíčem. Nová
  složka nebo nový klíč znamená nové kopie všech originálů; starší soubory zůstávají. `.rfdoc` úklid záloh nemaže.
- Jeden běh nahraje nejvýš 100 originálů a 200 MiB, zbytek dožene další běh. Pořadí začíná náhodně, aby opakovaně selhávající originály nezablokovaly ostatní. Chyba jednoho originálu (např. chybí
  v R2) zálohu dat nezneplatní; stránka Záloha ukazuje „N z M na Disku“.
- Obnova: `node scripts/decrypt-backup.mjs <soubor.rfdoc> klic.json > doklad.pdf` vypíše bajty originálu a ověří
  SHA-256 z hlavičky.

### Formát `.rfbak`

```
<hlavička JSON>\n<ciphertext>
```

Hlavička: `format` (`rodinne-finance-backup`), `version` (1), `alg` (`ECDH-P256+HKDF-SHA256+AES-256-GCM`),
`tenant`, `created_at`, `key_fingerprint`, `epk` (efemérní veřejný klíč, nekomprimovaný bod P-256 base64), `iv`
(12 B), `salt` (32 B), `compression`, `content`, `tables` (počty řádků po tabulkách = manifest). Originál dokladu
(`.rfdoc`) má `content: "document"`, `compression: "none"`, prázdné `tables` a navíc `sha256` a `mime` originálu.

Klíč: `ECDH(efemérní soukromý, veřejný klíč rodiny)` → HKDF-SHA-256 (salt, info `rodinne-finance-backup-v1`) →
AES-256-GCM. AAD je celý řádek hlavičky, takže změna manifestu nebo parametrů dešifrování rozbije.

### Obnova

```sh
node scripts/decrypt-backup.mjs rodinne-finance-<rodina>-YYYY-MM-DDTHHMMSSZ.rfbak klic.json > zaloha.ndjson
```

Skript (Node 22, jen vestavěné moduly) přijme JWK z aplikace nebo PKCS#8 PEM, ověří otisk klíče proti hlavičce,
vypíše NDJSON na stdout a manifest na stderr; když počty řádků nesedí, skončí s kódem 1. Import zpět do D1 je ruční
operátorský krok (stejně jako u R2 zálohy).
