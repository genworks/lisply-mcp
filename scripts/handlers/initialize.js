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
 * The result carries the backend's own `instructions` when it serves
 * them at ${BASE_PATH}/instructions (plain text or markdown).  MCP
 * clients put a server's instructions in the agent's system prompt, so
 * this is the one piece of backend guidance an agent sees before it
 * calls any tool.  A backend without the endpoint, or one that does not
 * answer within a few seconds (still booting), initializes exactly as
 * before, with no instructions.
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
 * The instructions for the initialize result: what the user set
 * (--instructions-file, LISPLY_INSTRUCTIONS, LISPLY_INSTRUCTIONS_FILE,
 * in that order), else what the backend serves (BACKEND_INSTRUCTIONS,
 * possibly null), else the built-in default for the backend kind.
 */
function resolveInstructions(config, logger, backendInstructions) {
  if (config.INSTRUCTIONS_FILE_FROM_CLI) {
    const cliContent = readInstructionsFile(config.INSTRUCTIONS_FILE, logger);
    if (cliContent) return cliContent;
  }
  if (config.INSTRUCTIONS && String(config.INSTRUCTIONS).trim().length > 0) {
    return String(config.INSTRUCTIONS).trim();
  }
  if (!config.INSTRUCTIONS_FILE_FROM_CLI) {
    const envFileContent = readInstructionsFile(config.INSTRUCTIONS_FILE, logger);
    if (envFileContent) return envFileContent;
  }
  if (backendInstructions) return backendInstructions;
  const kind = (config.BACKEND_KIND || 'generic').toLowerCase();
  if (kind === 'gendl') {
    return GENDL_DEFAULT_INSTRUCTIONS;
  }
  if (kind === 'emacs') {
    return EMACS_DEFAULT_INSTRUCTIONS;
  }
  return GENERIC_DEFAULT_INSTRUCTIONS;
}

/**
 * Handle MCP initialize request
 */
function handleInitialize(request, config, logger) {
  logger.info('Handling initialize request');

  fetchInstructions(config, logger, (backendInstructions) => {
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
      instructions: resolveInstructions(config, logger, backendInstructions)
    };

    sendResponse({ jsonrpc: '2.0', id: request.id, result }, logger);
    logger.info(`Initialization complete${backendInstructions ? ' (backend instructions received)' : ''}`);
  });
}

module.exports = {
  handleInitialize,
  resolveInstructions,
  GENDL_DEFAULT_INSTRUCTIONS,
  EMACS_DEFAULT_INSTRUCTIONS,
  GENERIC_DEFAULT_INSTRUCTIONS
};
