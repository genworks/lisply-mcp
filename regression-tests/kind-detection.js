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
//   - that a refused tools/list is an error that gives the HTTP status
//     and no text of the response body, in the answer and in the log,
//   - that a secret from --admin-secret, LISPLY_ADMIN_SECRET or
//     --admin-secret-file rides on every request, the startup check and
//     the kind probe included,
//   - that a secret file that is missing, cannot be read or has an
//     empty first line is not fatal and gets one warning in the log,
//     which names the file and the reason and holds no secret,
//   - the precedence of the instructions: --instructions-file, then
//     LISPLY_INSTRUCTIONS, then LISPLY_INSTRUCTIONS_FILE, then the
//     backend's own (served at /lisply/instructions), then the built-in
//     default for the kind, then the generic one; and that the backend
//     is not asked when the user set any of the first three,
//   - that with no backend to reach the wrapper exits with status 1 and
//     its log names the host and port it tried.
//
// Usage: node kind-detection.js [--wrapper <path to mcp-wrapper.js>]
// Prints one block per case, then PASS or the failed checks (exit 1).

const { spawn } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createMockBackend, closeMockBackend, REFUSAL_BODY, REFUSAL_BODY_MARKER } = require('./mock-backend');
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
  'ADMIN_SECRET_FILE', 'INSTRUCTIONS', 'INSTRUCTIONS_FILE'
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

/** Start a mock backend, run BODY with its port and the server, stop it. */
async function withBackend(options, body) {
  const server = createMockBackend(options);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  try {
    return await body(server.address().port, server);
  } finally {
    await closeMockBackend(server);
  }
}

const failures = [];
function check(caseName, ok, what) {
  if (!ok) failures.push(`${caseName}: ${what}`);
}

const INSTRUCTIONS_PATH = '/lisply/instructions';

/** True when TEXT holds any 8 characters in a row of the mock's 401 body. */
function quotesRefusalBody(text) {
  for (let i = 0; i + 8 <= REFUSAL_BODY.length; i++) {
    if (String(text).includes(REFUSAL_BODY.slice(i, i + 8))) return true;
  }
  return false;
}

// The admin secret in a file, as --admin-secret-file reads it: the
// first line, the newline dropped.
const secretFile = path.join(workDir, 'admin-secret');
fs.writeFileSync(secretFile, SECRET + '\n', { mode: 0o600 });

const withSecret = { LISPLY_ADMIN_SECRET: SECRET };
const withSecretFile = ['--admin-secret-file', secretFile];

// Secret files the wrapper cannot use: one that does not exist, one
// whose first line is empty, and one that holds the secret but may not
// be read.  The last cannot be set up everywhere (the superuser reads
// any file), so its case runs only where the file really is unreadable.
const missingSecretFile = path.join(workDir, 'no-such-admin-secret');
const emptySecretFile = path.join(workDir, 'empty-admin-secret');
fs.writeFileSync(emptySecretFile, '\n', { mode: 0o600 });
const unreadableSecretFile = path.join(workDir, 'unreadable-admin-secret');
fs.writeFileSync(unreadableSecretFile, SECRET + '\n', { mode: 0o600 });
fs.chmodSync(unreadableSecretFile, 0o000);
let unreadableIsUnreadable = false;
try { fs.readFileSync(unreadableSecretFile); } catch (e) { unreadableIsUnreadable = e.code === 'EACCES'; }

