import { Schema } from 'effect';
import { readFile } from 'node:fs/promises';

/**
 * Decodes JSON text the code under test wrote. Tests that only compare values keep `Schema.Json`;
 * tests that walk a field pass a schema for the part they read.
 */
export const parseJson = <A, I>(schema: Schema.Codec<A, I>, text: string): A =>
  Schema.decodeSync(Schema.fromJsonString(schema))(text);

/**
 * Reads and decodes a JSON file the code under test wrote, such as `manifest.json` or
 * `docsdown.json`. Throws when the file is missing, is not valid JSON or does not match `schema`.
 */
export const readJson = async <A, I>(schema: Schema.Codec<A, I>, filePath: string): Promise<A> =>
  parseJson(schema, await readFile(filePath, 'utf8'));

/**
 * A JSON object with JSON values, for tests that compare a file's contents with `toEqual` or
 * `toMatchObject`.
 */
export const JsonObject = Schema.Record(Schema.String, Schema.Json);
