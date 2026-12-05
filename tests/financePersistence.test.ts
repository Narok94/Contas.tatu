import { createHash, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { backupJournal } from '../server/backup/journal.js';
import { applyMigrations } from '../database/migrations.js';
import assert from 'node:assert/strict';
import { test, type TestContext } from 'node:test';
import { PGlite } from '@electric-sql/pglite';
import { createFoundation } from '../server/foundation.js';
import { createRepository, type Transport, q } from '../server/finance/repository.js';
import { createFinanceService } from '../server/finance/service.js';

async function fixture(t: TestContext) {
  const pg = new PGlite(); t.after(() => pg.close());
  await applyMigrations(pg);
  const transport: Transport = { async batch(queries, readOnly) {
    return pg.transaction(async tx => {
      if (readOnly) await tx.exec('SET TRANSACTION READ ONLY');
      const results = [];
      for (const query of queries) results.push((await tx.query(query.text, query.values)).rows);
      return results as any;
    });
  } };
  await createFoundation({ transaction: (qs, ro = false) => transport.batch(qs, ro) }).initialize();
  const repository = createRepository(transport); const service = createFinanceService(repository);
  const run = async (action: string, month: string, data: object = {}) => service.execute({ action, month, data, expectedRevision: (await repository.load()).revision });
  const view = (month: string) => service.read(month);
  return { pg, transport, repository, service, run, view };
}

test('SQL: simple account creation, edit, paid value, archive and stable IDs', async t => {
  const f = await fixture(t);
  let r = await f.run('simple.create', '2026-09', { name: 'Luz', value: 100 });
  const id = r.state.simpleAccounts[0].id;
  r = await f.run('simple.edit', '2026-09', { id, name: 'Luz casa', value: 120 });
  assert.equal(r.state.simpleAccounts[0].id, id);
  await f.run('payment', '2026-09', { id, type: 'simple', status: 'pago', amount: 125 });
  assert.equal((await f.view('2026-09')).summary.totalPaid, 125);
  await assert.rejects(f.run('payment', '2026-09', { id, type: 'simple', status: 'parcial', amount: 50 }));
  await f.run('simple.archive', '2026-09', { id });
  assert.equal((await f.view('2026-09')).accounts.length, 0);
  const rows = (await f.pg.query('SELECT id,archived_at FROM finance_v2.simple_accounts')).rows as any[];
  assert.equal(rows.length, 1); assert.equal(rows[0].id, id); assert.ok(rows[0].archived_at);
});

test('SQL: recurring monthly independence, virtual zero, payments and archival', async t => {
  const f = await fixture(t);
  const r = await f.run('recurring.create', '2026-08', { name: 'Energia', initialValue: 80 });
  const id = r.state.recurringDefinitions[0].id;
  assert.equal((await f.view('2026-09')).accounts[0].amount, 0);
  await f.run('recurring.edit', '2026-09', { id, name: 'Energia', value: 112 });
  await f.run('payment', '2026-09', { id, type: 'recurring', status: 'pago' });
  assert.equal((await f.view('2026-08')).accounts[0].amount, 80);
  assert.equal((await f.view('2026-09')).summary.totalPaid, 112);
  assert.equal((await f.view('2026-10')).accounts[0].amount, 0);
  assert.equal((await f.pg.query('SELECT * FROM finance_v2.recurring_monthly_records')).rows.length, 2);
  await f.run('recurring.archive', '2026-10', { id });
  assert.equal((await f.view('2026-10')).accounts.length, 0);
});

test('SQL: recurrence changes preserve manual months, payments and earlier rules', async t => {
  const f = await fixture(t);
  const start = await f.run('recurring.create', '2026-10', { name: 'Spotify', initialValue: 31.90, recurrenceType: 'fixed' });
  const { id, name } = start.state.recurringDefinitions[0];
  await f.run('recurring.edit', '2027-02', { id, name, value: 20 });
  await f.run('payment', '2027-03', { id, type: 'recurring', status: 'pago' });
  await f.run('recurring.edit', '2026-12', { id, name, recurrenceType: 'variable' });
  await f.run('recurring.edit', '2027-01', { id, name, recurrenceType: 'fixed', fixedAmount: 35 });
  for (const [month, amount] of Object.entries({ '2026-11': 31.9, '2026-12': 0, '2027-01': 35, '2027-02': 20, '2027-03': 31.9, '2027-04': 35 })) {
    const { accounts } = await f.view(month);
    assert.equal(accounts.length, 1);
    assert.equal(accounts[0].amount, amount);
    assert.equal(accounts[0].status, month === '2027-03' ? 'pago' : 'pendente');
  }
});

test('SQL: consecutive partial invoices carry only 100 then 500; full payment clears all', async t => {
  const f = await fixture(t);
  const card = (await f.run('card.create', '2026-08', { name: 'Cartão' })).state.creditCards[0].id;
  await f.run('expense.create', '2026-08', { cardId: card, description: 'Agosto', amount: 1000 });
  await f.run('payment', '2026-08', { id: card, type: 'credit_card', status: 'parcial', amount: 900 });
  await f.run('expense.create', '2026-09', { cardId: card, description: 'Setembro', amount: 1900 });
  assert.equal((await f.view('2026-09')).accounts[0].amount, 2000);
  await f.run('payment', '2026-09', { id: card, type: 'credit_card', status: 'parcial', amount: 1500 });
  let october = await f.view('2026-10');
  assert.equal(october.accounts[0].amount, 500);
  assert.deepEqual(october.accounts[0].cardInfo?.previousPendingInvoices, [{ month: '2026-09', amount: 500 }]);
  assert.equal(october.annual.total, 2400);
  await f.run('payment', '2026-10', { id: card, type: 'credit_card', status: 'pago' });
  assert.equal((await f.view('2026-11')).accounts[0].amount, 0);
  assert.equal((await f.view('2026-10')).annual.total, 2900);
  const invoiceCount = (await f.pg.query('SELECT * FROM finance_v2.card_monthly_invoices')).rows.length;
  await f.run('payment', '2026-10', { id: card, type: 'credit_card', status: 'pago' });
  assert.equal((await f.pg.query('SELECT * FROM finance_v2.card_monthly_invoices')).rows.length, invoiceCount);
});

test('SQL: standalone installment, uniform cents, future cancellation and no materialized calendar', async t => {
  const f = await fixture(t);
  let r = await f.run('installment.create', '2026-01', { description: 'Compra', totalAmount: 100, installmentsCount: 3 });
  const id = r.state.installmentPurchases[0].id;
  assert.equal((await f.view('2026-01')).accounts[0].amount, 33.33);
  assert.equal((await f.view('2026-02')).accounts[0].installmentInfo?.remainingInstallments, 1);
  await f.run('payment', '2026-01', { id, type: 'installment', status: 'pago' });
  await f.run('installment.cancel', '2026-02', { id, reason: 'Cancelamento futuro' });
  assert.equal((await f.view('2026-01')).summary.totalPaid, 33.33);
  assert.equal((await f.view('2026-02')).accounts.length, 0);
  await f.run('installment.create', '2026-01', { description: 'Plano longo', totalAmount: 130, installmentsCount: 130 });
  assert.equal((await f.pg.query('SELECT * FROM finance_v2.installment_versions')).rows.length, 3);
  assert.equal((await f.pg.query('SELECT * FROM finance_v2.installment_month_snapshots')).rows.length, 0);
  assert.equal((await f.pg.query('SELECT * FROM finance_v2.installment_month_states')).rows.length, 1);
});

test('SQL: card to standalone and back preserves past configuration after reload', async t => {
  const f = await fixture(t);
  const card = (await f.run('card.create', '2026-01', { name: 'Cartão' })).state.creditCards[0].id;
  const id = (await f.run('installment.create', '2026-01', { description: 'Compra', totalAmount: 1200, installmentsCount: 12, creditCardId: card })).state.installmentPurchases[0].id;
  const before = (await f.view('2026-06')).accounts;
  await f.run('installment.change', '2026-07', { id, description: 'Compra', totalAmount: 1200, installmentsCount: 12, currentInstallment: 7, creditCardId: '', reason: 'Avulso' });
  assert.deepEqual((await f.view('2026-06')).accounts, before);
  assert.equal((await f.view('2026-07')).accounts.find(a => a.type === 'installment')?.amount, 100);
  await f.run('installment.change', '2026-10', { id, description: 'Compra', totalAmount: 1200, installmentsCount: 12, currentInstallment: 10, creditCardId: card, reason: 'Cartão' });
  assert.equal((await f.view('2026-10')).accounts.find(a => a.type === 'installment'), undefined);
  assert.equal((await f.view('2026-07')).accounts.find(a => a.type === 'installment')?.amount, 100);
  await assert.rejects(f.run('card.archive', '2026-10', { id: card }));
});

for (const useCard of [false, true]) test(`SQL: payoff ${useCard ? 'card' : 'standalone'} counts payment once and ends future`, async t => {
  const f = await fixture(t);
  const card = useCard ? (await f.run('card.create', '2026-01', { name: 'Cartão' })).state.creditCards[0].id : undefined;
  const id = (await f.run('installment.create', '2026-01', { description: 'Compra', totalAmount: 1000, installmentsCount: 10, creditCardId: card })).state.installmentPurchases[0].id;
  for (let i = 1; i <= 6; i++) await f.run('payment', `2026-0${i}`, { id: card ?? id, type: useCard ? 'credit_card' : 'installment', status: 'pago' });
  assert.equal((await f.service.payoffQuote(id, '2026-07')).amount, 400);
  await f.run('installment.payoff', '2026-07', { id, amount: 400, reason: 'Quitação confirmada' });
  const july = await f.view('2026-07');
  assert.equal(july.summary.totalPaid, 400); assert.equal(july.annual.total, 1000);
  assert.equal((await f.view('2026-08')).summary.totalExpected, 0);
  await assert.rejects(f.run('payment', '2026-07', { id: card ?? id, type: useCard ? 'credit_card' : 'installment', status: 'pendente' }));
});

test('SQL: closure, reopen, retroactive correction, immutable versions and paid-only history', async t => {
  const f = await fixture(t);
  const id = (await f.run('installment.create', '2026-01', { description: 'Compra', totalAmount: 1200, installmentsCount: 12 })).state.installmentPurchases[0].id;
  await f.run('payment', '2026-09', { id, type: 'installment', status: 'pago' });
  await f.run('month.close', '2026-09');
  const original = (await f.view('2026-09')).state.closedMonths!['2026-09'];
  const correction = { id, description: 'Corrigida', totalAmount: 2400, installmentsCount: 12, currentInstallment: 9, reason: 'Correção explícita' };
  await assert.rejects(f.run('installment.correct', '2026-09', correction));
  await assert.rejects(f.run('simple.create', '2026-09', { name: 'Bloqueada', value: 1 }));
  await f.run('month.reopen', '2026-09');
  await f.run('installment.correct', '2026-09', correction);
  assert.equal((await f.view('2026-09')).summary.totalPaid, 100);
  await f.run('payment', '2026-09', { id, type: 'installment', status: 'pendente' });
  await f.run('payment', '2026-09', { id, type: 'installment', status: 'pago', amount: 200 });
  await f.run('month.close', '2026-09');
  const result = await f.view('2026-09');
  assert.equal(result.summary.totalPaid, 200); assert.equal(result.annual.total, 200);
  assert.deepEqual(result.state.closedMonthHistory!['2026-09'], [original]);
  assert.equal((await f.view('2026-10')).accounts[0].amount, 100);
  assert.equal((await f.pg.query('SELECT * FROM finance_v2.month_closures')).rows.length, 2);
  assert.equal((await f.pg.query('SELECT * FROM finance_v2.month_reopenings')).rows.length, 1);
  await assert.rejects(f.pg.exec('UPDATE finance_v2.month_closures SET revision=99'));
  await assert.rejects(f.pg.exec('DELETE FROM finance_v2.installment_versions'));
});

test('SQL: stale/concurrent revisions reject atomically; FKs and failed writes roll back', async t => {
  const f = await fixture(t);
  const before = await f.repository.load();
  const command = { action: 'simple.create', month: '2026-09', expectedRevision: before.revision, data: { name: 'One', value: 1 } };
  const outcomes = await Promise.allSettled([f.service.execute(command), f.service.execute(command)]);
  assert.equal(outcomes.filter(r => r.status === 'fulfilled').length, 1);
  assert.equal((await f.repository.load()).store.simpleAccounts.length, 1);
  const loaded = await f.repository.load();
  const bad = structuredClone(loaded.store);
  bad.simpleAccounts[0].categoryId = '11111111-1111-4111-8111-111111111111';
  await assert.rejects(f.repository.save(loaded, bad));
  assert.equal((await f.repository.load()).revision, loaded.revision);
  assert.equal((await f.repository.load()).store.simpleAccounts[0].categoryId, undefined);
  await assert.rejects(f.transport.batch([
    q("UPDATE finance_v2.households SET name='Must rollback'"), q('SELECT 1/0'),
  ], false));
  assert.equal((await f.pg.query('SELECT name FROM finance_v2.households')).rows[0].name, 'Contas Tatu');
});

test('SQL: invalid money, references, dates and household injection never change state', async t => {
  const f = await fixture(t); const before = await f.repository.load();
  for (const value of [-1, 1.001, Infinity, 1e15]) await assert.rejects(f.run('simple.create', '2026-09', { name: 'Invalid', value }));
  await assert.rejects(f.run('simple.create', '2026-09', { name: 'Invalid', value: 1, household_id: 'arbitrary' }));
  await assert.rejects(f.run('simple.create', '0000-01', { name: 'Invalid', value: 1 }));
  await assert.rejects(f.run('expense.create', '2026-09', { cardId: '11111111-1111-4111-8111-111111111111', description: 'No card', amount: 1 }));
  assert.equal((await f.repository.load()).revision, before.revision);
  assert.equal((await f.repository.load()).store.simpleAccounts.length, 0);
});


test('SQL: paid card routes new purchases and installments to next year without changing history', async t => {
  const f = await fixture(t);
  const cardId = (await f.run('card.create', '2026-12', { name: 'Cartão' })).state.creditCards[0].id;
  const expense = { cardId, description: 'Compra', amount: 100 };
  await f.run('expense.create', '2026-12', expense);
  await f.run('payment', '2026-12', { id: cardId, type: 'credit_card', status: 'parcial', amount: 50 });
  let result = await f.run('expense.create', '2026-12', expense);
  assert.equal(result.state.cardExpenses[1].month, '2026-12');
  await f.run('payment', '2026-12', { id: cardId, type: 'credit_card', status: 'pago' });
  const original = (await f.view('2026-12')).accounts;
  result = await f.run('expense.create', '2026-12', expense);
  assert.equal(result.state.cardExpenses[2].month, '2027-01');
  result = await f.run('installment.create', '2026-12', {
    description: 'Parcelada', totalAmount: 300, installmentsCount: 3, creditCardId: cardId,
  });
  assert.equal(result.state.installmentPurchases[0].startMonth, '2027-01');
  assert.equal(result.state.installmentPurchases[0].versions?.[0].effectiveFromMonth, '2027-01');
  assert.deepEqual((await f.view('2026-12')).accounts, original);
  assert.equal((await f.view('2027-01')).accounts[0].amount, 200);
  assert.equal((await f.view('2027-02')).accounts[0].cardInfo?.currentMonthAmount, 100);
  assert.equal(result.state.cardExpenses.length, 3);
  await f.run('expense.edit', '2026-12', { ...expense, id: result.state.cardExpenses[0].id, description: 'Corrigida' });
  assert.equal((await f.repository.load()).store.cardExpenses[0].month, '2026-12');
  result = await f.run('installment.create', '2026-12', { description: 'Carnê', totalAmount: 60, installmentsCount: 2 });
  assert.equal(result.state.installmentPurchases[1].startMonth, '2026-12');
});

test('backup reservation is exclusive and a fresh database recovers the recorded financial state',async t=>{
  const f=await fixture(t);
  await f.run('simple.create','2026-09',{name:'Teste de recuperação',value:100,paid:true});
  await f.run('simple.create','2027-01',{name:'Futura',value:200});
  const journal=backupJournal(f.transport);
  const actor=(await f.pg.query<{id:string}>('SELECT id FROM finance_v2.app_users')).rows[0].id;
  const attempts=await Promise.allSettled([journal.reserve(actor,'ponto-teste'),journal.reserve(actor,'ponto-teste')]);
  assert.equal(attempts.filter(r=>r.status==='fulfilled').length,1);
  const id=attempts.find(r=>r.status==='fulfilled')!.value;
  await journal.record(id,'snapshot-test',[{id:'operation',status:'running'}]);
  await assert.rejects(journal.reserve(actor,'ponto-teste'),{status:409});
  await journal.reconcile(async op=>({id:op,status:'finished'}));
  const request=(await f.pg.query('SELECT actor_id,result FROM finance_v2.backup_requests')).rows[0];
  assert.deepEqual(request,{actor_id:actor,result:'finished'});
  const copy=new PGlite({loadDataDir:await f.pg.dumpDataDir()});t.after(()=>copy.close());
  for(const table of ['simple_accounts','households','backup_requests']) {
    const sql='SELECT * FROM finance_v2.'+table+' ORDER BY id';
    assert.deepEqual((await copy.query(sql)).rows,(await f.pg.query(sql)).rows);
  }
});

test('confirmed date backfill is keyed to one existing ID and survives edits and replay',async t=>{
  const f=await fixture(t), month='2026-10';
  const card=(await f.run('card.create',month,{name:'Cartão'})).state.creditCards[0];
  const data={cardId:card.id,description:'Item fictício',amount:12.34};
  const row=(await f.run('expense.create',month,data)).state.cardExpenses[0];
  await f.pg.query("UPDATE finance_v2.card_expenses SET created_at='2026-10-17T15:00:00Z' WHERE id=$1",[row.id]);
  // Exercise the actual SQL using one synthetic import signature.
  const signature=createHash('sha256').update('Item fictício|1234|2026-10-17').digest('hex');
  const migration=readFileSync('database/migrations/007_purchase_dates.sql','utf8').replace(/[0-9a-f]{64}/,signature);
  const before=await f.repository.load();
  await f.pg.exec(migration);
  const after=await f.repository.load();
  assert.deepEqual(after.store.cardExpenses,[{...before.store.cardExpenses[0],purchaseDate:'2026-10-17'}]);
  assert.equal(BigInt(after.revision),BigInt(before.revision)+1n);
  await f.pg.exec(migration);
  assert.deepEqual(await f.repository.load(),after);
  await f.run('expense.edit',month,{...data,id:row.id,description:'Editado'});
  assert.equal((await f.service.state(month)).state.cardExpenses[0].purchaseDate,'2026-10-17');
});

async function legacyInvoiceWithExcess(t: TestContext) {
  const f = await fixture(t);
  const month = '2026-10';
  const card = (await f.run('card.create', month, { name: 'Cartão de teste' })).state.creditCards[0];
  const expense = (await f.run('expense.create', month, {
    cardId: card.id, description: 'Compra de teste', amount: 100,
  })).state.cardExpenses[0];
  await f.run('payment', month, { id: card.id, type: 'credit_card', status: 'parcial', amount: 60 });
  const actor = (await f.pg.query<{id: string}>('SELECT id FROM finance_v2.app_users LIMIT 1')).rows[0].id;
  await f.service.execute({
    action: 'payment.mobile', month, expectedRevision: (await f.repository.load()).revision,
    data: { requestId: randomUUID(), id: card.id, type: 'credit_card', amount: 40, expectedOpen: 40, transfer: false },
  }, actor);
  // Reproduce an existing invoice imported from before the payment guard.
  await f.pg.query('UPDATE finance_v2.card_expenses SET amount=80 WHERE id=$1', [expense.id]);
  const invoice = (await f.view(month)).accounts.find(account => account.id === card.id)!;
  assert.equal(invoice.amount, 80);
  assert.equal(invoice.cardInfo?.paidAmount, 100);
  return { f, month, expense };
}

test('legacy invoice excess: an unrelated future account can be registered', async t => {
  const { f } = await legacyInvoiceWithExcess(t);
  const before = (await f.repository.load()).store;
  await f.run('simple.create', '2027-04', { name: 'Conta futura', value: 20 });
  const after = (await f.repository.load()).store;
  assert.equal(after.simpleAccounts.length, 1);
  const future = after.simpleAccounts[0];
  assert.equal(future.month, '2027-04');
  assert.equal(future.value, 20);
  assert.deepEqual({ ...after, simpleAccounts: before.simpleAccounts }, before);
});

test('legacy invoice excess: a further reduction is rejected atomically', async t => {
  const { f, month, expense } = await legacyInvoiceWithExcess(t);
  const before = await f.repository.load();
  await assert.rejects(f.run('expense.edit', month, {
    id: expense.id, description: expense.description, amount: 79.99,
  }), { status: 422 });
  assert.deepEqual(await f.repository.load(), before);
});
