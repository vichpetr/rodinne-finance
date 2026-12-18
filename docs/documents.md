# Doklady k bankovním pohybům

`/t/:tenantId/doklady` je přehled schválených aktivních příloh. Vlastník může nahrát originál a navrhnout vazbu nebo explicitní očekávání dokladu. Víc dokladů najednou jde přetáhnout kamkoli na stránku nebo vybrat v poli: skript (`upload-script.ts`, stejný jako u výpisů) je posílá po jednom souboru na `POST /doklady/nahrat` a server sečte výsledek do jedné hlášky; obsazenou paměť dokladů hlásí JSON 503 `retry` a skript to zkusí znovu. Bez skriptu projde formulář s nejvýše 20 soubory dohromady do 10 MiB. Neplatný soubor nezastaví ostatní, jen se vypíše mezi nenahranými. Bankovní částka, datum, protistrana a výpis se nemění. Automatické párování (RFIN-36) popisuje samostatná sekce níže; upload bankovních výpisů má vlastní existující tok.

## Formáty, velikost a originál

Podporujeme **PDF, PNG a JPEG** (fotky účtenek z telefonu, RFIN-75), nikoli HEIC, SVG, HTML, Office ani ZIP. Fotku HEIC z iPhonu při výběru v prohlížeči převede na JPEG sám telefon. Limit jednoho souboru je 10 MiB (10 × 1024 × 1024 bajtů). Název má 1–200 znaků, bez cest a řídicích znaků. MIME a přípona z klienta jsou jen deklarace, rozhoduje struktura originálních bajtů.

PNG vyžaduje správné chunk CRC, IHDR/IDAT/IEND, 8bitový neprokládaný grayscale/RGB s volitelným alpha, nejvýš 4 miliony pixelů a přesnou omezenou délku dekomprimovaných řádků. Neznámé metadata a aktivní či připojené payloady se odmítají. JPEG vyžaduje platnou strukturu segmentů od SOI po EOI, rámec baseline nebo progresivní (SOF0–SOF2), 8 bitů, 1, 3 nebo 4 složky, nejvýš 50 milionů pixelů (fotky z telefonu mívají 12–48 Mpx) a aspoň jeden scan; jiné segmenty než tabulky, restart a metadata (APPn, COM) se odmítají. Metadata (EXIF, XMP, ICC, MPF) zůstávají v originálu beze změny (bajty se nepřevádějí, EXIF může obsahovat polohu pořízení), ale nesmí obsahovat značky HTML/SVG. Za koncem obrázku smí být jen další celé JPEG obrázky (MPF, např. HDR mapa z iPhonu), nejvýš tři; ZIP, video (pohyblivé fotky) ani jiná data se odmítají. Obraz se nedekóduje. Migrace 0044 rozšířila CHECK `mime` v `document_uploads` a `documents` přestavbou obou tabulek. PDF vyžaduje skutečné načtení existujícím `unpdf`, nejvýš 100 stran, omezené rozměry a konzervativní odmítnutí akcí, anotací, appearance struktur, formulářů, příloh, šifrování, nestandardních escapovaných názvů a komprimovaných strukturálních objektů/xref ještě před předáním parseru. Anotace se nenačítají přes getAnnotations: tato cesta může automaticky rozbalovat appearance streamy bez meze odvozené od velikosti uploadu. I legitimní PDF s poznámkami či formulářem se proto odmítne. Běžné PDF s podporovanou strukturou může projít i pod zavádějící příponou; při downloadu dostane bezpečnou skutečnou příponu. Omezený whitelist může odmítnout i legitimní složitější PDF. Nejde o antivirovou kontrolu ani tvrzení, že samotný regex zaručuje neaktivitu všech PDF.

