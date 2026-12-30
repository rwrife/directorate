export { type CliIo, run } from './cli.js';
export {
  ApiRequestError,
  DaemonClient,
  type DaemonEndpoint,
  DaemonUnreachableError,
  type FollowOptions,
} from './client.js';
export {
  DaemonNotRunningError,
  discover,
  isAlive,
  readDaemonInfo,
  resolveHome,
} from './discovery.js';
export { type DaemonProcess, daemonEntryPoint, type SpawnDaemon, spawnDaemon } from './spawn.js';
export { VERSION } from './version.js';
