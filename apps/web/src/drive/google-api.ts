export const DRIVE_SCOPE = 'https://www.googleapis.com/auth/drive.file';
export const FOLDER_NAME = 'Rodinné finance – zálohy';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const FILES_URL = 'https://www.googleapis.com/drive/v3/files';
const UPLOAD_URL = 'https://www.googleapis.com/upload/drive/v3/files';
const FOLDER_MIME = 'application/vnd.google-apps.folder';
/** Nad touto velikostí se nahrává přes resumable upload. */
export const MULTIPART_LIMIT = 5 * 1024 * 1024;

export type Fetcher = (input: string, init?: RequestInit) => Promise<Response>;

/** Chyba s textem, který lze ukázat vlastníkovi a uložit do D1 (nikdy neobsahuje token). */
export class DriveError extends Error {}
/** Google odmítl refresh token (odvolaný přístup, změna hesla, vypršení) – nutné nové připojení. */
export class DriveAuthError extends DriveError {}

export const defaultFetcher: Fetcher = (input, init) => fetch(input, init);

async function googleError(res: Response, what: string): Promise<DriveError> {
  let code = '';
  try {
    const body = await res.json<{ error?: string | { status?: string; message?: string } }>();
    code = typeof body.error === 'string' ? body.error : (body.error?.status ?? '');
  } catch {
    // tělo není JSON
  }
  if (code === 'invalid_grant') {
    return new DriveAuthError('Google odmítl uložený přístup k Disku. Připojte Disk znovu.');
  }
  return new DriveError(`${what}: Google vrátil ${res.status}${code ? ` (${code})` : ''}.`);
}

export async function exchangeDriveCode(
  fetcher: Fetcher,
  params: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    code: string;
    codeVerifier: string;
  },
): Promise<{ refreshToken: string; accessToken: string; googleAccount: string | null }> {
  const res = await fetcher(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      redirect_uri: params.redirectUri,
      grant_type: 'authorization_code',
      code: params.code,
      code_verifier: params.codeVerifier,
    }),
  });
  if (!res.ok) throw await googleError(res, 'Výměna kódu');
  const body = await res.json<{
    refresh_token?: string;
    access_token?: string;
    scope?: string;
    id_token?: string;
  }>();
  if (!body.scope?.split(' ').includes(DRIVE_SCOPE)) {
    throw new DriveError(
      'Google nepovolil přístup k souborům na Disku. Při připojení ponechte zaškrtnutý přístup k Disku.',
    );
  }
  if (!body.refresh_token || !body.access_token) {
    throw new DriveError('Google nevrátil trvalý přístup (refresh token). Zkuste připojení znovu.');
  }
  return {
    refreshToken: body.refresh_token,
    accessToken: body.access_token,
    googleAccount: accountFromIdToken(body.id_token, params.clientId),
  };
}

/**
 * `sub` z id_tokenu, který přišel přímo z token endpointu Googlu přes TLS, takže podpis se
 * neověřuje; kontroluje se jen vydavatel a příjemce. Slouží jen k rozhodnutí o odvolání tokenu.
 */
export function accountFromIdToken(idToken: string | undefined, clientId: string): string | null {
  const part = idToken?.split('.')[1];
  if (!part) return null;
  try {
    const json = atob(part.replace(/-/g, '+').replace(/_/g, '/'));
    const payload = JSON.parse(
      new TextDecoder().decode(Uint8Array.from(json, (ch) => ch.charCodeAt(0))),
    ) as { sub?: unknown; aud?: unknown; iss?: unknown };
    const issuerOk =
      payload.iss === 'https://accounts.google.com' || payload.iss === 'accounts.google.com';
    if (!issuerOk || payload.aud !== clientId) return null;
    return typeof payload.sub === 'string' && payload.sub ? payload.sub : null;
  } catch {
    return null;
  }
}

export async function refreshAccessToken(
  fetcher: Fetcher,
  params: { clientId: string; clientSecret: string; refreshToken: string },
): Promise<string> {
  const res = await fetcher(TOKEN_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({
      client_id: params.clientId,
      client_secret: params.clientSecret,
      grant_type: 'refresh_token',
      refresh_token: params.refreshToken,
    }),
  });
  if (!res.ok) throw await googleError(res, 'Obnova přístupu');
  const body = await res.json<{ access_token?: string }>();
  if (!body.access_token) throw new DriveError('Google nevrátil přístupový token.');
  return body.access_token;
}

export async function revokeToken(fetcher: Fetcher, token: string): Promise<boolean> {
  const res = await fetcher(REVOKE_URL, {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ token }),
  });
  return res.ok;
}

const auth = (token: string) => ({ authorization: `Bearer ${token}` });

