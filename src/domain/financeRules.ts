import {
  AccountType,
  EntryOrigin,
  ClosedMonthSnapshot,
  CardInternalItem,
  CardPendingPreviousInvoice,
  CardSimpleExpense,
  Category,
  CreditCard,
  CreditCardMonthlyInvoice,
  InstallmentPurchase,
  MobilePayment,
  MonthFinancialSummary,
  PaymentStatus,
  RecurringAccountDefinition,
  RecurringAccountMonthlyRecord,
  SimpleAccount,
  UnifiedMonthlyAccount,
} from '../types/finance.js';
import { addMonths, compareMonths, getMonthDifference } from '../utils/formatters.js';
import { paymentBalances } from './paymentBalances.js';

export interface FinanceDataStore {
  entryOrigins?: EntryOrigin[];
  mobilePayments?: MobilePayment[];
  closedMonths?: Record<string, ClosedMonthSnapshot>;
  closedMonthHistory?: Record<string, ClosedMonthSnapshot[]>;
  categories: Category[];
  creditCards: CreditCard[];
  simpleAccounts: SimpleAccount[];
  recurringDefinitions: RecurringAccountDefinition[];
  recurringMonthlyRecords: RecurringAccountMonthlyRecord[];
  installmentPurchases: InstallmentPurchase[];
  cardExpenses: CardSimpleExpense[];
  cardMonthlyInvoices: CreditCardMonthlyInvoice[];
}

export { calculateInstallmentValue, getInstallmentStatusForMonth } from './installmentTimeline.js';
import { getInstallmentStatusForMonth, installmentMonthsBefore, appendInstallmentVersion, InstallmentChange } from './installmentTimeline.js';

const money = (value: number) => Math.round(value * 100) / 100;

/** Saldo encadeado: compras + saldo anterior - pagamento efetivo.
 * Registros legados pagos quitavam somente as compras daquele mês. Não inferimos
 * pagamentos de dívidas anteriores. Snapshots oficiais nunca são reescritos.
 */
export function getPreviousPendingCardInvoices(
  cardId: string,
  targetMonth: string,
  store: FinanceDataStore
): CardPendingPreviousInvoice[] {
  const pastMonthsSet = new Set<string>();

  // Despesas simples anteriores
  for (const exp of store.cardExpenses) {
    if (exp.cardId === cardId && compareMonths(exp.month, targetMonth) < 0) {
      pastMonthsSet.add(exp.month);
    }
  }

  // Parcelas do cartão ativas em meses anteriores
  const cardPurchases = store.installmentPurchases;
  for (const p of cardPurchases) {
    for (const m of installmentMonthsBefore(p, targetMonth)) {
      const st = getInstallmentStatusForMonth(p, m);
      if (st.isActive && st.creditCardId === cardId) pastMonthsSet.add(m);
    }
  }

  // Faturas anteriores registradas
  for (const inv of store.cardMonthlyInvoices) {
    if (inv.cardId === cardId && compareMonths(inv.month, targetMonth) < 0) {
      pastMonthsSet.add(inv.month);
    }
  }
  for (const payment of store.mobilePayments ?? []) {
    if (payment.accountType === 'credit_card' && payment.accountId === cardId && payment.month < targetMonth) {
      pastMonthsSet.add(payment.month);
    }
  }

  for (const [month, snapshot] of Object.entries(store.closedMonths ?? {})) {
    if (month < targetMonth && snapshot.accounts.some(a => a.cardInfo?.cardId === cardId)) pastMonthsSet.add(month);
  }
  const sortedPastMonths = Array.from(pastMonthsSet).sort((a, b) => compareMonths(a, b));
  let balance = 0;

  for (const m of sortedPastMonths) {
    const mobile = paymentBalances(store.mobilePayments, m, cardId, 'credit_card');
    if (mobile.paid > 0) {
      // A mobile payment gives the remaining balance an explicit month of ownership.
      balance = mobile.outgoing;
      continue;
    }
    const frozen = store.closedMonths?.[m]?.accounts.find(a => a.cardInfo?.cardId === cardId);
    if (frozen?.cardInfo?.paidAmount !== undefined) {
      balance = frozen.cardInfo.totalOpenAmount;
      continue;
    }
    const mExpenses = store.cardExpenses.filter((e) => e.cardId === cardId && e.month === m);
    let mTotal = mExpenses.reduce((sum, e) => sum + e.amount, 0);

    for (const p of cardPurchases) {
      const st = getInstallmentStatusForMonth(p, m);
      if (st.isActive && st.creditCardId === cardId) {
        mTotal += st.installmentAmount;
      }
    }

    const invoiceRecord = store.cardMonthlyInvoices.find(
      (inv) => inv.cardId === cardId && inv.month === m
    );
    // A legacy closure records only its own purchases/payment, not carried debt.
    if (frozen) mTotal = frozen.cardInfo?.currentMonthAmount ?? frozen.amount;
    const paid = frozen
      ? (frozen.status === 'pago' ? mTotal : 0)
      : invoiceRecord?.paidAmount ?? (invoiceRecord?.status === 'pago' ? mTotal : 0);
    balance = money(Math.max(0, balance + mTotal - paid));
  }

  return balance > 0 ? [{ month: addMonths(targetMonth, -1), amount: balance }] : [];
}

