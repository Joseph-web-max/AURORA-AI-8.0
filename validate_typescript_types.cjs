#!/usr/bin/env node
// Type-check Supabase Edge Function sources using the installed TypeScript compiler.
// Deno and the pinned remote Supabase SDK are represented by minimal ambient declarations.
const fs = require('node:fs');
const path = require('node:path');
const ts = require('typescript');
const project = path.resolve(__dirname, '..');
const root = path.join(project, 'supabase', 'functions');
const files = [];
function walk(dir) {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const file = path.join(dir, entry.name);
    if (entry.isDirectory()) walk(file);
    else if (file.endsWith('.ts')) files.push(file);
  }
}
walk(root);
const globals = path.join(__dirname, 'deno-globals.d.ts');
const options = {
  noEmit: true,
  skipLibCheck: true,
  target: ts.ScriptTarget.ES2022,
  module: ts.ModuleKind.ESNext,
  moduleResolution: ts.ModuleResolutionKind.Bundler,
  allowImportingTsExtensions: true,
  lib: ['lib.es2022.d.ts', 'lib.dom.d.ts'],
  strict: false,
};
const program = ts.createProgram([globals, ...files], options);
const diagnostics = ts.getPreEmitDiagnostics(program);
if (diagnostics.length) {
  process.stderr.write(ts.formatDiagnosticsWithColorAndContext(diagnostics, {
    getCurrentDirectory: () => project,
    getCanonicalFileName: f => f,
    getNewLine: () => '\n',
  }));
  process.exit(1);
}
process.stdout.write(`PASS TypeScript type check: ${files.length} Edge Function files\n`);
