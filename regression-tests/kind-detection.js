#!/usr/bin/env node
/*
 * Copyright © 2026 Genworks International
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as
 * published by the Free Software Foundation, either version 3 of the
 * License, or (at your option) any later version.  Distributed WITHOUT
 * ANY WARRANTY; see <https://www.gnu.org/licenses/agpl-3.0.html>.
 */

// Regression test for backend-kind detection and for the precedence of
// the MCP initialize instructions.  Needs no live backend: it starts
// mock-backend.js on a loopback port for each case, spawns the wrapper
// against it, speaks MCP over stdio, and checks
//   - the detected kind (from the wrapper's log and its instructions),
//   - the get_docs id description the wrapper advertises,
//   - the log line that reports the kind probe, and that neither the
//     admin secret nor a refusal body reaches the log,
//   - --instructions-file over LISPLY_INSTRUCTIONS over
//     LISPLY_INSTRUCTIONS_FILE over the built-in default.
//
// Usage: node kind-detection.js [--wrapper <path to mcp-wrapper.js>]
// Prints one block per case, then PASS or the failed checks (exit 1).

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMockBackend, closeMockBackend, REFUSAL_BODY_MARKER } = require('./mock-backend');
require('../scripts/handlers');   // load order: index.js first, as the wrapper does
const defaults = require('../scripts/handlers/initialize');

const wrapperArg = process.argv.indexOf('--wrapper');
const wrapperPath = wrapperArg >= 0
  ? path.resolve(process.argv[wrapperArg + 1])
  : path.join(__dirname, '..', 'scripts', 'mcp-wrapper.js');

const SECRET = 'mock-admin-secret-0123456789';

const firstLine = (text) => String(text || '').split('\n')[0];
const KIND_BY_FIRST_LINE = {
  [firstLine(defaults.GENDL_DEFAULT_INSTRUCTIONS)]: 'gendl',
  [firstLine(defaults.EMACS_DEFAULT_INSTRUCTIONS)]: 'emacs',
  [firstLine(defaults.GENERIC_DEFAULT_INSTRUCTIONS)]: 'generic'
};

// Settings the wrapper reads from the environment (lib/config.js); the
// test removes them so a developer's shell cannot change the outcome.
const WRAPPER_ENV_NAMES = [
  'BACKEND_HOST', 'HTTP_PORT', 'HTTP_HOST_PORT', 'SWANK_PORT', 'SWANK_HOST_PORT',
  'ENDPOINT_PREFIX', 'LISP_EVAL_ENDPOINT', 'HTTP_REQUEST_ENDPOINT', 'PING_ENDPOINT',
  'SERVER_NAME', 'EVAL_TIMEOUT', 'REQUEST_TIMEOUT_MS', 'LOG_FILE', 'DEBUG_MODE',
  'TRUST_AS_SANDBOX', 'SANDBOX_NOTE', 'ADMIN_SECRET', 'ADMIN_SECRET_HEADER',
  'INSTRUCTIONS', 'INSTRUCTIONS_FILE'
];

function cleanEnv(extra) {
  const env = { ...process.env };
  for (const name of Object.keys(env)) {
    if (name.startsWith('LISPLY_') || WRAPPER_ENV_NAMES.includes(name)) delete env[name];
  }
  return { ...env, ...extra };
}

const workDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lisply-kind-detection-'));

/**
 * Run the wrapper against a backend on PORT: initialize, then (unless
 * toolsList is false) tools/list.  Resolves with the instructions, the
 * get_docs id description and the wrapper's log lines.
 */
