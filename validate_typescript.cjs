#!/usr/bin/env node
// Syntax-transpile every Supabase Edge Function TypeScript file in CI.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const root = path.resolve(__dirname, '..', 'supabase', 'functions');
let count = 0;
let failed = false;
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (file.endsWith('.ts')) {
      count += 1;
      const source = fs.readFileSync(file, 'utf8');
      const result = ts.transpileModule(source, {
        compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
        reportDiagnostics: true,
      });
      const errors = (result.diagnostics || []).filter(d => d.category === ts.DiagnosticCategory.Error);
      if (errors.length) {
        failed = true;
        process.stderr.write(`\nFAIL ${path.relative(process.cwd(), file)}\n`);
        for (const error of errors) process.stderr.write(ts.flattenDiagnosticMessageText(error.messageText, '\n') + '\n');
      }
    }
  }
}
walk(root);
if (failed) process.exit(1);
process.stdout.write(`PASS TypeScript syntax transpilation: ${count} files\n`);
