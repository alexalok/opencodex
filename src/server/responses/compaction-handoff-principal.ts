import { thoughtSignatureReplaySalt } from "../../responses/thought-signature-replay";
import type { OcxConfig } from "../../types";
import { durableHandoffPrincipal, resolveContextPrincipal } from "../auth-cors";
import type { HandleResponsesOptions } from "./core-options";

/** The ingress owner survives header filtering, combo routing and changes to upstream credentials. */
export function handoffPrincipal(
  req: Request, config: OcxConfig, options: HandleResponsesOptions,
): string | undefined {
  const { admission, replayPrincipal } = options;
  if (!admission) return;
  const principal = replayPrincipal ? replayPrincipal.clientPrincipalId : resolveContextPrincipal(req, config, admission);
  if (!principal) {
    // A filtered socket retains an empty holder after revocation. It must never inherit
    // local history or re-resolve a different bearer from the forwarded headers.
    if (admission.kind !== "loopback" || (replayPrincipal && options.inboundTransport === "websocket")
      || req.headers.has("x-opencodex-api-key") || req.headers.has("x-api-key")) return;
    return "local:loopback";
  }
  if (admission.kind !== "loopback" && principal !== admission.contextPrincipalId) return;
  const salt = thoughtSignatureReplaySalt();
  return salt && durableHandoffPrincipal(principal, config, salt);
}
