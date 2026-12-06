import { enforceRateLimit, errorMessage, json, preflight, readJson, requireUser, cleanString } from "../_shared/http.ts";
const supportedLanguages = new Set(["python", "javascript", "typescript", "java", "c", "cpp", "go", "rust", "bash"]);
Deno.serve(async (req: Request) => {
  const options = preflight(req); if (options) return options;
  try {
    const user = await requireUser(req);
    await enforceRateLimit(req, user.id, "code-run", 10);
    const body = await readJson(req);
    const language = cleanString(body.language, 20).toLowerCase();
    const code = cleanString(body.code, 50000);
    if (!supportedLanguages.has(language)) return json({ error: "Language is not supported by the current sandbox allow-list." }, 400);
    if (!code) return json({ error: "Source code is required." }, 400);
    const runtimeResponse = await fetch("https://emkc.org/api/v2/piston/runtimes", { signal: AbortSignal.timeout(10_000) });
    if (!runtimeResponse.ok) return json({ error: `Could not query available sandbox runtimes (HTTP ${runtimeResponse.status}).` }, 502);
    const runtimeList = await runtimeResponse.json();
    const runtime = runtimeList.find((item: any) => item.language === language);
    if (!runtime?.version) return json({ error: `The sandbox provider has no currently available ${language} runtime.` }, 503);
    const version = Deno.env.get(`PISTON_${language.toUpperCase()}_VERSION`) || runtime.version;
    const r = await fetch("https://emkc.org/api/v2/piston/execute", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ language, version, files: [{ name: language === "python" ? "main.py" : "main", content: code }], stdin: cleanString(body.stdin, 8000), run_timeout: 8000, compile_timeout: 8000 }), signal: AbortSignal.timeout(20_000) });
    if (!r.ok) return json({ error: `Piston sandbox returned HTTP ${r.status}.`, details: (await r.text()).slice(0, 700) }, 502);
    const result = await r.json();
    return json({ stdout: result.run?.stdout || "", stderr: result.run?.stderr || "", exitCode: result.run?.code ?? null, signal: result.run?.signal ?? null, compile_output: result.compile?.output || "", language, version: result.version || version });
  } catch (error) { return json({ error: errorMessage(error) }, 500); }
});
