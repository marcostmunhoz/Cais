// What the sidebar lists of an environment's databases (datasets, on BigQuery): the default one and the ones with an
// open tab, with the rest behind a group. Only what the tree shows: completion and the grid read the whole schema.
import { byName } from '@shared/completion';
import type { SessionState } from '@shared/results';
import type { TabState } from '@shared/model';

/** The list gets a filter when it has more rows than this. */
export const FILTER_ABOVE = 20;

export interface DatabaseList<T> {
  /** Always listed: the default database, then the ones with an open tab in the schema's order. */
  shown: T[];
  /** Behind the group; null when there is nothing to go by (no default database, or one the server does not list). */
  others: T[] | null;
}

export function databaseList<T extends { name: string }>(databases: readonly T[], defaultDatabase: string | undefined, open: readonly string[]): DatabaseList<T> {
  const main = defaultDatabase ? byName(databases, defaultDatabase) : undefined;
  if (!main) return { shown: [...databases], others: null };
  const inTabs = new Set(open.map((name) => byName(databases, name)));
  const isOpen = (d: T): boolean => d !== main && inTabs.has(d);
  return { shown: [main, ...databases.filter(isOpen)], others: databases.filter((d) => d !== main && !isOpen(d)) };
}

/** The databases the environment's tabs are on: what each tab keeps and, when it is connected, what its session says. */
export function databasesInTabs(tabs: readonly TabState[], sessions: Readonly<Record<string, SessionState>>, environmentId: string): string[] {
  const names = new Set<string>();
  for (const tab of tabs) {
    if (tab.environmentId !== environmentId) continue;
    const session = sessions[tab.id];
    if (tab.database) names.add(tab.database);
    if ((session?.status === 'idle' || session?.status === 'running') && session.database) names.add(session.database);
  }
  return [...names].sort();
}

/** Every word typed must be in the name, in any case (as in the pickers). */
export function filterDatabases<T extends { name: string }>(databases: readonly T[], query: string): T[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean);
  return databases.filter((d) => words.every((w) => d.name.toLowerCase().includes(w)));
}