// level:  the level of the log line that reports the kind.
// probes: text the line must contain when the kind is a fallback.
// sent:   the wrapper is given the secret, so every request it makes
//         (the startup check and the kind probe included) must carry it.
// secretFile: the wrapper is given a secret file it cannot use, so the
//         log must warn once, naming `path` and containing each of
//         `says`.  Without it the log must hold no such warning.
const KIND_CASES = [
  { name: 'gendl backend', backend: { kind: 'gendl' }, kind: 'gendl', level: 'INFO' },
  { name: 'emacs backend', backend: { kind: 'emacs' }, kind: 'emacs', level: 'INFO' },
  { name: 'generic backend with a primer doc', backend: { kind: 'generic' }, kind: 'generic', level: 'INFO' },
  { name: 'gendl backend, secret required, none sent', backend: { kind: 'gendl', secret: SECRET },
    kind: 'generic', level: 'WARN', probes: ['tools/list: HTTP 401', 'docs/list: HTTP 401'] },
  { name: 'gendl backend, secret in LISPLY_ADMIN_SECRET', backend: { kind: 'gendl', secret: SECRET },
    env: withSecret, sent: true, kind: 'gendl', level: 'INFO' },
  { name: 'gendl backend, secret in --admin-secret', backend: { kind: 'gendl', secret: SECRET },
    args: ['--admin-secret', SECRET], sent: true, kind: 'gendl', level: 'INFO' },
  { name: 'gendl backend, secret in --admin-secret-file', backend: { kind: 'gendl', secret: SECRET },
    args: withSecretFile, sent: true, kind: 'gendl', level: 'INFO' },
  { name: 'gendl backend, secret in LISPLY_ADMIN_SECRET_FILE', backend: { kind: 'gendl', secret: SECRET },
    env: { LISPLY_ADMIN_SECRET_FILE: secretFile }, sent: true, kind: 'gendl', level: 'INFO' },
  { name: 'gendl backend, --admin-secret-file over a wrong LISPLY_ADMIN_SECRET',
    backend: { kind: 'gendl', secret: SECRET }, args: withSecretFile,
    env: { LISPLY_ADMIN_SECRET: 'not-the-secret' }, sent: true, kind: 'gendl', level: 'INFO' },
  { name: 'emacs backend, secret required, none sent', backend: { kind: 'emacs', secret: SECRET },
    kind: 'generic', level: 'WARN', probes: ['tools/list: HTTP 401', 'docs/list: HTTP 401'] },
  { name: 'emacs backend, secret in LISPLY_ADMIN_SECRET', backend: { kind: 'emacs', secret: SECRET },
    env: withSecret, sent: true, kind: 'emacs', level: 'INFO' },
  { name: 'emacs backend, secret in --admin-secret-file', backend: { kind: 'emacs', secret: SECRET },
    args: withSecretFile, sent: true, kind: 'emacs', level: 'INFO' },
  { name: 'gendl backend, tools/list and docs/list stall', backend: { kind: 'gendl', stall: true },
    toolsList: false, kind: 'generic', level: 'WARN', probes: ['tools/list: timeout', 'docs/list: timeout'] },
  { name: 'gendl backend, --admin-secret-file names a missing file', backend: { kind: 'gendl', secret: SECRET },
    args: ['--admin-secret-file', missingSecretFile],
    secretFile: { path: missingSecretFile, says: ['cannot be read', 'ENOENT', 'sending no admin secret'] },
    kind: 'generic', level: 'WARN', probes: ['tools/list: HTTP 401', 'docs/list: HTTP 401'] },
  { name: 'gendl backend, LISPLY_ADMIN_SECRET_FILE names a missing file', backend: { kind: 'gendl', secret: SECRET },
    env: { LISPLY_ADMIN_SECRET_FILE: missingSecretFile },
    secretFile: { path: missingSecretFile, says: ['cannot be read', 'ENOENT', 'sending no admin secret'] },
    kind: 'generic', level: 'WARN', probes: ['tools/list: HTTP 401', 'docs/list: HTTP 401'] },
  { name: 'gendl backend, --admin-secret-file names a missing file, secret in LISPLY_ADMIN_SECRET',
    backend: { kind: 'gendl', secret: SECRET }, args: ['--admin-secret-file', missingSecretFile], env: withSecret,
    secretFile: { path: missingSecretFile, says: ['cannot be read', 'ENOENT', 'given directly'] },
    sent: true, kind: 'gendl', level: 'INFO' },
  { name: 'gendl backend, --admin-secret-file names a file with an empty first line',
    backend: { kind: 'gendl', secret: SECRET }, args: ['--admin-secret-file', emptySecretFile],
    secretFile: { path: emptySecretFile, says: ['empty first line', 'sending no admin secret'] },
    kind: 'generic', level: 'WARN', probes: ['tools/list: HTTP 401', 'docs/list: HTTP 401'] },
  { name: 'gendl backend, --admin-secret-file names a file that may not be read',
    skip: unreadableIsUnreadable ? null : 'this user can read a file of mode 000',
    backend: { kind: 'gendl', secret: SECRET }, args: ['--admin-secret-file', unreadableSecretFile],
    secretFile: { path: unreadableSecretFile, says: ['cannot be read', 'EACCES', 'sending no admin secret'] },
    kind: 'generic', level: 'WARN', probes: ['tools/list: HTTP 401', 'docs/list: HTTP 401'] }
];

