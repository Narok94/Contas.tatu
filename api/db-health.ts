import { authenticated } from '../server/auth/access.js';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { getNeonClient } from '../server/neon.js';

export const healthHandler = (authorize = authenticated) => async function dbHealth(request: IncomingMessage, response: ServerResponse) {
  response.setHeader('Cache-Control', 'no-store');
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.setHeader('X-Content-Type-Options', 'nosniff');

  if (request.method !== 'GET' && request.method !== 'HEAD') {
    response.setHeader('Allow', 'GET, HEAD');
    response.statusCode = 405;
    response.end(JSON.stringify({ error: 'Method not allowed' }));
    return;
  }

  try {
    const user = await authorize(request);
    if (user?.role !== 'owner') {
      response.statusCode = user ? 403 : 401;
      response.end(request.method === 'HEAD' ? undefined : JSON.stringify({error:'Acesso restrito.'}));
      return;
    }
    const sql = getNeonClient();
    const [rows] = await sql.transaction([
      sql`SELECT to_regclass('finance_v2.auth_sessions') IS NOT NULL
        AND to_regclass('finance_v2.seven_expenses') IS NOT NULL
        AND to_regclass('finance_v2.backup_requests') IS NOT NULL
        AND EXISTS(SELECT 1 FROM information_schema.columns WHERE table_schema='finance_v2'
          AND table_name='card_expenses' AND column_name='purchase_date') AS ready`,
    ], { readOnly: true, fetchOptions: { signal: AbortSignal.timeout(10_000) } });

    const result = rows[0];
    if (result?.ready !== true) {
      throw new Error('Unexpected database structure');
    }
    response.statusCode = 200;
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify({
      status: 'ok', schema: 'finance_v2',
    }));
  } catch {
    response.statusCode = 500;
    response.end(request.method === 'HEAD' ? undefined : JSON.stringify({ error: 'Database health check failed' }));
  }
}

export default healthHandler();
