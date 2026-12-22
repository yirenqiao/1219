/* English message table. Keys of the form Exxxx are stable diagnostic codes. */
M(E0101, "unexpected character '{0}'")
M(E0102, "source file is not valid UTF-8")
M(E0103, "unterminated string literal")
M(E0104, "invalid escape sequence in string")
M(E0105, "integer literal is too large for a 64-bit integer")
M(E0106, "invalid number literal")
M(E0107, "unterminated block comment")
M(E0108, "expected {0}, found {1}")
M(E0109, "expected an expression, found {0}")
M(E0110, "code is nested too deeply")
M(E0111, "invalid assignment target")
M(E0113, "invalid pattern")
M(E0114, "a rest element ('...') must be the last one")
M(E0115, "duplicate parameter name '{0}'")
M(E0116, "too many errors, giving up")
M(E0117, "expression is too complex")
M(E0118, "a parameter without a default cannot follow one with a default")
M(E0201, "undefined variable '{0}'")
M(E0202, "'{0}' is already declared in this scope")
M(E0203, "cannot assign to constant '{0}'")
M(E0204, "'break' outside of a loop")
M(E0205, "'continue' outside of a loop")
M(E0206, "'return' outside of a function")
M(E0207, "function body is too large")
M(E0208, "too many local variables in one function")
M(E0209, "too many constants or globals")
M(E0210, "'this' can only be used inside a method")
M(E0211, "'super' can only be used inside a method of a subclass")
M(E0212, "a class cannot inherit from itself")
M(E0213, "'yield' can only be used inside a function (not in 'init' or at top level)")
M(E0214, "too many items (parameters, arguments or elements)")
M(E0215, "cannot return a value from 'init'")
M(E0216, "constant '{0}' must be initialized")
M(E0217, "cannot derive a module name from '{0}'; use 'import \"...\" as name'")
M(E0301, "unsupported operand types for '{0}': {1} and {2}")
M(E0302, "variable '{0}' is used before it is initialized")
M(E0303, "division by zero")
M(E0304, "integer overflow")
M(E0305, "a value of type {0} is not callable")
M(E0306, "{0}() takes {1} argument(s), but {2} given")
M(E0307, "index {0} is out of range (length {1})")
M(E0308, "{0} has no property or method '{1}'")
M(E0309, "cannot index {0} with {1}")
M(E0310, "{0}: invalid argument, expected {1}")
M(E0311, "a value of type {0} is not iterable")
M(E0312, "no match arm matches the value {0}")
M(E0313, "a value of type {0} cannot be used as a map key")
M(E0314, "superclass must be a class, got {0}")
M(E0315, "uncaught exception")
M(E0316, "invalid shift count {0} (must be 0..63)")
M(E0317, "cannot convert {0} to {1}")
M(E0318, "generator is already running")
M(E0319, "cannot set property '{1}' on a value of type {0}")
M(E0320, "unsupported operand type for unary '{0}': {1}")
M(E0321, "cannot compare {0} with {1}")
M(E0330, "assertion failed: {0}")
M(E0331, "assertion failed: expected {0}, got {1}")
M(E0340, "invalid JSON at position {0}: {1}")
M(E0341, "cannot convert to JSON: {0}")
M(E0342, "invalid regular expression: {0}")
M(E0343, "regular expression or input is too complex")
M(E0345, "data is not valid UTF-8")
M(E0401, "instruction limit exceeded ({0} instructions)")
M(E0402, "stack overflow (call depth limit {0})")
M(E0403, "memory limit exceeded ({0} bytes)")
M(E0404, "output limit exceeded ({0} bytes)")
M(E0405, "time limit exceeded ({0} ms)")
M(E0406, "out of memory")
M(E0420, "'{0}' is disabled in sandbox mode")
M(E0501, "cannot read file '{0}': {1}")
M(E0502, "circular import: {0}")
M(E0503, "imported module has errors: {0}")
M(E0504, "module '{0}' has no export '{1}'")
M(E0505, "I/O error on '{0}': {1}")
M(LBL_ERROR, "error")
M(LBL_EOF, "end of file")
M(LBL_NEWLINE, "end of line")
M(LBL_STRING, "string")
M(LBL_IDENT, "identifier")
M(LBL_MAP_KEY, "map key")
M(LBL_METHOD, "method definition")
M(LBL_TRACE, "stack trace:")
M(LBL_JSON_EOF, "unexpected end of input")
M(LBL_JSON_STRING, "invalid string")
M(LBL_JSON_UNEXPECTED, "unexpected character")
M(LBL_JSON_NUMBER, "invalid number")
M(LBL_JSON_DEPTH, "nesting too deep")
M(LBL_JSON_TRAILING, "unexpected trailing characters")
M(LBL_JSON_CYCLE, "circular reference")
M(CLI_USAGE,
  "Lumen {0} - a small programming language\n"
  "\n"
  "Usage: lumen [--lang zh|ja|en] <command> [options]\n"
  "\n"
  "Commands:\n"
  "  run <file> [args...]     run a program (also: lumen <file>)\n"
  "  repl                     interactive session\n"
  "  check <file>... [--json] report diagnostics without running\n"
  "  fmt <file>... [--check]  format source files in place ('-' reads stdin)\n"
  "  disasm <file>            show compiled bytecode\n"
  "  test <dir|file>          run test_* functions\n"
  "  serve [--host H] [--port P]  start the web playground (default 127.0.0.1:3900)\n"
  "  version                  print version\n"
  "  help                     show this help\n"
  "\n"
  "Options for run:\n"
  "  --sandbox                disable file/OS access and apply strict limits\n"
  "  --max-instructions N     instruction limit\n"
  "  --max-heap-mb N          heap limit in MiB\n"
  "  --max-depth N            call depth limit\n"
  "  --max-output-kb N        output limit in KiB\n"
  "  --timeout-ms N           wall-clock limit in milliseconds\n"
  "\n"
  "Environment: LUMEN_LANG (zh|ja|en), LUMEN_GC_STRESS=1\n"
  "Exit codes: 0 ok, 1 runtime error or failed check/test, 2 usage error,\n"
  "            65 compile error, 66 cannot read input, 124 resource limit\n")
