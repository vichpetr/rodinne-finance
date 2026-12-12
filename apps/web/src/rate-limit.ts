import type { MiddlewareHandler } from 'hono';
import type { AppEnv } from './types';

export function rateLimit(binding: 'AUTH_LIMITER' | 'APP_LIMITER'): MiddlewareHandler<AppEnv> {
  return async (c, next) => {
    const key = c.req.header('cf-connecting-ip') ?? 'unknown';
    const { success } = await c.env[binding].limit({ key });
    if (!success) return c.text('Příliš mnoho požadavků, zkuste to za chvíli.', 429);
    await next();
  };
}
