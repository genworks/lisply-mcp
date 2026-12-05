/*
 * Copyright © 2026 Gornskew Enterprises
 *
 * This program is free software: you can redistribute it and/or modify
 * it under the terms of the GNU Affero General Public License as
 * published by the Free Software Foundation, either version 3 of the
 * License, or (at your option) any later version.  Distributed WITHOUT
 * ANY WARRANTY; see <https://www.gnu.org/licenses/agpl-3.0.html>.
 */

/**
 * server.js
 *
 * HTTP client and MCP server implementation.
 * No container management - just protocol handling.
 *
 * Resilience notes (2026-07-26):
 * - All backend requests go through a dedicated keep-alive Agent
 *   (backendAgent).  On ANY request failure (socket error, idle
 *   timeout, or watchdog) the agent is destroyed and re-created, so
 *   dead pooled sockets are never reused after a backend restart.
 * - Every request carries a wall-clock watchdog independent of
 *   socket events, guaranteeing a JSON-RPC response reaches the
 *   client even when socket-level timeouts fail to fire (observed
 *   after container restarts: client waits its full timeout, e.g.
 *   240s on Claude Desktop).  Hard-capped at HARD_DEADLINE_MS.
 * - A once-guard prevents double callbacks (previously possible:
 *   req.destroy() after timeout also emitted 'error').
 */

const fs = require('fs');
const http = require('http');
const readline = require('readline');

/** Absolute per-request wall-clock ceiling (fail-fast bound). */
const HARD_DEADLINE_MS = 60000;

/** Dedicated agent for backend connections (resettable). */
let backendAgent = createBackendAgent();

/** Optional admin auth header injected on every backend request.
 *  Set from config by configureAdminAuth; null means "no header". */
let adminHeaderName = null;
let adminSecret = null;
/** Or a file whose first line is the secret, re-read when its mtime
 *  changes (config ADMIN_SECRET_FILE); it wins over adminSecret. */
let adminSecretFile = null;
let adminSecretCache = { mtimeMs: null, value: null };
/** The logger for a secret file that cannot be used, and the problem
 *  last reported, so that one cause is logged once and not again with
 *  every request. */
let adminLogger = null;
let adminSecretFileProblem = null;

/** Why a file could not be read, in words, by error code. */
const READ_FAILURES = {
  ENOENT: 'no such file',
  EACCES: 'permission denied',
  EISDIR: 'it is a directory'
};

/**
 * Log a change in the state of the admin secret file: a warning when it
 * cannot be used (PROBLEM says why; HAVE_FALLBACK, that a secret given
 * directly goes out in its place), a line when it can be used again.
 * The text names the path and the reason, never anything read from the
 * file.
 */
function reportAdminSecretFile(problem, haveFallback) {
  if (!adminLogger || problem === adminSecretFileProblem) return;
  const hadProblem = Boolean(adminSecretFileProblem);
  adminSecretFileProblem = problem;
  if (problem) {
    adminLogger.warn(`Admin secret file ${adminSecretFile} ${problem}; ` + (haveFallback
      ? 'sending the admin secret given directly (--admin-secret or LISPLY_ADMIN_SECRET) instead'
      : 'sending no admin secret, so a backend that requires one will refuse the requests'));
  } else if (hadProblem) {
    adminLogger.info(`Admin secret file ${adminSecretFile} can be read again`);
  }
}

/** The admin secret to send now, or null for none. */
function currentAdminSecret() {
  if (!adminSecretFile) return adminSecret;
  try {
    const st = fs.statSync(adminSecretFile);
    if (st.mtimeMs !== adminSecretCache.mtimeMs) {
      const first = fs.readFileSync(adminSecretFile, 'utf8').split(/\r?\n/)[0].trim();
      adminSecretCache = { mtimeMs: st.mtimeMs, value: first || null };
    }
    reportAdminSecretFile(adminSecretCache.value ? null : 'has an empty first line', false);
    return adminSecretCache.value;
  } catch (e) {
    // Unreadable is not fatal: send what we have, if anything, and say
    // so in the log.  The reason is the error code, never free text.
    const why = READ_FAILURES[e.code] ? `${READ_FAILURES[e.code]}, ${e.code}` : (e.code || 'unknown error');
    reportAdminSecretFile(`cannot be read (${why})`, Boolean(adminSecret));
    return adminSecret;
  }
}

