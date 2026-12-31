// oxlint-disable-next-line effecttsgo/node-builtin-import -- Synthetic stdin for the private Linux launcher.
import * as NodeStream from "node:stream";
import * as NodeEvents from "node:events";
import { vi } from "vite-plus/test";
import { assert, describe, it } from "@effect/vitest";
import * as Deferred from "effect/Deferred";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Option from "effect/Option";
import * as Ref from "effect/Ref";
import * as TestClock from "effect/testing/TestClock";

import * as HostProcess from "@t3tools/shared/HostProcess";

import type * as Electron from "electron";

import * as ElectronApp from "../electron/ElectronApp.ts";
import * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as ElectronTheme from "../electron/ElectronTheme.ts";
import * as ElectronWindow from "../electron/ElectronWindow.ts";
import * as DesktopEnvironment from "./DesktopEnvironment.ts";
import * as DesktopLifecycle from "./DesktopLifecycle.ts";
import * as DesktopShutdown from "./DesktopShutdown.ts";
import * as DesktopState from "./DesktopState.ts";
import * as DesktopWindow from "../window/DesktopWindow.ts";

function layerElectronApp(
  appListeners: Map<string, (...args: readonly unknown[]) => void>,
  quit: Effect.Effect<void> = Effect.void,
  exit: (code: number) => Effect.Effect<void> = () => Effect.void,
  relaunch: (options: Electron.RelaunchOptions) => Effect.Effect<void> = () => Effect.void,
) {
  const registerListener = (eventName: string, listener: (...args: readonly unknown[]) => void) =>
    Effect.acquireRelease(
      Effect.sync(() => {
        appListeners.set(eventName, listener);
      }),
      () =>
        Effect.sync(() => {
          appListeners.delete(eventName);
        }),
    ).pipe(Effect.asVoid);

  return Layer.succeed(ElectronApp.ElectronApp, {
    metadata: Effect.die("unexpected metadata read"),
    systemLocale: Effect.succeed("en-US"),
    preferredSystemLanguages: Effect.succeed(["en-US"]),
    whenReady: Effect.void,
    requestSingleInstanceLock: () => Effect.succeed(true),
    quit,
    exit,
    relaunch,
    setPath: () => Effect.void,
    setName: () => Effect.void,
    setAboutPanelOptions: () => Effect.void,
    setAppUserModelId: () => Effect.void,
    getAppMetrics: Effect.succeed([]),
    setDockIcon: () => Effect.void,
    appendCommandLineSwitch: () => Effect.void,
    removeCommandLineSwitch: () => Effect.void,
    onBeforeQuitForUpdate: (listener) => registerListener("before-quit-for-update", listener),
    on: (eventName, listener) =>
      registerListener(eventName, listener as unknown as (...args: readonly unknown[]) => void),
  } satisfies ElectronApp.ElectronApp["Service"]);
}

const layerElectronTheme = Layer.succeed(ElectronTheme.ElectronTheme, {
  shouldUseDarkColors: Effect.succeed(false),
  setSource: () => Effect.void,
  onUpdated: () => Effect.void,
});

function layerElectronWindow(destroyAll: Effect.Effect<void> = Effect.void) {
  return Layer.succeed(ElectronWindow.ElectronWindow, {
    create: () => Effect.die("unexpected window creation"),
    main: Effect.die("unexpected main window read"),
    currentMainOrFirst: Effect.die("unexpected current window read"),
    focusedMainOrFirst: Effect.die("unexpected focused window read"),
    setMain: () => Effect.void,
    clearMain: () => Effect.void,
    prepareReveal: () => Effect.succeed(false),
    reveal: () => Effect.void,
    sendAll: () => Effect.void,
    destroyAll,
    syncAllAppearance: () => Effect.void,
  });
}

