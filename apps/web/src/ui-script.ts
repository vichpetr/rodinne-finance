import { ICONS } from './icons';
import { MONTHS } from './period';
import { assetVersion } from './styles';

/** Odpočet zmizení hlášky; `duration` null = zůstává do zavření. Najetí i fokus odpočet pozastaví. */
export const TOAST_TIMER = `function toastTimer(remove, clock, duration) {
  let remaining = duration || 0, started = 0, timer = null;
  const pauses = new Set();
  const stop = () => { if (timer !== null) { clock.clearTimeout(timer); timer = null; remaining = Math.max(0, remaining - (clock.now() - started)); } };
  const resume = () => { if (duration && !pauses.size && timer === null) { started = clock.now(); timer = clock.setTimeout(() => {timer = null; remove();}, remaining); } };
  resume();
  return { pause(key) { pauses.add(key); stop(); }, resume(key) { pauses.delete(key); resume(); }, close() {stop(); remove();} };
}`;

/**
 * Po autosave zapíše vrácená `fields` (jméno → text) do skrytých polí formuláře. Má-li pole `data-state-key`,
 * dostanou novou hodnotu i skrytá pole se stejným klíčem v ostatních formulářích (např. propojení a smazání téhož
 * záznamu), aby je server neodmítl jako zastaralé.
 */
export const APPLY_FIELDS = `function applyFields(form, fields, root) {
  if (!fields || typeof fields !== 'object') return;
  for (const [name, value] of Object.entries(fields)) {
    if (typeof value !== 'string') continue;
    for (const input of form.querySelectorAll('input[type="hidden"]')) {
      if (input.name !== name) continue;
      input.value = value;
      const key = input.getAttribute('data-state-key');
      if (key)
        for (const other of root.querySelectorAll('input[type="hidden"][data-state-key]'))
          if (other.getAttribute('data-state-key') === key && other.name === name) other.value = value;
    }
  }
}`;

const svg = (d: string) =>
  `<svg class="icon" width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true" focusable="false"><path d="${d}"></path></svg>`;

/**
 * Společné chování stránek: hlášky (toasty), nápověda za ikonou „i“, zavírání potvrzovacích
 * panelů, kopírování `data-copy` do schránky a automatické ukládání formulářů `data-autosave-form` přes fetch (bez JS běžný POST).
 */