function createBackendAgent() {
  return new http.Agent({ keepAlive: true, maxSockets: 8 });
}

/**
 * Tear down all pooled/keep-alive backend sockets and start fresh.
 * Called on any request failure so a restarted backend gets a
 * brand-new connection instead of stale dead state.
 */
function resetBackendAgent(logger, reason) {
  try { backendAgent.destroy(); } catch (e) { /* ignore */ }
  backendAgent = createBackendAgent();
  if (logger) {
    logger.warn(`Backend HTTP agent reset (${reason}); next request opens a fresh connection`);
  }
}

/**
 * Determine the hostname and port for backend connection
 */
function getBackendConnectionInfo(config, logger) {
  const hostname = config.BACKEND_HOST;

  // If connecting to localhost, use host port; otherwise use internal port
  const isLocalhost = hostname === 'localhost' || hostname === '127.0.0.1';
  const port = isLocalhost ? config.HTTP_HOST_PORT : config.HTTP_PORT;

  logger.debug(`Backend connection: ${hostname}:${port} (localhost=${isLocalhost})`);
  return { hostname, port };
}

/**
 * The admin auth header to send now, as a headers object ({} for none):
 * the same secret every other backend request carries, whether it came
 * from --admin-secret or from --admin-secret-file.  Needs
 * configureAdminAuth to have run.
 */
function adminHeaders() {
  const secretNow = currentAdminSecret();
  return secretNow && adminHeaderName ? { [adminHeaderName]: secretNow } : {};
}

/**
 * GET a backend path for the kind probe.  Always resolves: with
 * { statusCode, body } when the backend answered, or with { failure }
 * (a short phrase for the log) when it did not.
 */
function probeHttpGet(hostname, port, path, timeoutMs = 2000) {
  return new Promise((resolve) => {
    const req = http.request({
      hostname,
      port,
      path,
      method: 'GET',
      headers: adminHeaders(),
      timeout: timeoutMs
    }, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => resolve({ statusCode: res.statusCode, body }));
    });
    req.on('timeout', () => {
      try { req.destroy(); } catch (e) { /* ignore */ }
      resolve({ failure: `timeout after ${timeoutMs}ms` });
    });
    // Report the error code only: an error message is free text.
    req.on('error', (error) => resolve({ failure: `request error ${error.code || 'unknown'}` }));
    req.end();
  });
}

/**
 * How a kind probe that identified nothing went, for the log: the HTTP
 * status or the failure, never a response body or a header value
 * (either could hold a secret).
 */
function describeProbe(name, res, note) {
  if (res.failure) return `${name}: ${res.failure}`;
  if (res.statusCode !== 200) return `${name}: HTTP ${res.statusCode}`;
  return `${name}: HTTP 200, ${note}`;
}

function detectKindFromPing(pingBody) {
  if (!pingBody) return null;
  const trimmed = String(pingBody).trim();
  if (!trimmed) return null;
  try {
    const parsed = JSON.parse(trimmed);
    const marker = String(parsed.backend || parsed.kind || parsed.type || '').toLowerCase();
    if (/gendl|\bgdl\b/.test(marker) || parsed.capabilities?.gendl === true) return 'gendl';
    if (/emacs|readymacs/.test(marker) || parsed.capabilities?.emacs === true) return 'emacs';
  } catch (e) {
    const lower = trimmed.toLowerCase();
    if (/(?:gendl|\bgdl\b)/.test(lower)) return 'gendl';
    if (/(?:emacs|readymacs)/.test(lower)) return 'emacs';
  }
  return null;
}

