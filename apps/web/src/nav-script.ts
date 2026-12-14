import { assetVersion } from './styles';

export const MENU_COOKIE = 'rf_menu';

/**
 * Sbalení levého menu na ikony (stav v cookie, kterou čte i server) a zavírání přepínače domácnosti.
 * Bez JavaScriptu zůstává menu rozbalené a přepínač se zavírá klepnutím na souhrn.
 */
export const NAV_JS = `(() => {
  const toggle = document.querySelector('[data-rail-toggle]');
  if (toggle) {
    toggle.hidden = false;
    toggle.addEventListener('click', () => {
      const collapsed = document.body.classList.toggle('rail-collapsed');
      toggle.setAttribute('aria-pressed', String(collapsed));
      document.cookie = '${MENU_COOKIE}=' + (collapsed ? 'collapsed' : 'open') +
        '; path=/; max-age=31536000; samesite=lax' + (location.protocol === 'https:' ? '; secure' : '');
      if (collapsed) document.querySelectorAll('details.nav-group').forEach((d) => { d.open = true; });
    });
  }
  const close = (except) => document.querySelectorAll('details.switcher[open]').forEach((d) => {
    if (d !== except) d.open = false;
  });
  document.addEventListener('click', (e) => close(e.target.closest && e.target.closest('details.switcher')));
  document.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const open = document.querySelector('details.switcher[open]');
    if (open) { open.open = false; open.querySelector('summary').focus(); }
    const drawer = document.getElementById('menu-open');
    if (drawer && drawer.checked) drawer.checked = false;
  });
})();`;

export const NAV_JS_URL = `/assets/nav.js?v=${assetVersion(NAV_JS)}`;
