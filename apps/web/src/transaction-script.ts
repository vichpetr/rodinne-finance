import { assetVersion } from './styles';

export const SAVE_MODEL = `function createSaveModel(initial, send, changed, clock, makeId, userId) {
  let confirmed = {...initial}, desired = {category_id: initial.category_id, person_id: initial.person_id};
  let flight = null, timer = null, running = false, error = null, reload = false, acknowledged = 0;
  const differs = () => Object.keys(desired).some(k => desired[k] !== confirmed[k]);
  const state = () => ({confirmed: {...confirmed}, desired: {...desired}, pending: !!flight || differs(), running, error, reload, acknowledged});
  const notify = () => changed(state());
  async function pump() {
    timer = null;
    if (running || error) return;
    if (!flight) {
      const patch = Object.fromEntries(Object.entries(desired).filter(([k,v]) => confirmed[k] !== v));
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

export const TOAST_TIMER = `function toastTimer(remove, clock, persistent) {
  let remaining = 4000, started = 0, timer = null;
  const pauses = new Set();
  const stop = () => { if (timer !== null) { clock.clearTimeout(timer); timer = null; remaining = Math.max(0, remaining - (clock.now() - started)); } };
  const resume = () => { if (!persistent && !pauses.size && timer === null) { started = clock.now(); timer = clock.setTimeout(() => {timer = null; remove();}, remaining); } };
  resume();
  return { pause(key) { pauses.add(key); stop(); }, resume(key) { pauses.delete(key); resume(); }, close() {stop(); remove();} };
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
  function toast(text, persistent, form) {
    const region = document.querySelector(persistent ? '[data-toast-errors]' : '[data-toast-status]');
    const item = document.createElement('div'); item.className = 'save-toast' + (persistent ? ' save-toast-error' : '');
    const message = document.createElement('span'); message.textContent = text;
    const close = document.createElement('button'); close.type = 'button'; close.className = 'secondary'; close.textContent = 'Zavřít'; close.setAttribute('aria-label','Zavřít oznámení');
    item.append(message,close); region.append(item);
    const timer = toastTimer(() => {
      const focused = item.contains(document.activeElement); item.remove();
      if (focused) form.querySelector('select').focus();
    },clock,persistent);
    close.addEventListener('click',() => timer.close());
    item.addEventListener('mouseenter',() => timer.pause('hover'));
    item.addEventListener('mouseleave',() => timer.resume('hover'));
    item.addEventListener('focusin',() => timer.pause('focus'));
    item.addEventListener('focusout',e => { if (!item.contains(e.relatedTarget)) timer.resume('focus'); });
    item.addEventListener('keydown',e => { if(e.key==='Escape') { e.preventDefault(); timer.close(); } });
    return () => timer.close();
  }
  function validSnapshot(s) {
    const keys = ['category_id','person_id','type','classified_by','rule_id','recurrence'];
    return s && typeof s === 'object' && keys.every(k => Object.hasOwn(s,k) && (s[k] === null || typeof s[k] === 'string'));
  }
  const canonical = s => Object.fromEntries(['category_id','person_id','type','classified_by','rule_id','recurrence'].map(k => [k,s[k]]));
  for (const form of root.querySelectorAll('form[data-save-row]')) {
    const selects = Array.from(form.querySelectorAll('select'));
    const status = form.querySelector('[data-save-status]');
    const retry = form.querySelector('[data-save-retry]');
    const refresh = form.querySelector('[data-save-refresh]');
    let lastAcknowledged = 0, lastError = null, dismissError = null;
    const model = createSaveModel(JSON.parse(form.dataset.snapshot),async body => {
      const controller = new AbortController();
      const timeout = setTimeout(() => controller.abort(),15000);
      try {
        const response = await fetch(form.action,{method:'POST',credentials:'same-origin',redirect:'manual',headers:{'Content-Type':'application/json','Accept':'application/json'},body:JSON.stringify(body),signal:controller.signal});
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
        if(result.ok !== true || result.requestId !== body.requestId || !validSnapshot(result.saved) || !validSnapshot(result.current)) throw new Error('Chybí platné potvrzení serveru. Zkuste znovu.');
        return {saved: canonical(result.saved),current:canonical(result.current)};
      } catch(e) { if(e.name === 'AbortError' || e instanceof TypeError) throw new Error('Spojení se přerušilo. Výsledek není potvrzený; zkuste znovu.'); throw e; }
      finally { clearTimeout(timeout); }
    },state => {
      status.textContent = state.error ? 'Neuloženo: ' + state.error : state.pending ? (state.running ? 'Ukládám…' : 'Čeká na uložení…') : 'Uloženo';
      status.className = state.error ? 'error-text' : 'muted';
      retry.hidden = !state.error || state.reload; retry.disabled = state.running;
      refresh.hidden = !state.reload;
      if(state.error && state.error !== lastError) { if(dismissError) dismissError(); dismissError = toast(state.error,true,form); }
      if(!state.error && lastError && dismissError) { dismissError(); dismissError = null; }
      if(state.acknowledged > lastAcknowledged && !state.pending && !state.error) {
        toast('Změna pohybu byla uložena.',false,form);
        const note = form.parentElement.querySelector('[data-classified-note]'); if(note) note.textContent = ({user:'ručně',mcp:'přes Clauda',rule:'pravidlem',import:'z importu'})[state.confirmed.classified_by] || '';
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
