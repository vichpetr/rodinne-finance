import { createRemoteJWKSet, jwtVerify } from 'jose';

export type Identity = { email: string; name: string | null; nonce: string | null };

export type IdentityProvider = {
  authorizeUrl(params: {
    clientId: string;
    redirectUri: string;
    state: string;
    codeChallenge: string;
    nonce: string;
  }): string;
  exchangeCode(params: {
    clientId: string;
    clientSecret: string;
    redirectUri: string;
    code: string;
    codeVerifier: string;
  }): Promise<Identity>;
};

const jwks = createRemoteJWKSet(new URL('https://www.googleapis.com/oauth2/v3/certs'));

export class LoginError extends Error {}

export const google: IdentityProvider = {
  authorizeUrl({ clientId, redirectUri, state, codeChallenge, nonce }) {
    const url = new URL('https://accounts.google.com/o/oauth2/v2/auth');
    url.search = new URLSearchParams({
      client_id: clientId,
      redirect_uri: redirectUri,
      response_type: 'code',
      scope: 'openid email profile',
      state,
      nonce,
      code_challenge: codeChallenge,
      code_challenge_method: 'S256',
      prompt: 'select_account',
    }).toString();
    return url.toString();
  },

  async exchangeCode({ clientId, clientSecret, redirectUri, code, codeVerifier }) {
    const res = await fetch('https://oauth2.googleapis.com/token', {
      method: 'POST',
      headers: { 'content-type': 'application/x-www-form-urlencoded' },
      body: new URLSearchParams({
        client_id: clientId,
        client_secret: clientSecret,
        redirect_uri: redirectUri,
        grant_type: 'authorization_code',
        code,
        code_verifier: codeVerifier,
      }),
    });
    if (!res.ok) throw new LoginError(`token endpoint ${res.status}`);
    const body = await res.json<{ id_token?: string }>();
    if (!body.id_token) throw new LoginError('missing id_token');

    const { payload } = await jwtVerify(body.id_token, jwks, {
      issuer: ['https://accounts.google.com', 'accounts.google.com'],
      audience: clientId,
    });
    if (typeof payload.email !== 'string' || payload.email_verified !== true) {
      throw new LoginError('email not verified');
    }
    return {
      email: payload.email,
      name: typeof payload.name === 'string' ? payload.name : null,
      nonce: typeof payload.nonce === 'string' ? payload.nonce : null,
    };
  },
};
