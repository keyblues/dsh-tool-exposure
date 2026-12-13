export const name = 'dsh-tool-exposure';
export const ROW_ID = 'tool-exposure';
export const TAG = '[dsh-tool-exposure]';

export function optionalService(ctx, name) {
  try {
    return typeof ctx.get === 'function' ? ctx.get(name) : undefined;
  } catch {
    return undefined;
  }
}

export function liveAgents(ctx) {
  const list = optionalService(ctx, 'agents')?.list?.();
  return Array.isArray(list) ? list : [];
}

export function httpError(status, message) {
  const error = new Error(message);
  error.status = status;
  return error;
}