async function runKindCase(c) {
  if (c.skip) {
    console.log(`CASE ${c.name}`);
    console.log(`  SKIPPED: ${c.skip}`);
    console.log('');
    return;
  }
  let requests = [];
  const run = await withBackend(c.backend, async (port, server) => {
    const result = await runWrapper(port, { args: c.args, env: c.env, toolsList: c.toolsList !== false });
    requests = server.requests.slice();
    return result;
  });

  const kindLines = run.log.filter((line) => /backend kind/i.test(line));
  const secretFileLines = run.log.filter((line) => line.includes('Admin secret file '));
  const kindFromInstructions = KIND_BY_FIRST_LINE[firstLine(run.instructions)] || 'unknown';
  const detected = kindLines.map((line) => /Detected backend kind from [^:]+: (\w+)/.exec(line)).find(Boolean);
  const kindFromLog = detected ? detected[1]
    : (kindLines.some((line) => /defaulted to generic/.test(line)) ? 'generic' : 'unknown');
  const withTheSecret = requests.filter((r) => r.sentSecret).length;

  console.log(`CASE ${c.name}`);
  console.log(`  kind (log / instructions): ${kindFromLog} / ${kindFromInstructions}`);
  console.log(`  instructions, first line:  ${firstLine(run.instructions)}`);
  console.log(`  get_docs id description:   ${run.getDocsIdDescription ||
    (run.toolsListError ? `(tools/list failed: ${run.toolsListError})` : '(tools/list not requested)')}`);
  if (c.backend.secret) {
    console.log(`  requests with the secret:  ${withTheSecret} of ${requests.length}`);
  }
  for (const line of secretFileLines.concat(kindLines)) console.log(`  log: ${line}`);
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

  if (c.secretFile) {
    check(c.name, secretFileLines.length === 1,
          `expected one log line about the secret file, got ${secretFileLines.length}`);
    check(c.name, secretFileLines.every((line) => line.startsWith('[WARN] ')),
          'a secret file that cannot be used should be logged at WARN');
    for (const text of [c.secretFile.path, ...c.secretFile.says]) {
      check(c.name, secretFileLines.some((line) => line.includes(text)),
            `the secret file line should contain "${text}"`);
    }
  } else {
    check(c.name, secretFileLines.length === 0, 'the log warns about a secret file that is in order');
  }

  // A backend that refuses tools/list: the error names the HTTP status
  // and quotes nothing of the refusal, and neither does the log.
  if (c.backend.secret && !c.sent && c.toolsList !== false) {
    const error = run.toolsListError;
    check(c.name, Boolean(error), 'tools/list was refused by the backend, but the wrapper reported no error');
    check(c.name, /HTTP 401/.test(error || ''), `the tools/list error should give the HTTP status: ${error}`);
    check(c.name, !quotesRefusalBody(error || ''), `the tools/list error quotes the refusal body: ${error}`);
    check(c.name, !run.log.some(quotesRefusalBody), 'the log quotes the refusal body');
  }

  if (c.sent) {
    const without = requests.filter((r) => !r.sentSecret).map((r) => r.path);
    check(c.name, without.length === 0, `sent without the secret: ${without.join(', ')}`);
    for (const wanted of ['/lisply/ping-lisp', '/lisply/tools/list']) {
      check(c.name, requests.some((r) => r.path === wanted), `the backend was never asked for ${wanted}`);
    }
  } else if (c.backend.secret) {
    check(c.name, withTheSecret === 0, 'a request carried the secret, but the wrapper was given none');
  }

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
  } else if (c.toolsList !== false && !(c.backend.secret && !c.sent)) {
    check(c.name, false, `no get_docs id description (${run.toolsListError})`);
  }
}

