import type { FinanceDataStore } from './financeRules.js';
import { recurringValue, resolveRecurringMonthlyRecord } from './financeRules.js';
import type { RecurrenceType, RecurringAccountDefinition } from '../types/finance.js';

export function editRecurring(store: FinanceDataStore, definition: RecurringAccountDefinition, month: string,
  value: number | undefined, type?: RecurrenceType, fixedAmount?: number) {
  const records = store.recurringMonthlyRecords;
  const current = resolveRecurringMonthlyRecord(definition, records, month);
  const payments = new Set<string>();
  for (const p of store.mobilePayments ?? []) {
    if (p.accountType === 'recurring' && p.accountId === definition.id) payments.add(p.month);
    if (p.targetType === 'recurring' && p.targetId === definition.id && p.targetMonth) payments.add(p.targetMonth);
  }
  function saveMonth(m: string, amount: number) {
    const resolved = resolveRecurringMonthlyRecord(definition, records, m);
    const row = records.find(r => r.definitionId === definition.id && r.month === m);
    const saved = { ...row, ...resolved, value: amount, isValueSet: true };
    if (row) Object.assign(row, saved);
    else records.push(saved);
  }
  if (current.status === 'pendente' && !payments.has(month) && value !== undefined) saveMonth(month, value);
  if (!type) return;
  const next = type === 'fixed' ? fixedAmount ?? value ?? current.value : null;
  if (recurringValue(definition, month) === next) return;
  for (const m of payments) {
    if (m >= month && !store.closedMonths?.[m]) saveMonth(m, resolveRecurringMonthlyRecord(definition, records, m).value);
  }
  definition.recurringValues = { ...Object.fromEntries(Object.entries(definition.recurringValues ?? {}).filter(([m]) => m < month)), [month]: next };
}