Bajty se nepřevádějí, neopravují ani nekomprimují. Originály dokladů se kopírují šifrovaně na Google Disk vlastníka spolu s týdenní zálohou rodiny (RFIN-76, docs/backup.md), pokud ho má připojený. SHA-256 se počítá ze skutečných celých bajtů. Každý originál je v privátním `FILES` pod serverovým tenant/hash klíčem, conditional PUT brání přepsání. Při nesplněné podmínce se ověří skutečná velikost a hash existujících bajtů; nepostačuje klientská deklarace ani R2 metadata. Stejný hash v jiné rodině má jiný serverový klíč i ID, bez cross-tenant dotazu/dedupu. Klient neurčuje R2 klíč. Žádné URL se nestahuje ze serveru a není potřeba nový secret ani binding. PDF klíč se nepoužívá.

## Upload přes MCP

Všechny upload nástroje potřebují aktuálního vlastníka, documents write a `mcp:write`; upload je svázán s konkrétním uživatelem a MCP připojením. Při každém kroku a finálním D1 commitu se znovu kontroluje současné členství, disabled uživatel a revokace/stáří/scope připojení. Provozní session/parts metadata nejsou publikovaný dokument. Metadata dokladu a vazba vznikají až schválenou sadou s auditem.

1. `start_document_upload {clientUploadId,name,size,sha256}`: stabilní klientské ID pro retry stejného obsahu/názvu. Nejvýš 10 nových souborů na uživatele a rodinu za klouzavých 24 hodin. Vrátí `uploadId`, stav, `nextPart`, `partSize=262144`, velikost/hash a expiry. Session pro příjem/finalizaci platí hodinu. Stejný clientUploadId s jinou definicí se odmítne.
2. `upload_document_part {uploadId,part,sha256,base64}`: pořadí od 0, přesně 256 KiB kromě poslední části, nejvýš 40 částí. Standardní kanonická base64 bez prefixu data URL. Hash části se ověří před zápisem, R2 staging je neměnný a D1 pořadí zabírá atomický CAS. Opakování již přijaté části je možné jen pro stejné bajty/hash. Části nejsou R2 multipart parts.
3. `finalize_document_upload {uploadId}`: všechny části v pořadí, celková velikost/hash a formát. Dvouminutová D1 lease s unikátním fencing tokenem dovoluje zotavení po ztraceném požadavku. Opožděný finalizer nemůže potvrdit lease převzatou jiným Workerem. Ověřený originál se ukládá před přechodem session do verified. Opakovaná finalizace verified session vrací stejný výsledek.
4. `get_document_upload {uploadId}`: aktuální stav vlastního nahrávání. Při neznámém výsledku nejprve načtěte stav; neopakujte vytvoření s novým clientUploadId naslepo. Ztracený start lze zopakovat se stejnou definicí.

Globální MCP limit **1 MiB** se nemění; 256KiB část má přibližně 350 KiB base64 JSON. Nevracíme base64 soubor ani interní R2 metadata/klíče. Nejvýš jeden celý soubor se sestavuje/ověřuje v jednom Worker isolate současně; paralelní HTTP upload/finalizace dostane bezpečnou chybu k pozdějšímu opakování. Tento paměťový backpressure není autorizační ani finanční zámek; autoritativní lifecycle/CAS je v D1 a funguje i napříč isolaty.

UI má samostatný multipart POST se skutečným stream limitem 10 MiB + 16 KiB obálky ještě před formData/arrayBuffer, kontrolu aktuálního vlastníka a same-origin CSRF. Používá stejnou validaci a upload lifecycle. Browserový upload je svázán s uživatelem, MCP upload navíc s connection. Ve webovém staging seznamu jsou pouze vlastní browserová nahrávání; MCP může rovnou vytvořit návrh a předat jeho schvalovací URL do browseru.

## Schválení, očekávání a undo

`propose_document_changes {reason,operations}` přijímá 1–20 uzavřených operací; server určí `mcp_documents_v1`, modul, entity, source a autora. UI návrh má source ui, MCP návrh source mcp. Nepřijímá SQL/table/R2 key ani modelové potvrzení. Rozšíření pevného registry zachovává klasifikace, 500 uživatelských operací i učení beze změny.

