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
  /** Měsíční souhrn (RFIN-29): bez všech čtyř hodnot se nic neodesílá, docs/monthly-summary.md. */
  SUMMARY_EMAIL?: SendEmail;
  MONTHLY_SUMMARY_SENDING?: string;
  MONTHLY_SUMMARY_FROM?: string;
  /** Kanonická adresa aplikace pro odkazy v e-mailech (https://…); nikdy z hlavičky Host. */
  APP_URL?: string;
  /** Čtení dokladů přes AI (RFIN-82): API klíč OpenRouteru jako secret; bez něj je čtení vypnuté. */
  DOCUMENT_AI_KEY?: string;
  /** Volitelně jiný model než výchozí (documents/ai.ts). */
  DOCUMENT_AI_MODEL?: string;
  /** Volitelně jiná adresa API kompatibilní s OpenRouterem (výchozí https://openrouter.ai/api/v1), jen https. */
  DOCUMENT_AI_BASE_URL?: string;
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
