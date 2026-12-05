import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import type { Identity } from '../auth/service.js';
import { createChatService } from '../chat/service.js';
import { q, type Transport } from '../finance/repository.js';
import { FoundationError } from '../foundation.js';
import { PAYMENT_METHODS, type Preview } from '../../src/mobile/conversation.js';

const choices = ['Pendente', ...PAYMENT_METHODS, 'Outro cartão'] as const;
export const purchaseInput = {
  descricao: z.string().trim().min(1).max(160),
  estabelecimento: z.string().trim().min(1).max(160),
  valor_total: z.number().nonnegative(),
  recorrencia: z.enum(['fixa', 'variável']).optional().describe('Para contas mensais. Fixa repete o valor. Variável inicia os próximos meses em zero. Omita para compra avulsa ou parcelada.'),
  pagamento: z.enum(choices).describe('Use Pendente se ainda não foi pago. Crédito é o cartão cadastrado.'),
  parcelas: z.number().int().min(1).max(120).optional().describe('Obrigatório para crédito. Use 1 para à vista.'),
  mes: z.string().regex(/^(?!0000)\d{4}-(0[1-9]|1[0-2])$/).optional()
    .describe('AAAA-MM. Obrigatório para outro cartão: mês da primeira parcela. Nos demais, o padrão é o mês atual em Brasília.'),
};
type PurchaseInput = z.infer<z.ZodObject<typeof purchaseInput>>;

function currentMonth() {
  return new Intl.DateTimeFormat('sv-SE', { timeZone: 'America/Sao_Paulo', year: 'numeric', month: '2-digit' }).format();
}

function summary(preview: Preview, cardName?: string) {
  return {
    descricao: preview.name,
    estabelecimento: preview.location,
    valor_total: preview.amount,
    pagamento: preview.otherCard ? 'Outro cartão' : preview.paymentMethod ?? 'Pendente',
    parcelas: preview.count,
    ...(preview.recurrenceType ? { recorrencia: preview.recurrenceType === 'fixed' ? 'fixa' : 'variável',
      valor_proximos_meses: preview.recurrenceType === 'fixed' ? preview.amount : 0 } : {}),
    mes: preview.month,
    destino: preview.otherCard ? 'Contas · parcelamento avulso' : preview.cardId ? 'Fatura do cartão' : 'Contas',
    ...(cardName ? { cartao: cardName } : {}),
  };
}

export function createPurchaseTools(db: Transport) {
  const chat = createChatService(db);
  return {
    async preview(identity: Identity, input: PurchaseInput) {
      const otherCard = input.pagamento === 'Outro cartão';
      const credit = otherCard || input.pagamento === 'Crédito';
      if (credit && input.parcelas === undefined) {
        throw new FoundationError(400, 'Informe se foi à vista ou em quantas parcelas.');
      }
      if (otherCard && (!input.mes || (input.parcelas ?? 0) < 2)) {
        throw new FoundationError(400, 'Informe o número de parcelas (pelo menos duas) e o mês da primeira parcela no outro cartão.');
      }
      const expense = {
        name: input.descricao, location: input.estabelecimento, amount: input.valor_total,
        month: input.mes ?? currentMonth(), count: input.parcelas ?? 1,
        ...(input.recorrencia ? { recurrenceType: input.recorrencia === 'fixa' ? 'fixed' : 'variable' } : {}),
        ...(input.pagamento === 'Pendente' ? {} : { paymentMethod: otherCard ? 'Crédito' : input.pagamento }),
        ...(otherCard ? { otherCard: true } : {}),
      };
      const { preview, revision, cardName } = await chat.previewGuided(expense);
      const id = randomUUID();
      await db.batch([
        q('DELETE FROM finance_v2.mcp_purchase_drafts WHERE expires_at <= now()'),
        q(`INSERT INTO finance_v2.mcp_purchase_drafts(id,user_id,expense,revision) VALUES($1,$2,$3::jsonb,$4)`,
          [id, identity.id, JSON.stringify(expense), revision]),
      ], false);
      return { rascunho: id, compra: summary(preview, cardName), situacao: 'Aguardando confirmação. Compra ainda não registrada.' };
    },
    async confirm(identity: Identity, id: string) {
      const [rows] = await db.batch([q(`SELECT expense,revision FROM finance_v2.mcp_purchase_drafts
        WHERE id=$1 AND user_id=$2 AND expires_at>now()`, [id, identity.id])], true);
      const draft = rows[0];
      if (!draft) throw new FoundationError(404, 'Rascunho expirado ou indisponível. Revise a compra de novo.');
      try {
        const result = await chat.confirm(identity, { id, guidedExpense: draft.expense, expectedRevision: draft.revision }, true);
        return { situacao: result.alreadySaved ? 'Já registrada' : 'Registrada', compra: summary(result.message.preview!) };
      } catch (cause) {
        if (cause instanceof FoundationError && cause.status === 409) {
          throw new FoundationError(409, 'Os dados do Contas Tatu mudaram. Revise a compra novamente e peça uma nova confirmação.');
        }
        throw cause;
      }
    },
  };
}
