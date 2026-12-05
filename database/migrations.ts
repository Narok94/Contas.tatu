import { readFileSync } from 'node:fs';

export const migrations = [
  '001_finance_v2', '002_closed_auth', '003_household_chat', '004_mobile_payments',
  '005_entry_origins', '006_seven_receipts', '007_purchase_dates', '008_backup_requests', '009_chatgpt_mcp', '010_recurring_values',
] as const;

export async function applyMigrations(pg: { exec(sql: string): Promise<unknown> }) {
  for (const name of migrations) {
    await pg.exec(readFileSync(new URL(`./migrations/${name}.sql`, import.meta.url), 'utf8'));
  }
}
