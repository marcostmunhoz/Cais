import type { Driver, MysqlConnectParams } from '../types';
import { DriverError } from '../types';
import { closeQuietly, connect, mysqlParams, query } from './connection';
import { errorContext, mapMysqlError } from './errors';
import { readSchema } from './introspect';
import { openMysqlSession } from './session';

async function withShortConnection<T>(
  params: MysqlConnectParams,
  fn: (conn: Awaited<ReturnType<typeof connect>>) => Promise<T>,
): Promise<T> {
  const ctx = errorContext(params);
  let conn: Awaited<ReturnType<typeof connect>>;
  try {
    conn = await connect(params);
  } catch (error) {
    const info = mapMysqlError(error, ctx);
    throw new DriverError(info.message, info);
  }
  try {
    return await fn(conn);
  } catch (error) {
    const info = mapMysqlError(error, ctx);
    throw new DriverError(info.message, info);
  } finally {
    await closeQuietly(conn);
  }
}

export const mysqlDriver: Driver = {
  engine: 'mysql',
  open: (params) => openMysqlSession(mysqlParams(params)),
  // the scope is ignored: MySQL reads every database and column at once
  introspect: (params, _scope) => withShortConnection(mysqlParams(params), readSchema),
  test: (params) =>
    withShortConnection(mysqlParams(params), async (conn) => {
      const { rows } = await query(conn, 'SELECT VERSION()');
      return { serverVersion: String((rows[0] as unknown[])[0]) };
    }),
};