async function probeBackendKind(config, logger, pingBody = '') {
  const fromPing = detectKindFromPing(pingBody);
  if (fromPing) {
    config.BACKEND_KIND = fromPing;
    logger.info(`Detected backend kind from ping: ${fromPing}`);
    return fromPing;
  }

  const { hostname, port } = getBackendConnectionInfo(config, logger);

  // What each probe that identified nothing reported, and whether one
  // of them failed (as opposed to answering without a known marker).
  const outcomes = [];
  let probeFailed = false;

  const toolsRes = await probeHttpGet(hostname, port, `${config.BASE_PATH}/tools/list`);
  let tools = null;
  if (toolsRes.statusCode === 200 && toolsRes.body) {
    try {
      const toolsJson = JSON.parse(toolsRes.body);
      if (Array.isArray(toolsJson.tools)) tools = toolsJson.tools;
    } catch (e) { /* not JSON: reported below, then try docs/list */ }
  }
  if (tools) {
    if (tools.some(t => t && ['describe_object', 'gendl_messages', 'gendl_check'].includes(t.name))) {
      config.BACKEND_KIND = 'gendl';
      logger.info('Detected backend kind from tools/list: gendl');
      return 'gendl';
    }
    if (tools.some(t => t && t.name === 'lisply_search')) {
      config.BACKEND_KIND = 'emacs';
      logger.info('Detected backend kind from tools/list: emacs');
      return 'emacs';
    }
    outcomes.push(describeProbe('tools/list', toolsRes, 'no Gendl or Emacs tool'));
  } else {
    probeFailed = true;
    outcomes.push(describeProbe('tools/list', toolsRes, 'no tool list in the body'));
  }

  const docsRes = await probeHttpGet(hostname, port, `${config.BASE_PATH}/docs/list`);
  if (docsRes.statusCode === 200 && docsRes.body) {
    const body = docsRes.body;
    if (body.includes('topic:cad-exchange') || body.includes('claude-gendl-md')) {
      config.BACKEND_KIND = 'gendl';
      logger.info('Detected backend kind from docs/list: gendl');
      return 'gendl';
    }
    // No Emacs rule here: the document ids an Emacs backend lists (a
    // "primer" among them) are not peculiar to Emacs.  An Emacs backend
    // is recognized by its lisply_search tool, above.
    outcomes.push(describeProbe('docs/list', docsRes, 'no Gendl document'));
  } else if (docsRes.statusCode === 404) {
    // docs/list is optional; a backend without one has not failed.
    outcomes.push(describeProbe('docs/list', docsRes));
  } else {
    probeFailed = true;
    outcomes.push(describeProbe('docs/list', docsRes, 'empty body'));
  }

  config.BACKEND_KIND = 'generic';
  if (probeFailed) {
    const refused = [toolsRes, docsRes].some(r => r.statusCode === 401 || r.statusCode === 403);
    const hint = !refused ? ''
      : (currentAdminSecret()
          ? ' The backend refused the admin secret it was sent; check LISPLY_ADMIN_SECRET or LISPLY_ADMIN_SECRET_FILE, and LISPLY_ADMIN_SECRET_HEADER.'
          : ' The backend may require an admin secret (LISPLY_ADMIN_SECRET or LISPLY_ADMIN_SECRET_FILE).');
    logger.warn(`Backend kind defaulted to generic: could not identify the backend (${outcomes.join('; ')}). ` +
                `A Gendl or Emacs backend gets the generic instructions in this state.${hint}`);
  } else {
    logger.info(`Backend kind defaulted to generic (${outcomes.join('; ')})`);
  }
  return 'generic';
}

/**
 * Check if backend service is available via HTTP ping
 */
