import {
  AuthorizationError,
  CimdFetchError,
  type AuthRequest,
  type ConsentDescription,
  type OAuthHelpers,
} from '@cloudflare/workers-oauth-provider';
import { Hono, type Context } from 'hono';
import { getSessionUser, rememberReturnTo } from '../auth';
import { sha256Hex } from '../crypto';
import { escape, page, userActions } from '../layout';
import { button, callout } from '../ui';
import { listMemberships, TenantScope, type Membership } from '../tenancy';
import type { AppEnv } from '../types';
import { AUTHORIZE_PATH, mcpConfig, SCOPE_READ, SCOPE_WRITE } from './config';
import { grantStatements, mayConnect, revokeConnections, type McpProps } from './connections';
import { grantsTable, parseGrants } from './grants-form';

function oauth(c: Context<AppEnv>): OAuthHelpers | null {
  return mcpConfig(c.env) ? (c.env.OAUTH_PROVIDER ?? null) : null;
}

const eligible = async (db: D1Database, userId: string) =>
  (await listMemberships(db, userId)).filter(mayConnect);

/**
 * Každý formulář se rozhodne nejvýš jednou (schválení i zamítnutí), bez ohledu na stav KV.
 * Handle platí 10 minut, záznam se proto smí po dni smazat.
 */
async function claimDecision(db: D1Database, handle: string): Promise<boolean> {
  const [, claim] = await db.batch([
    db.prepare(
      "DELETE FROM mcp_consent_claims WHERE claimed_at < strftime('%Y-%m-%dT%H:%M:%fZ', 'now', '-1 day')",
    ),
    db
      .prepare('INSERT INTO mcp_consent_claims (handle_hash) VALUES (?1) ON CONFLICT DO NOTHING')
      .bind(await sha256Hex(handle)),
  ]);
  return claim?.meta.changes === 1;
}

const USED = 'Tento formulář už byl použitý. Začněte v aplikaci znovu.';

function checkRequest(c: Context<AppEnv>, request: AuthRequest): string | null {
  if (!request.codeChallenge || request.codeChallengeMethod !== 'S256') {
    return 'Aplikace nepoužívá PKCE S256.';
  }
  return request.resource === mcpConfig(c.env)?.resource ? null : 'Neplatná cílová adresa.';
}

const message = (title: string, body: string) => page(title, `<h1>${title}</h1><p>${body}</p>`);

const invalid = (c: Context<AppEnv>, text: string) =>
  c.html(message('Připojení aplikace', escape(text)), 400);

/** Přesměrovat zpět ke klientovi jde jen po ověření klienta a jeho redirect URI. */
function failure(c: Context<AppEnv>, error: unknown) {
  if (error instanceof AuthorizationError) {
    return error.redirectTo
      ? c.redirect(error.redirectTo, 302)
      : invalid(c, 'Žádost o připojení je neplatná nebo vypršela. Začněte v aplikaci znovu.');
  }
  if (error instanceof CimdFetchError) return invalid(c, 'Aplikaci se nepodařilo ověřit.');
  throw error;
}

/**
 * Zápisový scope dostane připojení uživatele, který je někde vlastník. Je to jen strop: co smí
 * v konkrétní domácnosti, určují úrovně v D1 (výchozí čtení), a ty jdou zvýšit bez nového připojení.
 */
const grantedScope = (memberships: Membership[]) =>
  memberships.some((m) => m.role === 'owner') ? [SCOPE_READ, SCOPE_WRITE] : [SCOPE_READ];

function consentBody(
  details: ConsentDescription,
  handle: string,
  memberships: Membership[],
  error = '',
): string {
  const who = details.clientDomain
    ? `Vydavatel: <strong>${escape(details.clientDomain)}</strong>`
    : 'Aplikace se zaregistrovala sama, její název není ověřený.';
  return (
    '<h1>Připojit aplikaci?</h1>' +
    (error ? callout('error', `<p>${escape(error)}</p>`) : '') +
    '<div class="card">' +
    `<p><strong>${escape(details.clientName)}</strong> žádá o přístup k vašim domácnostem.</p><p>${who}</p>` +
    `<p>Přístup bude odeslán na <strong>${escape(details.redirectHost)}</strong>.</p>` +
    (details.redirectIsLoopback
      ? callout(
          'warning',
          '<p>Přístup se odešle aplikaci ve vašem počítači. Pokračujte, jen pokud jste připojení právě sami spustili.</p>',
          true,
        )
      : '') +
    `<form method="post" action="${AUTHORIZE_PATH}">` +
    `<input type="hidden" name="handle" value="${escape(handle)}">` +
    '<p>U každé domácnosti zvolte, jestli a jak k ní aplikace smí. Čísla účtů se aplikaci předávají zamaskovaná.</p>' +
    grantsTable(memberships, grantedScope(memberships), new Map(), 'read') +
    `<p class="actions">${button('Povolit', { icon: 'check', attrs: 'name="decision" value="approve"' })} ` +
    `${button('Zamítnout', { variant: 'reject', icon: 'close', attrs: 'name="decision" value="deny"' })}</p></form></div>` +
    '<p class="muted">Přístup platí nejvýš 30 dní. Úrovně změníte a připojení zrušíte v aplikaci: Můj účet › Připojené aplikace. Domácnost, do které získáte přístup později, bude bez přístupu, dokud ji tam nepovolíte.</p>'
  );
}