/** Vrátí id existující (nesmazané) složky, jinak založí novou. */
export async function ensureFolder(
  fetcher: Fetcher,
  token: string,
  folderId: string | null,
): Promise<string> {
  if (folderId) {
    const res = await fetcher(
      `${FILES_URL}/${encodeURIComponent(folderId)}?fields=id,trashed,mimeType`,
      { headers: auth(token) },
    );
    if (res.ok) {
      const body = await res.json<{ trashed?: boolean; mimeType?: string }>();
      if (!body.trashed && body.mimeType === FOLDER_MIME) return folderId;
    } else if (res.status !== 404) {
      throw await googleError(res, 'Kontrola složky');
    }
  }
  const res = await fetcher(`${FILES_URL}?fields=id`, {
    method: 'POST',
    headers: { ...auth(token), 'content-type': 'application/json; charset=UTF-8' },
    body: JSON.stringify({ name: FOLDER_NAME, mimeType: FOLDER_MIME }),
  });
  if (!res.ok) throw await googleError(res, 'Založení složky');
  const body = await res.json<{ id?: string }>();
  if (!body.id) throw new DriveError('Založení složky: Google nevrátil id.');
  return body.id;
}

export async function uploadFile(
  fetcher: Fetcher,
  token: string,
  folderId: string,
  name: string,
  bytes: Uint8Array<ArrayBuffer>,
): Promise<string> {
  const metadata = JSON.stringify({
    name,
    parents: [folderId],
    mimeType: 'application/octet-stream',
  });
  let res: Response;
  if (bytes.byteLength <= MULTIPART_LIMIT) {
    const boundary = `rfbak-${crypto.randomUUID()}`;
    const enc = new TextEncoder();
    const head = enc.encode(
      `--${boundary}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${metadata}\r\n` +
        `--${boundary}\r\nContent-Type: application/octet-stream\r\n\r\n`,
    );
    const tail = enc.encode(`\r\n--${boundary}--\r\n`);
    const body = new Uint8Array(head.length + bytes.length + tail.length);
    body.set(head, 0);
    body.set(bytes, head.length);
    body.set(tail, head.length + bytes.length);
    res = await fetcher(`${UPLOAD_URL}?uploadType=multipart&fields=id`, {
      method: 'POST',
      headers: { ...auth(token), 'content-type': `multipart/related; boundary=${boundary}` },
      body,
    });
  } else {
    const start = await fetcher(`${UPLOAD_URL}?uploadType=resumable&fields=id`, {
      method: 'POST',
      headers: {
        ...auth(token),
        'content-type': 'application/json; charset=UTF-8',
        'x-upload-content-type': 'application/octet-stream',
        'x-upload-content-length': String(bytes.byteLength),
      },
      body: metadata,
    });
    if (!start.ok) throw await googleError(start, 'Zahájení nahrávání');
    const session = start.headers.get('location');
    if (!session?.startsWith('https://www.googleapis.com/')) {
      throw new DriveError('Zahájení nahrávání: Google nevrátil adresu relace.');
    }
    res = await fetcher(session, {
      method: 'PUT',
      headers: { 'content-type': 'application/octet-stream' },
      body: bytes,
    });
  }
  if (!res.ok) throw await googleError(res, 'Nahrání zálohy');
  const body = await res.json<{ id?: string }>();
  if (!body.id) throw new DriveError('Nahrání zálohy: Google nevrátil id souboru.');
  return body.id;
}

type ListedFile = { id: string; name: string; createdTime?: string };

/**
 * Ponechá `keep` nejnovějších záloh dané rodiny ve složce (včetně právě nahrané `currentId`,
 * která se nikdy nemaže), starší smaže. Řadí podle createdTime, při shodě podle jména a id.
 */
export async function pruneBackups(
  fetcher: Fetcher,
  token: string,
  folderId: string,
  filePattern: RegExp,
  keep: number,
  currentId: string,
): Promise<number> {
  const files: ListedFile[] = [];
  let pageToken: string | undefined;
  do {
    const q = `'${folderId.replace(/[\\']/g, '\\$&')}' in parents and trashed = false`;
    const params = new URLSearchParams({
      q,
      fields: 'nextPageToken,files(id,name,createdTime)',
      orderBy: 'createdTime desc',
      pageSize: '100',
      spaces: 'drive',
      ...(pageToken ? { pageToken } : {}),
    });
    const res = await fetcher(`${FILES_URL}?${params}`, { headers: auth(token) });
    if (!res.ok) throw await googleError(res, 'Výpis zálohy');
    const body = await res.json<{ files?: ListedFile[]; nextPageToken?: string }>();
    files.push(...(body.files ?? []));
    pageToken = body.nextPageToken;
  } while (pageToken);
  const desc = (a: string, b: string) => (a < b ? 1 : a > b ? -1 : 0);
  const older = files
    .filter((f) => f.id !== currentId && filePattern.test(f.name))
    .sort(
      (a, b) =>
        desc(a.createdTime ?? '', b.createdTime ?? '') || desc(a.name, b.name) || desc(a.id, b.id),
    );
  let deleted = 0;
  for (const file of older.slice(Math.max(keep - 1, 0))) {
    const res = await fetcher(`${FILES_URL}/${encodeURIComponent(file.id)}`, {
      method: 'DELETE',
      headers: auth(token),
    });
    if (!res.ok && res.status !== 404) throw await googleError(res, 'Mazání staré zálohy');
    deleted++;
  }
  return deleted;
}
