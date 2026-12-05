import { copyFileSync, constants, existsSync, readFileSync, realpathSync } from "node:fs";
import { join } from "node:path";
import { spawnSync } from "node:child_process";

// Stage a verified fork tarball in a fresh directory before switching either launcher.
const [directory, expectedVersion, bun] = process.argv.slice(2);
if (!directory || !/^\d+\.\d+\.\d+$/.test(expectedVersion ?? "") || !bun) {
  throw new Error("Usage: node install-fork-package.mjs EXTRACTED_PACKAGE VERSION BUN_BINARY");
}
const cwd = realpathSync(directory);
const manifest = JSON.parse(readFileSync(join(cwd, "package.json"), "utf8"));
if (manifest.name !== "@bitkyc08/opencodex" || manifest.version !== expectedVersion || manifest.opencodexFork?.repository !== "alexalok/opencodex") {
  throw new Error("Unexpected release package identity or version");
}
const executable = realpathSync(bun);
const probe = spawnSync(executable, ["--version"], { encoding: "utf8" });
if (probe.status !== 0 || probe.stdout.trim() !== manifest.testRunnerBun) {
  throw new Error("Release staging requires Bun " + manifest.testRunnerBun);
}
if (existsSync(join(cwd, "node_modules"))) throw new Error("Release staging requires a fresh extraction");
copyFileSync(join(cwd, "assets/install/bun.lock.jsonc"), join(cwd, "bun.lock"), constants.COPYFILE_EXCL);
const install = spawnSync(executable, ["install", "--production", "--frozen-lockfile"], { cwd, stdio: "inherit" });
if (install.error) throw install.error;
process.exitCode = install.status ?? 1;
