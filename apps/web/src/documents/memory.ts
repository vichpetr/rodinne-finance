import { ToolError } from '../mcp/tools';
let reservation: symbol | undefined;
export const MEMORY_BUSY = 'Právě se zpracovává jiný soubor. Zkuste to znovu po dokončení.';
// One bounded file buffer per isolate also covers concurrent HTTP requests and MCP batches.
export async function documentMemory<T>(run: (ticket: symbol) => Promise<T>): Promise<T> {
  if (reservation) throw new ToolError(MEMORY_BUSY);
  const ticket = Symbol();
  reservation = ticket;
  try {
    return await run(ticket);
  } finally {
    if (reservation === ticket) reservation = undefined;
  }
}
export function hasDocumentMemory(ticket: symbol | undefined): boolean {
  return ticket !== undefined && ticket === reservation;
}