function runWrapper(port, { args = [], env = {}, toolsList = true } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn('node', [
      wrapperPath, '--backend-host', '127.0.0.1', '--http-host-port', String(port),
      '--log-file', path.join(workDir, 'wrapper.log'), ...args
    ], { stdio: ['pipe', 'pipe', 'pipe'], env: cleanEnv(env) });

    const run = { instructions: null, getDocsIdDescription: null, toolsListError: null, log: [] };
    let out = '';
    let err = '';
    const timer = setTimeout(() => {
      child.kill();
      reject(new Error('timeout waiting for the wrapper'));
    }, 30000);

    const finish = () => child.stdin.end();   // the wrapper exits when stdin closes

    child.stdout.on('data', (d) => {
      out += d.toString();
      let idx;
      while ((idx = out.indexOf('\n')) >= 0) {
        const line = out.slice(0, idx).trim();
        out = out.slice(idx + 1);
        let msg;
        try { msg = JSON.parse(line); } catch (e) { continue; }
        if (msg.id === 1) {
          run.instructions = msg.result && msg.result.instructions;
          if (!toolsList) finish();
        } else if (msg.id === 2) {
          if (msg.error) {
            run.toolsListError = msg.error.message;
          } else {
            const getDocs = msg.result.tools.find((t) => t.name === 'get_docs' || t.name.endsWith('__get_docs'));
            run.getDocsIdDescription = getDocs && getDocs.inputSchema.properties.id.description;
          }
          finish();
        }
      }
    });
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', () => {
      clearTimeout(timer);
      // "[MCP-WRAPPER] [<timestamp>] [LEVEL] message" -> "[LEVEL] message"
      run.log = err.split('\n').filter(Boolean)
        .map((line) => line.replace(/^\[MCP-WRAPPER\] \[[^\]]*\] /, ''));
      if (run.instructions === null) {
        reject(new Error('the wrapper exited without answering initialize:\n' + err));
      } else {
        resolve(run);
      }
    });

    const send = (id, method, params) =>
      child.stdin.write(JSON.stringify({ jsonrpc: '2.0', id, method, params }) + '\n');
    send(1, 'initialize', { protocolVersion: '2024-11-05', capabilities: {},
                            clientInfo: { name: 'lisply-kind-detection', version: '0.1' } });
    if (toolsList) send(2, 'tools/list', {});
  });
}

async function withBackend(options, body) {
  const server = createMockBackend(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await body(server.address().port);
  } finally {
    await closeMockBackend(server);
  }
}

const failures = [];
function check(caseName, ok, what) {
  if (!ok) failures.push(`${caseName}: ${what}`);
}

const withSecret = { LISPLY_ADMIN_SECRET: SECRET };

// level: the level of the log line that reports the kind.
// probes: text the line must contain when the kind is a fallback.
const KIND_CASES = [
  { name: 'gendl backend', backend: { kind: 'gendl' }, kind: 'gendl', level: 'INFO' },
  { name: 'emacs backend', backend: { kind: 'emacs' }, kind: 'emacs', level: 'INFO' },
  { name: 'generic backend with a primer doc', backend: { kind: 'generic' }, kind: 'generic', level: 'INFO' },
  { name: 'gendl backend, secret required, none sent', backend: { kind: 'gendl', secret: SECRET },
    kind: 'generic', level: 'WARN', probes: ['tools/list: HTTP 401', 'docs/list: HTTP 401'] },
  { name: 'gendl backend, secret required and sent', backend: { kind: 'gendl', secret: SECRET },
    env: withSecret, kind: 'gendl', level: 'INFO' },
  { name: 'emacs backend, secret required, none sent', backend: { kind: 'emacs', secret: SECRET },
    kind: 'generic', level: 'WARN', probes: ['tools/list: HTTP 401', 'docs/list: HTTP 401'] },
  { name: 'emacs backend, secret required and sent', backend: { kind: 'emacs', secret: SECRET },
    env: withSecret, kind: 'emacs', level: 'INFO' },
  { name: 'gendl backend, tools/list and docs/list stall', backend: { kind: 'gendl', stall: true },
    toolsList: false, kind: 'generic', level: 'WARN', probes: ['tools/list: timeout', 'docs/list: timeout'] }
];

