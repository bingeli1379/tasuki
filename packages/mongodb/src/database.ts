import { MongoClient, type ClientSession, type Db, type Document } from 'mongodb'

// tasuki's collections live in a database of their own, so a shared server shows one more
// database rather than a dozen collections among its own (as D141 for postgres).
export const DEFAULT_DATABASE = 'tasuki'

// Documents keyed by tasuki's own ids rather than ObjectIds.
export interface ByString extends Document {
  _id: string
}
export interface ByNumber extends Document {
  _id: number
}

export interface Mongo {
  client: MongoClient
  db: Db
}

export async function openDatabase(url: string, database: string): Promise<Mongo> {
  if (!/^[A-Za-z_][A-Za-z0-9_-]*$/.test(database))
    throw new Error(`${database} is not a plain database name`)
  const client = await new MongoClient(url).connect()
  const refused = notReplicated(await client.db('admin').command({ hello: 1 }))
  if (refused !== undefined) {
    await client.close()
    throw new Error(refused)
  }
  return { client, db: client.db(database) }
}

// Deleting an item with its tasks, or an account with its sessions, is one transaction, and
// MongoDB has transactions only on a replica set or behind mongos. hello is the server's answer
// to the hello command.
export function notReplicated(hello: Document): string | undefined {
  if (typeof hello['setName'] === 'string' || hello['msg'] === 'isdbgrid') return undefined
  return 'MongoDB has to run as a replica set, a single-node one is enough: start mongod with --replSet and run rs.initiate() once'
}

export async function transaction<T>(
  client: MongoClient,
  work: (session: ClientSession) => Promise<T>,
): Promise<T> {
  return client.withSession((session) => session.withTransaction(() => work(session)))
}

// The next number of a named counter, kept in the counters collection; never handed out twice.
export async function next(db: Db, name: string): Promise<number> {
  const counter = await db
    .collection<{ _id: string; n: number }>('counters')
    .findOneAndUpdate({ _id: name }, { $inc: { n: 1 } }, { upsert: true, returnDocument: 'after' })
  return counter?.n ?? 1
}

// MongoDB's code for a duplicate key in a unique index.
export const isDuplicate = (e: unknown): boolean =>
  typeof e === 'object' && e !== null && (e as { code?: unknown }).code === 11000
