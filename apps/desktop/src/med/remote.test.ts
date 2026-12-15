// T3 Med: the backend port stays where a tunnel points at it, for as long as remote access is set.
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";

import * as DesktopIpc from "../ipc/DesktopIpc.ts";
import * as IpcChannels from "../ipc/channels.ts";
import * as DesktopAppSettings from "../settings/DesktopAppSettings.ts";
import { medDesktopIpc, medKeptPort, pickMedBackendPort } from "./remote.ts";
import { medDesktopSettings } from "./updates.ts";

const settings = (remote: unknown, rest: object = { workspace: "E:\\Clinic" }) =>
  JSON.stringify({ ...rest, remote });

it.effect("offers local state but no IPC to replace the frontend or expose the backend", () =>
  Effect.gen(function* () {
    const available = new Set<string>();
    const ipc = medDesktopIpc(
      DesktopIpc.make(
        {
          removeHandler: (channel) => void available.delete(channel),
          handle: (channel) => void available.add(channel),
          removeAllListeners: () => {},
          on: () => {},
        },
        () => Effect.succeed(true),
      ),
    );
    for (const channel of [
      IpcChannels.GET_SERVER_EXPOSURE_STATE_CHANNEL,
      IpcChannels.SET_SERVER_EXPOSURE_MODE_CHANNEL,
      IpcChannels.SET_TAILSCALE_SERVE_ENABLED_CHANNEL,
      IpcChannels.SET_LOCAL_ENVIRONMENT_ENABLED_CHANNEL,
      IpcChannels.SET_WSL_BACKEND_ENABLED_CHANNEL,
      IpcChannels.SET_WSL_ONLY_CHANNEL,
      IpcChannels.SET_WSL_DISTRO_CHANNEL,
      IpcChannels.CHOOSE_CUSTOM_FRONTEND_CHANNEL,
    ]) {
      yield* ipc.handle({ channel, handler: () => Effect.void });
    }
    assert.deepEqual([...available], ["desktop:get-server-exposure-state"]);
  }),
);

it("starts the local patient workspace on loopback despite prior sharing or WSL settings", () => {
  const saved = {
    ...DesktopAppSettings.DEFAULT_DESKTOP_SETTINGS,
    serverExposureMode: "network-accessible" as const,
    tailscaleServeEnabled: true,
    localEnvironmentEnabled: false,
    wslBackendEnabled: true,
    wslOnly: true,
  };
  const desktop = medDesktopSettings(saved);
  assert.equal(desktop.serverExposureMode, "local-only");
  assert.isFalse(desktop.tailscaleServeEnabled);
  assert.isTrue(desktop.localEnvironmentEnabled);
  assert.isFalse(desktop.wslBackendEnabled);
  assert.isFalse(desktop.wslOnly);
  assert.equal(saved.serverExposureMode, "network-accessible");
});

describe("medKeptPort", () => {
  it("is the port saved with a public address", () => {
    assert.equal(medKeptPort(settings({ address: "https://med.example.com", port: 3901 })), 3901);
    assert.equal(
      medKeptPort(`\uFEFF${settings({ address: "https://med.example.com", port: 3900 })}`),
      3900,
    );
  });

  it("is nothing without remote access, so the app scans for a port as upstream does", () => {
    for (const raw of [
      undefined,
      "",
      "not json",
      "[]",
      JSON.stringify({ workspace: "E:\\Clinic" }),
      settings(null),
      settings({ port: 3901 }),
      settings({ address: "", port: 3901 }),
      // An address the server would refuse fixes nothing.
      settings({ address: "http://med.example.com", port: 3901 }),
      settings({ address: "https://192.168.1.20", port: 3901 }),
      settings({ address: "https://med.example.com" }),
      settings({ address: "https://med.example.com", port: "3901" }),
      settings({ address: "https://med.example.com", port: 0 }),
      settings({ address: "https://med.example.com", port: 70_000 }),
      settings({ address: "https://med.example.com", port: 3901.5 }),
    ]) {
      assert.equal(medKeptPort(raw), undefined, raw);
    }
  });
});

describe("pickMedBackendPort", () => {
  it("leaves a port set in the environment alone", () => {
    assert.deepEqual(
      pickMedBackendPort({ configured: Option.some(4100), kept: 3901, keptIsFree: true }),
      Option.some(4100),
    );
  });

  it("takes the kept port when nothing else holds it", () => {
    assert.deepEqual(
      pickMedBackendPort({ configured: Option.none(), kept: 3901, keptIsFree: true }),
      Option.some(3901),
    );
  });

  it("falls back to the scan when the kept port is taken, so the app still starts", () => {
    assert.deepEqual(
      pickMedBackendPort({ configured: Option.none(), kept: 3901, keptIsFree: false }),
      Option.none(),
    );
  });

  it("scans when no port is kept", () => {
    assert.deepEqual(
      pickMedBackendPort({ configured: Option.none(), kept: undefined, keptIsFree: false }),
      Option.none(),
    );
  });
});
