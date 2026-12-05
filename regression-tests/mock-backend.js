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

// A mock Lisply backend for the regression tests: a small HTTP server
// with no dependencies that answers the endpoints the wrapper calls
// (ping-lisp, tools/list, docs/list, docs/<id>, lisp-eval).  It is not
// a Lisp: lisp-eval knows (+ ...), (list ...) and (error ...) only,
// enough for harness.js.
//
// As a module:  createMockBackend({ kind, secret, secretHeader, stall,
//                                   instructions })
//               The server records what it was asked in server.requests:
//               { method, path, sentSecret } for each request.
// As a program: node mock-backend.js --kind gendl|emacs|generic
//                 [--port 19081] [--secret <s>] [--secret-header <name>]
//                 [--stall] [--instructions <text>]
//
//   kind    gendl:   tools include describe_object, gendl_messages and
//                    gendl_check; docs include topic:cad-exchange
//           emacs:   tools include lisply_search; docs include primer
//           generic: lisp_eval and ping_lisp only; docs include a
//                    primer, which must NOT make the backend Emacs
//   secret  every endpoint but the ping answers 401 unless the request
//           carries the secret in the secret header
//   stall   tools/list and docs/list never answer (probe timeout)
//   instructions
//           the text served at /lisply/instructions, the backend's own
//           guidance for MCP initialize; without it that path is a 404,
//           as on a backend that serves none
//
// The server binds 127.0.0.1 only.

const http = require('http');

const DEFAULT_SECRET_HEADER = 'X-Cyclops-Admin-Secret';

// Present in every 401 body, so a test can check that the wrapper
// never copies a refusal body into its log.
const REFUSAL_BODY_MARKER = 'mock-refusal-body-marker';
// The whole 401 body, so a test can also look for a part of it.
const REFUSAL_BODY = `Unauthorized (${REFUSAL_BODY_MARKER})`;

const tool = (name, description, properties = {}, required = []) =>
  ({ name, description, inputSchema: { type: 'object', properties, required } });

const BASE_TOOLS = [
  tool('lisp_eval', 'Evaluate Lisp code (mock)',
       { code: { type: 'string', description: 'The Lisp code to evaluate' },
         package: { type: 'string', description: 'The package to use (optional)' } },
       ['code']),
  tool('ping_lisp', 'Check that the backend is available (mock)')
];

const KIND_TOOLS = {
  gendl: [
    tool('describe_object', 'Describe an object type (mock)', { type: { type: 'string' } }, ['type']),
    tool('gendl_messages', 'List the messages of a type (mock)', { type: { type: 'string' } }),
    tool('gendl_check', 'Check references in a form (mock)', { text: { type: 'string' } })
  ],
  emacs: [
    tool('lisply_search', 'Search the indexed corpus (mock)', { query: { type: 'string' } }, ['query'])
  ],
  generic: []
};

const KIND_DOCS = {
  gendl: [
    { id: 'claude-gendl-md', description: 'Main Gendl documentation (mock)' },
    { id: 'topic:cad-exchange', description: 'Quickstart card: CAD exchange (mock)' }
  ],
  emacs: [
    { id: 'primer', description: 'The short guide to this backend (mock)' },
    { id: 'claude-md', description: 'Backend API documentation (mock)' }
  ],
  generic: [
    { id: 'primer', description: 'A primer for some other Lisp (mock)' }
  ]
};

/** The few forms harness.js sends; anything else is an error. */
function mockEval(code) {
  const text = String(code || '').trim();
  let m = /^\(\+((?:\s+-?\d+)*)\s*\)$/.exec(text);
  if (m) {
    const sum = m[1].trim().split(/\s+/).filter(Boolean).reduce((a, n) => a + Number(n), 0);
    return { success: true, result: String(sum), stdout: '' };
  }
  m = /^\(list((?:\s+-?\d+)*)\s*\)$/.exec(text);
  if (m) {
    const items = m[1].trim().split(/\s+/).filter(Boolean);
    return { success: true, result: items.length ? `(${items.join(' ')})` : 'NIL', stdout: '' };
  }
  m = /^\(error\s+"([^"]*)"\s*\)$/.exec(text);
  if (m) {
    return { success: false, error: m[1] };
  }
  return { success: false, error: 'The mock backend evaluates (+ ...), (list ...) and (error ...) only' };
}

