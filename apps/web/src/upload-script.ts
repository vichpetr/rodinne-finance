import { assetVersion } from './styles';

/** Kolik souborů a bajtů jde nejvýš v jednom požadavku; větší výběr pošle skript po dávkách. */
export const UPLOAD_BATCH_FILES = 50;
const UPLOAD_BATCH_BYTES = 40 * 1024 * 1024;

/**
 * Hromadné nahrávání (výpisy, doklady): soubory puštěné kamkoli na stránku s formulářem
 * `data-upload` nebo vybrané v poli se pošlou po dávkách a server výsledky dávek sečte do jednoho
 * souhrnu. Formulář může určit přípony (`data-upload-ext`), počet souborů v dávce
 * (`data-upload-files`) a pokračování po chybě dávky (`data-upload-continue`).
 * Bez JavaScriptu funguje běžné odeslání formuláře (nejvýš jedna dávka).
 */
export const UPLOAD_JS = `(() => {
  const form = document.querySelector('form[data-upload]');
  if (!form) return;
  const MAX_FILES = Number(form.dataset.uploadFiles) || ${UPLOAD_BATCH_FILES};
  const MAX_BYTES = ${UPLOAD_BATCH_BYTES};
  const EXT = (form.dataset.uploadExt || 'pdf,csv,xlsx').split(',');
  const KEEP_GOING = form.hasAttribute('data-upload-continue');
  const zone = form.querySelector('.dropzone');
  const input = form.querySelector('input[type=file]');
  const list = form.querySelector('[data-files]');
  const button = form.querySelector('button[type=submit]');
  const supported = (f) =>
    f.type === 'application/pdf' ||
    EXT.includes((f.name.split('.').pop() || '').toLowerCase()) ||
    (EXT.includes('jpg') && f.type === 'image/jpeg') ||
    (EXT.includes('png') && f.type === 'image/png');
  let busy = false;
  const show = () => {
    const files = Array.from(input.files);
    const ok = files.filter(supported);
    let text = files.length ? 'Vybráno ' + files.length + ': ' + files.map((f) => f.name).join(', ') : '';
    if (ok.length < files.length) text += ' (' + (files.length - ok.length) + ' nepodporovaných se přeskočí)';
    const batches = split(ok).length;
    if (batches > 1)
      text += MAX_FILES === 1 ? ' – nahrají se postupně po jednom' : ' – nahraje se po ' + batches + ' dávkách';
    list.textContent = text;
  };
  const split = (files) => {
    const batches = [];
    let cur = [];
    let size = 0;
    for (const f of files) {
      if (cur.length && (cur.length >= MAX_FILES || size + f.size > MAX_BYTES)) {
        batches.push(cur);
        cur = [];
        size = 0;
      }
      cur.push(f);
      size += f.size;
    }
    if (cur.length) batches.push(cur);
    return batches;
  };
  const idle = button ? button.innerHTML : '';
  const setBusy = (on, label) => {
    busy = on;
    if (button) {
      button.disabled = on;
      if (on) button.textContent = label;
      else button.innerHTML = idle;
    }
  };
  const upload = async (files) => {
    const ok = files.filter(supported);
    if (ok.length === 0) {
      list.textContent = 'Vybrané soubory nejsou ' + EXT.map((e) => e.toUpperCase()).join(', ') + '.';
      return;
    }
    const batches = split(ok);
    const unit = MAX_FILES === 1 ? 'Soubor' : 'Dávka';
    let failed = '';
    let done = 0;
    for (let i = 0; i < batches.length; i++) {
      setBusy(true, batches.length > 1 ? 'Nahrávám ' + unit.toLowerCase() + ' ' + (i + 1) + ' z ' + batches.length + '…' : 'Nahrávám…');
      const body = new FormData();
      for (const f of batches[i]) body.append('file', f, f.name);
      let error = '';
      // Server zpracovává soubory po jednom; obsazený odpoví 503 s retry a dávka se zkusí znovu.
      for (let attempt = 0; attempt < 5; attempt++) {
        let res;
        error = '';
        try {
          res = await fetch(form.action, {
            method: 'POST',
            body,
            credentials: 'same-origin',
            redirect: 'manual',
            headers: { Accept: 'application/json', 'X-Upload-Batch': done === 0 ? 'first' : 'next' },
          });
        } catch (e) {
          error = 'spojení selhalo';
          break;
        }
        const json = (res.headers.get('content-type') || '').includes('application/json');
        if (res.status === 503 && json && (await res.clone().json()).retry) {
          error = 'server je zaneprázdněný';
          await new Promise((r) => setTimeout(r, 1500 * (attempt + 1)));
          continue;
        }
        if (!(res.ok && json)) error = (await res.text()).slice(0, 200) || 'chyba ' + res.status;
        break;
      }
      if (error) {
        const msg = unit + ' ' + (i + 1) + ' z ' + batches.length + ' se nenahrál' + (MAX_FILES === 1 ? '' : 'a') + ': ' + error + '.';
        failed = failed ? failed + ' ' + msg : msg;
        if (!KEEP_GOING) break;
        continue;
      }
      done++;
    }
    if (failed) {
      setBusy(false);
      const text =
        failed +
        (done ? (KEEP_GOING ? ' Ostatní se nahrály' : ' Předchozí dávky se nahrály') + ', seznam níže je po obnovení stránky aktuální.' : '');
      list.textContent = text;
      if (window.rfUi) window.rfUi.toast('error', text);
      return;
    }
    location.assign(location.pathname);
  };
  input.addEventListener('change', show);
  form.addEventListener('submit', (e) => {
    e.preventDefault();
    if (!busy) upload(Array.from(input.files));
  });
  const hasFiles = (e) => e.dataTransfer && Array.from(e.dataTransfer.types).includes('Files');
  let depth = 0;
  window.addEventListener('dragenter', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth++;
    zone.classList.add('dragging');
  });
  window.addEventListener('dragleave', () => {
    depth = Math.max(0, depth - 1);
    if (depth === 0) zone.classList.remove('dragging');
  });
  window.addEventListener('dragover', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    e.dataTransfer.dropEffect = 'copy';
  });
  window.addEventListener('drop', (e) => {
    if (!hasFiles(e)) return;
    e.preventDefault();
    depth = 0;
    zone.classList.remove('dragging');
    if (busy) return;
    const files = Array.from(e.dataTransfer.files);
    const transfer = new DataTransfer();
    for (const f of files.filter(supported)) transfer.items.add(f);
    input.files = transfer.files;
    show();
    upload(files);
  });
})();
`;

export const UPLOAD_JS_URL = `/assets/upload.js?v=${assetVersion(UPLOAD_JS)}`;
