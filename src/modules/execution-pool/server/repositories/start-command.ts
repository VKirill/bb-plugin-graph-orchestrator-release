import { accessSync, constants, statSync } from "node:fs";
import path from "node:path";

export interface CommandStart {
  command: string;
  args: string[];
  /** The line is quoted for cmd.exe already. */
  windowsVerbatimArguments: boolean;
}

interface Machine {
  platform: NodeJS.Platform;
  env: Readonly<Record<string, string | undefined>>;
  /** A file that can be started. */
  isFile: (file: string) => boolean;
}

const here = (): Machine => ({
  platform: process.platform,
  env: process.env,
  isFile: (file) => {
    try {
      accessSync(file, constants.X_OK);
      return statSync(file).isFile();
    } catch {
      return false;
    }
  },
});

const MEANS_SOMETHING_TO_CMD = /([()\][%!^"`<>&|;, *?])/g;

function quoted(argument: string): string {
  const plain = argument.replace(/(\\*)"/g, "$1$1\\\"").replace(/(\\*)$/, "$1$1");
  return ('"' + plain + '"').replace(MEANS_SOMETHING_TO_CMD, "^$1");
}

/** The file a command starts, or undefined when this machine has none. */
export function programOf(command: string, cwd: string, { platform, env, isFile }: Machine = here()): string | undefined {
  const isWindows = platform === "win32";
  const { extname, resolve } = isWindows ? path.win32 : path.posix;
  const endings = isWindows ? (env["PATHEXT"] ?? ".COM;.EXE;.BAT;.CMD").split(";").filter((ending) => ending !== "") : [];
  const isWhole = !isWindows || endings.some((ending) => ending.toLowerCase() === extname(command).toLowerCase());
  const names = isWhole ? [command] : endings.map((ending) => command + ending);
  const folders = (isWindows ? /[\\/]/ : /\//).test(command) ? [cwd] : (env["PATH"] ?? env["Path"] ?? "").split(isWindows ? ";" : ":").filter((folder) => folder !== "");
  return folders.flatMap((folder) => names.map((name) => resolve(cwd, folder, name))).find(isFile);
}

/**
 * npm, pnpm, yarn and composer are `.cmd` files on Windows. Windows starts only programs, so without this no script of a
 * project ever ran there. Everything else starts as it is.
 */
export function startOf(command: string, args: readonly string[], cwd: string, machine: Machine = here()): CommandStart {
  const asItIs = { command, args: [...args], windowsVerbatimArguments: false };
  if (machine.platform !== "win32") return asItIs;
  const file = programOf(command, cwd, machine);
  if (file === undefined || !/\.(cmd|bat)$/i.test(file)) return asItIs;
  const line = [file.replace(MEANS_SOMETHING_TO_CMD, "^$1"), ...args.map(quoted)].join(" ");
  return { command: machine.env["COMSPEC"] ?? machine.env["ComSpec"] ?? "cmd.exe", args: ["/d", "/s", "/c", '"' + line + '"'], windowsVerbatimArguments: true };
}
