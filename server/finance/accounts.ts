import { editRecurring } from '../../src/domain/recurringEdit.js';
import { randomUUID } from 'node:crypto';
import type { FinanceDataStore } from '../../src/domain/financeRules.js';
import { assertMonthOpen, recordPayment } from '../../src/domain/monthOperations.js';
import { find, invalid, keys, money, ref, text } from './validation.js';

function recurrenceType(value: unknown) {
  if (value === undefined || value === 'fixed' || value === 'variable') return value as 'fixed' | 'variable' | undefined;
  throw invalid();
}

export function accountCommand(s: FinanceDataStore, action: string, m: string, d: Record<string, unknown>) {
  const now = new Date().toISOString();
  if (action === 'simple.create' || action === 'simple.edit') {
    keys(d, ['id', 'name', 'value', 'categoryId', 'notes', 'paid']);
    if (d.paid !== undefined && typeof d.paid !== 'boolean') throw invalid();
    const old = action.endsWith('edit') ? find(s.simpleAccounts, d.id) : undefined;
    if (old) assertMonthOpen(s, old.month);
    const row = { id: old?.id ?? randomUUID(), name: text(d.name)!, value: money(d.value),
      categoryId: ref(d.categoryId, s.categories), notes: text(d.notes, true),
      month: old?.month ?? m, status: old?.status ?? 'pendente' as const, createdAt: old?.createdAt ?? now };
    s.simpleAccounts = old ? s.simpleAccounts.map(a => a.id === row.id ? row : a) : [row, ...s.simpleAccounts];
    if (typeof d.paid === 'boolean') Object.assign(s, recordPayment(s, row.month, row.id, 'simple', d.paid ? 'pago' : 'pendente'));
  } else if (action === 'simple.archive') {
    keys(d, ['id']); const row = find(s.simpleAccounts, d.id); assertMonthOpen(s, row.month);
    s.simpleAccounts = s.simpleAccounts.filter(a => a.id !== row.id);
  } else if (action === 'recurring.create') {
    keys(d, ['name', 'initialValue', 'categoryId', 'notes', 'recurrenceType', 'paid']); const id = randomUUID(); const value = money(d.initialValue);
    if (d.paid !== undefined && typeof d.paid !== 'boolean') throw invalid();
    const fixed = recurrenceType(d.recurrenceType) === 'fixed';
    s.recurringDefinitions.push({ recurringValues: fixed ? { [m]: value } : {}, id, name: text(d.name)!, startMonth: m, isActive: true,
      categoryId: ref(d.categoryId, s.categories), notes: text(d.notes, true), createdAt: now });
    s.recurringMonthlyRecords.push({ id: randomUUID(), definitionId: id, month: m, value, isValueSet: d.paid === true || fixed || value > 0, status: d.paid ? 'pago' : 'pendente' });
  } else if (action === 'recurring.edit') {
    keys(d, ['id', 'name', 'value', 'categoryId', 'notes', 'recurrenceType', 'fixedAmount']); const row = find(s.recurringDefinitions, d.id);
    if (m < row.startMonth) throw new Error('Recurring month precedes start');
    Object.assign(row, { name: text(d.name)!, categoryId: ref(d.categoryId, s.categories), notes: text(d.notes, true) });
    editRecurring(s, row, m, d.value === undefined ? undefined : money(d.value), recurrenceType(d.recurrenceType),
      d.fixedAmount === undefined ? undefined : money(d.fixedAmount));
  } else if (action === 'recurring.archive') {
    keys(d, ['id']); const row = find(s.recurringDefinitions, d.id);
    s.recurringDefinitions = s.recurringDefinitions.filter(r => r.id !== row.id);
    s.recurringMonthlyRecords = s.recurringMonthlyRecords.filter(r => r.definitionId !== row.id);
  } else return false;
  return true;
}
