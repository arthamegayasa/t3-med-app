import * as NodePath from "@effect/platform-node/NodePath";
import * as NodeServices from "@effect/platform-node/NodeServices";
import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopConfig from "./DesktopConfig.ts";

const defaultInput = {
  dirname: "/repo/apps/desktop/dist-electron",
  homeDirectory: "/Users/alice",
  platform: "darwin",
  processArch: "arm64",
  appVersion: "0.0.22",
  appPath: "/Applications/T3 Code.app/Contents/Resources/app.asar",
  isPackaged: false,
  resourcesPath: "/Applications/T3 Code.app/Contents/Resources",
  runningUnderArm64Translation: false,
} satisfies DesktopEnvironment.MakeDesktopEnvironmentInput;

const layerEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) =>
  DesktopEnvironment.layer({
    ...defaultInput,
    ...overrides,
  }).pipe(
    Layer.provide(
      Layer.mergeAll(NodeServices.layer, NodePath.layerPosix, DesktopConfig.layerTest(env)),
    ),
  );

const makeEnvironment = (
  overrides: Partial<DesktopEnvironment.MakeDesktopEnvironmentInput> = {},
  env: Record<string, string | undefined> = {},
) => DesktopEnvironment.DesktopEnvironment.pipe(Effect.provide(layerEnvironment(overrides, env)));

describe("DesktopEnvironment", () => {
  it.effect("allows a session timeout only in private Linux and forces foreground operation", () =>
    Effect.gen(function* () {
      const flags = { T3MED_SESSION_LOCK: "1", T3MED_LINUX_PRIVATE: "1", T3MED_BACKGROUND: "1" };
      const locked = yield* makeEnvironment({ platform: "linux" }, flags);
      assert.isTrue(locked.privateLinuxSessionLock);
      assert.equal(locked.privateLinux, "foreground");
      for (const environment of [
        yield* makeEnvironment({ platform: "win32" }, flags),
        yield* makeEnvironment({ platform: "linux" }, { T3MED_SESSION_LOCK: "1" }),
        yield* makeEnvironment({ platform: "linux" }, { ...flags, T3MED_SESSION_LOCK: "0" }),
        yield* makeEnvironment({ platform: "linux" }, { ...flags, T3MED_SESSION_LOCK: "true" }),
      ])
        assert.isFalse(environment.privateLinuxSessionLock);
    }),
  );

  it.effect("matches the supervised Linux release layout and isolates desktop state", () =>
    Effect.gen(function* () {
      const root = "/release/runtime/resources/app";
      const input = {
        platform: "linux" as const,
        isPackaged: true,
        homeDirectory: "/profile/home",
        resourcesPath: "/release/runtime/resources",
        appPath: root,
        dirname: `${root}/apps/desktop/dist-electron`,
      };
      const markers = {
        T3MED_LINUX_PRIVATE: "1",
        T3MED_BACKGROUND: "1",
        T3CODE_HOME: "/profile/data",
        XDG_CONFIG_HOME: "/profile/config",
        VITE_DEV_SERVER_URL: "http://localhost:5173",
      };
      const environment = yield* makeEnvironment(input, markers);
      assert.equal(environment.privateLinux, "background");
      assert.isTrue(environment.linuxLoopbackOnly);
      assert.isFalse(environment.isDevelopment);
      assert.equal(environment.linuxDesktopEntryName, "com.arthamegayasa.t3med.desktop");
      assert.equal(environment.stateDir, "/profile/data/userdata");
      assert.equal(environment.appDataDirectory, "/profile/config");
      assert.equal(environment.backendEntryPath, `${root}/apps/server/dist/bin.mjs`);
      assert.equal(environment.clientAssetsDir, `${root}/apps/server/dist/client`);
      assert.equal(environment.preloadPath, `${root}/apps/desktop/dist-electron/preload.cjs`);
      const foreground = yield* makeEnvironment(input, { T3MED_LINUX_PRIVATE: "1" });
      assert.equal(foreground.privateLinux, "foreground");
      const windows = yield* makeEnvironment(
        { platform: "win32" },
        { ...markers, T3MED_LOOPBACK_ONLY: "1" },
      );
      assert.isUndefined(windows.privateLinux);
      assert.isFalse(windows.linuxLoopbackOnly);
      assert.isTrue(windows.isDevelopment);
    }),
  );

  it.effect("uses the packaged Windows server sidecar as the backend root", () =>
    Effect.gen(function* () {
      const environment = yield* makeEnvironment({
        platform: "win32",
        isPackaged: true,
        appPath: "/install/resources/app.asar",
        resourcesPath: "/install/resources",
      });

      assert.equal(environment.appRoot, "/install/resources/app.asar");
      assert.equal(environment.serverRoot, "/install/resources/server.asar");
      assert.equal(
        environment.backendEntryPath,
        "/install/resources/server.asar/apps/server/dist/bin.mjs",
      );
      assert.equal(
        environment.clientAssetsDir,
        "/install/resources/server.asar/apps/server/dist/client",
      );
    }),
  );

  it.effect("keeps implicit development state separate from production state", () =>
    Effect.gen(function* () {
      const development = yield* makeEnvironment(
        {},
        { VITE_DEV_SERVER_URL: "http://localhost:5173" },
      );
      const production = yield* makeEnvironment();

      assert.equal(development.stateDir, "/Users/alice/.t3med/dev");
      assert.equal(production.stateDir, "/Users/alice/.t3med/userdata");
    }),
  );
});
