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
 * Handler for MCP initialization
 */

const fs = require('fs');
const { sendResponse } = require('./index');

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

function resolveInstructions(config, logger) {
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
  const instructions = resolveInstructions(config, logger);

  const response = {
    jsonrpc: '2.0',
    id: request.id,
    result: {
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
      instructions
    }
  };
  
  sendResponse(response, logger);
  logger.info('Initialization complete');
}

module.exports = {
  handleInitialize,
  resolveInstructions,
  GENDL_DEFAULT_INSTRUCTIONS,
  EMACS_DEFAULT_INSTRUCTIONS,
  GENERIC_DEFAULT_INSTRUCTIONS
};
