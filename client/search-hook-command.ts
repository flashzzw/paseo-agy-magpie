import type { ManagerStatus } from "../shared/rpc";

export function buildSearchHookInstallCommand(status: Pick<ManagerStatus, "resolvedPaths" | "searchPolicyPath">): string {
  const { nodeBinary, hooksFile, platform } = status.resolvedPaths;
  const args = [nodeBinary, status.searchPolicyPath, "--install", hooksFile];
  if (platform === "win32") {
    return `& ${args.map((arg) => `'${arg.replaceAll("'", "''")}'`).join(" ")}`;
  }
  return args.map((arg) => /^[A-Za-z0-9_@%+=:,./-]+$/.test(arg) ? arg : `'${arg.replaceAll("'", "'\"'\"'")}'`).join(" ");
}