function layerDesktopWindow(
  input: {
    readonly activate?: Effect.Effect<void>;
    readonly flushMainWindowBounds?: Effect.Effect<void>;
  } = {},
) {
  return Layer.succeed(DesktopWindow.DesktopWindow, {
    createMain: Effect.die("unexpected window creation"),
    ensureMain: Effect.die("unexpected window creation"),
    revealOrCreateMain: Effect.die("unexpected window creation"),
    activate: input.activate ?? Effect.void,
    createMainIfBackendReady: Effect.void,
    showConnectingSplash: Effect.void,
    handleBackendReady: () => Effect.void,
    handleBackendNotReady: Effect.void,
    flushMainWindowBounds: input.flushMainWindowBounds ?? Effect.void,
    prepareCaptureReveal: Effect.void,
    dispatchMenuAction: () => Effect.void,
    dispatchSnapShotEvent: () => Effect.void,
    zoomMain: () => Effect.void,
    allowThreadPopout: () => Effect.void,
    revealThreadPopout: () => Effect.void,
    threadPopout: () => Effect.succeedNone,
    runMainContentsCommand: () => Effect.void,
    syncAppearance: Effect.void,
  });
}

const layerLifecycle = DesktopLifecycle.layer.pipe(
  Layer.provide(Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {})),
);

const sessionEvents = vi.hoisted(() => ({ lock: vi.fn(), stop: vi.fn() }));
vi.mock("./LinuxSessionLock.ts", () => ({
  watchLinuxSessionLock: (onLock: () => void) => {
    sessionEvents.lock.mockImplementation(onLock);
    return { stop: sessionEvents.stop };
  },
}));

function mockWindow(name: string, events: string[]) {
  return Object.assign(new NodeEvents.EventEmitter(), {
    webContents: new NodeEvents.EventEmitter(),
    isDestroyed: () => false,
    isVisible: () => true,
    isFocused: () => true,
    hide: () => events.push("hide-" + name),
  });
}

