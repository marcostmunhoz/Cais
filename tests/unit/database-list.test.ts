import { describe, expect, it } from 'vitest';
import type { SessionState } from '@shared/results';
import { databaseList, databasesInTabs, FILTER_ABOVE, filterDatabases } from '../../src/renderer/lib/databaseList';
const dbs = (...names: string[]) => names.map((name) => ({ name, tables: [] }));
const names = (l: { name: string }[] | null) => l && l.map((d) => d.name);
const session = (tabId: string, status: SessionState['status'], database: string | null): SessionState => ({ tabId, environmentId: 'e', status, mode: 'read-only', database, transaction: { open: false, statements: 0 } }) as SessionState;
describe('databaseList', () => {
  it('lists the default first, then the ones in tabs in schema order, and the rest apart', () => {
    const l = databaseList(dbs('a', 'b', 'c', 'd'), 'c', ['d', 'a', 'c']);
    expect(names(l.shown)).toEqual(['c', 'a', 'd']);
    expect(names(l.others)).toEqual(['b']);
  });
  it('lists everything without a default, or with one the server does not list, even with tabs open', () => {
    for (const d of [undefined, 'gone']) {
      const l = databaseList(dbs('a', 'b'), d, ['b']);
      expect(names(l.shown)).toEqual(['a', 'b']);
      expect(l.others).toBeNull();
    }
  });
  it('ignores a tab on a database that is not listed, and reads names in any case only when that is unambiguous', () => {
    expect(names(databaseList(dbs('App', 'b'), 'app', ['gone', 'mysql']).shown)).toEqual(['App']);
    expect(databaseList(dbs('App', 'APP'), 'app', []).others).toBeNull();
  });
  it('has nothing apart when the default is the only one', () => expect(databaseList(dbs('a'), 'a', []).others).toEqual([]));
  it('filters by every word, in any case', () => {
    expect(names(filterDatabases(dbs('loja_br', 'loja_us', 'br'), 'BR loja'))).toEqual(['loja_br']);
    expect(filterDatabases(dbs('a', 'b'), '  ')).toHaveLength(2);
    expect(FILTER_ABOVE).toBe(20);
  });
});
describe('databasesInTabs', () => {
  it('takes what the tab keeps and what a connected session says, of that environment only', () => {
    const tab = (id: string, environmentId: string, database: string | null) => ({ id, environmentId, sql: '', database });
    const tabs = [tab('1', 'e', 'x'), tab('2', 'e', null), tab('3', 'e', null), tab('4', 'other', 'z')];
    expect(databasesInTabs(tabs, { '1': session('1', 'idle', 'main'), '2': session('2', 'running', 'y'), '3': session('3', 'error', 'old') }, 'e')).toEqual(['main', 'x', 'y']);
  });
});