async function runKindCase(c) {
  const run = await withBackend(c.backend, (port) =>
    runWrapper(port, { env: c.env, toolsList: c.toolsList !== false }));

  const kindLines = run.log.filter((line) => /backend kind/i.test(line));
  const kindFromInstructions = KIND_BY_FIRST_LINE[firstLine(run.instructions)] || 'unknown';
  const detected = kindLines.map((line) => /Detected backend kind from [^:]+: (\w+)/.exec(line)).find(Boolean);
  const kindFromLog = detected ? detected[1]
    : (kindLines.some((line) => /defaulted to generic/.test(line)) ? 'generic' : 'unknown');

  console.log(`CASE ${c.name}`);
  console.log(`  kind (log / instructions): ${kindFromLog} / ${kindFromInstructions}`);
  console.log(`  instructions, first line:  ${firstLine(run.instructions)}`);
  console.log(`  get_docs id description:   ${run.getDocsIdDescription ||
    (run.toolsListError ? `(tools/list failed: ${run.toolsListError})` : '(tools/list not requested)')}`);
  for (const line of kindLines) console.log(`  log: ${line}`);
  console.log('');

  check(c.name, kindFromLog === c.kind, `kind in the log is ${kindFromLog}, expected ${c.kind}`);
  check(c.name, kindFromInstructions === c.kind,
        `instructions are the ${kindFromInstructions} default, expected ${c.kind}`);
  check(c.name, kindLines.length === 1, `expected one log line about the kind, got ${kindLines.length}`);
  check(c.name, kindLines.every((line) => line.startsWith(`[${c.level}] `)),
        `the kind should be logged at ${c.level}`);
  for (const text of c.probes || []) {
    check(c.name, kindLines.some((line) => line.includes(text)), `the kind line should report "${text}"`);
  }
  check(c.name, !run.log.some((line) => line.includes(SECRET)), 'the admin secret is in the log');
  check(c.name, !kindLines.some((line) => line.includes(REFUSAL_BODY_MARKER)),
        'a refusal body is in the kind line');

  const description = run.getDocsIdDescription;
  if (description) {
    if (c.kind === 'gendl') {
      check(c.name, description.includes('topic:cad-exchange'), 'get_docs should offer the Gendl doc ids');
    } else {
      check(c.name, !/topic:|ref:/.test(description), 'get_docs offers Gendl doc ids to a non-Gendl backend');
    }
    if (c.kind === 'generic') {
      check(c.name, !description.includes('primer'), 'get_docs offers the primer to a generic backend');
    }
  } else if (c.toolsList !== false && !(c.backend.secret && !c.env)) {
    check(c.name, false, `no get_docs id description (${run.toolsListError})`);
  }
}

async function runPrecedenceCases() {
  const flagFile = path.join(workDir, 'flag-instructions.txt');
  const envFile = path.join(workDir, 'env-instructions.txt');
  fs.writeFileSync(flagFile, 'FROM --instructions-file\n');
  fs.writeFileSync(envFile, 'FROM LISPLY_INSTRUCTIONS_FILE\n');
  const flag = ['--instructions-file', flagFile];
  const envText = { LISPLY_INSTRUCTIONS: 'FROM LISPLY_INSTRUCTIONS' };
  const envPath = { LISPLY_INSTRUCTIONS_FILE: envFile };
  const gendlDefault = firstLine(defaults.GENDL_DEFAULT_INSTRUCTIONS);

  const cases = [
    { name: 'flag + LISPLY_INSTRUCTIONS + LISPLY_INSTRUCTIONS_FILE', args: flag,
      env: { ...envText, ...envPath }, expect: 'FROM --instructions-file' },
    { name: 'LISPLY_INSTRUCTIONS + LISPLY_INSTRUCTIONS_FILE', env: { ...envText, ...envPath },
      expect: 'FROM LISPLY_INSTRUCTIONS' },
    { name: 'LISPLY_INSTRUCTIONS_FILE only', env: envPath, expect: 'FROM LISPLY_INSTRUCTIONS_FILE' },
    { name: 'unprefixed INSTRUCTIONS + INSTRUCTIONS_FILE (not read)',
      env: { INSTRUCTIONS: 'FROM INSTRUCTIONS', INSTRUCTIONS_FILE: envFile }, expect: gendlDefault },
    { name: 'nothing set (built-in default for a Gendl backend)', expect: gendlDefault }
  ];

  await withBackend({ kind: 'gendl' }, async (port) => {
    for (const c of cases) {
      const run = await runWrapper(port, { args: c.args, env: c.env, toolsList: false });
      const name = `instructions: ${c.name}`;
      console.log(`CASE ${name}`);
      console.log(`  instructions, first line:  ${firstLine(run.instructions)}`);
      console.log('');
      check(name, firstLine(run.instructions) === c.expect,
            `got "${firstLine(run.instructions)}", expected "${c.expect}"`);
    }
  });
}

(async () => {
  for (const c of KIND_CASES) await runKindCase(c);
  await runPrecedenceCases();
})().then(() => {
  fs.rmSync(workDir, { recursive: true, force: true });
  if (failures.length) {
    console.log(`FAIL: ${failures.length} check(s)`);
    for (const failure of failures) console.log(`  ${failure}`);
    process.exit(1);
  }
  console.log('PASS');
  process.exit(0);
}).catch((e) => {
  fs.rmSync(workDir, { recursive: true, force: true });
  console.error('KIND-DETECTION FAIL: ' + e.message);
  process.exit(1);
});
