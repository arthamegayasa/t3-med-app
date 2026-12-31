import * as HostProcess from "@t3tools/shared/HostProcess";
import * as Clock from "effect/Clock";
import * as Duration from "effect/Duration";
import * as Effect from "effect/Effect";
import * as Ref from "effect/Ref";
import type * as Electron from "electron";
import * as ElectronApp from "../electron/ElectronApp.ts";
import type * as ElectronPowerMonitor from "../electron/ElectronPowerMonitor.ts";
import * as DesktopState from "./DesktopState.ts";
import { watchLinuxSessionLock } from "./LinuxSessionLock.ts";

const TIMEOUT = Duration.toNanosUnsafe("15 minutes");

function conceal(window: Electron.BrowserWindow) {
  try {
    if (!window.isDestroyed()) window.hide();
  } catch {
    // Failure in one window must not leave the others visible or cancel shutdown.
    try {
      window.destroy();
    } catch {}
  }
}

// Registered before the app creates its first window. Only a new launcher session can unlock it.
export const registerSessionLock = Effect.fn("desktop.lifecycle.sessionLock")(function* (
  power: ElectronPowerMonitor.ElectronPowerMonitor["Service"],
) {
  const app = yield* ElectronApp.ElectronApp;
  const state = yield* DesktopState.DesktopState;
  const clock = yield* Clock.Clock;
  const runSync = Effect.runSyncWith(yield* Effect.context<never>());
  const windows = new Map<Electron.BrowserWindow, () => void>();
  let deadline = clock.monotonicTimeNanosUnsafe() + TIMEOUT;
  let expired = false;

  const expire = () => {
    if (expired) return;
    expired = true;
    const alreadyQuitting = runSync(Ref.getAndSet(state.quitting, true));
    // Conceal synchronously, before the normal before-quit handler flushes bounds and stops writers.
    for (const window of windows.keys()) conceal(window);
    if (!alreadyQuitting) runSync(app.quit);
  };

  yield* app.on(
    "browser-window-created",
    (_event: Electron.Event, window: Electron.BrowserWindow) => {
      const contents = window.webContents;
      const onShow = () => {
        if (expired) conceal(window);
        else if (clock.monotonicTimeNanosUnsafe() >= deadline) expire();
      };
      const activity = (
        event: Electron.Event,
        input: Electron.Input | Electron.MouseInputEvent,
      ) => {
        const now = clock.monotonicTimeNanosUnsafe();
        // A delayed timer must not let an input delivered after the deadline revive a session.
        if (expired || now >= deadline) {
          event.preventDefault();
          expire();
          return;
        }
        if (
          input.type === "mouseEnter" ||
          input.type === "mouseLeave" ||
          ("isAutoRepeat" in input && input.isAutoRepeat)
        )
          return;
        if (window.isVisible() && window.isFocused()) deadline = now + TIMEOUT;
      };
      const detach = () => {
        windows.delete(window);
        window.off("closed", detach);
        window.off("show", onShow);
        contents.off("before-input-event", activity);
        contents.off("before-mouse-event", activity);
      };
      windows.set(window, detach);
      window.once("closed", detach);
      window.on("show", onShow);
      contents.on("before-input-event", activity);
      contents.on("before-mouse-event", activity);
      onShow();
    },
  );
  yield* Effect.addFinalizer(() =>
    Effect.sync(() => {
      for (const detach of windows.values()) detach();
    }),
  );

  for (const event of ["suspend", "resume", "lock-screen"] as const) {
    yield* power.onSimpleEvent(event, expire);
  }
  const watch = watchLinuxSessionLock(
    expire,
    (yield* HostProcess.Environment).DBUS_SESSION_BUS_ADDRESS,
  );
  yield* Effect.addFinalizer(() => Effect.sync(watch.stop));

  // A single sleeping fiber reads the latest deadline. Pointer movement never allocates a timer.
  yield* Effect.forkScoped(
    Effect.gen(function* () {
      while (!expired) {
        const remaining = deadline - clock.monotonicTimeNanosUnsafe();
        if (remaining <= 0n) return expire();
        yield* Effect.sleep(Duration.nanos(remaining));
      }
    }),
    { startImmediately: true },
  );
});
