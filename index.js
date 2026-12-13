import { normalizeConfig } from './host/config.js';
import { bindAgents } from './host/agents.js';
import { trackPromptOrigins } from './host/prompts.js';
import { mountRoutes } from './host/http.js';

export { name } from './host/services.js';
export const inject = ['tools'];

export function apply(ctx, rawConfig) {
  const rules = normalizeConfig(rawConfig);
  trackPromptOrigins(ctx);
  bindAgents(ctx, rules);
  mountRoutes(ctx, rules);
}