export function consentRoutes() {
  const app = new Hono<AppEnv>();

  app.get('/', async (c) => {
    const helpers = oauth(c);
    if (!helpers) return c.notFound();
    try {
      const request = await helpers.parseAuthRequest(c.req.raw);
      const problem = checkRequest(c, request);
      if (problem) return invalid(c, problem);
      // CSP form-action neumí IPv6 adresu a povolit celé schéma nechceme.
      const target = new URL(request.redirectUri);
      if (target.hostname.startsWith('[')) {
        return invalid(
          c,
          'Návratovou adresu s IPv6 nepodporujeme, použijte localhost nebo 127.0.0.1.',
        );
      }
      const user = await getSessionUser(c);
      if (!user) {
        const url = new URL(c.req.url);
        if (!rememberReturnTo(c, `${url.pathname}${url.search}`)) {
          return invalid(c, 'Žádost je příliš dlouhá. Přihlaste se a začněte znovu.');
        }
        return c.redirect('/auth/login');
      }
      const memberships = await eligible(c.env.DB, user.id);
      if (!memberships.length) {
        return c.html(message('Přístup odepřen', 'Nemáte rodinu, ke které lze připojit.'), 403);
      }
      const scope = request.scope.filter((s) => s === SCOPE_READ || s === SCOPE_WRITE);
      const details = await helpers.describeConsent({ ...request, scope });
      const consent = await helpers.beginConsent(request);
      for (const cookie of consent.headers.getSetCookie()) {
        c.header('Set-Cookie', cookie, { append: true });
      }
      // form-action platí i pro přesměrování po odeslání formuláře.
      c.set('formAction', target.origin);
      return c.html(
        page(
          'Připojení aplikace',
          consentBody(details, consent.handle, memberships),
          userActions(user.email),
        ),
      );
    } catch (error) {
      return failure(c, error);
    }
  });

  app.post('/', async (c) => {
    const helpers = oauth(c);
    if (!helpers) return c.notFound();
    const user = await getSessionUser(c);
    if (!user) return c.text('Nepřihlášeno', 401);
    const form = await c.req.parseBody({ all: true });
    const handle = typeof form.handle === 'string' ? form.handle : '';
    try {
      if (form.decision !== 'approve') {
        const denied = await helpers.denyConsent(c.req.raw, handle);
        if (!(await claimDecision(c.env.DB, handle))) return invalid(c, USED);
        return new Response(null, { status: 302, headers: denied.headers });
      }
      const memberships = await eligible(c.env.DB, user.id);
      const grants = parseGrants(form as Record<string, unknown>, memberships, [
        SCOPE_READ,
        SCOPE_WRITE,
      ]);
      if (typeof grants === 'string') return invalid(c, `${grants} Vraťte se a upravte volbu.`);
      const chosen = [...grants.values()].filter((g) => g !== null);
      if (!chosen.length) {
        return invalid(c, 'Povolte přístup aspoň k jedné domácnosti. Vraťte se a upravte volbu.');
      }
      const approved = await helpers.approveConsent(c.req.raw, handle);
      if (!(await claimDecision(c.env.DB, handle))) return invalid(c, USED);
      const request = approved.request;
      const problem = checkRequest(c, request);
      if (problem) return invalid(c, problem);
      const scope = grantedScope(memberships);
      const details = await helpers.describeConsent({ ...request, scope });

      const props: McpProps = { userId: user.id, connectionId: crypto.randomUUID() };
      const record = {
        clientName: details.clientName.slice(0, 200),
        redirectHost: details.redirectHost.slice(0, 200),
        scopes: scope.join(' '),
      };
      const db = c.env.DB;
      // Registrovaný klient (ne CIMD) je jedna instalace: nové povolení nahrazuje uživatelovo předchozí.
      const replaces = details.clientDomain
        ? []
        : revokeConnections(db, user.id, 'client_id', request.clientId, 'ui');
      const households = memberships.flatMap((m) => {
        const grant = grants.get(m.tenantId);
        if (!grant) return [];
        const tenant = new TenantScope(db, m);
        return grantStatements(tenant, user.id, props.connectionId, user.id, null, grant).concat(
          tenant.prepare(
            `INSERT INTO audit_log (tenant_id, user_id, source, entity, entity_id, action, after)
             VALUES (?1, ?2, 'ui', 'mcp_connections', ?3, 'insert', ?4)`,
            user.id,
            props.connectionId,
            JSON.stringify(record),
          ),
        );
      });
      await db.batch([
        ...replaces,
        db
          .prepare(
            `INSERT INTO mcp_connections (id, user_id, client_id, client_name, redirect_host, scopes)
             VALUES (?1, ?2, ?3, ?4, ?5, ?6)`,
          )
          .bind(
            props.connectionId,
            user.id,
            request.clientId,
            record.clientName,
            record.redirectHost,
            record.scopes,
          ),
        ...households,
      ]);
      let redirectTo: string;
      try {
        ({ redirectTo } = await helpers.completeAuthorization({
          request,
          userId: encodeURIComponent(user.id),
          metadata: { connectionId: props.connectionId },
          scope,
          props,
          // Stav v D1 rozhoduje; KV granty starších připojení se uklidí podle stejného pravidla jako D1.
          revokeExistingGrants: !details.clientDomain,
        }));
      } catch (error) {
        await db.batch(revokeConnections(db, user.id, 'id', props.connectionId, 'system'));
        throw error;
      }
      approved.headers.set('Location', redirectTo);
      return new Response(null, { status: 302, headers: approved.headers });
    } catch (error) {
      return failure(c, error);
    }
  });

  return app;
}