- `link_document {uploadId,transactionId}`: jen ověřené vlastní nahrávání ve stejné rodině. Deterministický documentId a linkId brání duplicitám; jedna vazba dokument+pohyb. Soubor může mít více vazeb, ale klient musí každou výslovně navrhnout. Existující aktivní vazba se nezdvojí.
- `unlink_document {linkId}`: deaktivuje konkrétní vazbu; nesmaže originál ani bankovní pohyb.
- `expect_document {transactionId,expected,note}`: explicitní očekávání a poznámka do 1000 znaků. Není to automatické pravidlo podle názvu obchodníka ani příznak každé platby bez souboru.

Konkrétní neměnné před/po ukáže `get_change_set` nebo náhled `/t/:tenantId/zmeny/:id` (seznam na `/t/:tenantId/ke-schvaleni`). Vlastník vidí původní escapovaný název dokladu, skutečný typ/hash/velikost, datum/částku/měnu a zmrazený účet/protistranu/VS pohybu. MCP náhled zůstává maskovaný. Změněný kontext, zdroj, role či konkurenční sada odmítnou apply včetně auditu jako celek. Potvrzení používá existující apply_changes nebo výslovné SSR tlačítko; OAuth souhlas ani upload není schválení.

Unlink revokuje vydané přístupové granty fyzickým smazáním v témže D1 batchi. Undo obnoví vazbu, ale **neobnoví staré granty**; lze vydat nový. Vrácení prvního publish odstraní metadata/vazbu a ponechá originál v R2. Pokud dokument používá pozdější druhá vazba, první undo se odmítne jako skutečná závislost. Referenční snapshoty pro undo nezahrnují entity, které sama sada mění; jejich aktuální stav chrání auditní/current-row CAS. Libovolný importní undo se nezpřístupňuje.

## Čtení a přístup k originálu

`list_documents {transactionId?,search?,limit?,offset?}` vrací pouze schválené aktivní vazby, nikoli unapproved staging, opuštěné originály nebo odebrané vazby. Hledání je doslovné `instr/lower`, nejvýš 100 znaků, bez D1 LIKE pattern limitu. Documents-only guest dostane dokumentová metadata a opaque linkId, nikoli transactionId, ledger, účet, protistranu nebo VS. Filtr transactionId potřebuje navíc transactions read. Domovská stránka documents-only hosta ho před bankovní statistikou přesměruje do dokladů.

`list_missing_documents {from?,to?,accountId?,missingOnly?,limit?,offset?}` vyžaduje **documents read i transactions read**. Výchozí missingOnly=true vybírá jen výslovně očekávané pohyby bez aktivní přílohy; false ukáže i doložené. Podepsaná amountMinor a currency jsou původní bankovní nejmenší jednotky, bez přepočtu. Filtry datum včetně, skutečná data YYYY-MM-DD. Nadměrný popisný bankovní kontext se vynechá a označí, nekrátí se před maskováním. Očekávání samo nevytváří finanční záznam.

Seznamy mají limit 1–100, offset 0–10000. Jde o živý výpis, po zápisu měnícím filtr začít od offset 0. Při offsetLimitReached zúžit název, období nebo účet. Pořadí name/linkId nebo datum/pohyb je deterministické, ale není to stabilní snapshot mezi importy.

`create_document_download {linkId}` vydá **krátký autentizovaný přístupový odkaz**, nikoli kryptograficky podepsanou URL. Náhodný 256bitový opaque token má v D1 pouze SHA-256, platí 5 minut a je vázaný na tenant, uživatele, konkrétní aktivní vazbu a případně MCP connection. Nejvýš 50 současných grantů uživatele v rodině, prošlé se při vydávání uklidí. URL vyžaduje browserové přihlášení stejného uživatele. Aktuální documents modul, disabled účet, členství, connection a aktivní vazba se ověří i po R2 čtení před odesláním. Není to veřejný R2 link ani dlouhodobý bearer secret. Odebrání přístupu blokuje i dříve vydanou URL; ztracená/expirovaná URL se nevydává jako autoritativní obsah.