function createMockBackend(options = {}) {
  const kind = options.kind || 'generic';
  if (!KIND_TOOLS[kind]) {
    throw new Error(`Unknown mock backend kind: ${kind}`);
  }
  const secret = options.secret || null;
  const secretHeader = (options.secretHeader || DEFAULT_SECRET_HEADER).toLowerCase();
  const stall = Boolean(options.stall);
  const instructions = options.instructions || null;
  const prefix = '/lisply';

  const send = (res, status, type, body) => {
    res.writeHead(status, { 'Content-Type': type, 'Content-Length': Buffer.byteLength(body) });
    res.end(body);
  };
  const sendJson = (res, status, object) => send(res, status, 'application/json', JSON.stringify(object));

  const requests = [];
  const server = http.createServer((req, res) => {
    const path = req.url.split('?')[0];
    requests.push({ method: req.method, path, sentSecret: Boolean(secret) && req.headers[secretHeader] === secret });

    // The ping stays open when a secret is set, as on the real backends.
    if (path === `${prefix}/ping-lisp`) {
      return send(res, 200, 'text/plain', 'pong');
    }

    if (secret && req.headers[secretHeader] !== secret) {
      return send(res, 401, 'text/plain', REFUSAL_BODY);
    }

    if (path === `${prefix}/tools/list`) {
      if (stall) return undefined;
      return sendJson(res, 200, { tools: BASE_TOOLS.concat(KIND_TOOLS[kind]) });
    }

    if (path === `${prefix}/docs/list`) {
      if (stall) return undefined;
      return sendJson(res, 200, { docs: KIND_DOCS[kind] });
    }

    if (path === `${prefix}/instructions`) {
      return instructions
        ? send(res, 200, 'text/markdown', instructions)
        : send(res, 404, 'text/plain', 'No instructions here');
    }

    if (path.startsWith(`${prefix}/docs/`)) {
      const id = decodeURIComponent(path.slice(`${prefix}/docs/`.length));
      const doc = KIND_DOCS[kind].find((d) => d.id === id);
      return doc
        ? send(res, 200, 'text/markdown', `# ${doc.id}\n\n${doc.description}\n`)
        : send(res, 404, 'text/plain', `Unknown document: ${id}`);
    }

    if (path === `${prefix}/lisp-eval` && req.method === 'POST') {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        let code;
        try { code = JSON.parse(body).code; } catch (e) { code = undefined; }
        sendJson(res, 200, code === undefined
          ? { success: false, error: 'Missing required code parameter' }
          : mockEval(code));
      });
      return undefined;
    }

    return send(res, 404, 'text/plain', `Not found: ${path}`);
  });
  server.requests = requests;
  return server;
}

/** Stop a mock backend, dropping any stalled connections. */
function closeMockBackend(server) {
  return new Promise((resolve) => {
    server.close(() => resolve());
    if (typeof server.closeAllConnections === 'function') {
      server.closeAllConnections();
    }
  });
}

module.exports = {
  createMockBackend,
  closeMockBackend,
  DEFAULT_SECRET_HEADER,
  REFUSAL_BODY,
  REFUSAL_BODY_MARKER
};

if (require.main === module) {
  const argv = process.argv.slice(2);
  const value = (flag, fallback) => {
    const i = argv.indexOf(flag);
    return i >= 0 && i + 1 < argv.length ? argv[i + 1] : fallback;
  };
  const kind = value('--kind', 'generic');
  const port = Number(value('--port', '19081'));
  const server = createMockBackend({
    kind,
    secret: value('--secret', null),
    secretHeader: value('--secret-header', DEFAULT_SECRET_HEADER),
    stall: argv.includes('--stall'),
    instructions: value('--instructions', null)
  });
  server.listen(port, '127.0.0.1', () => {
    console.error(`Mock Lisply backend (${kind}) listening on 127.0.0.1:${server.address().port}`);
  });
  const stop = () => closeMockBackend(server).then(() => process.exit(0));
  process.on('SIGINT', stop);
  process.on('SIGTERM', stop);
}
