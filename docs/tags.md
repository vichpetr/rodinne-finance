# Tagy pohybů (RFIN-53)

Tag je volitelné doplňkové označení bankovního pohybu (např. „dovolená“ nebo „projekt A“). Pohyb má dál právě
jednu hlavní kategorii; tagů může mít víc a nezávisle na ní, takže se kvůli jemnějšímu rozlišení nemusí množit
kategorie. Tagy nikdy nejsou povinné, nemění kategorii, typ, provenance, částky ani bankovní údaje a nevstupují do
učení pravidel, Přehledů, Rozpočtu ani souhrnů.

## Data (migrace 0037)

- `tags (tenant_id, id, name, name_key, archived, created_at)`, PK `(tenant_id, id)`, `UNIQUE (tenant_id, name_key)`.
  CHECK hlídá normalizovaný název (1–60 znaků, bez okrajových a zdvojených mezer) a malá písmena klíče.
- `transaction_tags (tenant_id, id, transaction_id, tag_id, created_at)`, `UNIQUE (tenant_id, transaction_id, tag_id)`,
  složené cizí klíče `(tenant_id, transaction_id) → transactions` a `(tenant_id, tag_id) → tags`, takže vazba
  nemůže ukázat na tag ani pohyb jiné rodiny. Trigger omezuje počet na 20 tagů na pohyb pro každého zapisovatele.
- Aditivní migrace bez backfillu a bez názvů v kódu.

## Normalizace názvu

Název se převede na NFC, každý běh bílých znaků (včetně tabulátoru a nedělitelné mezery) na jednu mezeru a ořízne
se. Prázdný, delší než 60 znaků nebo s řídicími/neviditelnými znaky (`\p{Cc}`, `\p{Cf}`) se odmítne, nic se tiše
nezkracuje. Jedinečnost v rodině je podle `name_key = toLowerCase()` normalizovaného názvu v aplikaci, tedy bez
rozdílu velikosti písmen i u české diakritiky („Čechy“ = „čechy“). To je záměrně silnější než ASCII `lower()`
v hledání (`containsSql`), aby nevznikaly dvojice lišící se jen velkým písmenem s háčkem. SQLite `lower()` v CHECK
hlídá jen ASCII část klíče; klíč zapisuje vždy aplikace spolu s názvem ve stejné operaci, undo vrací obojí.

## Katalog (`/t/:tenantId/tagy`)

Jen aktuální vlastník (`transactions:write`; člen a host dostanou 403, cizí rodina 404). Odkaz je na stránce
Kategorie a v patičce Pohybů, samostatná položka menu není. Založení, přejmenování (s CAS na původní název) a
archivace/obnovení jsou sady `applyChanges` (source `ui`) s auditem; hláška nabízí Vrátit a stránka ukazuje
posledních 10 změn tagů včetně autosave vazeb s tlačítkem Vrátit. Vrácení jde přes `revertChangeSet`, které znovu
ověří snapshot dotčených řádků: změněný tag nebo vazbu odmítne.

Tag se nikdy nemaže. Jediné smazání je vrácení jeho založení (`undoActions` v `changes.ts`) a i to odmítne cizí klíč,
pokud už má tag vazby. Archivovaný tag se nenabízí k novému přiřazení (UI i server), ale u stávajících pohybů
zůstává jako čárkovaný štítek a lze podle něj filtrovat. Přejmenování ani archivace vazby nemění.

## Přiřazení v Pohybech

Každý bankovní řádek ukazuje nenápadné štítky. Vlastník má u nich × pro odebrání a malý výběr „+ tag“ s aktivními
tagy, které pohyb ještě nemá; bez katalogu a bez tagů se editor nezobrazí vůbec. Uložení je automatické stejným
mechanismem jako kategorie (docs/transaction-autosave.md): `POST /t/:tenantId/pohyby/:id/tagy`, stejné hlášky a stav
řádku. Undo vazeb je na stránce Tagy (Poslední změny tagů).

Hotovostní pohyby tagy zatím nemají (odloženo): editují se na vlastní stránce a tvoří minoritní část dat. Filtr tagů
je proto vylučuje.

## Filtr

Parametr `tag` (opakovaný, nejvýš 10) v Pohybech: pohyb musí mít **všechny** vybrané tagy (AND), což formulář
uvádí v legendě „Tagy (pohyb má všechny vybrané)“. Každý tag je samostatný `EXISTS` v podmínce, takže řádek
seznamu, počet, součty i stránkování započítají každý pohyb právě jednou. Archivované tagy jsou ve filtru s
označením.

## MCP

- `list_transactions` (a `list_unclassified`) vrací u pohybu `tags: [{id, name, archived}]`; `tagIds` filtruje
  pohyby se všemi uvedenými tagy i v `summarize_transactions`. Nový nástroj `list_tags` vrací katalog
  (`archived=false` výchozí) s počtem pohybů.
- Názvy tagů procházejí sdíleným maskováním jako každý text (název, který vypadá jako číslo účtu, se zamaskuje).
- Zápis tagů přes MCP zatím není (odloženo): vyžaduje rozšíření schvalovací politiky o tagy a jejich náhled.

## Záloha

Obě tabulky mají `tenant_id`, takže je noční export i šifrovaná záloha rodiny zahrnou automaticky (docs/backup.md).
Receipty autosave tagů jsou v `transaction_save_receipts` a záloha je vynechává jako ostatní receipty.