describe("DesktopLifecycle", () => {
  it.effect.each(["timeout", "suspend", "resume", "lock-screen", "logind"] as const)(
    "conceals every window and shuts down once on private session %s",
    (trigger) =>
      Effect.gen(function* () {
        const listeners = new Map<string, (...args: readonly unknown[]) => void>();
        const power = new Map<string, () => void>();
        const events: string[] = [];
        const main = mockWindow("main", events);
        const popup = mockWindow("popup", events);
        const stop = yield* Deferred.make<void>();
        const quit = Effect.sync(() => {
          let prevented = false;
          listeners.get("before-quit")?.({
            preventDefault: () => {
              prevented = true;
            },
          });
          if (!prevented) events.push("quit");
          return !prevented;
        }).pipe(
          Effect.flatMap((allowed) => (allowed ? Deferred.succeed(stop, undefined) : Effect.void)),
          Effect.asVoid,
        );
        const record = (name: string) =>
          Effect.sync(() => {
            events.push(name);
          });
        sessionEvents.stop.mockClear();
        const layer = DesktopLifecycle.layer.pipe(
          Layer.provide(
            Layer.mock(ElectronPowerMonitor.ElectronPowerMonitor, {
              onSimpleEvent: (name, listener) =>
                Effect.acquireRelease(
                  Effect.sync(() => {
                    power.set(name, listener);
                  }),
                  () =>
                    Effect.sync(() => {
                      power.delete(name);
                    }),
                ),
            }),
          ),
          Layer.provideMerge(layerElectronApp(listeners, quit)),
          Layer.provideMerge(layerElectronTheme),
          Layer.provideMerge(layerElectronWindow(record("destroy"))),
          Layer.provideMerge(
            layerDesktopWindow({
              activate: record("activate"),
              flushMainWindowBounds: record("flush"),
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              platform: "linux",
              privateLinux: "foreground",
              privateLinuxSessionLock: true,
              isPackaged: true,
              isDevelopment: false,
              appImagePath: Option.none(),
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
          ),
          Layer.provideMerge(DesktopShutdown.layer),
          Layer.provideMerge(DesktopState.layer),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* (yield* DesktopLifecycle.DesktopLifecycle).register(Effect.succeed(false));
            const shutdown = yield* DesktopShutdown.DesktopShutdown;
            const created = listeners.get("browser-window-created");
            assert.isDefined(created);
            created?.({}, main);
            created?.({}, popup);
            if (trigger === "timeout") {
              yield* TestClock.adjust("14 minutes");
              main.webContents.emit("before-input-event", {}, { type: "keyDown" });
              yield* TestClock.adjust("14 minutes");
              popup.webContents.emit("before-mouse-event", {}, { type: "mouseDown" });
              yield* TestClock.adjust("14 minutes");
              main.webContents.emit(
                "before-input-event",
                {},
                { type: "keyDown", isAutoRepeat: true },
              );
              popup.webContents.emit("before-mouse-event", {}, { type: "mouseEnter" });
              yield* TestClock.adjust("59999 millis");
              assert.deepEqual(events, []);
              yield* TestClock.adjust("1 millis");
            } else if (trigger === "logind") {
              sessionEvents.lock();
            } else {
              power.get(trigger)?.();
            }
            assert.deepEqual(events.slice(0, 2), ["hide-main", "hide-popup"]);
            yield* shutdown.awaitRequest;
            assert.isTrue(yield* Ref.get((yield* DesktopState.DesktopState).quitting));
            listeners.get("activate")?.();
            power.get("resume")?.();
            main.emit("show");
            const preventDefault = vi.fn();
            main.webContents.emit("before-input-event", { preventDefault }, { type: "keyDown" });
            assert.equal(preventDefault.mock.calls.length, 1);
            popup.emit("closed");
            assert.equal(popup.webContents.listenerCount("before-input-event"), 0);
            assert.deepEqual(events, ["hide-main", "hide-popup", "flush", "destroy", "hide-main"]);
            yield* shutdown.markComplete;
            yield* Deferred.await(stop);
            assert.equal(events.at(-1), "quit");
          }).pipe(Effect.provide(layer)),
        );
        assert.equal(main.webContents.listenerCount("before-mouse-event"), 0);
        assert.equal(main.listenerCount("show"), 0);
        assert.equal(power.size, 0);
        assert.equal(listeners.size, 0);
        assert.equal(sessionEvents.stop.mock.calls.length, 1);
      }),
  );

  it.effect.each(["background", "foreground"] as const)(
    "scopes launcher control to the private Linux %s lifetime",
    (privateLinux) =>
      Effect.gen(function* () {
        const input = new NodeStream.PassThrough();
        const listeners = new Map<string, (...args: readonly unknown[]) => void>();
        const events: string[] = [];
        const layer = layerLifecycle.pipe(
          Layer.provideMerge(
            layerElectronApp(
              listeners,
              Effect.sync(() => {
                events.push("quit");
              }),
            ),
          ),
          Layer.provideMerge(layerElectronTheme),
          Layer.provideMerge(layerElectronWindow()),
          Layer.provideMerge(
            layerDesktopWindow({
              activate: Effect.sync(() => {
                events.push("show");
              }),
            }),
          ),
          Layer.provideMerge(
            Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
              platform: "linux",
              privateLinux,
              isPackaged: true,
              isDevelopment: false,
              appImagePath: Option.none(),
            } as DesktopEnvironment.DesktopEnvironment["Service"]),
          ),
          Layer.provideMerge(DesktopShutdown.layer),
          Layer.provideMerge(DesktopState.layer),
        );
        yield* Effect.scoped(
          Effect.gen(function* () {
            yield* (yield* DesktopLifecycle.DesktopLifecycle).register(Effect.succeed(false));
            assert.isFalse(listeners.has("browser-window-created"));
            yield* TestClock.adjust("16 minutes");
            assert.deepEqual(events, []);
            listeners.get("window-all-closed")?.();
            if (privateLinux === "background") {
              assert.deepEqual(events, []);
              input.write("badshow\nshow --arg\nsh");
              input.write(Buffer.from("ow\nquit\n"));
              assert.deepEqual(events, ["show", "quit"]);
            } else {
              assert.deepEqual(events, ["quit"]);
              assert.equal(input.listenerCount("data"), 0);
            }
          }).pipe(
            Effect.provide(layer),
            Effect.provideService(DesktopLifecycle.LauncherInput, input),
          ),
        );
        assert.equal(input.listenerCount("data"), 0);
        if (privateLinux === "background") assert.isTrue(input.isPaused());
      }),
  );

  it.effect.each(["darwin", "linux"] satisfies ReadonlyArray<NodeJS.Platform>)(
    "lets the updater's quit event proceed on %s",
    (platform) => {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      let windowsDestroyed = false;
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform,
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = layerLifecycle.pipe(
        Layer.provideMerge(layerElectronApp(appListeners)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(
          layerElectronWindow(
            Effect.sync(() => {
              windowsDestroyed = true;
            }),
          ),
        ),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      return Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          appListeners.get("before-quit-for-update")?.();
          yield* Effect.yieldNow;

          let prevented = false;
          const event = {
            preventDefault: () => {
              prevented = true;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);

          assert.isFalse(
            prevented,
            "cancelling this event prevents the updater from completing its relaunch",
          );
          assert.isTrue(windowsDestroyed);

          const state = yield* DesktopState.DesktopState;
          assert.isTrue(yield* Ref.get(state.quitting));
          assert.isFalse(yield* Ref.get(state.quitClosedWindows));
        }),
      ).pipe(Effect.provide(layer));
    },
  );

  it.effect("destroys windows before waiting for backend shutdown", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const shutdownRequested = yield* Deferred.make<void>();
      const allowShutdown = yield* Deferred.make<void>();
      const quitRequested = yield* Deferred.make<void>();
      const events: string[] = [];

      const quit = Effect.sync(() => {
        events.push("quit");
      }).pipe(Effect.andThen(Deferred.succeed(quitRequested, undefined)), Effect.asVoid);
      const destroyAll = Effect.sync(() => {
        events.push("destroy");
      });
      const flushMainWindowBounds = Effect.sync(() => {
        events.push("flush");
      });

      const layerDesktopShutdown = Layer.succeed(DesktopShutdown.DesktopShutdown, {
        request: Effect.sync(() => {
          events.push("request");
        }).pipe(Effect.andThen(Deferred.succeed(shutdownRequested, undefined)), Effect.asVoid),
        awaitRequest: Deferred.await(shutdownRequested),
        markComplete: Deferred.succeed(allowShutdown, undefined).pipe(Effect.asVoid),
        awaitComplete: Deferred.await(allowShutdown),
        isComplete: Deferred.isDone(allowShutdown),
      });

      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
        appImagePath: Option.none(),
      } as DesktopEnvironment.DesktopEnvironment["Service"]);

      const layer = layerLifecycle.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, quit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow(destroyAll)),
        Layer.provideMerge(layerDesktopWindow({ flushMainWindowBounds })),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(layerDesktopShutdown),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          const installing = yield* Ref.make(true);
          yield* lifecycle.register(Ref.get(installing));

          const event = { preventDefault: () => events.push("prevent") };
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(events, ["prevent"]);

          yield* Ref.set(installing, false);
          appListeners.get("before-quit")?.(event);

          yield* Deferred.await(shutdownRequested);
          const beforeCleanup = [...events];
          yield* Deferred.succeed(allowShutdown, undefined);
          yield* Deferred.await(quitRequested);

          assert.deepEqual(beforeCleanup, ["prevent", "prevent", "flush", "destroy", "request"]);
          assert.isTrue(yield* Ref.get((yield* DesktopState.DesktopState).quitClosedWindows));
          assert.deepEqual(events, [...beforeCleanup, "quit"]);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );

  it.effect("exits after private shutdown without bypassing the supervisor", () =>
    Effect.gen(function* () {
      const exited = yield* Deferred.make<number>();
      let relaunched = false;
      const layer = layerLifecycle.pipe(
        Layer.provideMerge(
          layerElectronApp(
            new Map(),
            Effect.void,
            (code) => Deferred.succeed(exited, code).pipe(Effect.asVoid),
            () =>
              Effect.sync(() => {
                relaunched = true;
              }),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(
          Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
            platform: "linux",
            isDevelopment: false,
            privateLinux: "foreground",
          } as DesktopEnvironment.DesktopEnvironment["Service"]),
        ),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );
      yield* Effect.gen(function* () {
        yield* (yield* DesktopShutdown.DesktopShutdown).markComplete;
        yield* (yield* DesktopLifecycle.DesktopLifecycle).relaunch("restart");
        assert.equal(yield* Deferred.await(exited), 0);
        assert.isFalse(relaunched);
      }).pipe(Effect.provide(layer));
    }),
  );

  it.effect("relaunches without the app link that launched it", () =>
    Effect.gen(function* () {
      const relaunched = yield* Deferred.make<Electron.RelaunchOptions>();
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "linux",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = layerLifecycle.pipe(
        Layer.provideMerge(
          layerElectronApp(
            new Map(),
            Effect.void,
            () => Effect.void,
            (options) => Deferred.succeed(relaunched, options).pipe(Effect.asVoid),
          ),
        ),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      const options = yield* Effect.gen(function* () {
        const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
        yield* (yield* DesktopShutdown.DesktopShutdown).markComplete;
        yield* lifecycle.relaunch("network access changed");
        return yield* Deferred.await(relaunched);
      }).pipe(
        Effect.provide(layer),
        Effect.provideService(HostProcess.ExecutablePath, "/opt/T3 Code/t3code"),
        Effect.provideService(HostProcess.Arguments, [
          "/opt/T3 Code/t3code",
          "--no-sandbox",
          "T3MED://pair?token=spent",
          "t3med://new?prompt=hello",
        ]),
      );

      assert.deepEqual(options, { execPath: "/opt/T3 Code/t3code", args: ["--no-sandbox"] });
    }),
  );

  it.effect("exits on a repeated quit only once shutdown has stalled", () =>
    Effect.gen(function* () {
      const appListeners = new Map<string, (...args: readonly unknown[]) => void>();
      const exitCodes: number[] = [];
      const exit = (code: number) =>
        Effect.sync(() => {
          exitCodes.push(code);
        });
      const layerEnvironment = Layer.succeed(DesktopEnvironment.DesktopEnvironment, {
        platform: "darwin",
        isDevelopment: false,
      } as DesktopEnvironment.DesktopEnvironment["Service"]);
      const layer = layerLifecycle.pipe(
        Layer.provideMerge(layerElectronApp(appListeners, Effect.void, exit)),
        Layer.provideMerge(layerElectronTheme),
        Layer.provideMerge(layerElectronWindow()),
        Layer.provideMerge(layerDesktopWindow()),
        Layer.provideMerge(layerEnvironment),
        // Nothing marks this shutdown complete, so it stays pending.
        Layer.provideMerge(DesktopShutdown.layer),
        Layer.provideMerge(DesktopState.layer),
      );

      yield* Effect.scoped(
        Effect.gen(function* () {
          const lifecycle = yield* DesktopLifecycle.DesktopLifecycle;
          yield* lifecycle.register(Effect.succeed(true));

          let prevented = 0;
          const event = {
            preventDefault: () => {
              prevented += 1;
            },
          } as Electron.Event;
          appListeners.get("before-quit")?.(event);
          appListeners.get("before-quit")?.(event);
          yield* TestClock.adjust("9999 millis");
          appListeners.get("before-quit")?.(event);
          assert.deepEqual(
            exitCodes,
            [],
            "a repeat before the threshold must not cut shutdown short",
          );

          yield* TestClock.adjust("1 millis");
          appListeners.get("before-quit")?.(event);

          assert.deepEqual(exitCodes, [0]);
          assert.equal(prevented, 4);
        }),
      ).pipe(Effect.provide(layer));
    }),
  );
});
