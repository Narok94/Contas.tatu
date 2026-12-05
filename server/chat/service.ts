import type { FinanceDataStore } from '../../src/domain/financeRules.js';
import { cardPurchaseMonth } from '../../src/domain/cardBilling.js';
import { randomUUID } from 'node:crypto';
import type { Identity } from '../auth/service.js';
import { FoundationError } from '../foundation.js';
import { neonTransport, q, createRepository, type Transport } from '../finance/repository.js';
import { createFinanceService } from '../finance/service.js';
import { keys, object, uuid, month, money, integer, text } from '../finance/validation.js';
import { interpret, answerPreview, previewQuestion, previewCommand, PAYMENT_METHODS, type ChatMessage, type Preview } from '../../src/mobile/conversation.js';

type Row = Record<string, any>;
const decode = (r: Row): ChatMessage => ({
  id: r.id, sequence: String(r.sequence), authorId: r.author_user_id ?? 'assistant', authorName: r.author_name,
  role: r.role, text: r.content, createdAt: new Date(r.created_at).toISOString(), preview: r.confirmed_preview ?? r.preview ?? undefined,
  originalPreview: r.confirmed_preview ? r.preview : undefined,
  saved: r.saved, linkedFinancialOperationId: r.financial_operation_id ?? undefined,
  interactionAuthor: r.role === 'assistant' ? { id: r.actor_user_id, name: r.actor_name } : undefined,
});
function checkedPreview(value: unknown): Preview {
  const p = object(value); keys(p, ['name','amount','month','count','paid','cardId','cardName','categoryId','location','stage','categoryName']);
  if (p.stage !== undefined && p.stage !== 'ready') throw new FoundationError(400, 'Responda às perguntas antes de confirmar.');
  if (p.categoryName !== undefined && !['Dinheiro','Cartão'].includes(String(p.categoryName))) throw new FoundationError(400, 'Invalid payment');
  if (typeof p.paid !== 'boolean') throw new FoundationError(400, 'Invalid preview');
  return { location: p.location === undefined ? undefined : text(p.location)!, stage: p.stage as Preview['stage'], categoryName: p.categoryName as Preview['categoryName'], name: text(p.name)!, amount: money(p.amount), month: month(p.month), count: integer(p.count, 1, 120), paid: p.paid,
    cardId: p.cardId === undefined ? undefined : uuid(p.cardId), cardName: p.cardName === undefined ? undefined : text(p.cardName)!,
    categoryId: p.categoryId === undefined ? undefined : uuid(p.categoryId) };
}
function guidedPreview(value: unknown, allowOtherCard = false): Preview {
  const p = object(value);
  keys(p, ['name','location','amount','month','count','paymentMethod', ...(allowOtherCard ? ['otherCard', 'recurrenceType'] : [])]);
  const paymentMethod = PAYMENT_METHODS.find(method => method === p.paymentMethod);
  const otherCard = allowOtherCard && p.otherCard === true;
  const amount = money(p.amount), count = integer(p.count, 1, 120);
  const recurrenceType = p.recurrenceType;
  if (recurrenceType !== undefined && (recurrenceType !== 'fixed' && recurrenceType !== 'variable' ||
      count !== 1 || paymentMethod === 'Crédito')) {
    throw new FoundationError(400, 'A recorrência mensal se aplica a contas sem parcelamento ou fatura de cartão.');
  }
  if ((p.paymentMethod !== undefined && !paymentMethod) || (amount <= 0 && (recurrenceType !== 'variable' || paymentMethod)) ||
      (p.otherCard !== undefined && (!otherCard || paymentMethod !== 'Crédito' || count < 2)) || (count > 1 && paymentMethod !== 'Crédito')) {
    throw new FoundationError(400, 'Lançamento inválido. Confira os dados antes de adicionar.');
  }
  return { guided: true, ...(recurrenceType === 'fixed' || recurrenceType === 'variable' ? { recurrenceType } : {}), name: text(p.name)!, location: text(p.location)!, amount, month: month(p.month), count, paid: !!paymentMethod, paymentMethod, ...(otherCard ? { otherCard: true as const } : {}) };
}
function resolveBilling(preview: Preview, store: FinanceDataStore) {
  if ((!preview.otherCard && preview.paymentMethod === 'Crédito') ||
      (preview.categoryName === 'Cartão' && store.creditCards.length === 1)) {
    const [card] = store.creditCards;
    if (!card) throw new FoundationError(422, 'Cadastre um cartão pelo computador para adicionar esta compra.');
    preview.cardId = card.id;
  }
  preview.month = cardPurchaseMonth(store, preview.cardId, preview.month);
}
function insert(identity: Identity, id: string, requestId: string, role: 'user'|'assistant', content: string, preview?: Preview, operationId?: string) {
  // A duplicate guided receipt must roll back the financial write in the same transaction.
  const conflict = preview?.guided ? '' : ' ON CONFLICT (household_id,request_id,role) DO NOTHING';
  return q(`INSERT INTO finance_v2.chat_messages
    (id,household_id,request_id,role,author_user_id,actor_user_id,author_name,actor_name,content,preview,saved,financial_operation_id)
    VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10::jsonb,$11,$12)${conflict}`,
    [id, identity.householdId, requestId, role, role === 'user' ? identity.id : null, identity.id,
      role === 'user' ? identity.name : 'Contas Tatu', identity.name, content, preview ? JSON.stringify(preview) : null, !!operationId, operationId ?? null]);
}
export function createChatService(db: Transport = neonTransport) {
  const finance = createFinanceService(createRepository(db));
  async function pair(identity: Identity, requestId: string) {
    const [rows] = await db.batch([q('SELECT * FROM finance_v2.chat_messages WHERE household_id=$1 AND request_id=$2 ORDER BY sequence', [identity.householdId,requestId])],true);
    return rows;
  }
  return {
    async list(identity: Identity, query: Record<string, unknown> = {}) {
      keys(query,['before','q','author']);
      const before = query.before === undefined ? null : String(query.before);
      if (before !== null && !/^[1-9]\d{0,18}$/.test(before)) throw new FoundationError(400,'Invalid cursor');
      const search = query.q === undefined || query.q === '' ? '' : text(query.q)!;
      const author = query.author === undefined || query.author === '' ? null : uuid(query.author);
      const [rows,participants,boundary] = await db.batch([
        q(`SELECT * FROM finance_v2.chat_messages WHERE household_id=$1 AND ($2::bigint IS NULL OR sequence<$2)
          AND ($3='' OR strpos(lower(content||COALESCE(preview::text,'')||COALESCE(confirmed_preview::text,'')),lower($3))>0)
          AND ($4::uuid IS NULL OR actor_user_id=$4) ORDER BY sequence DESC LIMIT 101`,[identity.householdId,before,search,author]),
        q(`SELECT u.id,u.display_name AS name FROM finance_v2.app_users u JOIN finance_v2.household_memberships m ON m.user_id=u.id
          JOIN finance_v2.auth_credentials c ON c.user_id=u.id WHERE m.household_id=$1 AND c.enabled AND c.login IN ('henrique','jessica') ORDER BY c.login`,[identity.householdId]),
        q('SELECT min(sequence)::text AS first_sequence FROM finance_v2.chat_messages WHERE household_id=$1',[identity.householdId]),
      ],true);
      const page = rows.slice(0,100).reverse();
      return { messages: page.map(decode), participants, historyStart: boundary[0].first_sequence, nextBefore: rows.length>100 ? String(page[0].sequence) : null };
    },
    async clear(identity: Identity, value: unknown) {
      const input=object(value); keys(input,['confirmed']);
      if(input.confirmed !== true) throw new FoundationError(400,'Confirme explicitamente a limpeza da conversa.');
      // This table contains conversation only; financial_operation_id is not a foreign key.
      const [rows]=await db.batch([q('DELETE FROM finance_v2.chat_messages WHERE household_id=$1 RETURNING id',[identity.householdId])],false);
      return { deleted: rows.length };
    },
    async send(identity: Identity, value: unknown) {
      const input=object(value); keys(input,['id','text','month','replyTo']);
      const id=uuid(input.id), m=month(input.month);
      if (typeof input.text!=='string' || !input.text.trim() || input.text.length>300) throw new FoundationError(400,'Invalid message');
      const content=input.text.trim();
      const replyTo=input.replyTo === undefined ? undefined : uuid(input.replyTo);
      const existing=await pair(identity,id);
      if (!existing.length) {
        const view=await finance.read(m);
        const [questions]=await db.batch([q(`SELECT * FROM finance_v2.chat_messages WHERE household_id=$1 AND actor_user_id=$2 AND role='assistant' AND ($3::uuid IS NULL OR id=$3) ORDER BY sequence DESC LIMIT 1`,[identity.householdId,identity.id,replyTo ?? null])],true);
        const parent=questions[0];
        const isAnswer=!!replyTo || /^(sim|não|nao|dinheiro|cartão|cartao)$/i.test(content);
        const pending=parent?.preview && ['payment-status','payment-method'].includes(parent.preview.stage);
        if (replyTo && !pending) throw new FoundationError(409,'Essa pergunta já foi respondida.');
        const preview=(isAnswer && pending ? answerPreview(parent.preview,content,view.state.categories) ?? parent.preview : interpret(content,m,view.state.creditCards,view.state.categories)) ?? undefined;
        const writes=[];
        if (isAnswer && pending) writes.push(
          q('SELECT id FROM finance_v2.chat_messages WHERE household_id=$1 AND id=$2 FOR UPDATE',[identity.householdId,parent.id]),
          q("SELECT 1 / CASE WHEN EXISTS (SELECT 1 FROM finance_v2.chat_messages WHERE household_id=$1 AND id=$2 AND preview->>'stage'=$3) THEN 1 ELSE 0 END",[identity.householdId,parent.id,parent.preview.stage]),
          q("UPDATE finance_v2.chat_messages SET preview=jsonb_set(preview,'{stage}','\"answered\"'::jsonb) WHERE household_id=$1 AND id=$2",[identity.householdId,parent.id]));
        try { await db.batch([...writes,insert(identity,id,id,'user',content),insert(identity,randomUUID(),id,'assistant',preview ? previewQuestion(preview) : 'Use Descrição, Local, Valor. Para parcelar, acrescente o número de parcelas, como 10x.',preview)],false); } catch(error) {
          if ((error as {code?:string}).code==='22012') throw new FoundationError(409,'Essa pergunta já foi respondida. Atualize a conversa.');
          throw error;
        }
      }
      const rows=await pair(identity,id);
      if (rows[0]?.actor_user_id!==identity.id || rows[0]?.content!==content) throw new FoundationError(409,'Message identifier already used');
      return { messages: rows.map(decode) };
    },
    async previewGuided(value: unknown) {
      const preview = guidedPreview(value, true);
      const { store, revision } = await createRepository(db).load();
      resolveBilling(preview, store);
      if (store.closedMonths?.[preview.month]) throw new FoundationError(409, 'Este mês está fechado.');
      const card = store.creditCards.find(c => c.id === preview.cardId);
      return { preview, revision, cardName: card?.name };
    },
    async confirm(identity: Identity, value: unknown, allowOtherCard = false) {
      const input=object(value); keys(input,['id','expectedRevision','preview','guidedExpense']);
      const id=uuid(input.id);
      const guided = input.guidedExpense !== undefined;
      const findMessage = async () => {
        const [rows] = await db.batch([q("SELECT * FROM finance_v2.chat_messages WHERE household_id=$1 AND id=$2 AND role='assistant'",[identity.householdId,id])],true);
        return rows[0];
      };
      const isGuidedReceipt = (row?: Row) => row?.saved && row.preview?.guided && row.actor_user_id === identity.id;
      const message = await findMessage();
      if (guided) {
        if (input.preview !== undefined) throw new FoundationError(400,'Lançamento inválido.');
        if (isGuidedReceipt(message)) return { alreadySaved: true, message: decode(message) };
        if (message) throw new FoundationError(409,'Identificador do lançamento já utilizado.');
      } else {
        if (!message?.preview) throw new FoundationError(404,'Preview not found');
        if (message.saved) return { alreadySaved: true, message: decode(message) };
        if (message.preview.stage && message.preview.stage !== 'ready') throw new FoundationError(400,'Responda às perguntas antes de confirmar.');
      }
      const preview = guided ? guidedPreview(input.guidedExpense, allowOtherCard) : checkedPreview(input.preview ?? message.preview);
      if (!guided && message.preview.location) {
        if (!preview.location || preview.cardId) throw new FoundationError(400,'Invalid structured preview');
        if (preview.count !== message.preview.count) throw new FoundationError(400,'Mantenha o parcelamento informado. Para mudar, envie um novo lançamento.');
        preview.stage='ready'; preview.paid=message.preview.paid;
        preview.categoryName=message.preview.categoryName;
        preview.categoryId=message.preview.categoryId;
      }
      const operationId = guided ? id : randomUUID();
      // Use one snapshot for category resolution and the existing revision guard.
      // Missing payment categories are created only in the confirmed transaction.
      const loaded=await createRepository(db).load();
      resolveBilling(preview, loaded.store);
      let categoryRow: Row | undefined;
      if(preview.categoryName) {
        const normalized=(name:string)=>name.normalize('NFD').replace(/[\u0300-\u036f]/g,'').toLowerCase();
        const existing=loaded.store.categories.find(c=>normalized(c.name)===normalized(preview.categoryName!));
        categoryRow=existing ? undefined : {id:randomUUID(),name:preview.categoryName,color:'#639576',description:'',sort_order:loaded.store.categories.length};
        preview.categoryId=existing?.id ?? categoryRow!.id;
        if(categoryRow) loaded.store.categories.push({id:categoryRow.id,name:categoryRow.name,color:categoryRow.color,description:categoryRow.description});
      }
      const atomic: Transport = { batch: async (queries,readOnly) => {
        if (readOnly) return db.batch(queries,true);
        const guard = guided ? [] : [
          q('SELECT id FROM finance_v2.chat_messages WHERE household_id=$1 AND id=$2 FOR UPDATE',[identity.householdId,id]),
          q('SELECT 1 / CASE WHEN EXISTS (SELECT 1 FROM finance_v2.chat_messages WHERE household_id=$1 AND id=$2 AND NOT saved) THEN 1 ELSE 0 END AS chat_guard',[identity.householdId,id]),
        ];
        try {
          const result=await db.batch([
            ...guard,
            ...queries.slice(0,2),
            ...(categoryRow ? [q('INSERT INTO finance_v2.categories (id,household_id,name,color,description,sort_order) VALUES ($1,$2,$3,$4,$5,$6)',[categoryRow.id,identity.householdId,categoryRow.name,categoryRow.color,categoryRow.description,categoryRow.sort_order])] : []),
            ...queries.slice(2),
            ...(!guided ? [q('UPDATE finance_v2.chat_messages SET confirmed_preview=$3::jsonb,saved=true,financial_operation_id=$4 WHERE household_id=$1 AND id=$2',[identity.householdId,id,JSON.stringify(preview),operationId])] : []),
            insert(identity,operationId,operationId,'assistant','✓ Conta adicionada com sucesso',preview,operationId),
          ],false);
          const offset = guard.length + 2;
          return [...result.slice(guard.length, offset), ...result.slice(offset + (categoryRow ? 1 : 0), guard.length + queries.length + (categoryRow ? 1 : 0))];
        } catch (error) {
          if ((error as {code?:string}).code==='22012') throw new FoundationError(409,'Dados atualizados em outra sessão. Atualize a conversa.');
          if (guided && (error as {code?:string}).code === '23505') throw new FoundationError(409,'Identificador do lançamento já utilizado.');
          throw error;
        }
      }};
      const repository=createRepository(atomic);
      const service=createFinanceService({...repository,load:async()=>loaded});
      const cmd=previewCommand(preview);
      try {
        await service.execute({ ...cmd, month:preview.month,expectedRevision:input.expectedRevision },identity.id);
      } catch (error) {
        if (guided && error instanceof FoundationError && error.status === 409) {
          const saved = await findMessage();
          if (isGuidedReceipt(saved)) return { alreadySaved: true, message: decode(saved) };
        }
        throw error;
      }
      return { alreadySaved:false, message:decode(await findMessage()) };
    },
  };
}
