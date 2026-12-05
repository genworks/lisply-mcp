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
 * initialize.js
 *
 * Handler for MCP initialize request
 *
 * The result carries `instructions`.  MCP clients put a server's
 * instructions in the agent's system prompt, so this is the one piece
 * of guidance an agent sees before it calls any tool.  The text is the
 * first of these that yields any:
 *
 *   1. --instructions-file          (a file named on the command line)
 *   2. LISPLY_INSTRUCTIONS          (the text itself)
 *   3. LISPLY_INSTRUCTIONS_FILE     (not read when 1 is given)
 *   4. the backend's own, served at ${BASE_PATH}/instructions (plain
 *      text or markdown)
 *   5. the built-in default for the detected backend kind
 *   6. the generic built-in default
 *
 * The backend is asked only when the user set none of 1-3.  A backend
 * without the endpoint, or one that does not answer within a few
 * seconds (still booting), gets the built-in default.
 */

const fs = require('fs');
const { sendResponse } = require('./index');
const { getBackendConnectionInfo, makeHttpRequest } = require('../lib/server');

/** Idle timeout for the instructions fetch; initialize must stay quick. */
const INSTRUCTIONS_TIMEOUT_MS = 3000;

/** Instructions longer than this are cut: they ride in every system prompt. */
const INSTRUCTIONS_MAX_CHARS = 4000;

function fetchInstructions(config, logger, callback) {
  const { hostname, port } = getBackendConnectionInfo(config, logger);
  const options = {
    hostname,
    port,
    path: `${config.BASE_PATH}/instructions`,
    method: 'GET',
    timeoutMs: INSTRUCTIONS_TIMEOUT_MS
  };

  makeHttpRequest(options, null, (error, response) => {
    if (error || !response || response.statusCode !== 200) {
      logger.info(`No backend instructions (${error ? error.message : 'status ' + (response && response.statusCode)})`);
      callback(null);
      return;
    }
    const text = String(response.content || '').trim();
    callback(text ? text.substring(0, INSTRUCTIONS_MAX_CHARS) : null);
  }, 'INSTRUCTIONS', logger);
}

const GENDL_DEFAULT_INSTRUCTIONS = [
  'Gendl / Genworks GDL Lisply Backend (MCP)',
  '- Evaluate expressions in GDL-USER (or pass package: "GDL-USER"); only the first top-level form in lisp_eval runs, so wrap multiple forms in (progn ...).',
  '- Before writing define-object or (the ...) code: call describe_object(type) for inputs, gendl_messages(type/form/chain) for inherited messages, and gendl_check(text/file) to catch invalid (the ...) references.',
  '- Live API & Topic Docs: call get_docs_list(), then get_docs(id="topic:cad-exchange") for OpenUSD (.usda/.usdz, BrepArray, UsdPhysics, variantSets, read-usd), Mesh Booleans (Manifold united-mesh/subtracted-mesh/intersected-mesh), STL/SCAD, Batten NURBS, and make-gdl-app; or get_docs(id="ref:<pkg>:<symbol>") for any live symbol docstring/slots (e.g. "ref:geom-base:write-usd", "ref:surf:read-usd", "ref:gdl:make-gdl-app").'
].join('\n');

const EMACS_DEFAULT_INSTRUCTIONS = [
  'Emacs / Lisp Lisply Backend (MCP)',
  '- Only the first top-level form in lisp_eval runs; wrap multiple expressions in (progn ...).',
  '- Prefer bounded file helpers (lisply-read, lisply-grep, lisply-replace, lisply-form-replace, lisply-check-parens) over shell tools on workspace files; call (lisply-help) or get_docs(id="primer") for the toolkit guide.',
  '- Call get_docs_list() and get_docs(id=...) for backend documentation and references.'
].join('\n');

