import { isIPv4 } from "node:net";
import { isLoopbackHostname } from "../auth-cors";
import { isClaudeInterceptedPath } from "../../claude/intercept/listener";

export type ServerIngress = "public" | "unauthenticated-loopback" | "hub-management" | "claude-intercept" | "hub-link" | "local-control";

export function trustedLoopbackForIngress(ingress: ServerIngress, hostname: string, peerLocal: boolean): boolean {
  // Management locality follows the bound socket, including all IPv4 loopback
  // aliases. Keep this separate from the data-plane auth exemption: deployments
  // may deliberately bind 127.0.0.2 behind a reverse proxy to require API keys.
  const boundHost = hostname.trim();
  const ipv4Loopback = isIPv4(boundHost) && boundHost.startsWith("127.");
  return ingress === "local-control" || (peerLocal && (ingress === "unauthenticated-loopback"
    || (ingress === "public" && (isLoopbackHostname(hostname) || ipv4Loopback))));
}

/**
 * Routes the Claude intercept TLS listener may reach. Everything else on that socket is relayed
 * to the real upstream by the listener itself, so a request that lands here with another path
 * is a bug, not a client — refuse it.
 */
export function claudeInterceptRouteAllowed(url: URL, req: Request): boolean {
  return isClaudeInterceptedPath(url.pathname, req.method);
}
