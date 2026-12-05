import type { IncomingMessage, ServerResponse } from 'node:http';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { readBody } from '../category-api.js';
import { neonTransport } from '../finance/repository.js';
import { FoundationError } from '../foundation.js';
import { createOAuthHandler, mcpIdentity, oauthConfig, paths, scope } from './oauth.js';
import { createPurchaseTools, purchaseInput } from './purchases.js';

const routes = new Set<string>([...Object.values(paths), paths.resource + paths.mcp]);
export const isMcpPath = (url: string | undefined) => routes.has(url?.split('?')[0] ?? '');
const securitySchemes = [{ type: 'oauth2', scopes: [scope] }];
const hints = { destructiveHint: false, idempotentHint: true, openWorldHint: false };
const run = async (operation: () => Promise<Record<string, unknown>>) => {
  try {
    const structuredContent = await operation();
    return { structuredContent, content: [{ type: 'text' as const, text: JSON.stringify(structuredContent) }] };
  } catch (cause) {
    const text = cause instanceof FoundationError && cause.message !== 'Invalid financial command'
      ? cause.message : cause instanceof FoundationError ? 'Confira os dados da compra.'
      : 'Não foi possível acessar o Contas Tatu. Tente novamente.';
    return { isError: true, content: [{ type: 'text' as const, text }] };
  }
};

export function createMcpHandler(db = neonTransport) {
  const oauth = createOAuthHandler(db);
  const purchases = createPurchaseTools(db);
  return async (request: IncomingMessage & { body?: unknown }, response: ServerResponse) => {
    response.setHeader('Cache-Control', 'no-store');
    response.setHeader('X-Content-Type-Options', 'nosniff');
    const send = (status: number, error: string) => {
      response.statusCode = status;
      response.setHeader('Content-Type', 'application/json; charset=utf-8');
      response.end(JSON.stringify({ error }));
    };
    const cfg = oauthConfig();
    if (!cfg || !isMcpPath(request.url)) return send(404, 'not_found');
    if (request.headers.host !== cfg.host) return send(421, 'invalid_host');
    const url = new URL(cfg.origin + request.url);
    try {
      if (url.pathname !== paths.mcp) return await oauth(request, response, url, cfg);
      const origin = request.headers.origin;
      if (origin && origin !== cfg.origin && origin !== 'https://chatgpt.com') return send(403, 'invalid_origin');
      const bearer = request.headers.authorization?.match(/^Bearer ([A-Za-z0-9_-]{43})$/i)?.[1];
      const identity = bearer ? await mcpIdentity(db, cfg, bearer) : undefined;
      if (!identity) {
        const challenge = `Bearer resource_metadata="${cfg.metadata}", scope="${scope}"`;
        response.setHeader('WWW-Authenticate', request.headers.authorization ? challenge + ', error="invalid_token"' : challenge);
        return send(401, 'unauthorized');
      }
      if (request.method !== 'POST') {
        response.setHeader('Allow', 'POST');
        return send(405, 'method_not_allowed');
      }
      const body = await readBody(request, 32 * 1024);
      const server = new McpServer({ name: 'Contas Tatu', version: '1.0.0' }, {
        instructions: 'Use revisar_compra para montar o resumo. Pergunte somente pelos dados faltantes. Mostre o resumo ao usuário e aguarde confirmação explícita em outra mensagem antes de chamar cadastrar_compra. Se corrigir algum dado, gere novo rascunho e peça confirmação novamente.',
      });
      server.registerTool('revisar_compra', {
        title: 'Revisar compra no Contas Tatu',
        description: 'Prepara a revisão de compras e contas recorrentes fixas ou variáveis. Crédito usa o cartão cadastrado. Outro cartão vira parcelamento avulso. Leia o resumo para o usuário e peça confirmação.',
        inputSchema: purchaseInput,
        annotations: { ...hints, readOnlyHint: true },
        _meta: { securitySchemes },
      }, input => run(() => purchases.preview(identity, input)));
      server.registerTool('cadastrar_compra', {
        title: 'Cadastrar compra no Contas Tatu',
        description: 'Registra a compra ou recorrência com o valor e o tipo do rascunho revisado. Chame somente após o usuário confirmar explicitamente o resumo.',
        inputSchema: { rascunho: z.uuid(), confirmado: z.literal(true) },
        annotations: { ...hints, readOnlyHint: false },
        _meta: { securitySchemes },
      }, input => run(() => purchases.confirm(identity, input.rascunho)));

      const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined, enableJsonResponse: true });
      response.once('close', () => { void server.close(); });
      await server.connect(transport);
      await transport.handleRequest(request, response, body);
    } catch (cause) {
      if (response.headersSent) { response.end(); return; }
      if (cause instanceof FoundationError) return send(cause.status, url.pathname === paths.mcp ? 'invalid_request' : cause.message);
      send(503, 'temporarily_unavailable');
    }
  };
}
