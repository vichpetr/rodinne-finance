import { assetVersion } from './styles';
import { TOAST_TIMER } from './ui-script';

export const SAVE_MODEL = `function createSaveModel(initial, send, changed, clock, makeId, userId, fields = ['category_id']) {
  const same = (a, b) => JSON.stringify(a) === JSON.stringify(b);
  let confirmed = {...initial}, desired = Object.fromEntries(fields.map(k => [k, initial[k]]));
  let flight = null, timer = null, running = false, error = null, reload = false, acknowledged = 0;
  const differs = () => Object.keys(desired).some(k => !same(desired[k], confirmed[k]));
  const state = () => ({confirmed: {...confirmed}, desired: {...desired}, pending: !!flight || differs(), running, error, reload, acknowledged});
  const notify = () => changed(state());
  async function pump() {
    timer = null;
    if (running || error) return;
    if (!flight) {
      const patch = Object.fromEntries(Object.entries(desired).filter(([k,v]) => !same(confirmed[k], v)));
      if (!Object.keys(patch).length) { notify(); return; }
      flight = {requestId: makeId(), userId, base: {...confirmed}, patch};
    }
    running = true; notify();
    try {
      const result = await send(flight);
      if (JSON.stringify(result.current) !== JSON.stringify(result.saved)) {
        reload = true; throw new Error('Dřívější pokus byl uložen, ale pohyb se od té doby změnil. Obnovte stránku a porovnejte změny.');
      }
      confirmed = {...result.saved}; flight = null; running = false; error = null; acknowledged++;
      notify();
      if (differs()) timer = clock.setTimeout(pump, 0);
    } catch (e) {
      running = false; error = e.message || 'Uložení se nepodařilo potvrdit.';
      reload = reload || !!e.reload;
      if (e.definite) flight = null;
      notify();
    }
  }
  return {
    state,
    choose(next) {
      desired = {...next};
      if (timer !== null) clock.clearTimeout(timer);
      timer = null;
      notify();
      if (!running && !error) timer = clock.setTimeout(pump, 300);
    },
    flush() { if (timer !== null) clock.clearTimeout(timer); timer = null; if (!error) void pump(); },
    retry() { if (running || reload) return; error = null; void pump(); },
  };
}`;

