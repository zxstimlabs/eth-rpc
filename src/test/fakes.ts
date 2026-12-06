/**
 * Typed fakes and decoders for tests, so tests need no `as` casts: a fetch
 * mock, request bodies, JSON bodies and JSON-RPC errors. Pure: no Redis or
 * Postgres.
 */

import { spyOn } from "bun:test";

export type FetchHandler = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;

/**
 * Replace `globalThis.fetch` with `handler` until `mock.restore()` (or the
 * returned spy's `mockRestore()`). Bun's fetch also carries `preconnect`;
 * the fake gets a no-op one.
 */
export const mockFetch = (handler: FetchHandler) =>
  spyOn(globalThis, "fetch").mockImplementation(Object.assign(handler, { preconnect: () => {} }));

/** The URL a fetch was called with. */
export const urlOf = (input: string | URL | Request): string =>
  input instanceof Request ? input.url : input.toString();

/** A fetch body as text (our code sends strings and ArrayBuffers). */
export const bodyText = (init: RequestInit | undefined): string => {
  const body = init?.body;
  if (typeof body === "string") return body;
  if (body instanceof ArrayBuffer || ArrayBuffer.isView(body)) return new TextDecoder().decode(body);
  throw new TypeError("request body isn't text or bytes");
};

export const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

/** `value` as an object, or a test failure. */
export const recordOf = (value: unknown): Record<string, unknown> => {
  if (!isRecord(value)) throw new TypeError("expected an object");
  return value;
};

/** `value` as an array of strings, or a test failure. */
export const stringsOf = (value: unknown): string[] => {
  if (!Array.isArray(value)) throw new TypeError("expected an array");
  return value.map((item: unknown) => {
    if (typeof item !== "string") throw new TypeError("expected strings");
    return item;
  });
};

/** Parse JSON text that must be an object. */
export const jsonRecord = (text: string): Record<string, unknown> => recordOf(JSON.parse(text));

/** The `error` member of a JSON-RPC error response. */
export const rpcErrorOf = async (res: Response): Promise<{ code: number; message: string }> => {
  const { error } = recordOf(await res.json());
  const { code, message } = recordOf(error);
  if (typeof code !== "number" || typeof message !== "string") throw new TypeError("not a JSON-RPC error");
  return { code, message };
};