Download je pro všechny formáty `Content-Disposition: attachment`, bezpečná generovaná přípona a UTF-8 název bez header injection, skutečný Content-Type, nosniff, `CSP sandbox; default-src 'none'; frame-ancestors 'none'`, no-store a no-referrer. Originály se v aplikaci nespouštějí jako dokumentové HTML, PDF ani obrázkový iframe. Chybějící R2 originál vrátí nedostupnost, nikoli prázdný úspěšný dokument.

## R2/D1 selhání, migrace a provoz

R2 a D1 nejsou atomické. Selhání před/po PUT ponechá nejvýš neviditelný staging/originál; bez verified session a schváleného D1 batch žádná příloha neexistuje v katalogu. Ztracená odpověď se řeší stejnými identitami a hashem, nikoli přepisem. Fencing a R2 conditional PUT zůstávají nezávislé pojistky. Originály se při unlink/undo ani podle stáří upload session automaticky nemažou. Staging/orphan data se nyní automaticky fyzicky nečistí; případný provozní cleanup musí samostatně prokázat nepublikovaný stav a race guard a nesmí mazat prefix originálů. Session/parts mají pevné meze a kvótu; jejich historická metadata se zachovávají pro vysvětlení retry/auditu. Záloha D1 sama nezálohuje R2 originály.

Migrace `0016_documents.sql` je čistý expand: nové tabulky, indexy, CHECK/FK a triggery, bez přepisu bankovní historie, backfillu nebo změny starých tabulek. Před nasazením koordinátor znovu ověří namespace, D1 preconditions a bod obnovy. Produkční FILES má podle technické kontroly vypnutý veřejný r2.dev přístup a žádnou custom domain; toto musí zůstat pravda. Žádná nová doména/binding/secret není potřeba.