// The precedence of the instructions, level by level.  Each group runs
// against one backend; `asked` says whether the wrapper may ask that
// backend for its own instructions, and `source` is what the wrapper's
// log must name as the origin of the text.
async function runPrecedenceCases() {
  const flagFile = path.join(workDir, 'flag-instructions.txt');
  const envFile = path.join(workDir, 'env-instructions.txt');
  fs.writeFileSync(flagFile, 'FROM --instructions-file\n');
  fs.writeFileSync(envFile, 'FROM LISPLY_INSTRUCTIONS_FILE\n');
  const flag = ['--instructions-file', flagFile];
  const missingFlag = ['--instructions-file', path.join(workDir, 'no-such-file.txt')];
  const envText = { LISPLY_INSTRUCTIONS: 'FROM LISPLY_INSTRUCTIONS' };
  const envPath = { LISPLY_INSTRUCTIONS_FILE: envFile };
  const unprefixed = { INSTRUCTIONS: 'FROM INSTRUCTIONS', INSTRUCTIONS_FILE: envFile };
  const served = 'FROM THE BACKEND\n- its second line';
  const gendlDefault = firstLine(defaults.GENDL_DEFAULT_INSTRUCTIONS);
  const emacsDefault = firstLine(defaults.EMACS_DEFAULT_INSTRUCTIONS);
  const genericDefault = firstLine(defaults.GENERIC_DEFAULT_INSTRUCTIONS);

  const groups = [
    { backend: 'a Gendl backend that serves its own instructions',
      options: { kind: 'gendl', instructions: served },
      cases: [
        { name: '--instructions-file + LISPLY_INSTRUCTIONS + LISPLY_INSTRUCTIONS_FILE', args: flag,
          env: { ...envText, ...envPath }, expect: 'FROM --instructions-file',
          source: '--instructions-file', asked: false },
        { name: 'LISPLY_INSTRUCTIONS + LISPLY_INSTRUCTIONS_FILE', env: { ...envText, ...envPath },
          expect: 'FROM LISPLY_INSTRUCTIONS', source: 'LISPLY_INSTRUCTIONS', asked: false },
        { name: 'LISPLY_INSTRUCTIONS_FILE only', env: envPath,
          expect: 'FROM LISPLY_INSTRUCTIONS_FILE', source: 'LISPLY_INSTRUCTIONS_FILE', asked: false },
        { name: 'nothing set', expect: 'FROM THE BACKEND', whole: served, source: 'the backend', asked: true },
        { name: 'unprefixed INSTRUCTIONS + INSTRUCTIONS_FILE (not read)', env: unprefixed,
          expect: 'FROM THE BACKEND', source: 'the backend', asked: true },
        { name: '--instructions-file names a missing file', args: missingFlag,
          expect: 'FROM THE BACKEND', source: 'the backend', asked: true }
      ] },
    { backend: 'a Gendl backend that serves none',
      options: { kind: 'gendl' },
      cases: [
        { name: '--instructions-file + LISPLY_INSTRUCTIONS + LISPLY_INSTRUCTIONS_FILE', args: flag,
          env: { ...envText, ...envPath }, expect: 'FROM --instructions-file',
          source: '--instructions-file', asked: false },
        { name: 'LISPLY_INSTRUCTIONS_FILE only', env: envPath,
          expect: 'FROM LISPLY_INSTRUCTIONS_FILE', source: 'LISPLY_INSTRUCTIONS_FILE', asked: false },
        { name: 'nothing set', expect: gendlDefault, source: 'the built-in Gendl default', asked: true },
        { name: 'unprefixed INSTRUCTIONS + INSTRUCTIONS_FILE (not read)', env: unprefixed,
          expect: gendlDefault, source: 'the built-in Gendl default', asked: true }
      ] },
    { backend: 'an Emacs backend that serves none',
      options: { kind: 'emacs' },
      cases: [
        { name: 'nothing set', expect: emacsDefault, source: 'the built-in Emacs default', asked: true }
      ] },
    { backend: 'a backend of no known kind that serves none',
      options: { kind: 'generic' },
      cases: [
        { name: 'nothing set', expect: genericDefault, source: 'the built-in generic default', asked: true }
      ] },
    { backend: 'a Gendl backend that serves its own instructions and requires a secret',
      options: { kind: 'gendl', instructions: served, secret: SECRET },
      cases: [
        { name: 'secret in --admin-secret-file', args: withSecretFile,
          expect: 'FROM THE BACKEND', source: 'the backend', asked: true, sent: true },
        { name: 'no secret sent', expect: genericDefault, source: 'the built-in generic default',
          asked: true, sent: false }
      ] }
  ];

  for (const group of groups) {
    await withBackend(group.options, async (port, server) => {
      for (const c of group.cases) {
        server.requests.length = 0;
        const run = await runWrapper(port, { args: c.args, env: c.env, toolsList: false });
        const asks = server.requests.filter((r) => r.path === INSTRUCTIONS_PATH);
        const sourceLine = run.log.find((line) => /instructions from /.test(line));
        const name = `instructions, ${group.backend}: ${c.name}`;

        console.log(`CASE ${name}`);
        console.log(`  instructions, first line:  ${firstLine(run.instructions)}`);
        console.log(`  backend asked for its own: ${asks.length ? 'yes' : 'no'}`);
        console.log(`  log: ${sourceLine || '(no line names the source)'}`);
        console.log('');

        check(name, firstLine(run.instructions) === c.expect,
              `got "${firstLine(run.instructions)}", expected "${c.expect}"`);
        if (c.whole) {
          check(name, run.instructions === c.whole, 'the backend\'s instructions did not arrive whole');
        }
        check(name, Boolean(sourceLine) && sourceLine.endsWith(`(instructions from ${c.source})`),
              `the log should say the instructions are from ${c.source}`);
        check(name, asks.length === (c.asked ? 1 : 0),
              c.asked ? `the backend was asked for its instructions ${asks.length} times, expected once`
                : 'the backend was asked for its instructions although the user set them');
        if (c.sent === true) {
          check(name, asks.every((r) => r.sentSecret), 'the request for instructions went without the secret');
        }
        check(name, !run.log.some((line) => line.includes(SECRET)), 'the admin secret is in the log');
        check(name, !run.log.some((line) => line.includes(REFUSAL_BODY_MARKER)), 'a refusal body is in the log');
      }
    });
  }
}

