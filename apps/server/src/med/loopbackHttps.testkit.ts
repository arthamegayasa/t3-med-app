/** Test-only HTTPS adapter. The one-use trust root stays in memory and the socket is loopback only. */
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Vitest must select the fixture before Effect services start.
import * as NodeFS from "node:fs";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Exercise the raw TLS listener and per-connection trust root on one socket boundary.
import * as NodeHttps from "node:https";
// oxlint-disable-next-line effecttsgo/node-builtin-import -- Pin the generated test certificate for one isolated Chromium process.
import * as NodeCrypto from "node:crypto";
import * as Effect from "effect/Effect";
import * as ChildProcess from "effect/process/ChildProcess";
import * as ChildProcessSpawner from "effect/process/ChildProcessSpawner";

export const localOpenSSL = [
  "/usr/bin/openssl",
  "/opt/homebrew/bin/openssl",
  "C:/Program Files/Git/usr/bin/openssl.exe",
].find((file) => NodeFS.existsSync(file));

export const makeLoopbackHttps = Effect.fn("test.med.loopbackHttps")(function* (
  host: string,
  handler: (request: Request) => Promise<Response>,
) {
  if (!localOpenSSL) return yield* Effect.die("Missing OpenSSL for loopback test.");
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner;
  const pair = yield* spawner.string(
    ChildProcess.make(
      localOpenSSL,
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-subj",
        "/CN=" + host,
        "-addext",
        "subjectAltName=DNS:" + host + ",IP:127.0.0.1",
        "-days",
        "1",
        "-keyout",
        "-",
        "-out",
        "-",
      ],
      { shell: false, stderr: "ignore" },
    ),
  );
  const key = /-----BEGIN PRIVATE KEY-----[\s\S]*?-----END PRIVATE KEY-----/u.exec(pair)?.[0];
  const cert = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/u.exec(pair)?.[0];
  if (!key || !cert) return yield* Effect.die("Unable to generate a temporary HTTPS identity.");

  const server = NodeHttps.createServer({ key, cert }, (incoming, outgoing) => {
    void (async () => {
      if (incoming.url === "/__med_test") {
        outgoing.setHeader("content-type", "text/html; charset=utf-8");
        outgoing.end("<!doctype html><title>Synthetic Med session</title>");
        return;
      }
      const headers = new Headers();
      for (const [name, value] of Object.entries(incoming.headers)) {
        if (value !== undefined) headers.set(name, String(value));
      }
      headers.set("x-forwarded-proto", "https");
      headers.set("x-forwarded-for", "203.0.113.9");
      const bytes: Buffer[] = [];
      for await (const part of incoming) bytes.push(Buffer.from(part));
      const result = await handler(
        new Request("http://" + host + incoming.url, {
          method: incoming.method ?? "GET",
          headers,
          ...(bytes.length === 0 ? {} : { body: Buffer.concat(bytes) }),
        }),
      );
      outgoing.statusCode = result.status;
      result.headers.forEach((value, name) => {
        if (name !== "set-cookie") outgoing.setHeader(name, value);
      });
      const cookies = result.headers.getSetCookie();
      if (cookies.length > 0) outgoing.setHeader("set-cookie", cookies);
      outgoing.end(Buffer.from(await result.arrayBuffer()));
    })().catch(() => {
      outgoing.statusCode = 500;
      outgoing.end();
    });
  });
  yield* Effect.acquireRelease(
    Effect.promise(
      () =>
        new Promise<void>((resolve, reject) => {
          server.once("error", reject);
          server.listen(0, "127.0.0.1", () => resolve());
        }),
    ),
    () => Effect.promise(() => new Promise<void>((resolve) => server.close(() => resolve()))),
  );
  const address = server.address();
  if (!address || typeof address === "string" || address.address !== "127.0.0.1") {
    return yield* Effect.die("Expected the HTTPS fixture on IPv4 loopback.");
  }
  // A fresh, authenticated TLS connection for every call exercises session continuity.
  const transmit = (request: Request) =>
    new Promise<Response>((resolve, reject) => {
      const path = new URL(request.url);
      const client = NodeHttps.request(
        {
          hostname: "127.0.0.1",
          port: address.port,
          servername: host,
          ca: cert,
          agent: false,
          rejectUnauthorized: true,
          method: request.method,
          path: path.pathname + path.search,
          headers: { ...Object.fromEntries(request.headers), host },
        },
        (incoming) => {
          const chunks: Buffer[] = [];
          incoming.on("error", reject);
          incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
          incoming.on("end", () => {
            const headers = new Headers();
            for (let i = 0; i < incoming.rawHeaders.length; i += 2) {
              headers.append(incoming.rawHeaders[i]!, incoming.rawHeaders[i + 1]!);
            }
            resolve(
              new Response(chunks.length ? Buffer.concat(chunks) : null, {
                status: incoming.statusCode ?? 500,
                headers,
              }),
            );
          });
        },
      );
      client.on("error", reject);
      void request.arrayBuffer().then((body) => client.end(Buffer.from(body)), reject);
    });
  const spki = new NodeCrypto.X509Certificate(cert).publicKey.export({
    type: "spki",
    format: "der",
  });
  return {
    transmit,
    port: address.port,
    publicKeyPin: NodeCrypto.createHash("sha256").update(spki).digest("base64"),
  };
});