const GENERIC_DEFAULT_INSTRUCTIONS = [
  'Lisply Lisp Backend (MCP)',
  '- Only the first top-level form in lisp_eval runs; wrap multiple expressions in (progn ...).',
  '- Call get_docs_list() and get_docs(id=...) to inspect available documentation from the backend.'
].join('\n');

function readInstructionsFile(filePath, logger) {
  if (!filePath || String(filePath).trim().length === 0) return null;
  try {
    const content = fs.readFileSync(String(filePath).trim(), 'utf8').trim();
    if (content.length > 0) {
      return content;
    }
  } catch (err) {
    if (logger && logger.warn) {
      logger.warn(`Failed to read instructions file ${filePath}: ${err.message}`);
    }
  }
  return null;
}

/**
 * The instructions the user set, as { text, source }, or null:
 * --instructions-file, then LISPLY_INSTRUCTIONS, then
 * LISPLY_INSTRUCTIONS_FILE.
 */
function configuredInstructions(config, logger) {
  if (config.INSTRUCTIONS_FILE_FROM_CLI) {
    const cliContent = readInstructionsFile(config.INSTRUCTIONS_FILE, logger);
    if (cliContent) return { text: cliContent, source: '--instructions-file' };
  }
  if (config.INSTRUCTIONS && String(config.INSTRUCTIONS).trim().length > 0) {
    return { text: String(config.INSTRUCTIONS).trim(), source: 'LISPLY_INSTRUCTIONS' };
  }
  if (!config.INSTRUCTIONS_FILE_FROM_CLI) {
    const envFileContent = readInstructionsFile(config.INSTRUCTIONS_FILE, logger);
    if (envFileContent) return { text: envFileContent, source: 'LISPLY_INSTRUCTIONS_FILE' };
  }
  return null;
}

/** The built-in instructions for the detected backend kind, as { text, source }. */
function defaultInstructions(config) {
  const kind = (config.BACKEND_KIND || 'generic').toLowerCase();
  if (kind === 'gendl') {
    return { text: GENDL_DEFAULT_INSTRUCTIONS, source: 'the built-in Gendl default' };
  }
  if (kind === 'emacs') {
    return { text: EMACS_DEFAULT_INSTRUCTIONS, source: 'the built-in Emacs default' };
  }
  return { text: GENERIC_DEFAULT_INSTRUCTIONS, source: 'the built-in generic default' };
}

/**
 * The instructions text by the precedence at the top of this file,
 * given what the backend served (BACKEND_INSTRUCTIONS, possibly null).
 */
function resolveInstructions(config, logger, backendInstructions) {
  const configured = configuredInstructions(config, logger);
  if (configured) return configured.text;
  return backendInstructions || defaultInstructions(config).text;
}

/**
 * Handle MCP initialize request
 */
function handleInitialize(request, config, logger) {
  logger.info('Handling initialize request');

  const respond = (instructions) => {
    const result = {
      protocolVersion: request.params?.protocolVersion || '0.1.0',
      capabilities: {
        experimental: {},
        prompts: { listChanged: false },
        resources: { subscribe: false, listChanged: false },
        tools: { listChanged: false }
      },
      serverInfo: {
        name: config.SERVER_NAME,
        version: config.VERSION
      },
      instructions: instructions.text
    };

    sendResponse({ jsonrpc: '2.0', id: request.id, result }, logger);
    logger.info(`Initialization complete (instructions from ${instructions.source})`);
  };

  // What the user set comes first, and then the backend is not asked.
  const configured = configuredInstructions(config, logger);
  if (configured) {
    respond(configured);
    return;
  }

  fetchInstructions(config, logger, (backendInstructions) => {
    respond(backendInstructions
      ? { text: backendInstructions, source: 'the backend' }
      : defaultInstructions(config));
  });
}

module.exports = {
  handleInitialize,
  resolveInstructions,
  GENDL_DEFAULT_INSTRUCTIONS,
  EMACS_DEFAULT_INSTRUCTIONS,
  GENERIC_DEFAULT_INSTRUCTIONS
};