function checkBackendAvailability(config, logger) {
  return new Promise((resolve) => {
    const { hostname, port } = getBackendConnectionInfo(config, logger);

    logger.info(`Checking backend at ${hostname}:${port}${config.PING_ENDPOINT}`);

    const options = {
      hostname,
      port,
      path: config.PING_ENDPOINT,
      method: 'GET',
      // the admin header too: a backend that requires it answers 403 without
      headers: adminHeaders(),
      timeout: 5000
    };

    const req = http.request(options, (res) => {
      let body = '';
      res.on('data', chunk => body += chunk);
      res.on('end', () => {
        if (res.statusCode === 200 && body.length > 0) {
          logger.info(`Backend available. Response: ${body.trim()}`);
          probeBackendKind(config, logger, body)
            .catch((error) => {
              config.BACKEND_KIND = config.BACKEND_KIND || 'generic';
              logger.warn(`Backend kind probe failed (${error.code || error.name || 'error'}); using ${config.BACKEND_KIND}`);
            })
            .finally(() => resolve(true));
        } else {
          logger.warn(`Backend ping failed. Status: ${res.statusCode}`);
          resolve(false);
        }
      });
    });

    req.on('timeout', () => {
      logger.warn('Backend ping timed out');
      req.destroy();
      resolve(false);
    });

    req.on('error', (error) => {
      logger.warn(`Backend ping error: ${error.message}`);
      resolve(false);
    });

    req.end();
  });
}

/**
 * Make HTTP request to backend.
 *
 * Guarantees exactly one callback invocation, within
 * min(max(timeoutMs + 5000, 15000), HARD_DEADLINE_MS) wall-clock
 * time, regardless of socket behavior.  On any failure the backend
 * agent is reset so the next request re-establishes the connection.
 */
function makeHttpRequest(options, body, callback, logPrefix, logger) {
  const prefix = logPrefix ? `[${logPrefix}] ` : '';
  const timeoutMs = Number.isFinite(options.timeoutMs) ? options.timeoutMs : 10000;
  const hardMs = Math.min(Math.max(timeoutMs + 5000, 15000), HARD_DEADLINE_MS);

  logger.debug(`${prefix}${options.method} http://${options.hostname}:${options.port}${options.path} (idle ${timeoutMs}ms, hard ${hardMs}ms)`);
  if (body) {
    logger.debug(`${prefix}Body: ${body.substring(0, 200)}${body.length > 200 ? '...' : ''}`);
  }

  let finished = false;
  let watchdog = null;

  function finish(error, result) {
    if (finished) return;
    finished = true;
    if (watchdog) { clearTimeout(watchdog); watchdog = null; }
    callback(error, result);
  }

  // Inject the admin auth header (e.g. for a gated Cyclops) on every
  // backend request, including redirect hand-offs, without each handler
  // needing to know about it.
  const secretNow = currentAdminSecret();
  if (secretNow) {
    options = { ...options,
                headers: { ...(options.headers || {}), [adminHeaderName]: secretNow } };
  }
  const req = http.request({ ...options, agent: backendAgent, timeout: timeoutMs }, (res) => {
    let data = '';

    res.on('data', chunk => data += chunk);

    res.on('end', () => {
      logger.debug(`${prefix}Response: ${res.statusCode}, ${data.substring(0, 200)}${data.length > 200 ? '...' : ''}`);

      // Follow redirects (hand off to a fresh request with its own watchdog)
      if ([301, 302, 303, 307, 308].includes(res.statusCode) && res.headers.location) {
        if (finished) return;
        finished = true;
        if (watchdog) { clearTimeout(watchdog); watchdog = null; }
        logger.info(`${prefix}Following redirect to: ${res.headers.location}`);
        const redirectOptions = { ...options, path: res.headers.location };
        if (res.statusCode === 303) redirectOptions.method = 'GET';
        return makeHttpRequest(redirectOptions, null, callback, logPrefix, logger);
      }

      finish(null, {
        content: data,
        statusCode: res.statusCode,
        headers: res.headers,
        finalUrl: options.path
      });
    });

    res.on('error', (error) => {
      logger.error(`${prefix}Response error: ${error.message}`);
      resetBackendAgent(logger, `response error: ${error.message}`);
      finish(new Error(`Backend response failed (${error.message}); if the backend just restarted, retry shortly`));
    });
  });

  req.on('error', (error) => {
    const msg = error.message || error.code || String(error);
    logger.error(`${prefix}Request error: ${msg}`);
    resetBackendAgent(logger, `request error: ${msg}`);
    finish(new Error(`Backend request failed (${msg}); if the backend just restarted, retry shortly`));
  });

  req.setTimeout(timeoutMs, () => {
    logger.error(`${prefix}Request idle timeout after ${timeoutMs}ms`);
    resetBackendAgent(logger, `idle timeout after ${timeoutMs}ms`);
    try { req.destroy(); } catch (e) { /* ignore */ }
    finish(new Error(`Backend unresponsive (no socket activity for ${timeoutMs}ms); it may be restarting - retry shortly`));
  });

  watchdog = setTimeout(() => {
    logger.error(`${prefix}Hard watchdog fired after ${hardMs}ms - forcing failure response`);
    resetBackendAgent(logger, `hard watchdog after ${hardMs}ms`);
    try { req.destroy(); } catch (e) { /* ignore */ }
    finish(new Error(`Backend unresponsive (no reply within ${hardMs}ms hard deadline); it may be restarting - retry shortly`));
  }, hardMs);

  if (body && ['POST', 'PUT', 'PATCH'].includes(options.method)) {
    req.write(body);
  }

  req.end();
}

