export function formatCommand(bin: string, args: string[]): string {
  return `${bin} ${args.join(" ")}`;
}

export function manualSourceCommand(): string {
  return "git pull && bun install && bun run build:gui";
}
