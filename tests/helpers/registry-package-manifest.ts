import { cpSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { repoPath } from "./repo-root";

/** Registry updater fixtures model the upstream distribution in a disposable package root. */
export function registryPackageManifest(version?: string) {
  const manifest = JSON.parse(readFileSync(repoPath("package.json"), "utf8"));
  delete manifest.opencodexFork;
  if (version) manifest.version = version;
  return JSON.stringify(manifest);
}

export function createRegistryCheckout(parent: string): string {
  const root = join(parent, "registry-checkout");
  mkdirSync(root);
  for (const dir of ["src", "bin"]) cpSync(repoPath(dir), join(root, dir), { recursive: true });
  symlinkSync(repoPath("node_modules"), join(root, "node_modules"), process.platform === "win32" ? "junction" : "dir");
  writeFileSync(join(root, "package.json"), registryPackageManifest());
  return root;
}