/**
 * Set the admin auth header every backend request carries.  Called
 * before the startup availability check: a backend that requires the
 * secret answers that check 403 without it, and the wrapper would exit.
 * Idempotent.
 */
let adminAuthLogged = false;
function configureAdminAuth(config, logger) {
  if (config.ADMIN_SECRET || config.ADMIN_SECRET_FILE) {
    adminHeaderName = config.ADMIN_SECRET_HEADER;
    adminSecret = config.ADMIN_SECRET || null;
    adminSecretFile = config.ADMIN_SECRET_FILE || null;
    adminLogger = logger;
    if (!adminAuthLogged) {
      adminAuthLogged = true;
      logger.info(`Admin auth header enabled: ${adminHeaderName} (value hidden${adminSecretFile ? ', from ' + adminSecretFile : ''})`);
      // Look at the secret file now: one that cannot be used is reported
      // at startup, before the first request a backend refuses.
      currentAdminSecret();
    }
  }
}

/**
 * Start MCP wrapper - stdio JSON-RPC server
 */
function startMcpWrapper(config, logger, handlers) {
  logger.info('Starting MCP stdio server');

  configureAdminAuth(config, logger);

  process.stdin.setEncoding('utf8');

  const rl = readline.createInterface({
    input: process.stdin,
    output: process.stdout,
    terminal: false
  });

  rl.on('line', (line) => {
    logger.debug(`Received: ${line}`);

    try {
      const request = JSON.parse(line);

      // Handle notifications (no response needed)
      if (request.method && request.method.startsWith('notifications/')) {
        logger.debug(`Notification: ${request.method}`);
        return;
      }

      // Handle methods
      switch (request.method) {
        case 'initialize':
          handlers.handleInitialize(request, config, logger);
          break;
        case 'tools/call':
          handlers.handleToolCall(request, config, logger);
          break;
        case 'tools/list':
          handlers.handleToolsList(request, config, logger);
          break;
        case 'resources/list':
          handlers.sendStandardResponse(request.id, { resources: [] }, logger);
          break;
        case 'prompts/list':
          handlers.sendStandardResponse(request.id, { prompts: [] }, logger);
          break;
        default:
          logger.warn(`Unsupported method: ${request.method}`);
          handlers.sendErrorResponse(request.id, -32601, `Method not supported: ${request.method}`, logger);
      }
    } catch (error) {
      logger.error(`Error processing request: ${error.message}`);
      try {
        const id = JSON.parse(line).id;
        handlers.sendErrorResponse(id, -32603, `Internal error: ${error.message}`, logger);
      } catch (e) {
        logger.error(`Could not send error response: ${e.message}`);
      }
    }
  });

  rl.on('close', () => {
    logger.info('stdin closed - exiting');
    process.exit(0);
  });

  return rl;
}

module.exports = {
  configureAdminAuth,
  getBackendConnectionInfo,
  checkBackendAvailability,
  probeBackendKind,
  makeHttpRequest,
  resetBackendAgent,
  startMcpWrapper
};