M(CLI_UNKNOWN_CMD, "unknown command '{0}' (try 'lumen help')")
M(CLI_MISSING_ARG, "'{0}' needs an argument (try 'lumen help')")
M(CLI_BAD_OPTION, "unknown or invalid option '{0}'")
M(CLI_BAD_LANG, "unsupported language '{0}' (use zh, ja or en)")
M(CLI_CHECK_OK, "{0}: no problems found")
M(CLI_CHECK_FAIL, "{0}: {1} error(s)")
M(CLI_FMT_WOULD, "{0}: needs formatting")
M(CLI_FMT_DONE, "{0}: formatted")
M(CLI_TEST_PASS, "pass")
M(CLI_TEST_FAIL, "FAIL")
M(CLI_TEST_SUMMARY, "{0} passed, {1} failed ({2} file(s))")
M(CLI_TEST_NONE, "no test files found in '{0}' (looking for test_*.lm or *_test.lm)")
M(CLI_TEST_LOAD_FAIL, "failed to load")
M(REPL_BANNER, "Lumen {0} REPL - type :help for help, :quit to exit")
M(REPL_HELP,
  "Commands:\n"
  "  :help          show this help\n"
  "  :quit          leave the REPL (also Ctrl+D)\n"
  "  :history       list the inputs of this session\n"
  "  :redo N        run history entry N again\n"
  "  :reset         start over with a fresh environment\n"
  "  :lang zh|ja|en switch the message language\n"
  "Unfinished input (open brackets or blocks) continues on the next line;\n"
  "an empty line cancels it. Expression results are echoed.")
M(REPL_BYE, "bye")
M(REPL_UNKNOWN_CMD, "unknown REPL command '{0}' (try :help)")
M(REPL_LANG_SET, "language set to {0}")
M(REPL_RESET, "environment reset")
M(REPL_HISTORY_EMPTY, "history is empty")
M(REPL_CANCELLED, "input cancelled")
M(SERVE_LISTENING, "Lumen playground listening on http://{0}:{1}/ (Ctrl+C to stop)")
M(SERVE_BIND_FAIL, "cannot listen on {0}:{1}: {2}")
M(SERVE_STOPPED, "server stopped")
M(API_TOO_LARGE, "request is too large")
M(API_BAD_REQUEST, "malformed request")
M(API_BUSY, "server is busy, please retry")
M(API_CRASH, "the sandbox process ended unexpectedly (resource limit reached)")
M(API_NOT_FOUND, "not found")
M(API_TIMEOUT, "request timed out")