// With no backend to reach, the wrapper exits with status 1 and says
// where it looked.  A host other than the loopback address is reached
// on --http-port, not on --http-host-port; 127.0.0.2 is such a host
// that never leaves this machine.
async function runUnreachableCase() {
  const name = 'no backend at a host other than the loopback address';
  const closedPort = await withBackend({}, async (port) => port);   // was free a moment ago
  const otherPort = closedPort === 9081 ? 9082 : 9081;
  const tried = `127.0.0.2:${closedPort}`;
  const { status, log } = await new Promise((resolve, reject) => {
    const child = spawn('node', [
      wrapperPath, '--backend-host', '127.0.0.2', '--http-port', String(closedPort),
      '--http-host-port', String(otherPort), '--log-file', path.join(workDir, 'wrapper.log')
    ], { stdio: ['ignore', 'ignore', 'pipe'], env: cleanEnv({}) });
    let err = '';
    const timer = setTimeout(() => { child.kill(); reject(new Error('timeout waiting for the wrapper to exit')); }, 30000);
    child.stderr.on('data', (d) => { err += d.toString(); });
    child.on('error', (e) => { clearTimeout(timer); reject(e); });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ status: code, log: err.split('\n').filter(Boolean)
        .map((line) => line.replace(/^\[MCP-WRAPPER\] \[[^\]]*\] /, '')) });
    });
  });
  const expected = log.filter((line) => line.includes('Expected backend at'));

  console.log(`CASE ${name}`);
  console.log(`  exit status: ${status}`);
  console.log(`  address given: ${tried}`);
  for (const line of expected) console.log(`  log: ${line}`);
  console.log('');

  check(name, status === 1, `exit status ${status}, expected 1`);
  check(name, expected.length === 1 && expected[0] === `[ERROR] Expected backend at: ${tried}`,
        `the log should say "Expected backend at: ${tried}"`);
}

(async () => {
  for (const c of KIND_CASES) await runKindCase(c);
  await runPrecedenceCases();
  await runUnreachableCase();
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
