import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { createServer } from 'node:http';
import { once } from 'node:events';
import { test } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { applyMigrations } from '../database/migrations.js';
import { provisionUsers } from '../server/auth/provision.js';
import { createFinanceService } from '../server/finance/service.js';
import { createRepository, q, type Transport } from '../server/finance/repository.js';
import { createFoundation } from '../server/foundation.js';
import { createMcpHandler } from '../server/mcp/api.js';

test('Contas Tatu MCP authorizes the owner and saves only reviewed purchases', async t => {
  const pg = new PGlite();
  t.after(() => pg.close());
  await applyMigrations(pg);
  const db: Transport = { batch: (queries, readOnly) => pg.transaction(async tx => {
    if (readOnly) await tx.exec('SET TRANSACTION READ ONLY');
    const result = [];
    for (const query of queries) result.push((await tx.query(query.text, query.values)).rows);
    return result;
  }) };
  await createFoundation({ transaction: (queries, ro = false) => db.batch(queries, ro) }).initialize();
  const password = randomBytes(20).toString('hex');
  await provisionUsers(db, password);
  const finance = createFinanceService(createRepository(db));
  const month = '2026-10';
  const commit = async (action: string, data: unknown, targetMonth = month) => {
    const { revision } = await finance.read(targetMonth);
    return finance.execute({ action, data, month: targetMonth, expectedRevision: revision });
  };
  await commit('card.create', { name: 'Cartão da casa' });
  const card = (await finance.read(month)).state.creditCards[0];
  await commit('expense.create', { cardId: card.id, description: 'Compra anterior', amount: 25 });
  await commit('payment', { type: 'credit_card', id: card.id, status: 'pago' });

  const server = createServer(createMcpHandler(db)).listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => new Promise<void>(resolve => { server.close(() => resolve()); }));
  const origin = 'http://127.0.0.1:' + (server.address() as { port: number }).port;
  const previous = process.env.CONTAS_TATU_APP_ORIGIN;
  process.env.CONTAS_TATU_APP_ORIGIN = origin;
  t.after(() => {
    if (previous === undefined) delete process.env.CONTAS_TATU_APP_ORIGIN;
    else process.env.CONTAS_TATU_APP_ORIGIN = previous;
  });
  const resource = origin + '/api/mcp';
  const client_id = 'https://chatgpt.com/oauth/client.json';
  const redirect_uri = 'https://chatgpt.com/connector_platform_oauth_redirect';
  const verifier = randomBytes(32).toString('base64url');
  const fields = { client_id, redirect_uri, resource, state: 'test-state', response_type: 'code',
    code_challenge: createHash('sha256').update(verifier).digest('base64url'), code_challenge_method: 'S256' };
  const postForm = (url: string, data: Record<string, string>, requestOrigin = origin) =>
    fetch(origin + url, { method: 'POST', body: new URLSearchParams(data), headers: { origin: requestOrigin }, redirect: 'manual' });

  const early = await fetch(resource);
  assert.equal(early.status, 401);
  assert.match(early.headers.get('www-authenticate')!, /oauth-protected-resource\/api\/mcp/);
  const metadata = await fetch(origin + '/.well-known/oauth-protected-resource/api/mcp');
  assert.equal((await metadata.json()).resource, resource);
  const discovery = await fetch(origin + '/.well-known/oauth-authorization-server');
  assert.equal((await discovery.json()).client_id_metadata_document_supported, true);
  const form = await fetch(origin + '/api/mcp-oauth/authorize?' + new URLSearchParams(fields));
  assert.equal(form.status, 200);
  assert.equal(form.headers.get('referrer-policy'), 'strict-origin');
  const authorize = (pass: string, requestOrigin?: string) =>
    postForm('/api/mcp-oauth/authorize', { ...fields, password: pass, decision: 'allow' }, requestOrigin);
  assert.equal((await authorize(password, 'null')).status, 403);
  const bad = await authorize('senha incorreta');
  assert.equal(new URL(bad.headers.get('location')!).searchParams.get('error'), 'access_denied');
  const authorized = await authorize(password);
  assert.equal(authorized.status, 303);
  const code = new URL(authorized.headers.get('location')!).searchParams.get('code')!;
  assert.ok(code);
  const codeGrant = { client_id, redirect_uri, resource, grant_type: 'authorization_code', code, code_verifier: verifier };
  assert.equal((await postForm('/api/mcp-oauth/token', { ...codeGrant, code_verifier: 'x'.repeat(43) })).status, 400);
  const tokenResponse = await postForm('/api/mcp-oauth/token', codeGrant);
  assert.equal(tokenResponse.status, 200);
  let tokens = await tokenResponse.json();
  assert.equal((await postForm('/api/mcp-oauth/token', codeGrant)).status, 400);

  const rpcResponse = (method: string, params = {}, bearer = tokens.access_token) => fetch(resource, {
    method: 'POST', headers: { authorization: 'Bearer ' + bearer, 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
    body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, params }),
  });
  const rpc = async (method: string, params = {}) => {
    const response = await rpcResponse(method, params);
    assert.equal(response.status, 200);
    const data = await response.json();
    assert.ok(data.result, JSON.stringify(data));
    return data.result;
  };
  const call = (name: string, args: Record<string, unknown>) => rpc('tools/call', { name, arguments: args });
  assert.deepEqual((await rpc('tools/list')).tools.map(({ name }: { name: string }) => name), ['revisar_compra', 'cadastrar_compra']);

  const base = { descricao: 'Tênis', estabelecimento: 'Loja', valor_total: 300, mes: month };
  const preview = (pagamento: string, parcelas?: number) => call('revisar_compra', { ...base, pagamento, parcelas });
  assert.equal((await preview('Crédito')).isError, true);
  assert.equal((await preview('Outro cartão', 1)).isError, true);

  const before = await finance.read(month);
  const other = (await preview('Outro cartão', 3)).structuredContent;
  assert.equal(other.compra.destino, 'Contas · parcelamento avulso');
  assert.equal(other.compra.mes, month);
  assert.equal((await finance.read(month)).revision, before.revision);
  assert.equal((await call('cadastrar_compra', { rascunho: other.rascunho, confirmado: false })).isError, true);
  const confirm = (rascunho: string) => call('cadastrar_compra', { rascunho, confirmado: true });
  const results = await Promise.all([confirm(other.rascunho), confirm(other.rascunho)]);
  assert.deepEqual(results.map(result => result.structuredContent?.situacao).sort(), ['Já registrada', 'Registrada']);
  const installments = (await finance.read(month)).state.installmentPurchases;
  assert.equal(installments.length, 1);
  assert.equal(installments[0].creditCardId, undefined);
  assert.equal(installments[0].installmentsCount, 3);
  assert.equal(installments[0].startMonth, month);

  const credit = (await preview('Crédito', 1)).structuredContent;
  assert.equal(credit.compra.mes, '2026-11');
  assert.equal(credit.compra.cartao, card.name);
  assert.equal((await confirm(credit.rascunho)).structuredContent.situacao, 'Registrada');
  const pix = (await preview('Pix')).structuredContent;
  assert.equal((await confirm(pix.rascunho)).structuredContent.situacao, 'Registrada');
  const pending = (await preview('Pendente')).structuredContent;
  await commit('simple.create', { name: 'Outra despesa', value: 10 });
  assert.equal((await confirm(pending.rascunho)).isError, true);
  const state = (await finance.read(month)).state;
  assert.equal(state.cardExpenses.find(expense => expense.description === base.descricao)?.month, '2026-11');
  assert.equal(state.simpleAccounts.filter(account => account.name === base.descricao).length, 1);
  assert.equal(state.simpleAccounts.find(account => account.name === base.descricao)?.status, 'pago');

  for (const [recorrencia, expected] of [['fixa', 300], ['variável', 0]] as const) {
    const reviewed = (await call('revisar_compra', { ...base, descricao: recorrencia, pagamento: 'Pix', recorrencia })).structuredContent;
    assert.equal(reviewed.compra.valor_proximos_meses, expected);
    assert.equal((await confirm(reviewed.rascunho)).structuredContent.compra.recorrencia, recorrencia);
    assert.equal((await confirm(reviewed.rascunho)).structuredContent.situacao, 'Já registrada');
    const accounts = (await finance.read('2026-11')).accounts.filter(a => a.name === recorrencia);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].amount, expected);
    assert.equal(accounts[0].status, 'pendente');
  }
  assert.equal((await call('revisar_compra', { ...base, pagamento: 'Outro cartão', parcelas: 2, recorrencia: 'fixa' })).isError, true);

  const refreshGrant = { client_id, grant_type: 'refresh_token', refresh_token: tokens.refresh_token };
  const refresh = await postForm('/api/mcp-oauth/token', refreshGrant);
  assert.equal(refresh.status, 200);
  tokens = await refresh.json();
  assert.equal((await postForm('/api/mcp-oauth/token', refreshGrant)).status, 400);
  await db.batch([q("UPDATE finance_v2.auth_credentials SET password_version=password_version+1 WHERE login='henrique'")], false);
  assert.equal((await rpcResponse('tools/list')).status, 401);
});
