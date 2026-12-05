import { randomUUID } from 'node:crypto';
import { neonTransport, q } from '../finance/repository.js';
import { FoundationError } from '../foundation.js';
import { BackupError, type createNeonBackupService, type Operation } from './neonBackup.js';

function outcome(operations: Operation[]) {
  if (operations.some(op => !['finished','failed','cancelled','skipped'].includes(op.status))) return 'pending';
  return operations.some(op => ['failed','cancelled'].includes(op.status)) ? 'failed' : 'finished';
}

export function backupJournal(db = neonTransport) {
  async function record(id: string, snapshot: string | null, operations: Operation[], result = outcome(operations)) {
    await db.batch([q(`UPDATE finance_v2.backup_requests SET result=$2,snapshot_id=$3,
      operations=$4::jsonb,updated_at=now() WHERE id=$1 AND result IN ('requested','pending')`,
      [id,result,snapshot,JSON.stringify(operations)])],false);
  }
  return {
    record,
    async reconcile(check: (id:string) => Promise<Operation>) {
      const [active] = await db.batch([q("SELECT id,snapshot_id,operations FROM finance_v2.backup_requests WHERE result='pending'")],true);
      for (const row of active) {
        const ops = await Promise.all((row.operations as Operation[]).map(op => check(op.id)));
        await record(row.id,row.snapshot_id,ops);
      }
    },
    async reserve(actor: string, name:string) {
      const id = randomUUID();
      const [rows] = await db.batch([q(`INSERT INTO finance_v2.backup_requests(id,actor_id,name,result)
        VALUES ($1,$2,$3,'requested') ON CONFLICT DO NOTHING RETURNING id`,[id,actor,name])],false);
      if (!rows.length) throw new FoundationError(409,'Há um ponto seguro em andamento ou aguardando conferência.');
      return id;
    },
  };
}

export async function createRecordedSnapshot(service:ReturnType<typeof createNeonBackupService>, journal:ReturnType<typeof backupJournal>, actor:string, name:string) {
  await journal.reconcile(id=>service.operation(id));
  const id=await journal.reserve(actor,name);
  let result;
  try {
    result=await service.create(name);
  } catch(error) {
    const rejected=error instanceof BackupError && error.status && error.status>=400 && error.status<500;
    await journal.record(id,null,[],rejected?'failed':'unknown');
    throw error;
  }
  await journal.record(id,result.snapshot.id,result.operations);
  return result;
}
