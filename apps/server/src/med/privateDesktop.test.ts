import { assert, it } from "@effect/vitest";
import * as ConfigProvider from "effect/ConfigProvider";
import * as Effect from "effect/Effect";

import * as ManagedLimits from "../policy/managedLimits.ts";
import { privateDesktop, privateDesktopDocument } from "./privateDesktop.ts";

it.effect("the private launcher and loopback marker independently require isolation", () =>
  Effect.gen(function* () {
    const enabled = (env: Record<string, string>) =>
      privateDesktop.pipe(Effect.provide(ConfigProvider.layer(ConfigProvider.fromEnv({ env }))));
    assert.isFalse(yield* enabled({}));
    assert.isTrue(yield* enabled({ T3MED_LINUX_PRIVATE: "1" }));
    assert.isTrue(yield* enabled({ T3MED_LOOPBACK_ONLY: "1", T3MED_LINUX_PRIVATE: "0" }));
  }),
);

it.effect("the private policy enforces a local authenticated desktop without sharing", () =>
  Effect.gen(function* () {
    const policy = { document: privateDesktopDocument(undefined) };
    assert.isFalse(ManagedLimits.allowsConnect(policy));
    assert.isFalse(ManagedLimits.allowsRemoteClients(policy));
    assert.isFalse(ManagedLimits.allowsAuthPolicy(policy, "unsafe-no-auth"));
    assert.isFalse(ManagedLimits.allowsAuthPolicy(policy, "loopback-browser"));
    assert.isTrue(ManagedLimits.allowsAuthPolicy(policy, "desktop-managed-local"));
    const bind = (host: string, tailscaleServeEnabled = false) =>
      ManagedLimits.checkServerReachability(policy, {
        authPolicy: "desktop-managed-local",
        host,
        tailscaleServeEnabled,
      });
    assert.strictEqual(yield* bind("127.0.0.1"), "127.0.0.1");
    yield* Effect.flip(bind("0.0.0.0"));
    yield* Effect.flip(bind("::"));
    yield* Effect.flip(bind("127.0.0.1", true));
    assert.deepEqual(policy.document?.limits, {
      clients: ["desktop"],
      connect: false,
      previewTunnel: false,
      telemetry: false,
      webhookTasks: false,
      browserCookieImport: false,
      linkedEnvironments: false,
    });
  }),
);

it("cannot expand an existing administrator policy", () => {
  const existing = { schemaVersion: 1 as const, organization: "Test policy" };
  assert.isUndefined(
    privateDesktopDocument({
      ...existing,
      limits: { clients: ["local-browser", "remote"] },
    }),
  );
  const merged = privateDesktopDocument({
    ...existing,
    limits: { clients: ["desktop", "remote"], maxRuntimeMode: "approval-required" },
  });
  assert.strictEqual(merged?.organization, existing.organization);
  assert.strictEqual(merged?.limits?.maxRuntimeMode, "approval-required");
  assert.deepEqual(merged?.limits?.clients, ["desktop"]);
});
