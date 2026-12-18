import { pino, type Logger } from "pino";

const rootLogger = pino({
  level: process.env.OPENBOT_LOG_LEVEL ?? "info",
});

/**
 * Create a pino child logger tagged with a component name.
 * Every module logs through its own `makeLogger("<component>")` instance.
 */
export function makeLogger(name: string): Logger {
  return rootLogger.child({ component: name });
}
