import { execFile } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export type ReadWindowsHome = () => Promise<string | undefined>;

export async function readWslWindowsHome(): Promise<string | undefined> {
  if (!process.env.WSL_DISTRO_NAME) {
    return undefined;
  }

  const { stdout: windowsHome } = await execFileAsync("cmd.exe", ["/c", "echo %USERPROFILE%"], { encoding: "utf8", timeout: 10_000 });
  const { stdout } = await execFileAsync("wslpath", ["-u", windowsHome.trim()], { encoding: "utf8", timeout: 10_000 });
  return stdout.trim();
}

export async function readLocalHomes(
  root: string,
  readWindowsHome: ReadWindowsHome,
  warnings: string[],
  uncountedData: string
): Promise<string[]> {
  const windowsHome = await readWindowsHome().catch((error: unknown) => {
    warnings.push(`Windows ${uncountedData} are not counted: ${error instanceof Error ? error.message : String(error)}.`);
    return undefined;
  });
  return windowsHome ? [root, windowsHome] : [root];
}