export function recurringValue(definition: RecurringAccountDefinition, month: string): number | null {
  const rules = definition.recurringValues ?? {};
  const effective = Object.keys(rules).filter(start => start <= month).sort().pop();
  return effective ? rules[effective] : null;
}

export function resolveRecurringMonthlyRecord(
  definition: RecurringAccountDefinition,
  records: RecurringAccountMonthlyRecord[],
  targetMonth: string
): RecurringAccountMonthlyRecord {
  const existing = records.find(
    (r) => r.definitionId === definition.id && r.month === targetMonth
  );

  if (existing && (existing.isValueSet || existing.status !== 'pendente' || existing.value !== 0)) {
    return existing;
  }

  const fixed = recurringValue(definition, targetMonth);
  return {
    id: existing?.id ?? `rec_rec_${definition.id}_${targetMonth}`,
    definitionId: definition.id,
    month: targetMonth,
    value: fixed ?? 0,
    isValueSet: fixed !== null,
    status: 'pendente',
  };
}

/**
 * Constrói a lista unificada de contas para visualização na tela operacional
 * em um determinado mês selecionado.
 */
export function computeMonthlyAccounts(
  targetMonth: string,
  store: FinanceDataStore
): UnifiedMonthlyAccount[] {
  if (store.closedMonths?.[targetMonth]) return structuredClone(store.closedMonths[targetMonth].accounts);
  const categoryMap = new Map<string, Category>((store.categories || []).map((c) => [c.id, c]));
  const results: UnifiedMonthlyAccount[] = [];

  // 1. Contas Simples do mês
  const monthlySimples = store.simpleAccounts.filter((s) => s.month === targetMonth);
  for (const simple of monthlySimples) {
    results.push({
      id: simple.id,
      type: 'simple',
      name: simple.name,
      amount: simple.value,
      status: simple.status,
      categoryId: simple.categoryId,
      category: simple.categoryId ? categoryMap.get(simple.categoryId) : undefined,
      notes: simple.notes,
    });
  }

  // 2. Contas Fixas / Recorrentes
  // Se targetMonth >= startMonth e a conta estiver ativa
  const activeDefinitions = store.recurringDefinitions.filter(
    (d) => d.isActive && compareMonths(targetMonth, d.startMonth) >= 0
  );

  for (const def of activeDefinitions) {
    const monthlyRecord = resolveRecurringMonthlyRecord(
      def,
      store.recurringMonthlyRecords,
      targetMonth
    );

    results.push({
      id: def.id,
      type: 'recurring',
      name: def.name,
      amount: monthlyRecord.value,
      status: monthlyRecord.status,
      categoryId: def.categoryId,
      category: def.categoryId ? categoryMap.get(def.categoryId) : undefined,
      notes: def.notes,
      recurringInfo: {
        definitionId: def.id,
        recurrenceType: recurringValue(def, targetMonth) === null ? 'variable' : 'fixed',
        isValueSet: monthlyRecord.isValueSet,
      },
    });
  }

  // 3. Cartões de Crédito (Contas-mãe / Agrupadores)
  for (const card of store.creditCards) {
    // Compras simples do cartão neste mês
    const cardSimpleItems = store.cardExpenses.filter(
      (e) => e.cardId === card.id && e.month === targetMonth
    );

    // Parcelas ativas deste cartão neste mês
    const cardInstallments = store.installmentPurchases;

    const internalItems: CardInternalItem[] = [];

    for (const simple of cardSimpleItems) {
      internalItems.push({
        id: simple.id,
        description: simple.description,
        amount: simple.amount,
        categoryId: simple.categoryId,
        category: simple.categoryId ? categoryMap.get(simple.categoryId) : undefined,
        isInstallment: false,
        sourceType: 'simple_expense',
        sourceId: simple.id,
      });
    }

    for (const installment of cardInstallments) {
      const installmentStatus = getInstallmentStatusForMonth(installment, targetMonth);
      if (installmentStatus.isActive && installmentStatus.creditCardId === card.id) {
        internalItems.push({
          id: `card_item_${installment.id}_${targetMonth}`,
          description: installmentStatus.description || installment.description,
          amount: installmentStatus.installmentAmount,
          categoryId: installmentStatus.categoryId,
          category: (installmentStatus.categoryId)
            ? categoryMap.get((installmentStatus.categoryId)!)
            : undefined,
          isInstallment: true,
          installmentInfo: {
            current: installmentStatus.currentInstallment,
            total: installmentStatus.totalInstallments,
            remaining: installmentStatus.remainingInstallments,
            purchaseId: installment.id,
            endMonth: installmentStatus.endMonth,
            totalAmount: installmentStatus.totalAmount,
          },
          sourceType: 'installment',
          sourceId: installment.id,
        });
      }
    }

    // Calcula o valor total da fatura deste mês específico
    const currentMonthAmount = money(internalItems.reduce((acc, item) => acc + item.amount, 0));

    // Encontra o status da fatura do mês corrente
    const invoiceRecord = store.cardMonthlyInvoices.find(
      (inv) => inv.cardId === card.id && inv.month === targetMonth
    );

    // Calcula pendências de faturas anteriores que ainda não foram pagas
    const previousPendingInvoices = getPreviousPendingCardInvoices(card.id, targetMonth, store);
    const previousPendingAmount = previousPendingInvoices.reduce((acc, inv) => acc + inv.amount, 0);
    const mobile = paymentBalances(store.mobilePayments, targetMonth, card.id, 'credit_card');
    const totalInvoiceAmount = money(Math.max(0, currentMonthAmount + previousPendingAmount - mobile.outgoing));
    const paidAmount = money((invoiceRecord?.paidAmount ?? (invoiceRecord?.status === 'pago' ? currentMonthAmount : 0)) + mobile.paid);
    const totalOpenAmount = money(Math.max(0, totalInvoiceAmount - paidAmount));
    const invoiceStatus: PaymentStatus = totalOpenAmount === 0 && (paidAmount > 0 || invoiceRecord?.status === 'pago')
      ? 'pago' : paidAmount > 0 ? 'parcial' : 'pendente';

    results.push({
      id: card.id,
      type: 'credit_card',
      name: card.name,
      amount: totalInvoiceAmount,
      status: invoiceStatus,
      ...(mobile.paid > 0 ? { paymentInfo: { paidAmount, openAmount: totalOpenAmount, transferredAmount: mobile.outgoing } } : {}),
      cardInfo: {
        cardId: card.id,
        invoiceStatus,
        items: internalItems,
        totalItemsCount: internalItems.length,
        currentMonthAmount,
        paidAmount,
        previousPendingAmount,
        previousPendingInvoices,
        totalOpenAmount,
      },
    });
  }

  // 4. Compras Parceladas Avulsas (não vinculadas a nenhum cartão)
  const standaloneInstallments = store.installmentPurchases;
  for (const purchase of standaloneInstallments) {
    const installmentStatus = getInstallmentStatusForMonth(purchase, targetMonth);
    if (installmentStatus.isActive && !installmentStatus.creditCardId) {
      const monthStatus = installmentStatus.operation === 'payoff' ? 'pago' : purchase.statusByMonth?.[targetMonth] || 'pendente';
      results.push({
        id: purchase.id,
        type: 'installment',
        name: installmentStatus.description || purchase.description,
        amount: installmentStatus.operation === 'payoff' ? installmentStatus.installmentAmount : purchase.paymentAmountsByMonth?.[targetMonth] ?? installmentStatus.installmentAmount,
        status: monthStatus,
        categoryId: installmentStatus.categoryId,
        category: (installmentStatus.categoryId)
          ? categoryMap.get((installmentStatus.categoryId)!)
          : undefined,
        notes: purchase.notes,
        installmentInfo: {
          purchaseId: purchase.id,
          currentInstallment: installmentStatus.currentInstallment,
          totalInstallments: installmentStatus.totalInstallments,
          remainingInstallments: installmentStatus.remainingInstallments,
          endMonth: installmentStatus.endMonth,
          totalAmount: installmentStatus.totalAmount,
        },
      });
    }
  }

  if (!store.mobilePayments?.length) return results;
  return results.map(account => {
    if (account.cardInfo) return account;
    const { paid, incoming, outgoing } = paymentBalances(store.mobilePayments, targetMonth, account.id, account.type);
    if (!paid && !incoming && !outgoing) return account;
    const paidAmount = money(paid + (account.status === 'pago' ? account.amount : 0));
    const amount = money(account.amount + incoming - outgoing);
    const openAmount = money(Math.max(0, amount - paidAmount));
    return { ...account, amount, status: openAmount === 0 ? 'pago' : paidAmount > 0 ? 'parcial' : 'pendente',
      ...(incoming > 0 && account.recurringInfo ? { recurringInfo: { ...account.recurringInfo, isValueSet: true } } : {}),
      paymentInfo: { paidAmount, openAmount, transferredAmount: outgoing } };
  });
}