export const UI_JS = `(() => {
  const toastTimer = ${TOAST_TIMER};
  const applyFields = ${APPLY_FIELDS};
  const clock = {now: () => Date.now(), setTimeout: (f,n) => setTimeout(f,n), clearTimeout: id => clearTimeout(id)};
  const ICON = ${JSON.stringify({ success: svg(ICONS.check), info: svg(ICONS.info), warning: svg(ICONS.warning), error: svg(ICONS.error) })};
  const TIMEOUT = {success: 5000, info: 5000, warning: 8000, error: null};
  let region = document.querySelector('[data-toasts]');
  function ensureRegion() {
    if (!region) { region = document.createElement('section'); region.className = 'toasts'; region.setAttribute('aria-label','Oznámení'); region.dataset.toasts = ''; document.body.append(region); }
    return region;
  }
  function wire(item, duration, returnFocus) {
    const close = item.querySelector('[data-toast-close]');
    if (close) close.hidden = false;
    const timer = toastTimer(() => {
      const focused = item.contains(document.activeElement);
      item.remove();
      if (focused && returnFocus && document.contains(returnFocus)) returnFocus.focus();
    }, clock, duration);
    if (close) close.addEventListener('click', () => timer.close());
    item.addEventListener('mouseenter', () => timer.pause('hover'));
    item.addEventListener('mouseleave', () => timer.resume('hover'));
    item.addEventListener('focusin', () => timer.pause('focus'));
    item.addEventListener('focusout', e => { if (!item.contains(e.relatedTarget)) timer.resume('focus'); });
    item.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); e.stopPropagation(); timer.close(); } });
    return () => timer.close();
  }
  function toast(kind, text, opts) {
    opts = opts || {};
    const item = document.createElement('div');
    item.className = 'toast toast-' + kind;
    item.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    item.insertAdjacentHTML('afterbegin', ICON[kind] || '');
    const message = document.createElement('span'); message.className = 'toast-text'; message.textContent = text;
    const close = document.createElement('button'); close.type = 'button'; close.className = 'toast-close'; close.dataset.toastClose = ''; close.setAttribute('aria-label','Zavřít oznámení'); close.textContent = '×';
    item.append(message, close);
    ensureRegion().append(item);
    return wire(item, TIMEOUT[kind] === undefined ? 5000 : TIMEOUT[kind], opts.returnFocus);
  }
  for (const item of document.querySelectorAll('[data-toasts] .toast')) wire(item, Number(item.dataset.timeout) || null, null);

  const STATE_TEXT = {saving: 'Ukládám…', pending: 'Čeká na uložení…', saved: 'Uloženo', error: 'Neuloženo'};
  function saveState(el, state, text, onRetry) {
    if (!el) return;
    el.hidden = false;
    el.dataset.state = state;
    el.textContent = '';
    if (state === 'saved') el.insertAdjacentHTML('afterbegin', ICON.success);
    el.append(document.createTextNode(text || STATE_TEXT[state] || ''));
    if (state === 'error' && onRetry) {
      el.append(document.createTextNode(' · '));
      const b = document.createElement('button'); b.type = 'button'; b.className = 'link'; b.textContent = 'zkusit znovu';
      b.addEventListener('click', onRetry); el.append(b);
    }
  }
  window.rfUi = {toast, saveState};

  const closeTips = except => document.querySelectorAll('.tip.open').forEach(t => {
    if (t !== except) { t.classList.remove('open'); t.querySelector('[data-tip-toggle]').setAttribute('aria-expanded','false'); }
  });
  document.addEventListener('click', e => {
    const toggle = e.target.closest && e.target.closest('[data-tip-toggle]');
    if (toggle) {
      const tip = toggle.closest('.tip');
      const open = !tip.classList.contains('open');
      closeTips(tip);
      tip.classList.toggle('open', open);
      toggle.setAttribute('aria-expanded', String(open));
      return;
    }
    const opener = e.target.closest && e.target.closest('[data-dialog-open]');
    const only = opener && opener.getAttribute('data-select-only');
    if (only) {
      const target = document.getElementById(opener.getAttribute('data-dialog-open'));
      for (const box of document.querySelectorAll('input[type="checkbox"][form]:not([data-select-all])'))
        if (target && box.form && target.contains(box.form)) box.checked = box.value === only;
      syncSelection();
    }
    if (opener) {
      const dialog = document.getElementById(opener.getAttribute('data-dialog-open'));
      if (dialog && !dialog.open) { e.preventDefault(); dialog.showModal(); }
      return;
    }
    closeTips(null);
    const inside = e.target.closest && e.target.closest('details.confirm');
    document.querySelectorAll('details.confirm[open]').forEach(d => { if (d !== inside) d.open = false; });
    const period = e.target.closest && e.target.closest('details[data-period]');
    document.querySelectorAll('details[data-period][open]').forEach(d => { if (d !== period) d.open = false; });
  });
  function syncSelection() {
    const counts = {};
    for (const box of document.querySelectorAll('input[type="checkbox"][form]:not([data-select-all])'))
      counts[box.getAttribute('form')] = (counts[box.getAttribute('form')] || 0) + (box.checked ? 1 : 0);
    for (const el of document.querySelectorAll('[data-selection-count]')) el.textContent = String(counts[el.getAttribute('data-selection-count')] || 0);
    for (const el of document.querySelectorAll('[data-requires-selection]')) el.disabled = !counts[el.getAttribute('data-requires-selection')];
    for (const all of document.querySelectorAll('[data-select-all]')) {
      const boxes = document.querySelectorAll('input[type="checkbox"][form="' + all.getAttribute('data-select-all') + '"]');
      const n = counts[all.getAttribute('data-select-all')] || 0;
      all.checked = boxes.length > 0 && n === boxes.length;
      all.indeterminate = n > 0 && n < boxes.length;
    }
  }
  document.addEventListener('change', e => {
    const all = e.target.closest && e.target.closest('[data-select-all]');
    if (all) for (const box of document.querySelectorAll('input[type="checkbox"][form="' + all.getAttribute('data-select-all') + '"]')) box.checked = all.checked;
    if (all || (e.target.matches && e.target.matches('input[type="checkbox"][form]'))) syncSelection();
    autoChange(e.target);
  });
  syncSelection();
  // Odeslaný POST formulář zablokuje svá tlačítka, aby dvojklik neposlal akci dvakrát. Po návratu zpět (bfcache)
  // nebo když stránka neodejde (např. stažení souboru), se tlačítka znovu uvolní.
  const unlock = form => { delete form.dataset.submitting; for (const el of form.elements) if (el.dataset.submitLock) { el.disabled = false; delete el.dataset.submitLock; } };
  document.addEventListener('submit', e => {
    const form = e.target;
    if (!(form instanceof HTMLFormElement) || form.hasAttribute('data-autosave-form') || (form.target && form.target !== '_self')) return;
    const method = ((e.submitter && e.submitter.getAttribute('formmethod')) || form.getAttribute('method') || 'get').toLowerCase();
    if (method !== 'post') return;
    if (form.dataset.submitting) { e.preventDefault(); return; }
    setTimeout(() => {
      if (e.defaultPrevented) return;
      form.dataset.submitting = '1';
      for (const el of form.elements) if (el.type === 'submit' && !el.disabled) { el.disabled = true; el.dataset.submitLock = '1'; }
      setTimeout(() => unlock(form), 10000);
    }, 0);
  });
  window.addEventListener('pageshow', e => { if (e.persisted) for (const form of document.forms) unlock(form); });
  // Ctrl+K / Cmd+K zaměří hledání v horní liště (RFIN-88), Escape v něm hledání opustí.
  document.addEventListener('keydown', e => {
    if (e.key.toLowerCase() !== 'k' || !(e.ctrlKey || e.metaKey) || e.altKey || e.shiftKey) return;
    const input = document.querySelector('[data-global-search]');
    if (!input) return;
    e.preventDefault();
    input.focus();
    input.select();
  });
  document.addEventListener('keydown', e => {
    if (e.key === 'Escape' && e.target instanceof HTMLElement && e.target.matches('[data-global-search]')) { e.target.blur(); return; }
    if (e.key !== 'Escape') return;
    const tip = document.querySelector('.tip.open');
    if (tip) { closeTips(null); tip.querySelector('[data-tip-toggle]').focus(); }
    const confirmOpen = document.querySelector('details.confirm[open]');
    if (confirmOpen) { confirmOpen.open = false; confirmOpen.querySelector('summary').focus(); }
    const periodOpen = document.querySelector('details[data-period][open]');
    if (periodOpen) { e.preventDefault(); periodOpen.open = false; periodOpen.querySelector('summary').focus(); }
  });

  const MONTHS = ${JSON.stringify(MONTHS)};
  const fmtPeriod = v => {
    let m = /^(\\d{4})-(\\d{2})-(\\d{2})$/.exec(v);
    if (m) return m[3] + '. ' + m[2] + '. ' + m[1];
    m = /^(\\d{4})-(\\d{2})$/.exec(v);
    return m ? MONTHS[Number(m[2]) - 1] + ' ' + Number(m[1]) : v;
  };
  // Lišta filtrů: odešle se sama po změně pole; tlačítko zůstává pro Enter v hledání a pro čtečky.
  function submitFilter(form) { if (form.checkValidity()) form.requestSubmit(); else form.reportValidity(); }
  const fieldTimers = new WeakMap();
  function autoChange(el) {
    const form = el.closest && el.closest('form[data-autosubmit]');
    if (!form || el.closest('details[data-period]')) return;
    if (el.tagName === 'SELECT' || el.type === 'checkbox' || el.type === 'radio') { submitFilter(form); return; }
    if (['text', 'search'].includes(el.type)) { submitFilter(form); return; }
    if (!['date', 'month', 'number'].includes(el.type)) return;
    // Datum psané z klávesnice je platné už po prvních číslicích roku: počkat, až psaní skončí.
    clearTimeout(fieldTimers.get(el));
    fieldTimers.set(el, setTimeout(() => submitDates(form, el), 700));
  }
  const dateInputs = form => [...form.querySelectorAll('input[type="date"], input[type="month"]')].filter(i => !i.closest('details[data-period]'));
  // Rozsah Od–Do se odešle, až je celý platný a uživatel už nepíše do druhého pole.
  function submitDates(form, el) {
    const active = document.activeElement;
    const dates = dateInputs(form);
    if (active && active !== el && dates.includes(active)) { form.dataset.pendingDates = '1'; return; }
    delete form.dataset.pendingDates;
    for (const i of el.type === 'number' ? [el] : dates)
      if (i.value && (!i.checkValidity() || (i.type !== 'number' && Number(i.value.slice(0, 4)) < 1900))) return;
    for (let k = 1; k < dates.length; k++)
      if (dates[k - 1].type === dates[k].type && dates[k - 1].value && dates[k].value && dates[k - 1].value > dates[k].value) return;
    submitFilter(form);
  }
  document.addEventListener('focusout', e => {
    const form = e.target.closest && e.target.closest('form[data-autosubmit]');
    if (!form || !form.dataset.pendingDates || dateInputs(form).includes(e.relatedTarget)) return;
    submitDates(form, e.target);
  });
  for (const form of document.querySelectorAll('form[data-autosubmit]')) form.classList.add('fb-auto');
  // Výběr ve filtru široký jen podle zvolené volby; kde prohlížeč neumí field-sizing, změří se text.
  if (!(window.CSS && CSS.supports('field-sizing', 'content'))) {
    const ctx = document.createElement('canvas').getContext('2d');
    const fit = sel => {
      const cs = getComputedStyle(sel);
      ctx.font = cs.fontWeight + ' ' + cs.fontSize + ' ' + cs.fontFamily;
      const opt = sel.options[sel.selectedIndex];
      const extra = ['paddingLeft', 'paddingRight', 'borderLeftWidth', 'borderRightWidth'].reduce((n, k) => n + (parseFloat(cs[k]) || 0), 0);
      sel.style.width = Math.ceil(ctx.measureText(opt ? opt.text : '').width + extra + 26) + 'px';
    };
    for (const sel of document.querySelectorAll('.filter-bar select')) { fit(sel); sel.addEventListener('change', () => fit(sel)); }
  }
  for (const p of document.querySelectorAll('details[data-period]')) {
    const from = p.querySelector('[data-period-from]'), to = p.querySelector('[data-period-to]');
    const label = p.querySelector('[data-period-label]'), done = p.querySelector('[data-period-done]');
    const presets = [...p.querySelectorAll('[data-period-preset]')];
    p.querySelector('[data-period-presets]').hidden = false;
    done.hidden = false;
    const update = () => {
      const hit = presets.find(b => b.dataset.from === from.value && b.dataset.to === to.value);
      for (const b of presets) b.setAttribute('aria-pressed', String(b === hit));
      label.textContent = hit ? hit.dataset.label
        : !from.value && !to.value ? p.dataset.empty
        : !to.value ? 'od ' + fmtPeriod(from.value)
        : !from.value ? 'do ' + fmtPeriod(to.value)
        : from.value === to.value ? fmtPeriod(from.value)
        : fmtPeriod(from.value) + ' – ' + fmtPeriod(to.value);
    };
    const form = p.closest('form[data-autosubmit]');
    const initial = from.value + '|' + to.value;
    for (const b of presets) b.addEventListener('click', () => { from.value = b.dataset.from; to.value = b.dataset.to; update(); if (form) p.open = false; });
    // V automatickém filtru se změněné období použije při zavření panelu (Hotovo, předvolba, klik mimo).
    if (form) p.addEventListener('toggle', () => { if (!p.open && from.value + '|' + to.value !== initial) submitFilter(form); });
    from.addEventListener('input', update);
    to.addEventListener('input', update);
    done.addEventListener('click', () => { p.open = false; p.querySelector('summary').focus(); });
  }

  if (navigator.clipboard) for (const btn of document.querySelectorAll('[data-copy]')) {
    btn.hidden = false;
    btn.addEventListener('click', () => navigator.clipboard.writeText(btn.dataset.copy).then(
      () => toast('success', 'Zkopírováno do schránky.'),
      () => toast('error', 'Kopírování se nepovedlo. Označte text a zkopírujte ho ručně.')));
  }

  const forms = [];
  for (const form of document.querySelectorAll('form[data-autosave-form]')) {
    const status = form.querySelector('[data-save-status]');
    const submit = form.querySelector('[data-autosave-submit]');
    if (submit) submit.hidden = true;
    const s = {timer: null, inflight: false, dirty: false, manual: false, error: null, dismiss: null};
    forms.push(s);
    const schedule = delay => { if (s.timer) clearTimeout(s.timer); s.timer = setTimeout(save, delay); };
    async function save() {
      s.timer = null;
      if (s.manual) return;
      if (s.inflight) return;
      if (!form.checkValidity()) { form.reportValidity(); saveState(status, 'error', 'Neuloženo – opravte zvýrazněné pole'); return; }
      s.inflight = true; s.dirty = false;
      saveState(status, 'saving');
      try {
        let res;
        try {
          res = await fetch(form.action, {method: 'POST', body: new FormData(form), credentials: 'same-origin', redirect: 'manual', headers: {'Accept': 'application/json'}});
        } catch (e) { throw new Error('Spojení se přerušilo. Změna není potvrzená.'); }
        if (!(res.headers.get('content-type') || '').includes('application/json'))
          throw new Error([0, 401, 403].includes(res.status) || res.type === 'opaqueredirect' ? 'Přihlášení nebo oprávnění se změnilo. Obnovte stránku.' : 'Server nevrátil potvrzení. Změna není potvrzená.');
        const data = await res.json();
        if (!res.ok || data.ok !== true) throw new Error(typeof data.error === 'string' ? data.error : 'Uložení bylo odmítnuto.');
        applyFields(form, data.fields, document);
        s.error = null;
        if (s.dismiss) { s.dismiss(); s.dismiss = null; }
        if (!s.dirty) saveState(status, 'saved');
      } catch (e) {
        s.error = e.message;
        saveState(status, 'error', 'Neuloženo: ' + e.message, () => save());
        if (s.dismiss) s.dismiss();
        s.dismiss = toast('error', e.message, {returnFocus: form.querySelector('input,select')});
      } finally {
        s.inflight = false;
        if (s.dirty) schedule(0);
      }
    }
    const isManual = t => t.closest('[data-autosave-manual]') || t.matches('[data-autosave-manual]');
    const suspend = () => {
      s.manual = true;
      if (s.timer) { clearTimeout(s.timer); s.timer = null; }
      if (submit) submit.hidden = false;
      saveState(status, 'pending', 'Neuloženo – tato pole se ukládají tlačítkem');
    };
    form.addEventListener('input', e => { if (!s.manual && isManual(e.target)) suspend(); });
    form.addEventListener('change', e => {
      if (isManual(e.target)) { if (!s.manual) suspend(); return; }
      s.dirty = true;
      if (s.manual) return;
      saveState(status, 'pending');
      if (!s.inflight) schedule(400);
    });
    form.addEventListener('submit', e => {
      if (s.manual) { s.manual = false; s.dirty = false; return; }
      e.preventDefault();
      s.dirty = true;
      if (!s.inflight) schedule(0);
    });
  }
  window.addEventListener('beforeunload', e => {
    if (forms.some(s => s.dirty || s.inflight || s.error || s.manual)) { e.preventDefault(); e.returnValue = ''; }
  });
})();`;

export const UI_JS_URL = `/assets/ui.js?v=${assetVersion(UI_JS)}`;
