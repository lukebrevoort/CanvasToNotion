/** Cloudflare SQLite caps a complete row at 2 MB. Reserve 100 KB for
 * record headers, keys and other columns; count UTF-8 bytes, not JS characters.
 * This conservative payload ceiling also fits the decimal interpretation of MB.
 */
export const SQL_ROW_PAYLOAD_BYTES = 1_900_000;
export function fitsSqlRow(values: readonly (string | number | null)[]): boolean {
  return values.reduce<number>((bytes, value) => bytes + (typeof value === 'string'
    ? new TextEncoder().encode(value).byteLength : 32), 0) <= SQL_ROW_PAYLOAD_BYTES;
}
