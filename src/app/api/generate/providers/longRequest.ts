/**
 * A JSON POST for requests that may take many minutes to answer.
 *
 * Node's built-in `fetch` (undici) gives up when the response headers have not
 * arrived within 5 minutes, whatever the AbortSignal says. Nano Banana 3's
 * layer decomposition, layered SVG and large upscales are documented to run
 * for minutes ("set a client timeout of 300 seconds or higher"), and Google
 * sends nothing until the answer is ready, so those runs go through
 * `node:https`, which has no such limit; the caller's signal is the only
 * deadline. The answer is a standard `Response`.
 */

import http from "node:http";
import https from "node:https";

export interface LongPostInit {
  headers: Record<string, string>;
  body: string;
  signal?: AbortSignal;
}

/** Statuses a Response may not carry a body for. */
const NULL_BODY_STATUS = new Set([101, 204, 205, 304]);

export function postJsonLong(url: string, init: LongPostInit): Promise<Response> {
  return new Promise<Response>((resolve, reject) => {
    const { signal } = init;
    const abortReason = () => signal?.reason ?? new DOMException("Aborted", "AbortError");
    if (signal?.aborted) {
      reject(abortReason());
      return;
    }

    const target = new URL(url);
    const transport = target.protocol === "http:" ? http : https;
    let settled = false;
    const finish = (action: () => void) => {
      if (settled) return;
      settled = true;
      signal?.removeEventListener("abort", onAbort);
      action();
    };

    const request = transport.request(
      target,
      { method: "POST", headers: { ...init.headers, "Content-Length": String(Buffer.byteLength(init.body)) } },
      (response) => {
        const chunks: Buffer[] = [];
        response.on("data", (chunk: Buffer) => chunks.push(chunk));
        response.on("error", (error) => finish(() => reject(error)));
        response.on("aborted", () => finish(() => reject(new Error("socket hang up"))));
        response.on("end", () =>
          finish(() => {
            const headers = new Headers();
            for (const [name, value] of Object.entries(response.headers)) {
              if (Array.isArray(value)) value.forEach((entry) => headers.append(name, entry));
              else if (value !== undefined) headers.set(name, value);
            }
            const status = response.statusCode ?? 502;
            const body = NULL_BODY_STATUS.has(status) ? null : Buffer.concat(chunks);
            resolve(new Response(body, { status, headers }));
          }),
        );
      },
    );

    function onAbort() {
      const reason = abortReason();
      request.destroy(reason instanceof Error ? reason : new Error(String(reason)));
      finish(() => reject(reason));
    }

    request.on("error", (error) => finish(() => reject(error)));
    signal?.addEventListener("abort", onAbort, { once: true });
    request.end(init.body);
  });
}
