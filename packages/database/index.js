import pg from 'pg';
export const db = new pg.Pool({
  connectionString: process.env.DATABASE_URL, max: Number(process.env.HUB_DB_CONNECTIONS || 10),
  connectionTimeoutMillis: 5000, statement_timeout: 15000,
  application_name: 'team-agent-hub',
});
db.on('error', error => console.error('Database pool:', error.code || error.name));

export async function one(sql, values = [], connection = db) {
  return (await connection.query(sql, values)).rows[0];
}

export async function many(sql, values = [], connection = db) {
  return (await connection.query(sql, values)).rows;
}

export async function transaction(fn) {
  const connection = await db.connect();
  try {
    await connection.query('BEGIN');
    const value = await fn(connection);
    await connection.query('COMMIT');
    return value;
  } catch (error) {
    await connection.query('ROLLBACK');
    throw error;
  } finally {
    connection.release();
  }
}

export const json = JSON.stringify;
