// Binary collation on every text column: refs, usernames and status keys compare exactly, as in
// the other stores, where SQL Server's usual default would match Eli with eli.
const BIN = 'COLLATE Latin1_General_100_BIN2'
export const KEY: string = `NVARCHAR(255) ${BIN}`
export const SHORT: string = `NVARCHAR(64) ${BIN}`
export const TIME: string = `NVARCHAR(32) ${BIN}`
export const TEXT: string = `NVARCHAR(MAX) ${BIN}`
