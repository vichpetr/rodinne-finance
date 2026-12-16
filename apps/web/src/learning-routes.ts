import { Hono } from 'hono';
import { setFlash } from './flash';
import { approvalReturn, approvalsHref } from './approval-routes';
import {
  decideSuggestion,
  isLearningRace,
  rejectOneOffSuggestions,
  LEARNING_DIRECTION_ERROR,
  LearningError,
} from './rule-learning';
import { RULE_PERSON_ERROR, RuleError } from './rules';
import type { AppEnv } from './types';

export function learningRoutes() {
  const app = new Hono<AppEnv>();
  // Návrhy pravidel jsou od RFIN-57 na stránce Ke schválení.
  app.get('/navrhy', (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'read');
    return c.redirect(approvalsHref(tenant.tenantId, 'ceka', 'pravidla'), 303);
  });
  app.post('/navrhy-jednorazove/odmitnout', async (c) => {
    const tenant = c.get('tenant');
    tenant.require('transactions', 'write');
    let rejected: number;
    try {
      ({ rejected } = await rejectOneOffSuggestions(tenant, c.get('user').id));
    } catch (error) {
      if (isLearningRace(error))
        return c.text('Návrhy se mezitím změnily. Obnov stránku a zkus to znovu.', 409);
      throw error;
    }
    setFlash(c, 'suggestions_one_off_rejected', { n: { odmitnuto: rejected } });
    return c.redirect(
      approvalReturn(tenant.tenantId, await c.req.parseBody()) ??
        approvalsHref(tenant.tenantId, 'ceka', 'pravidla'),
      303,
    );
  });
  for (const [action, accept] of [
    ['potvrdit', true],
    ['odmitnout', false],
  ] as const) {
    app.post(`/navrhy/:id/${action}`, async (c) => {
      const tenant = c.get('tenant');
      tenant.require('transactions', 'write');
      try {
        await decideSuggestion(tenant, c.req.param('id'), c.get('user').id, accept);
      } catch (error) {
        if (
          (error instanceof RuleError && error.message === RULE_PERSON_ERROR) ||
          (error instanceof LearningError && error.message === LEARNING_DIRECTION_ERROR)
        )
          return c.text(error.message, 409);
        if (error instanceof LearningError || error instanceof RuleError || isLearningRace(error))
          return c.text(
            'Návrh už nelze zpracovat. Obnov stránku a zkontroluj jeho aktuální stav a zařazení.',
            409,
          );
        throw error;
      }
      setFlash(c, accept ? 'suggestion_confirmed' : 'suggestion_rejected');
      return c.redirect(
        approvalReturn(tenant.tenantId, await c.req.parseBody()) ??
          approvalsHref(tenant.tenantId, 'ceka', 'pravidla'),
        303,
      );
    });
  }
  return app;
}
