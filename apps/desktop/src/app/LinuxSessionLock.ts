import {
  Message,
  MessageFlag,
  MessageType,
  systemBus,
  sessionBus,
  type MessageBus,
} from "dbus-next";

const LOGIN = "org.freedesktop.login1";
const SESSION = LOGIN + ".Session";
const PROPERTIES = "org.freedesktop.DBus.Properties";

const subscribe = (bus: MessageBus, match: string) =>
  bus.call(
    new Message({
      destination: "org.freedesktop.DBus",
      path: "/org/freedesktop/DBus",
      interface: "org.freedesktop.DBus",
      member: "AddMatch",
      signature: "s",
      body: ["type='signal'," + match],
    }),
  );

// Electron's native lock-screen notification is not available on Linux. Observe the
// current login session and desktop locker without starting or configuring either service.
export function watchLinuxSessionLock(
  onLock: () => void,
  sessionAddress?: string,
  connectSystem = systemBus,
  connectSession = sessionBus,
) {
  let stopped = false;
  const close: Array<() => void> = [];
  const listen = (bus: MessageBus, handle: (message: Message) => void) => {
    bus.on("error", () => undefined);
    bus.on("message", handle);
    close.push(() => {
      bus.removeListener("message", handle);
      bus.disconnect();
    });
  };

  const watchLogin = async () => {
    const bus = connectSystem();
    let path: string | undefined;
    listen(bus, (message) => {
      if (stopped || !path || message.type !== MessageType.SIGNAL || message.path !== path) return;
      if (message.interface === SESSION && message.member === "Lock") onLock();
      if (
        message.interface === PROPERTIES &&
        message.member === "PropertiesChanged" &&
        message.body[0] === SESSION &&
        message.body[1]?.LockedHint?.value === true
      )
        onLock();
    });
    const session = await bus.call(
      new Message({
        destination: LOGIN,
        path: "/org/freedesktop/login1",
        interface: LOGIN + ".Manager",
        flags: MessageFlag.NO_AUTO_START,
        member: "GetSessionByPID",
        signature: "u",
        body: [process.pid],
      }),
    );
    const current: unknown = session?.body[0];
    if (
      stopped ||
      typeof current !== "string" ||
      !current.startsWith("/org/freedesktop/login1/session/")
    )
      return;
    path = current;
    await subscribe(bus, `sender='${LOGIN}',path='${path}'`);
    if (stopped) return;
    const hint = await bus.call(
      new Message({
        destination: LOGIN,
        path,
        interface: PROPERTIES,
        member: "Get",
        flags: MessageFlag.NO_AUTO_START,
        signature: "ss",
        body: [SESSION, "LockedHint"],
      }),
    );
    if (!stopped && hint?.body[0]?.value === true) onLock();
  };

  const watchDesktop = async () => {
    // Only use the launcher's existing local session bus. Never auto-launch a bus.
    if (!sessionAddress?.startsWith("unix:") || sessionAddress.includes(";")) return;
    const bus = connectSession({ busAddress: sessionAddress });
    const interfaces = ["org.freedesktop.ScreenSaver", "org.gnome.ScreenSaver"];
    listen(bus, (message) => {
      if (
        !stopped &&
        message.type === MessageType.SIGNAL &&
        interfaces.includes(message.interface) &&
        message.member === "ActiveChanged" &&
        message.body[0] === true
      )
        onLock();
    });
    await Promise.all(
      interfaces.map((name) => subscribe(bus, `interface='${name}',member='ActiveChanged'`)),
    );
  };

  // Minimal compositors may expose neither signal. Idle and power events remain independent.
  const ready = Promise.allSettled([watchLogin(), watchDesktop()]);
  return {
    ready,
    stop: () => {
      stopped = true;
      for (const disconnect of close) {
        try {
          disconnect();
        } catch {}
      }
    },
  };
}
