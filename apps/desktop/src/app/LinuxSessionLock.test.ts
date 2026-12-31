import * as NodeEvents from "node:events";
import { MessageType, Variant, type Message, type MessageBus } from "dbus-next";
import { expect, it, vi } from "vite-plus/test";
import { watchLinuxSessionLock } from "./LinuxSessionLock.ts";

const path = "/org/freedesktop/login1/session/_31";
const session = "org.freedesktop.login1.Session";

function makeBus(locked = false) {
  const bus = Object.assign(new NodeEvents.EventEmitter(), {
    call: vi.fn(async (request: Message) => {
      if (request.member === "GetSessionByPID") return { body: [path] };
      if (request.member === "Get") return { body: [new Variant("b", locked)] };
      return { body: [] };
    }),
    disconnect: vi.fn(),
  });
  return { bus, connect: () => bus as unknown as MessageBus };
}

it("filters logind locks by session and stops observing both buses at teardown", async () => {
  const system = makeBus();
  const desktop = makeBus();
  const lock = vi.fn();
  const watcher = watchLinuxSessionLock(
    lock,
    "unix:path=/synthetic",
    system.connect,
    desktop.connect,
  );
  await watcher.ready;
  const signal = { type: MessageType.SIGNAL, path, interface: session, member: "Lock", body: [] };
  const properties = (locked: boolean) => ({
    ...signal,
    interface: "org.freedesktop.DBus.Properties",
    member: "PropertiesChanged",
    body: [session, { LockedHint: new Variant("b", locked) }, []],
  });
  const saver = { ...signal, interface: "org.freedesktop.ScreenSaver", member: "ActiveChanged" };
  system.bus.emit("message", { ...signal, path: path + "2" });
  system.bus.emit("message", { ...signal, member: "Unlock" });
  system.bus.emit("message", properties(false));
  desktop.bus.emit("message", { ...saver, body: [false] });
  expect(lock).not.toHaveBeenCalled();
  system.bus.emit("message", signal);
  system.bus.emit("message", properties(true));
  desktop.bus.emit("message", { ...saver, body: [true] });
  expect(lock).toHaveBeenCalledTimes(3);
  watcher.stop();
  system.bus.emit("message", signal);
  expect(lock).toHaveBeenCalledTimes(3);
  for (const { bus } of [system, desktop]) {
    expect(bus.disconnect).toHaveBeenCalledOnce();
    expect(bus.listenerCount("message")).toBe(0);
  }
});

it("reads the initial lock hint after subscribing and ignores replies after teardown", async () => {
  const lock = vi.fn();
  for (const stopEarly of [true, false]) {
    const system = makeBus(true);
    const watcher = watchLinuxSessionLock(lock, undefined, system.connect);
    if (stopEarly) watcher.stop();
    await watcher.ready;
    expect(lock).toHaveBeenCalledTimes(stopEarly ? 0 : 1);
    if (!stopEarly) {
      expect(system.bus.call.mock.calls.map(([message]) => message.member)).toEqual([
        "GetSessionByPID",
        "AddMatch",
        "Get",
      ]);
      watcher.stop();
    }
  }
});

it("does not open a network transport for screen notifications", async () => {
  const system = makeBus();
  const connectSession = vi.fn(makeBus().connect);
  const watcher = watchLinuxSessionLock(
    vi.fn(),
    "tcp:host=example.invalid",
    system.connect,
    connectSession,
  );
  await watcher.ready;
  expect(connectSession).not.toHaveBeenCalled();
  watcher.stop();
});

it("keeps the desktop signal available without logind", async () => {
  const desktop = makeBus();
  const lock = vi.fn();
  const watcher = watchLinuxSessionLock(
    lock,
    "unix:path=/synthetic",
    () => {
      throw new Error("No system bus");
    },
    desktop.connect,
  );
  await watcher.ready;
  desktop.bus.emit("message", {
    type: MessageType.SIGNAL,
    interface: "org.gnome.ScreenSaver",
    member: "ActiveChanged",
    body: [true],
  });
  expect(lock).toHaveBeenCalledOnce();
  watcher.stop();
});