/**
 * Calcula o resumo financeiro conciso para o Dashboard e Header
 */
export function computeFinancialSummary(
  targetMonth: string,
  store: FinanceDataStore
): MonthFinancialSummary {
  if (store.closedMonths?.[targetMonth]) return structuredClone(store.closedMonths[targetMonth].summary);
  const accounts = computeMonthlyAccounts(targetMonth, store);

  let totalExpected = 0;
  let totalPaid = 0;
  let totalPending = 0;
  let pendingCount = 0;
  let previousPendingCardsTotal = 0;

  const categoryTotals = new Map<string, number>();

  for (const acc of accounts) {
    totalExpected += acc.amount;
    if (acc.cardInfo) {
      totalPaid += acc.cardInfo.paidAmount ?? (acc.status === 'pago' ? acc.amount : 0);
      totalPending += acc.cardInfo.totalOpenAmount;
      if (acc.status !== 'pago') pendingCount += 1;
    } else if (acc.paymentInfo) {
      totalPaid += acc.paymentInfo.paidAmount;
      totalPending += acc.paymentInfo.openAmount;
      if (acc.status !== 'pago') pendingCount += 1;
    } else if (acc.status === 'pago') {
      totalPaid += acc.amount;
    } else {
      totalPending += acc.amount;
      pendingCount += 1;
    }

    if (acc.type === 'credit_card' && acc.cardInfo) {
      // Informational subset of the remaining debt, already included in totalPending.
      previousPendingCardsTotal += Math.min(acc.cardInfo.previousPendingAmount, acc.cardInfo.totalOpenAmount);
    }

    // Para agregação de categorias:
    // Se for cartão, somamos as categorias dos itens internos
    if (acc.type === 'credit_card' && acc.cardInfo) {
      for (const item of acc.cardInfo.items) {
        const catId = item.categoryId || 'sem_categoria';
        categoryTotals.set(catId, (categoryTotals.get(catId) || 0) + item.amount);
      }
    } else {
      const catId = acc.categoryId || 'sem_categoria';
      categoryTotals.set(catId, (categoryTotals.get(catId) || 0) + acc.amount);
    }
  }

  const totalOpenWithPreviousPending = money(totalPending);

  // Monta as principais categorias
  const categoriesMap = new Map<string, Category>(store.categories.map((c) => [c.id, c]));
  const categoryBreakdown = Array.from(categoryTotals.entries())
    .map(([catId, amount]) => {
      const cat = categoriesMap.get(catId);
      return {
        categoryId: catId,
        categoryName: cat ? cat.name : 'Geral / Outros',
        categoryColor: cat ? cat.color : '#71717a',
        total: amount,
        percentage: totalExpected > 0 ? Math.round((amount / totalExpected) * 100) : 0,
      };
    })
    .filter((c) => c.total > 0)
    .sort((a, b) => b.total - a.total);

  // Parcelas que estão próximas de terminar (faltam 3 ou menos parcelas no mês atual)
  const activeEndingInstallments: MonthFinancialSummary['activeEndingInstallments'] = [];
  const cardsMap = new Map<string, CreditCard>(store.creditCards.map((c) => [c.id, c]));

  for (const purchase of store.installmentPurchases) {
    const status = getInstallmentStatusForMonth(purchase, targetMonth);
    if (status.isActive && status.remainingInstallments <= 3) {
      const card = status.creditCardId ? cardsMap.get(status.creditCardId) : undefined;
      activeEndingInstallments.push({
        purchaseId: purchase.id,
        description: status.description,
        currentInstallment: status.currentInstallment,
        totalInstallments: status.totalInstallments,
        remaining: status.remainingInstallments,
        amount: status.installmentAmount,
        endMonth: status.endMonth,
        cardName: card?.name,
      });
    }
  }

  activeEndingInstallments.sort((a, b) => a.remaining - b.remaining);

  return {
    month: targetMonth,
    totalExpected: money(totalExpected),
    totalPaid: money(totalPaid),
    totalPending: money(totalPending),
    previousPendingCardsTotal,
    totalOpenWithPreviousPending,
    pendingCount,
    totalCount: accounts.length,
    categoryBreakdown,
    activeEndingInstallments,
  };
}

