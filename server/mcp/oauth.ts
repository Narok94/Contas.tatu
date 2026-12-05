import { createHash, randomBytes } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { production, sameOrigin } from '../auth/access.js';
import { createAuthService, digest, type Identity } from '../auth/service.js';
import { DEFAULT_HOUSEHOLD_ID, FoundationError } from '../foundation.js';
import { q, type Transport } from '../finance/repository.js';

export const paths = {
  mcp: '/api/mcp',
  resource: '/.well-known/oauth-protected-resource',
  discovery: '/.well-known/oauth-authorization-server',
  authorize: '/api/mcp-oauth/authorize',
  token: '/api/mcp-oauth/token',
} as const;
export const scope = 'compras:cadastrar';
const client = 'https://chatgpt.com/oauth/client.json';
const redirect = 'https://chatgpt.com/connector_platform_oauth_redirect';
const ownerLogin = 'henrique';
const accessSeconds = 15 * 60;
const tokenPattern = /^[A-Za-z0-9_-]{43}$/;
const verifierPattern = /^[A-Za-z0-9._~-]{43,128}$/;
const newToken = () => randomBytes(32).toString('base64url');
const pkce = (value: string) => createHash('sha256').update(value).digest('base64url');

export function oauthConfig() {
  const origin = process.env.CONTAS_TATU_APP_ORIGIN;
  if (!origin) return;
  let url: URL;
  try { url = new URL(origin); } catch { return; }
  const local = !production() && url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname);
  if (url.origin !== origin || (url.protocol !== 'https:' && !local)) return;
  return { origin, host: url.host, resource: origin + paths.mcp, metadata: origin + paths.resource + paths.mcp };
}
type Config = NonNullable<ReturnType<typeof oauthConfig>>;
type Request = IncomingMessage & { body?: unknown };
const eligibleOwner = `JOIN finance_v2.auth_credentials c ON c.user_id=g.user_id AND c.password_version=g.password_version
  JOIN finance_v2.household_memberships m ON m.user_id=g.user_id AND m.household_id=$4
  JOIN finance_v2.app_users u ON u.id=g.user_id
  WHERE g.token_hash=$1 AND g.resource=$2 AND c.login=$3 AND c.enabled AND m.role='owner'
  AND g.expires_at>now()`;

export async function mcpIdentity(db: Transport, config: Config, bearer: string): Promise<Identity | undefined> {
  if (!tokenPattern.test(bearer)) return;
  const [rows] = await db.batch([q(`SELECT u.id, u.display_name AS name, m.role, m.household_id AS "householdId"
    FROM finance_v2.mcp_oauth_grants g ${eligibleOwner} AND g.kind='access'`,
    [digest(bearer), config.resource, ownerLogin, DEFAULT_HOUSEHOLD_ID])], true);
  const row = rows[0];
  if (row) return { id: row.id, name: row.name, role: row.role, householdId: row.householdId };
}

function send(response: ServerResponse, status: number, body: unknown) {
  response.statusCode = status;
  response.setHeader('Content-Type', 'application/json; charset=utf-8');
  response.end(JSON.stringify(body));
}
const error = (response: ServerResponse, status: number, code: string) => send(response, status, { error: code });
const escapeHtml = (value: string) => value.replace(/[&<>"']/g, char =>
  ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[char]!);

async function formFields(request: Request) {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/x-www-form-urlencoded') {
    throw new FoundationError(400, 'invalid_request');
  }
  let body = request.body;
  if (body === undefined) {
    const parts: Buffer[] = [];
    let size = 0;
    for await (const chunk of request) {
      const part = Buffer.from(chunk);
      size += part.length;
      if (size > 8192) throw new FoundationError(400, 'invalid_request');
      parts.push(part);
    }
    body = Buffer.concat(parts).toString('utf8');
  }
  if (Buffer.isBuffer(body)) body = body.toString('utf8');
  // Vercel may supply an already parsed form.
  if (typeof body === 'object' && body !== null && !Array.isArray(body)) {
    const fields = Object.entries(body);
    if (fields.length <= 20 && fields.every(([, value]) => typeof value === 'string') &&
        Buffer.byteLength(JSON.stringify(body)) <= 8192) return new Map(fields as [string, string][]);
  }
  if (typeof body !== 'string' || Buffer.byteLength(body) > 8192) throw new FoundationError(400, 'invalid_request');
  const fields = [...new URLSearchParams(body)];
  const result = new Map(fields);
  if (fields.length > 20 || fields.length !== result.size) throw new FoundationError(400, 'invalid_request');
  return result;
}

