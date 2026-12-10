// @vitest-environment node
import http from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { postJsonLong } from "../longRequest";

let server: http.Server;
let url: string;
let seen: { method?: string; headers: http.IncomingHttpHeaders; body: string } | null;
let behaviour: (req: http.IncomingMessage, res: http.ServerResponse) => void;

beforeEach(async () => {
  seen = null;
  behaviour = (_req, res) => {
    res.writeHead(200, { "Content-Type": "application/json" });
    res.end(JSON.stringify({ ok: true }));
  };
  server = http.createServer((req, res) => {
    let body = "";
    req.on("data", (chunk) => (body += chunk));
    req.on("end", () => {
      seen = { method: req.method, headers: req.headers, body };
      behaviour(req, res);
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/v1beta/interactions`;
});
afterEach(async () => {
  server.closeAllConnections();
  await new Promise((resolve) => server.close(resolve));
});

describe("postJsonLong", () => {
  it("POSTs the body with its headers and returns a standard Response", async () => {
    const response = await postJsonLong(url, { headers: { "Content-Type": "application/json", "x-goog-api-key": "k", "Api-Revision": "2026-05-20" }, body: JSON.stringify({ a: "é" }) });
    expect(response.status).toBe(200);
    expect(response.ok).toBe(true);
    expect(await response.json()).toEqual({ ok: true });
    expect(response.headers.get("content-type")).toBe("application/json");
    expect(seen?.method).toBe("POST");
    expect(seen?.headers["x-goog-api-key"]).toBe("k");
    expect(seen?.headers["api-revision"]).toBe("2026-05-20");
    expect(seen?.headers["content-length"]).toBe(String(Buffer.byteLength(JSON.stringify({ a: "é" }))));
    expect(seen?.body).toBe(JSON.stringify({ a: "é" }));
  });

  it("waits for a slow answer and returns error statuses with their headers", async () => {
    behaviour = (_req, res) => {
      setTimeout(() => {
        res.writeHead(429, { "Retry-After": "9", "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: { message: "quota" } }));
      }, 120);
    };
    const started = Date.now();
    const response = await postJsonLong(url, { headers: {}, body: "{}" });
    expect(Date.now() - started).toBeGreaterThanOrEqual(100);
    expect(response.status).toBe(429);
    expect(response.headers.get("retry-after")).toBe("9");
    expect((await response.json()).error.message).toBe("quota");
  });

  it("handles an empty 204 answer", async () => {
    behaviour = (_req, res) => {
      res.writeHead(204);
      res.end();
    };
    const response = await postJsonLong(url, { headers: {}, body: "{}" });
    expect(response.status).toBe(204);
  });

  it("rejects with the signal's reason when aborted mid-flight, and at once when already aborted", async () => {
    behaviour = () => undefined; // never answers
    const controller = new AbortController();
    const pending = postJsonLong(url, { headers: {}, body: "{}", signal: controller.signal });
    setTimeout(() => controller.abort(new DOMException("timed out", "TimeoutError")), 50);
    await expect(pending).rejects.toMatchObject({ name: "TimeoutError" });
    await expect(postJsonLong(url, { headers: {}, body: "{}", signal: AbortSignal.abort() })).rejects.toMatchObject({ name: "AbortError" });
  });

  it("rejects when the connection is refused or dropped", async () => {
    behaviour = (req) => req.socket.destroy();
    await expect(postJsonLong(url, { headers: {}, body: "{}" })).rejects.toThrow();
    await new Promise((resolve) => server.close(resolve));
    await expect(postJsonLong(url, { headers: {}, body: "{}" })).rejects.toThrow();
    server = http.createServer();
  });
});