/** Um fechamento legado quitava só as compras do mês. Sua conta continua sendo
 * aquela fatura original; a dívida externa ao retrato é consolidada no mês seguinte.
 * O resumo oficial mantém a indicação histórica, sem reescrever o snapshot. */
export function computeOperationalMonthlyAccounts(month: string, store: FinanceDataStore): UnifiedMonthlyAccount[] {
  return computeMonthlyAccounts(month, store).map(account => {
    if (!account.cardInfo || !store.closedMonths?.[month] || account.cardInfo.paidAmount !== undefined) return account;
    return { ...account, cardInfo: { ...account.cardInfo,
      previousPendingAmount: 0, previousPendingInvoices: [],
      totalOpenAmount: account.status === 'pago' ? 0 : account.amount } };
  });
}

/**
 * Calcula previsão para os próximos meses
 */
export function computeFutureMonthsForecast(
  startMonth: string,
  monthsCount: number,
  store: FinanceDataStore
): { month: string; expectedTotal: number; installmentsOnly: number; fixedOnly: number }[] {
  const result: { month: string; expectedTotal: number; installmentsOnly: number; fixedOnly: number }[] = [];

  for (let i = 1; i <= monthsCount; i++) {
    const futureMonth = addMonths(startMonth, i);
    const accounts = computeMonthlyAccounts(futureMonth, store);
    let total = 0;
    let installmentsOnly = 0;
    let fixedOnly = 0;

    for (const acc of accounts) {
      total += acc.amount;
      if (acc.type === 'installment') {
        installmentsOnly += acc.amount;
      } else if (acc.type === 'recurring') {
        fixedOnly += acc.amount;
      } else if (acc.type === 'credit_card' && acc.cardInfo) {
        // Soma parcelas dentro do cartão
        const cardInsts = acc.cardInfo.items.filter((item) => item.isInstallment);
        const instSum = cardInsts.reduce((sum, item) => sum + item.amount, 0);
        installmentsOnly += instSum;
      }
    }

    result.push({
      month: futureMonth,
      expectedTotal: total,
      installmentsOnly,
      fixedOnly,
    });
  }

  return result;
}

/** Existing edit entry point: append a forward boundary, never capture a bounded calendar. */
export function applyInstallmentUpdate(purchases: InstallmentPurchase[], purchaseId: string,
  currentMonth: string, data: InstallmentChange): InstallmentPurchase[] {
  return purchases.map(p => p.id === purchaseId
    ? appendInstallmentVersion(p, currentMonth, 'change', data, 'Alteração a partir do mês selecionado') : p);
}