export const TRANSACTION_JS = `(() => {
  const createSaveModel = ${SAVE_MODEL};
  const toastTimer = ${TOAST_TIMER};
  const clock = {now: () => Date.now(), setTimeout: (f,n) => setTimeout(f,n), clearTimeout: id => clearTimeout(id)};
  const root = document.querySelector('[data-autosave]');
  if (!root) return;
  const models = [];
  let leaving = false;
  const offset = Number(root.dataset.serverTime) - Date.now();
  const makeId = () => {
    const bytes = crypto.getRandomValues(new Uint8Array(16));
    let t = Math.floor(Date.now() + offset);
    for (let i=5;i>=0;i--) { bytes[i] = t % 256; t = Math.floor(t/256); }
    bytes[6] = (bytes[6] & 15) | 112; bytes[8] = (bytes[8] & 63) | 128;
    const h = Array.from(bytes,b => b.toString(16).padStart(2,'0')).join('');
    return h.slice(0,8)+'-'+h.slice(8,12)+'-'+h.slice(12,16)+'-'+h.slice(16,20)+'-'+h.slice(20);
  };
  const fallbackToast = (kind, text, opts) => {
    const region = document.querySelector('[data-toasts]') || document.body;
    const item = document.createElement('div'); item.className = 'toast toast-' + kind; item.setAttribute('role', kind === 'error' ? 'alert' : 'status');
    const message = document.createElement('span'); message.className = 'toast-text'; message.textContent = text;
    const close = document.createElement('button'); close.type = 'button'; close.className = 'toast-close'; close.textContent = '×'; close.setAttribute('aria-label','Zavřít oznámení');
    item.append(message, close); region.append(item);
    const timer = toastTimer(() => {
      const focused = item.contains(document.activeElement); item.remove();
      if (focused && opts.returnFocus) opts.returnFocus.focus();
    }, clock, kind === 'error' ? null : 5000);
    close.addEventListener('click', () => timer.close());
    item.addEventListener('mouseenter', () => timer.pause('hover'));
    item.addEventListener('mouseleave', () => timer.resume('hover'));
    item.addEventListener('focusin', () => timer.pause('focus'));
    item.addEventListener('focusout', e => { if (!item.contains(e.relatedTarget)) timer.resume('focus'); });
    item.addEventListener('keydown', e => { if (e.key === 'Escape') { e.preventDefault(); timer.close(); } });
    return () => timer.close();
  };
  const toast = (text, persistent, form) =>
    (window.rfUi ? window.rfUi.toast : fallbackToast)(persistent ? 'error' : 'success', text, {returnFocus: form.querySelector('select')});
  const showState = (el, state, text) => {
    if (window.rfUi) { window.rfUi.saveState(el, state, text); return; }
    el.hidden = false; el.dataset.state = state; el.textContent = text;
  };
  function validSnapshot(s) {
    const keys = ['category_id','person_id','type','classified_by','rule_id','recurrence'];
    return s && typeof s === 'object' && keys.every(k => Object.hasOwn(s,k) && (s[k] === null || typeof s[k] === 'string'));
  }
  const canonical = s => Object.fromEntries(['category_id','person_id','type','classified_by','rule_id','recurrence'].map(k => [k,s[k]]));
  async function post(url, body, valid, canonical) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(),15000);
    try {
      const response = await fetch(url,{method:'POST',credentials:'same-origin',redirect:'manual',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify(body),signal:controller.signal});
      if(!response.headers.get('content-type')?.includes('application/json')) {
        const e = new Error(response.status === 401 || response.status === 403 || response.status === 0 || response.status === 200 ? 'Přihlášení nebo oprávnění vypršelo. Obnovte stránku. Vaše volba není potvrzená.' : 'Server nevrátil potvrzení. Zkuste znovu.');
        e.reload = [0,200,401,403,404].includes(response.status); throw e;
      }
      const result = await response.json();
      if (!response.ok) {
        const e = new Error(typeof result.error === 'string' ? result.error : 'Uložení bylo odmítnuto.');
        e.definite = [400,403,404,409,429].includes(response.status);
        e.reload = [401,403,404,409].includes(response.status); throw e;
      }
      if(result.ok !== true || result.requestId !== body.requestId || !valid(result.saved) || !valid(result.current)) throw new Error('Chybí platné potvrzení serveru. Zkuste znovu.');
      return {saved: canonical(result.saved),current:canonical(result.current)};
    } catch(e) { if(e.name === 'AbortError' || e instanceof TypeError) throw new Error('Spojení se přerušilo. Výsledek není potvrzený; zkuste znovu.'); throw e; }
    finally { clearTimeout(timeout); }
  }
  for (const form of root.querySelectorAll('form[data-save-row]')) {
    const selects = Array.from(form.querySelectorAll('select'));
    const status = form.querySelector('[data-save-status]');
    const retry = form.querySelector('[data-save-retry]');
    const refresh = form.querySelector('[data-save-refresh]');
    let lastAcknowledged = 0, lastError = null, dismissError = null;
    const model = createSaveModel(JSON.parse(form.dataset.snapshot),body => post(form.action, body, validSnapshot, canonical),state => {
      if (state.error) showState(status, 'error', 'Neuloženo: ' + state.error);
      else if (state.pending) showState(status, state.running ? 'saving' : 'pending', state.running ? 'Ukládám…' : 'Čeká na uložení…');
      else if (!state.acknowledged) status.hidden = true;
      else showState(status, 'saved', 'Uloženo');
      retry.hidden = !state.error || state.reload; retry.disabled = state.running;
      refresh.hidden = !state.reload;
      if(state.error && state.error !== lastError) { if(dismissError) dismissError(); dismissError = toast(state.error,true,form); }
      if(!state.error && lastError && dismissError) { dismissError(); dismissError = null; }
      if(state.acknowledged > lastAcknowledged && !state.pending && !state.error) {
        toast('Změna pohybu byla uložena.',false,form);
        const note = form.parentElement.querySelector('[data-classified-note]'); if(note) note.textContent = ({user:'ručně',mcp:'přes MCP',rule:'pravidlem',import:'z importu'})[state.confirmed.classified_by] || '';
      }
      lastError = state.error; lastAcknowledged = state.acknowledged;
    },clock,makeId,root.dataset.user);
    models.push(model);
    const selection = () => Object.fromEntries(selects.map(s => [s.name,s.value || null]));
    for(const select of selects) {
      select.disabled = false;
      select.addEventListener('change',() => model.choose(selection()));
      select.addEventListener('blur',() => model.flush());
      select.addEventListener('keydown',e => { if(e.key === 'Enter') {e.preventDefault();model.flush();} });
    }
    retry.addEventListener('click',() => model.retry());
    refresh.addEventListener('click',e => {
      e.preventDefault();
      if(!confirm('Obnovit stránku? Neuložené volby se zahodí a načte se aktuální stav.')) return;
      leaving = true;
      history.replaceState(history.state,'',refresh.href);
      location.reload();
    });
    form.addEventListener('submit',e => {e.preventDefault();model.flush();});
    model.choose(selection());
    window.addEventListener('pageshow',() => model.choose(selection()));
  }
  const catalog = new Map(JSON.parse(root.dataset.tags || '[]').map(t => [t.id, t]));
  const validTags = s => s && typeof s === 'object' && Array.isArray(s.tag_ids) && s.tag_ids.every(t => typeof t === 'string');
  const canonicalTags = s => ({tag_ids: [...s.tag_ids].sort()});
  for (const row of root.querySelectorAll('[data-tag-row]')) {
    const chips = row.querySelector('[data-tag-chips]');
    const add = row.querySelector('[data-tag-add]');
    const status = row.querySelector('[data-save-status]');
    const retry = row.querySelector('[data-save-retry]');
    const refresh = row.querySelector('[data-save-refresh]');
    let lastAcknowledged = 0, lastError = null, dismissError = null, current = [];
    const render = ids => {
      current = ids;
      chips.replaceChildren(...ids.map(id => {
        const tag = catalog.get(id) || {id, name: '?', archived: true};
        const chip = document.createElement('span'); chip.className = 'chip chip-tag' + (tag.archived ? ' archived' : ''); chip.dataset.tagId = id;
        chip.append(tag.name);
        const remove = document.createElement('button'); remove.type = 'button'; remove.dataset.tagRemove = ''; remove.textContent = '×';
        remove.setAttribute('aria-label', 'Odebrat tag ' + tag.name);
        remove.addEventListener('click', () => model.choose({tag_ids: current.filter(t => t !== id)}));
        chip.append(remove); return chip;
      }));
      add.replaceChildren(new Option('+ tag', ''), ...Array.from(catalog.values()).filter(t => !t.archived && !ids.includes(t.id)).map(t => new Option(t.name, t.id)));
      add.value = '';
    };
    const model = createSaveModel(JSON.parse(row.dataset.snapshot), body => post(row.dataset.action, body, validTags, canonicalTags), state => {
      if (state.error) showState(status, 'error', 'Neuloženo: ' + state.error);
      else if (state.pending) showState(status, state.running ? 'saving' : 'pending', state.running ? 'Ukládám…' : 'Čeká na uložení…');
      else if (!state.acknowledged) status.hidden = true;
      else showState(status, 'saved', 'Uloženo');
      retry.hidden = !state.error || state.reload; retry.disabled = state.running;
      refresh.hidden = !state.reload;
      if (JSON.stringify(state.desired.tag_ids) !== JSON.stringify(current)) render(state.desired.tag_ids);
      if(state.error && state.error !== lastError) { if(dismissError) dismissError(); dismissError = toast(state.error,true,row); }
      if(!state.error && lastError && dismissError) { dismissError(); dismissError = null; }
      if(state.acknowledged > lastAcknowledged && !state.pending && !state.error) toast('Tagy pohybu byly uloženy.',false,row);
      lastError = state.error; lastAcknowledged = state.acknowledged;
    }, clock, makeId, root.dataset.user, ['tag_ids']);
    models.push(model);
    render(JSON.parse(row.dataset.snapshot).tag_ids);
    add.disabled = false;
    add.addEventListener('change', () => { if (add.value) model.choose({tag_ids: [...current, add.value].sort()}); });
    add.addEventListener('blur', () => model.flush());
    retry.addEventListener('click', () => model.retry());
    refresh.addEventListener('click', e => {
      e.preventDefault();
      if(!confirm('Obnovit stránku? Neuložené volby se zahodí a načte se aktuální stav.')) return;
      leaving = true;
      history.replaceState(history.state,'',refresh.href);
      location.reload();
    });
  }
  const unsaved = () => models.some(m => m.state().pending || m.state().error);
  window.addEventListener('beforeunload',e => {if(!leaving && unsaved()) {e.preventDefault();e.returnValue='';}});
  window.addEventListener('pageshow',() => {leaving = false;});
  document.addEventListener('click',e => {
    const a = e.target.closest('a[href]');
    if(!a || a.hasAttribute('download') || a.matches('[data-save-refresh]') || e.defaultPrevented || !unsaved()) return;
    if(confirm('Některé změny nejsou potvrzené. Opravdu chcete odejít a zahodit neuložené volby?')) leaving = true; else e.preventDefault();
  });
  document.addEventListener('submit',e => {
    if(e.target.matches('[data-save-row]') || !unsaved()) return;
    if(confirm('Některé změny nejsou potvrzené. Opravdu chcete odejít?')) leaving = true; else e.preventDefault();
  });
})();`;

export const TRANSACTION_JS_URL = `/assets/transactions.js?v=${assetVersion(TRANSACTION_JS)}`;
