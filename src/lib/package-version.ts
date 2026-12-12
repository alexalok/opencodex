import pkg from "../../package.json" with { type: "json" };

type PackageManifest = { version?: unknown };

export function packageVersion(fallback = "unknown"): string {
  const version = (pkg as PackageManifest).version;
  return typeof version === "string" ? version : fallback;
}

export const forkRelease = pkg.opencodexFork?.repository === "alexalok/opencodex";
export const forkReleaseUrl = "https://github.com/alexalok/opencodex/releases";