[Workers R2 API](https://developers.cloudflare.com/r2/api/workers/workers-api-reference/) definuje conditional PUT a null při nesplněné podmínce. [Upload API](https://developers.cloudflare.com/r2/objects/upload-objects/) požaduje pro R2 multipart parts 5 MiB mimo poslední část, proto tento protokol používá samostatné malé staging objekty a bounded finální PUT. [D1 migrace](https://developers.cloudflare.com/d1/reference/migrations/) v CI předcházejí Workeru. Rollback staršího Workeru může ponechat aditivní schéma a privátní objekty; nové document policy sady obslouží až znovunasazení podporujícího kódu. Nesnažit se je převést na obecný import ani provozovat destruktivní down migraci.

## Automatické párování (RFIN-36)

Migrace `0033_document_matching.sql` je čistý expand: `document_uploads.origin` (`user` výchozí, `email`), přepsaný kvótový trigger (jen `user`, e-mail má vlastní limit 100 originálů/rodinu/24 h) a nová tabulka `document_intakes` (jeden řádek na obsah v rodině, `UNIQUE(tenant_id, sha256)`), bez backfillu.

### Zdroje a původ údajů

- **E-mail rodiny.** Tenant určuje jen adresa schránky (tajný kód), nikdy obsah přílohy. Zpráva je doklad, když má přílohu ISDOC (`.isdoc` nebo XML s jmenným prostorem `http://isdoc.cz/namespace/2013`), nebo předmět po `Re:`/`Fwd:` začíná slovem _doklad_, _faktura_ či _účtenka_. PDF/PNG/JPEG takové zprávy se neimportují jako výpis (CSV/XLSX ano); vložené obrázky (inline/related) se ignorují. Nepovolený odesílatel → stávající karanténa (objekty mají `customMetadata.kind`), povolení odesílatele je zpracuje stejnou cestou. Originál projde stejnou validací PDF/PNG/JPEG, uloží se neměnně pod `document-originals/<tenant>/<sha256>` a vznikne ověřené nahrávání `origin='email'` připsané aktuálnímu aktivnímu vlastníkovi (bez vlastníka se doklad odmítne).
- **Údaje** (kladná částka k úhradě v nejmenších jednotkách, měna, datum, VS, druh platby) mají vždy zapsaný původ `facts_source`/`facts_ref`; nikdy se neodhadují z názvu souboru ani textu e-mailu:
  - `isdoc`: jediná příloha ISDOC k jedinému originálu. `IssueDate`, `LocalCurrencyCode`, `LegalMonetaryTotal/PayableAmount`, `PaymentMeans/.../VariableSymbol`. Podporované typy 1 (faktura) a 4 (zálohová); 2 je refundace. Zálohy/odpočty = souhrnná, víc plateb nebo `partialPayment="true"` = dílčí. `ForeignCurrencyCode` jiný než místní, DTD, jiné typy → chybí údaje.
  - `spd`: platební řetězec `SPD*1.0*…` zapsaný jako **text** v PDF (AM, CC, DT = splatnost, X-VS). QR obrázek se nedekóduje. Víc různých řetězců → chybí údaje.
  - `ui` / `mcp`: vlastník k vlastnímu ověřenému nahrání zadá údaje v Dokladech, MCP nástroj `register_document_facts`.
  - Jinak (běžné PDF bez strukturovaných dat, PNG, fotka JPEG) je doklad ke kontrole s důvodem „chybí údaje“; spolehlivé čtení částky z volného textu PDF neděláme.
- **VS** se normalizuje explicitně: jen 1–10 číslic, úvodní nuly se odstraní, samé nuly = bez VS. Porovnává se celý symbol, nikdy podřetězec.

### Rozhodnutí

Kandidáti jsou jen pohyby téže rodiny v okně −30 až +45 dní od data dokladu (nejvýš 100, jinak „víc shod“). Výdajový doklad hledá pohyb s opačným znaménkem.

- **Automatická vazba** jen u e-mailového zdroje a jen při jediné shodě měny, částky a data: buď s přesně stejným VS, nebo s jediným kandidátem bez VS u platby. Samotná částka při víc kandidátech nestačí.
- **Ke kontrole** s konkrétním důvodem (`reason`): chybí údaje, víc shod, platba se stejným VS v jiné měně, jediný kandidát s jiným VS, dílčí/souhrnná platba (i stejný VS s jinou částkou), refundace, kandidát už má aktivní doklad, jiný soubor se stejnými údaji (možný opakovaný import), do 45 dnů žádná platba, jediná shoda z ručního/MCP zdroje, nebo už dříve ručně rozhodnuto/vráceno. Dílčí a souhrnné platby se nikdy nevážou jako plná úhrada; rozdělené vazby nepodporujeme, doklad i kandidáti zůstávají.
- **Čeká na platbu**: kompletní údaje bez kandidáta. Noční cron (`runDocumentMatching`) čekající znovu vyhodnotí (nejvýš 200 na rodinu a běh, nejdéle nevyhodnocené první, takže se při limitu střídají).
- Ruční a MCP údaje se nikdy neváží samy: u jediné shody vznikne návrh sady (MCP vrací náhled, UI přesměruje na `/zmeny/:id`), který vlastník výslovně potvrdí.

### Atomicita, audit a undo

Automatická vazba je jedna sada `applyChanges` se zdrojem `import`: případný `documents` insert, `document_links` a `document_intakes.status='linked'` s auditem, ve stejné D1 dávce CAS stavu a údajů příjmu, údajů pohybu a ověřeného nahrávání a guard „pohyb nemá aktivní doklad“. Ze dvou souběžných dokladů na tentýž pohyb projde jen jeden, druhý skončí „kandidát už má doklad“. Opakovaný e-mail či upload stejného obsahu jen zvýší `received_count`; nevznikne druhý originál, příjem ani vazba.

Vlastník v `/t/:tenantId/doklady/parovani` (skupina „Doklady k párování“ i v Ke kontrole) vidí zdroj (e-mail, datum, odesílatel, předmět), hash, údaje s původem, okno a kandidáty; originál stáhne POST tlačítkem se stejnými hlavičkami jako přílohu. Detail nabízí i ruční výběr libovolného pohybu téže rodiny bez aktivního dokladu (období a hledání podle protistrany či VS), nezávisle na uložených kandidátech, takže lze připojit i doklad bez údajů nebo po odebrané vazbě. Potvrzení (`confirm_document_match`; server odmítne cizí pohyb, pohyb s aktivním jiným dokladem i dva doklady na jeden pohyb v téže sadě, při návrhu i postcondition guardem za zápisy vazeb v D1 dávce schválení; unique index nepoužíváme, protože ruční `link_document` dovoluje víc dokladů u jednoho pohybu) a odmítnutí (`dismiss_document_match`) jsou operace stejné politiky `mcp_documents_v1` (UI i `propose_document_changes`), zapisují se až schválením sady. Automatickou vazbu lze vrátit (undo sady, originál i pohyb zůstávají) nebo odebrat přes `unlink_document`; doklad s odebranou vazbou je zpět ke kontrole. Po jakémkoli auditovaném rozhodnutí automatika daný doklad už nikdy sama neváže. Údaje z e-mailu a zdroj příjmu jsou v D1 neměnné (trigger), ruční/MCP údaje lze opravit jen před vazbou.

Seznam a detail párování (`list_document_matches`, `get_document_match`) vidí jen aktuální vlastník s transactions read; host ani documents-only host neuvidí staging ani kandidáty. MCP výstupy procházejí globálním maskováním.

## Záruky (RFIN-79)

- `document_warranties` (migrace 0047): záruka k dokladu, volitelně k jeho položce (`item_position`), název věci,
  převzetí `starts_on`, poslední den `ends_on` (vždy po začátku), druh `statutory`/`extended`/`document` a poznámka.
- Zápis jen schválenou sadou `mcp_documents_v1`: `set_document_warranty` (nová nebo úprava podle `warrantyId`, konec
  datem, nebo počtem měsíců, ne obojím) a `remove_document_warranty`; audit a undo ve stejné dávce, vazba na položku
  nese snímek položky. UI formulář na `/doklady/zaruky` (hledání dokladu podle názvu) i MCP vytvářejí jen návrh.
- Náhrada položek (`set_document_items`) musí na pořadí záruky vázané na položku ponechat položku se stejným názvem,
  jinak se odmítne; záruka se tak nikdy tiše nepřesune na jinou věc.
- U druhu `statutory` bez konce se navrhne 24 měsíců od převzetí (§ 2165 odst. 1 OZ: vadu lze vytknout do dvou let
  od převzetí; u použité věci lze smluvně zkrátit až na rok, § 2168). Je to podklad k potvrzení, ne právní posouzení;
  prodloužená záruka a záruka podle dokladu konec nikdy neodhadují.
- Čtení: jen s modulem `documents` a jen u dokladu s aktivní vazbou (`VISIBLE_WARRANTY_SQL`); stránka Záruky,
  MCP `list_document_warranties` (active/ending/all) a skupina Ke kontrole „Záruky končící do 30 dnů“ (stejná
  podmínka `ENDING_SQL` pro počet i seznam). Spotřební položky se nesledují automaticky, záruku zadává vlastník.
- Follow-up: připomínka v měsíčním souhrnu.

## Podklad k DPH (RFIN-80)

- `document_tax` (migrace 0048, jeden záznam na doklad) a `document_tax_lines` (základ a daň po sazbách 21/12/0 v haléřích
  Kč, `0` = bez daně a daň 0). Existence záznamu znamená, že doklad patří k podnikání; `business_share` je výslovný
  podíl 1–100 %, nikdy odhad. Plnění `received`/`issued`, režim `domestic`/`reverse_charge`/`foreign_service`,
  protistrana, DIČ, evidenční číslo a DUZP podle § 29 odst. 1 zákona o DPH (daň se uvádí v české měně, proto se nic
  nepřepočítává).
- Zápis jen schválenou sadou `mcp_documents_v1`: `set_document_tax` (nahradí celý záznam i řádky) a `remove_document_tax`;
  audit a undo ve stejné dávce. UI formulář `/doklady/dph/doklad/:id` předvyplní řádky z položek dokladu jen tehdy,
  když všechny položky v Kč mají sazbu i částku DPH.
- Čtení jen vlastník (`requireTaxReader`) a jen doklady s aktivní vazbou, podle DUZP, období nejvýš rok a 1000 dokladů.
  Stránka `/doklady/dph` (souhrn podle směru, režimu a sazby, DPH k odpočtu = daň × podíl zaokrouhlená na haléř),
  CSV pro účetního (středník, desetinná čárka, BOM, ochrana proti vzorcům) a ZIP originálů (store, nejvýš 64 MiB,
  každý originál ověřený velikostí a SHA-256). MCP `get_vat_report` nevrací DIČ (u fyzické osoby z něj jde poznat
  rodné číslo), jen `vatIdPresent`; sdílené MCP maskování nahradí `counterparty_vat_id`/`counterpartyVatId` textem
  „skryto“ i v náhledech sad. Peněžní sloupce CSV zůstávají čísly i záporné (dobropis).
- Oddíl kontrolního hlášení (A.4/A.5, B.2/B.3) je orientační jen pro tuzemský režim podle hranice 10 000 Kč včetně daně
  z pokynů Finanční správy k tiskopisu (zákon hranici neuvádí); ostatní režimy posoudí účetní. Upozornění: chybějící
  evidenční číslo, DIČ u B.2/A.4 a jiných režimů, daň odchylná od sazby o víc než 1 Kč. Není to přiznání, KH ani XML pro EPO.
- Follow-up: export na Google Disk (2. fáze), nastavení podnikání domácnosti, pokud z aplikace bude služba.

## Čtení dokladů přes AI (RFIN-82)

- **Zapnutí:** provozovatel uloží API klíč OpenRouteru jako secret Workeru `DOCUMENT_AI_KEY`
  (`wrangler secret put DOCUMENT_AI_KEY`); čerpá se z kreditu účtu OpenRouter. Volitelně `DOCUMENT_AI_MODEL`
  (výchozí `anthropic/claude-opus-5.5`) a `DOCUMENT_AI_BASE_URL` (výchozí `https://openrouter.ai/api/v1`, jiná adresa
  kompatibilní s OpenRouterem, např. Cloudflare AI Gateway; jen https). Bez klíče je čtení vypnuté a stránka to řekne.
- **Souhlas rodiny:** `tenants.document_ai` (migrace 0050) zapíná jen aktuální vlastník na stránce Doklady,
  s auditem v `audit_log`. Bez souhlasu se originál nikam neposílá.
- **Fronta:** `document_ai_reads` (jeden řádek na originál podle SHA-256) je odvozený read model bez auditu.
  Nahrání v UI a doklad z e-mailu bez doložených údajů se zařadí; hodinový cron přečte nejvýš 3 originály,
  vlastník může tlačítkem přečíst hned. Lease 10 minut, nejvýš 3 pokusy; odmítnutí, neplatný klíč nebo
  fotka nad 5 MB končí `failed` a jde zařadit znovu.
- **Volání:** `POST /chat/completions` OpenRouteru (`fetch`, bez SDK), PDF jako část `file` (data URL, zpracování
  podle výchozího parseru OpenRouteru), PNG/JPEG jako `image_url`, strukturovaný výstup `response_format` JSON
  schema se `strict`, `provider.require_parameters` (jen poskytovatelé se strukturovaným výstupem)
  a `provider.data_collection: "deny"`. `finish_reason` `content_filter` je odmítnutí, chyby 401/402/403/404 jsou
  trvalé (neplatný klíč, došlý kredit, limit útraty, nedostupný model), 429/5xx se opakují. Obsah dokladu je pro
  model jen data.
- **Výstup je nedůvěryhodný:** `normalizeRead` propustí jen platná data (datum, měna ISO, částky přes
  `decimalToMinor`, VS přes `normalizeVs`, DIČ), jinak null s varováním; nic se nedopočítává. Položky se
  nabídnou jen celé; jejich součet proti celkové částce se jen ukáže.
- **Použití:** hotové čtení jen předvyplní formuláře: údaje k párování (vlastník je uloží jako `ui`),
  návrh položek `set_document_items` (jen doklad bez položek, schválení v náhledu sady) a daňové údaje
  (jen bez uložených údajů, rekapitulace DPH jen z dokladu v Kč). Výběr pohybu u nahrání nabídne
  `suggestTransactions`: pohyby bez dokladu se stejnou měnou a částkou (nebo VS) v okně −30/+45 dní od data
  dokladu, nejbližší předvybraný; uložené údaje dokladu mají přednost před čtením. Vazbu dál navrhuje
  a schvaluje vlastník. U příjmu z e-mailu je přečtený souhrn jen
  informace na detailu párování; automatické párování ho nikdy nepoužije.

## Položky dokladu (RFIN-77)

`document_items` (migrace 0046) drží položky schváleného dokladu: pořadí 1–400, název, množství a jednotku (text, desetinná tečka), částku **včetně DPH** v nejmenších jednotkách měny dokladu (sleva záporná), sazbu DPH (text, např. `21`) a částku DPH, druh (`item`, `discount`, `tip`, `delivery`, `fee`, `deposit`) a původ (`isdoc`, `ui`, `mcp`). Neznámá sazba či DPH je NULL, nikdy nula. Kategorie položky tu není; přiřazuje ji až rozpad pohybu (RFIN-78), aby katalog kategorií nezískal další vazbu.

- **ISDOC:** při příjmu e-mailu se řádky `InvoiceLine` (popis, `InvoicedQuantity` s `unitCode`, `LineExtensionAmountTaxInclusive`, `LineExtensionTaxAmount`, `ClassifiedTaxCategory/Percent`) uloží jen s platnými údaji dokladu do neměnného `document_intakes.items` (JSON, trigger brání změně). Chybí-li některému řádku název nebo částka s DPH, nebo je jich víc než 400, neuloží se nic: neúplný rozpis by vypadal jako úplný. Cizí měna se neodvozuje stejně jako u součtů.
- **Převzetí:** automatická vazba i potvrzené párování (`confirm_document_match`) vloží položky příjmu se zdrojem `isdoc` ve stejné sadě, ale jen když doklad ještě žádné položky nemá. Undo sady je smaže.
- **Ruční a MCP zápis:** operace `set_document_items {documentId,currency,items[]}` v `propose_document_changes` nahradí celý seznam (smazání starých + vložení nových, prázdný seznam položky odebere) jen u schváleného dokladu. Starý stav hlídají snapshoty položek a UNIQUE pořadí, takže souběžný návrh nad jiným stavem se při schválení odmítne. Sada nad 500 změn se odmítne.
- **Čtení:** `get_document_items {documentId}` a stránka `/t/:tenantId/doklady/polozky/:id` s modulem Doklady (i documents-only host) ukazují položky aktivně vázaného dokladu a součet po měnách; seznam dokladů má počet položek. Detail párování ukáže položky z ISDOC ještě před vazbou. Součet položek se s částkou pohybu neporovnává ani nedorovnává; to je práce rozpadu (RFIN-78).

### Google Disk (follow-up)

Připojení Disku z RFIN-9 má jen scope `drive.file` (soubory vytvořené aplikací), takže faktury uložené uživatelem na Disku server číst nemůže a nový široký scope nepřidáváme. Podporovaná cesta je MCP: klient s vlastním přístupem ke Disku přečte fakturu, nahraje ji přes `start/upload/finalize_document_upload` a údaje (VS, částka, měna, datum) zadá `register_document_facts` (původ `mcp`), vazbu pak vlastník potvrdí. Přímý import z Disku by vyžadoval provozní aktivaci: Google Picker v UI (API klíč a povolené Picker API v Google Cloud projektu, JS v prohlížeči, stále `drive.file` jen pro vybrané soubory), nebo citlivý scope `drive.readonly` s ověřením aplikace u Googlu. Ani jedno není součástí RFIN-36.
