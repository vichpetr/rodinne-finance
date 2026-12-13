import type { User } from './auth';
import type { TenantScope } from './tenancy';

export type Bindings = {
  DB: D1Database;
  FILES: R2Bucket;
  APP_ENV: string;
  EMAIL_DOMAIN?: string;
  PDF_PASSWORD_KEY?: string;
  AUTH_LIMITER: RateLimit;
  APP_LIMITER: RateLimit;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
};

export type AppEnv = { Bindings: Bindings; Variables: { user: User; tenant: TenantScope } };