export function createOAuthHandler(db: Transport) {
  const auth = createAuthService(db);
  return async (request: Request, response: ServerResponse, url: URL, cfg: Config) => {
    const path = url.pathname;
    const method = request.method;
    const isAuthorize = path === paths.authorize;
    const allowed = isAuthorize ? ['GET', 'POST'] : path === paths.token ? ['POST'] : ['GET'];
    if (!allowed.includes(method ?? '')) {
      response.setHeader('Allow', allowed.join(', '));
      return error(response, 405, 'method_not_allowed');
    }
    if (path === paths.resource || path === paths.resource + paths.mcp) {
      return send(response, 200, { resource: cfg.resource, authorization_servers: [cfg.origin],
        scopes_supported: [scope], bearer_methods_supported: ['header'] });
    }
    if (path === paths.discovery) {
      return send(response, 200, {
        issuer: cfg.origin, authorization_endpoint: cfg.origin + paths.authorize, token_endpoint: cfg.origin + paths.token,
        authorization_response_iss_parameter_supported: true, client_id_metadata_document_supported: true,
        response_types_supported: ['code'], grant_types_supported: ['authorization_code', 'refresh_token'],
        token_endpoint_auth_methods_supported: ['none'], code_challenge_methods_supported: ['S256'], scopes_supported: [scope],
      });
    }
    if (isAuthorize) {
      response.setHeader('Referrer-Policy', 'no-referrer');
      response.setHeader('Content-Security-Policy', "default-src 'none'; base-uri 'none'; frame-ancestors 'none'; form-action 'self' https://chatgpt.com");
      if (method === 'POST' && !sameOrigin(request, true)) return error(response, 403, 'access_denied');
      if (method === 'GET' && [...url.searchParams].length !== new Set(url.searchParams.keys()).size) {
        return error(response, 400, 'invalid_request');
      }
      const fields = method === 'POST' ? await formFields(request) : url.searchParams;
      if (fields.get('client_id') !== client || fields.get('redirect_uri') !== redirect) {
        return error(response, 400, 'invalid_request');
      }
      const state = fields.get('state');
      const callback = (key: 'code' | 'error', value: string) => {
        const target = new URL(redirect);
        target.searchParams.set('iss', cfg.origin);
        if (state && state.length <= 1024) target.searchParams.set('state', state);
        target.searchParams.set(key, value);
        response.statusCode = 303;
        response.setHeader('Location', target.href);
        response.end();
      };
      const challenge = fields.get('code_challenge');
      if (!state || state.length > 1024 || fields.get('resource') !== cfg.resource ||
          !challenge || !tokenPattern.test(challenge) || fields.get('code_challenge_method') !== 'S256') {
        return callback('error', 'invalid_request');
      }
      if (fields.get('response_type') !== 'code') return callback('error', 'unsupported_response_type');
      if (fields.has('scope') && fields.get('scope') !== scope) return callback('error', 'invalid_scope');
      if (method === 'GET') {
        const hidden = { client_id: client, redirect_uri: redirect, response_type: 'code', state, resource: cfg.resource,
          code_challenge: challenge, code_challenge_method: 'S256', scope };
        response.setHeader('Content-Type', 'text/html; charset=utf-8');
        response.setHeader('Referrer-Policy', 'strict-origin');
        return response.end(`<!doctype html><html lang="pt-BR"><meta charset="utf-8">
          <meta name="viewport" content="width=device-width, initial-scale=1"><title>Autorizar ChatGPT no Contas Tatu</title>
          <main><h1>Autorizar ChatGPT no Contas Tatu</h1>
          <p>O ChatGPT poderá revisar e cadastrar compras na conta de Henrique.</p>
          <form method="post" action="${paths.authorize}">${Object.entries(hidden).map(([key, value]) =>
            `<input type="hidden" name="${key}" value="${escapeHtml(value)}">`).join('')}
          <label>Senha do Contas Tatu de Henrique <input name="password" type="password" autocomplete="current-password"></label>
          <button type="submit" name="decision" value="allow">Autorizar</button>
          <button type="submit" name="decision" value="deny">Cancelar</button></form></main></html>`);
      }
      if (fields.get('decision') !== 'allow') return callback('error', 'access_denied');
      const address = process.env.VERCEL ? String(request.headers['x-real-ip'] ?? 'unknown') : request.socket.remoteAddress ?? 'unknown';
      let verified: Awaited<ReturnType<typeof auth.verifyCredentials>>;
      try {
        verified = await auth.verifyCredentials(ownerLogin, fields.get('password'), address);
      } catch (cause) {
        if (cause instanceof FoundationError) return callback('error', cause.status === 429 ? 'temporarily_unavailable' : 'access_denied');
        throw cause;
      }
      const { user, loginLimit } = verified;
      if (user.role !== 'owner') return callback('error', 'access_denied');
      const code = newToken();
      await db.batch([
        q('DELETE FROM finance_v2.auth_login_limits WHERE key_hash=$1', [loginLimit]),
        q('DELETE FROM finance_v2.mcp_oauth_grants WHERE expires_at<=now()'),
        q(`INSERT INTO finance_v2.mcp_oauth_grants(token_hash,resource,user_id,password_version,kind,challenge,expires_at)
          VALUES($1,$2,$3,$4,'code',$5,now()+interval '5 minutes')`, [digest(code), cfg.resource, user.id, user.password_version, challenge]),
      ], false);
      return callback('code', code);
    }
    const fields = await formFields(request);
    if (fields.get('client_id') !== client || request.headers.authorization || fields.has('client_secret') || fields.has('client_assertion')) {
      return error(response, 400, 'invalid_client');
    }
    if (fields.has('scope') && fields.get('scope') !== scope) return error(response, 400, 'invalid_scope');
    const isCode = fields.get('grant_type') === 'authorization_code';
    if (!isCode && fields.get('grant_type') !== 'refresh_token') return error(response, 400, 'unsupported_grant_type');
    if ((isCode || fields.has('resource')) && fields.get('resource') !== cfg.resource) return error(response, 400, 'invalid_target');
    const credential = fields.get(isCode ? 'code' : 'refresh_token');
    const verifier = fields.get('code_verifier');
    if (!credential || !tokenPattern.test(credential) ||
        (isCode && (fields.get('redirect_uri') !== redirect || !verifier || !verifierPattern.test(verifier)))) {
      return error(response, 400, 'invalid_grant');
    }
    const access = newToken(), refresh = newToken();
    const [rows] = await db.batch([q(`WITH eligible AS (
        SELECT g.token_hash FROM finance_v2.mcp_oauth_grants g ${eligibleOwner}
          AND g.kind=$5 AND g.challenge IS NOT DISTINCT FROM $6
      ), consumed AS (
        DELETE FROM finance_v2.mcp_oauth_grants g USING eligible e WHERE g.token_hash=e.token_hash
        RETURNING g.resource,g.user_id,g.password_version
      ) INSERT INTO finance_v2.mcp_oauth_grants(token_hash,resource,user_id,password_version,kind,expires_at)
      SELECT issued.hash,consumed.resource,consumed.user_id,consumed.password_version,issued.kind,now()+issued.ttl
      FROM consumed CROSS JOIN (VALUES ($7::text,'access',interval '15 minutes'),($8::text,'refresh',interval '30 days')) issued(hash,kind,ttl)
      RETURNING kind`, [digest(credential), cfg.resource, ownerLogin, DEFAULT_HOUSEHOLD_ID,
      isCode ? 'code' : 'refresh', isCode ? pkce(verifier!) : null, digest(access), digest(refresh)])], false);
    if (!rows.length) return error(response, 400, 'invalid_grant');
    response.setHeader('Pragma', 'no-cache');
    return send(response, 200, { access_token: access, refresh_token: refresh, token_type: 'Bearer', expires_in: accessSeconds, scope });
  };
}
