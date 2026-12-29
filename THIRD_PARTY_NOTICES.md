# Third-party notices

This project is licensed under the MIT License (see `LICENSE`). The parts listed below come from, or may come from, other projects and keep their own licenses.

## CPython

Copyright (c) 2001-2024 Python Software Foundation; All Rights Reserved.
License: PSF License Agreement, full text in `LICENSES/PSF-LICENSE.txt`.

Changes: the code was translated to TypeScript and reduced to the parts and behavior the hooks in this project need.

### Code copied from CPython, or possibly copied

These files port CPython code, or their own descriptions do not rule that out.

| File | CPython origin |
|---|---|
| `src/core/py-tokenize.ts` | `Parser/lexer/lexer.c`, `Parser/token.c` (copied) |
| `src/core/py-datetime.ts` | `Modules/_datetimemodule.c` |
| `src/core/py-glob.ts` | `fnmatch` and `glob` modules |
| `src/core/py-os.ts` | `os` / `posixpath` modules |
| `src/core/py-pathlib.ts` | `pathlib` module |
| `src/core/py-shlex.ts` | `shlex` module |
| `src/core/py-json-loads.ts` | `json` module (decoder) |
| `src/core/py-value.ts` | `repr` / `str` / `dict.get` behavior of built-in types |

### Behavior-compatible only

These files aim to produce the same results as Python but are not described as ports of its source. They are listed for reference: `src/core/py-json.ts`, `src/core/py-error.ts`, `src/core/py-subprocess.ts`, `src/core/pwd.ts`, `src/core/text.ts`, `src/agents/claude/hooks/collect-pyregex.ts`.

## Unicode data

Copyright (c) 1991-2026 Unicode, Inc.
License: Unicode License V3, full text in `LICENSES/UNICODE-LICENSE.txt`.

The case folding tables in these files are derived from the Unicode Character Database, as exposed by Python's `str.casefold()`:

- `src/core/py-casefold.ts`
- `spec/fixtures/py-casefold-3.12.txt`
