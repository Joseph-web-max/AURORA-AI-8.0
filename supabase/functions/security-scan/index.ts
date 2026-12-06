import { enforceRateLimit, errorMessage, json, preflight, readJson, requireUser, cleanString } from "../_shared/http.ts";

function isPrivateIPv4(host: string): boolean {
  const parts = host.split(".").map(Number);
  if (parts.length !== 4 || parts.some(n => !Number.isInteger(n) || n < 0 || n > 255)) return false;
  const [a,b] = parts;
  return a === 10 || a === 127 || a === 0 || (a === 169 && b === 254) || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168) || (a === 100 && b >= 64 && b <= 127);
}
function safePublicUrl(input: string): URL {
  const url = new URL(input);
  if (url.protocol !== "https:") throw new Error("Only public HTTPS URLs are allowed.");
  const host = url.hostname.toLowerCase();
  if (host === "localhost" || host.endsWith(".localhost") || host.endsWith(".local") || host.endsWith(".internal") || isPrivateIPv4(host) || host.startsWith("[") || host.includes(":")) throw new Error("Private, loopback and local network targets are blocked.");
  if (url.username || url.password) throw new Error("URLs containing embedded credentials are blocked.");
  return url;
}
Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "security-scan", 10);
    const body = await readJson(req);
    const target = safePublicUrl(cleanString(body.url, 1000));
    const response = await fetch(target, { method: "GET", redirect: "manual", headers: { "User-Agent": "AURORA-Defensive-Header-Check/1.0", Range: "bytes=0-0" }, signal: AbortSignal.timeout(12000) });
    const names = ["strict-transport-security", "content-security-policy", "x-content-type-options", "x-frame-options", "referrer-policy", "permissions-policy", "cross-origin-opener-policy", "cross-origin-resource-policy"];
    const observed: Record<string, string | null> = {};
    for (const name of names) observed[name] = response.headers.get(name);
    await response.body?.cancel();
    const missing = names.filter(n => !observed[n]);
    return json({ url: target.origin, status: response.status, redirected: response.status >= 300 && response.status < 400, headers: observed, missing_headers: missing, note: "Limited HTTP response-header inspection only. This is not a vulnerability scan or penetration test." });
  } catch (error) { return json({ error: errorMessage(error) }, 400); }
});
