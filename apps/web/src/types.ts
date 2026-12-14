import type { OAuthHelpers } from '@cloudflare/workers-oauth-provider';
import type { User } from './auth';
import type { Membership, TenantScope } from './tenancy';

export type Bindings = {
  DB: D1Database;
  FILES: R2Bucket;
  APP_ENV: string;
  EMAIL_DOMAIN?: string;
  PDF_PASSWORD_KEY?: string;
  /** 32 bajtů v base64; šifruje refresh tokeny Google Disku v drive_backups. */
  DRIVE_TOKEN_KEY?: string;
  AUTH_LIMITER: RateLimit;
  APP_LIMITER: RateLimit;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
  MCP_RESOURCE_URL?: string;
  OAUTH_KV: KVNamespace;
  MCP_LIMITER: RateLimit;
  /** Doplňuje ho workers-oauth-provider za běhu. */
  OAUTH_PROVIDER?: OAuthHelpers;
};

export type AppEnv = {
  Bindings: Bindings;
  Variables: {
    user: User;
    tenant: TenantScope;
    /** Všechna členství přihlášeného uživatele, nastaví requireTenant. */
    memberships?: Membership[];
    /** Povolený cíl přesměrování formuláře navíc k vlastní adrese (souhlas MCP). */
    formAction?: string;
  };
};
