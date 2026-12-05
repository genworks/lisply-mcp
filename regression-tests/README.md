# MCP Wrapper Regression Tests

## Overview

`harness.js` is a real, fast regression harness for the lisply-mcp
wrapper. It spawns the wrapper as a child process, speaks MCP JSON-RPC
to it over stdio (exactly as an MCP client would), and drives:
initialize -> tools/list -> tools/call for `ping_lisp`, `lisp_eval`
(success, list, and error cases), and `http_request`. It prints
normalized JSON to stdout, suitable for capturing a golden baseline
before a change and diffing after.

## Usage

Against a known-running Lisply backend, e.g.:

```bash
node regression-tests/harness.js --backend-host 127.0.0.1 --http-host-port 9081  # published Gendl port
node regression-tests/harness.js --backend-host 127.0.0.1 --http-host-port 7080  # loopback/host path
# from inside a deployment's network, use the service hostnames with --http-port
```

Capture and diff a golden baseline:

```bash
node regression-tests/harness.js --backend-host gendl-ccl --http-port 9080 > /tmp/golden.json
# ... make changes ...
node regression-tests/harness.js --backend-host gendl-ccl --http-port 9080 > /tmp/after.json
diff /tmp/golden.json /tmp/after.json
```

Caution: when driving the harness from Emacs Lisp inside the same
Emacs that serves the backend, run it as an async background process —
a synchronous shell call blocks the Emacs event loop and deadlocks
against its own HTTP server.

## Without a Live Backend

`mock-backend.js` is a small HTTP server, with no dependencies, that
answers the endpoints the wrapper calls. It binds 127.0.0.1 only and
can pose as a Gendl backend, an Emacs backend, or a generic one, can
require an admin secret (`--secret`), and can serve its own
instructions for MCP `initialize` (`--instructions <text>`; without
it `/lisply/instructions` is a 404):

```bash
node regression-tests/mock-backend.js --kind gendl --port 19081 &
node regression-tests/harness.js --backend-host 127.0.0.1 --http-host-port 19081
```

It is not a Lisp: `lisp-eval` knows `(+ ...)`, `(list ...)` and
`(error ...)` only, which is what the harness sends.

`kind-detection.js` needs nothing running. It starts the mock for each
case, spawns the wrapper against it, and checks the detected backend
kind, the `get_docs` id description, the log line that reports the
kind probe (a warning when a probe is refused or times out, with no
secret in it), and that an admin secret from `--admin-secret`,
`LISPLY_ADMIN_SECRET`, `--admin-secret-file` or
`LISPLY_ADMIN_SECRET_FILE` is on every request the wrapper makes, the
startup check and the kind probe included; and that a secret file that
is missing, may not be read or has an empty first line gets one
warning in the log, with the file and the reason in it and no secret;
and that a `tools/list` the backend refuses comes back as an error
that gives the HTTP status and no text of the response body. It then
checks the precedence of the instructions at every level, against a
backend that serves its own and against backends that serve none:
`--instructions-file`, `LISPLY_INSTRUCTIONS`,
`LISPLY_INSTRUCTIONS_FILE`, the backend's own, the built-in default
for the kind, the generic default; and that the backend is not asked
for its instructions when the user set them. Last, it runs the wrapper
with no backend to reach, and checks that it exits with status 1 and
that its log names the host and port it tried. It prints one block
per case, then `PASS`, or the failed checks with exit status 1:

```bash
node regression-tests/kind-detection.js
```

`lisply-index-embed.js` likewise needs nothing running: it tests the
indexer's embeddings companion ([CORPUS.md](../CORPUS.md), section 7)
against a mock embedding server on a loopback port.

```bash
node regression-tests/lisply-index-embed.js
```

## Golden Patterns

- Ping: `pong`
- Arithmetic: `Result: 6, Stdout: ` for `(+ 1 2 3)`
- Lists: `Result: (1 2 3), Stdout: ` for `(list 1 2 3)`
- A backend that reports its package adds a suffix, e.g.
  `Result: 6, Stdout: , Package: GDL-USER` (Gendl backends since 2026-09-23)
- Errors: an error from `lisp_eval` is a tool result, not a JSON-RPC
  error: `"isError": true` and the text `Error: <the backend's message>`,
  e.g. `Error: deliberate-harness-error` for the harness's
  `(error "deliberate-harness-error")`. A backend that cannot be
  reached gives the same shape, with the text
  `Error evaluating Lisp code: ...`. A `tools/list` that fails is
  still JSON-RPC error `-32603`.

## History

Earlier python stub suites (`mcp_regression_tests.py`,
`mcp_live_tests.py`) hardcoded expected values and never spawned the
wrapper; they were removed (the core stack eschews python). Their
discovered golden patterns live on above.
