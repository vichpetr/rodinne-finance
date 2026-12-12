import type { User } from './auth';

export type Bindings = {
  DB: D1Database;
  FILES: R2Bucket;
  APP_ENV: string;
  APP_URL: string;
  GOOGLE_CLIENT_ID?: string;
  GOOGLE_CLIENT_SECRET?: string;
};

export type AppEnv = { Bindings: Bindings; Variables: { user: User } };
