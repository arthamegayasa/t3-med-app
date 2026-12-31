/** Restrictions of the private desktop are independent of any saved sharing settings. */
import type { ManagedPolicyDocument } from "@t3tools/contracts/managedPolicy";
import * as Config from "effect/Config";
import * as Effect from "effect/Effect";

const flag = (key: string) =>
  Config.String(key).pipe(
    Config.withDefault("0"),
    Effect.map((value) => value.trim() === "1"),
    Effect.orElseSucceed(() => true),
  );

export const privateDesktop = Effect.gen(function* () {
  return (yield* flag("T3MED_LINUX_PRIVATE")) || (yield* flag("T3MED_LOOPBACK_ONLY"));
});

/** Intersect the machine policy with desktop-only transport. Never grant a client it excluded. */
export function privateDesktopDocument(
  existing: ManagedPolicyDocument | undefined,
): ManagedPolicyDocument | undefined {
  const clients = existing?.limits?.clients;
  if (existing?.remote !== undefined || (clients !== undefined && !clients.includes("desktop"))) {
    return undefined;
  }
  return {
    ...(existing ?? { schemaVersion: 1, organization: "T3 Med" }),
    limits: {
      ...existing?.limits,
      clients: ["desktop"],
      connect: false,
      previewTunnel: false,
      telemetry: false,
      webhookTasks: false,
      browserCookieImport: false,
      linkedEnvironments: false,
    },
  };
}

export function isDirectDesktopRequest(
  headers: Readonly<Record<string, string | undefined>>,
  port: number,
): boolean {
  const host = headers.host?.toLowerCase();
  if (host !== `127.0.0.1:${port}` && host !== `localhost:${port}` && host !== `[::1]:${port}`) {
    return false;
  }
  return !Object.keys(headers).some(
    (name) =>
      name.startsWith("x-forwarded-") ||
      name === "forwarded" ||
      name === "x-real-ip" ||
      name === "cf-connecting-ip" ||
      name === "cf-ray",
  );
}
