# Rozložení UI (RFIN-55)

Stránky pod `/t/:tenantId/` vykresluje `tenantPage` (`apps/web/src/layout.ts`): horní lišta s přepínačem
domácnosti, levé menu, drobečková navigace „Domácnost / Skupina / Stránka“ a obsah. Přihlášení, výběr
domácnosti, souhlas MCP, klíč k zálohám a chybové stránky používají jednodušší `page` bez menu.

- **Menu** (`NAV` v `layout.ts`) má skupiny Přehledy, Transakce a Domácnost. Viditelnost položky kopíruje
  kontrolu přístupu její routy (role, moduly hosta), takže menu nikdy nevede na 403. Položky bez stránky
  (Předplatná, Rozpočet) jsou neaktivní „připravujeme“. Aktivní položka je nejdelší shoda prefixu cesty.
- **Odznaky** počítá jeden dotaz přes `TenantScope.prepare`, jen při `transactions:read`: pohyby bez kategorie,
  výpisy ve stavu `failed`; vlastníkovi navíc čekající sady změn (`proposed` s politikou z `CHANGE_POLICIES`)
  - čekající návrhy pravidel a e-maily od nepovoleného odesílatele za posledních 30 dní.
- **Sbalení na ikony**: cookie `rf_menu=collapsed` nastavuje skript `/assets/nav.js`; server ji čte, takže se
  stránka vykreslí správně i bez JS. Bez cookie je menu rozbalené. Na úzké obrazovce (≤ 900 px) je menu
  výsuvný panel ovládaný checkboxem (funguje bez JS). Skupiny jsou `<details>`.
- **Výchozí domácnost** je `users.default_tenant_id` (migrace 0023). `/` přesměruje při jediné domácnosti nebo
  při uložené výchozí, ve které je uživatel stále členem; jinak ukáže výběr (`/?vyber=1` ho vynutí). Ukládá ji
  `POST /vychozi-domacnost` (CSRF přes kontrolu Origin, jen domácnost, kde je uživatel členem). Je to nastavení
  uživatele, ne data rodiny, proto se neaudituje (stejně jako jméno a poslední přihlášení).
- Barva avataru domácnosti je odvozená z jejího id (8 tříd `av-N`), protože CSP nepovoluje inline styly.
- Světlý i tmavý režim přes `prefers-color-scheme` a CSS proměnné v `styles.ts`.
