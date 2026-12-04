import type Database from 'better-sqlite3';
import type { LegacyUpgradeReport, LegacyUpgradeStep } from '../../shared/legacyUpgradeProgress.js';
import { ADOPTED_LEGACY_DATABASE_KEY } from './legacyUpgradeSnapshot.js';
import { LEGACY_UPGRADE_TABLES } from './legacyUpgradeManifest.js';
import { mergeOwnedLegacyData, suspendAdoptedLegacyRuntime } from './legacyDatabaseCopy.js';

const MIGRATION_KEY = 'awb-legacy-full-upgrade-v1';

export function createLegacyConversationMigrationDb(
  source: Database.Database, target: Database.Database, onProgress?: (step: LegacyUpgradeStep) => void,
) {
  return {
    migrate(): LegacyUpgradeReport | null {
      if (target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(MIGRATION_KEY)) return null;
      onProgress?.({ phase: 'preparing' });
      const adopted = !!target.prepare('SELECT 1 FROM migration_meta WHERE key = ?').get(ADOPTED_LEGACY_DATABASE_KEY);
      if (adopted) suspendAdoptedLegacyRuntime(target);
      else mergeOwnedLegacyData(source, target, onProgress);
      onProgress?.({ phase: 'verifying' });
      const remainingTables: string[] = [];
      const tableCounts: LegacyUpgradeReport['tableCounts'] = [];
      const actualTables = source.prepare(
        "SELECT name FROM pragma_table_list WHERE schema='main' AND type='table' AND name NOT LIKE 'sqlite_%'",
      ).pluck().all() as string[];
      for (const table of actualTables) {
        const kind = LEGACY_UPGRADE_TABLES[table as keyof typeof LEGACY_UPGRADE_TABLES];
        if (kind === 'derived' || kind === 'internal') continue;
        const quote = (identifier: string) => '"' + identifier.replaceAll('"', '""') + '"';
        const name = quote(table);
        const sourceCount = source.prepare(`SELECT count(*) FROM ${name}`).pluck().get() as number;
        if (!sourceCount) continue;
        if (!adopted && !kind) {
          remainingTables.push(table);
          continue;
        }
        const columns = (source.pragma(`table_info(${name})`) as { name: string; pk: number }[])
          .filter(column => column.pk > 0).sort((a, b) => a.pk - b.pk).map(column => quote(column.name));
        let matching = 0;
        if ((target.pragma(`table_info(${name})`) as unknown[]).length) {
          if (adopted) {
            const count = target.prepare(`SELECT count(*) FROM ${name}`).pluck().get() as number;
            matching = Math.min(sourceCount, count);
          } else if (columns.length) {
            const keyList = columns.join(', ');
            const keyOf = (row: unknown[]) => columns.length === 1 ? row[0] : JSON.stringify(row);
            const present = new Set<unknown>();
            for (const row of target.prepare(`SELECT ${keyList} FROM ${name}`).raw().iterate() as Iterable<unknown[]>) {
              present.add(keyOf(row));
            }
            for (const row of source.prepare(`SELECT ${keyList} FROM ${name}`).raw().iterate() as Iterable<unknown[]>) {
              if (present.has(keyOf(row))) matching++;
            }
          }
        }
        if (matching < sourceCount) remainingTables.push(table);
        tableCounts.push({ table, source: sourceCount, matching });
      }
      const sessionsEligible = (source.pragma('table_info(sessions)') as unknown[]).length
        ? source.prepare("SELECT id FROM sessions WHERE status IN ('active','archived') AND source IN ('desktop','scheduler','side-chat')").pluck().all()
        : [];
      const lookup = target.prepare("SELECT 1 FROM sessions WHERE id = ? AND status IN ('active','archived')");
      const sessionCount = sessionsEligible.reduce<number>((count, id) => count + Number(!!lookup.get(id)), 0);
      const report: LegacyUpgradeReport = {
        sourceSessions: sessionsEligible.length,
        presentSessions: sessionCount,
        unclaimedPreferences: false,
        remainingTables,
        tableCounts,
      };
      target.prepare('INSERT INTO migration_meta (key,value) VALUES (?,?)').run(MIGRATION_KEY, 'done');
      return report;
    },
  };
}

export type LegacyConversationMigrationDb = ReturnType<typeof createLegacyConversationMigrationDb>;
