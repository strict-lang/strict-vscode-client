# Extension development

Use the existing sibling [Strict checkout](https://github.com/strict-lang/Strict/blob/master/Development.md#command-line).
Install [Bun](https://bun.sh/).

```powershell
bun install
bun run test         # TypeScript, unit tests and ESLint
bun run test:vscode  # All tests inside VS Code itself, without a window
bun run watch        # Compile on change
bun run package      # Platform-specific VSIX with compiler and base types
```

**F5** opens sibling Strict repository in Extension Development Host. `STRICT_ROOT` overrides compiler for packaging.

Version in `package.json` is 1.0 and a date, `1.0.20261228`. Only the owner changes it, no script does.

`git pull`, `bun install` and `bun run package` are enough for a package: it takes the version as it is and the `strict.exe` that lies in the sibling Strict folder (else the one on PATH), whose build time it prints first.
Pulling Strict does not replace `strict.exe`, run `strict build` there before for the newest one. A package for a test goes into obj: `bun run package obj/trial.vsix`. It takes seconds and about half a GB of memory, `strict.mjs` gives vsce a small folder without obj.

After packaging, install the VSIX and run **Developer: Reload Window**.

```powershell
code --install-extension (Get-ChildItem strict-language-*.vsix | Sort-Object LastWriteTime | Select-Object -Last 1).FullName --force
```

Orca highlights `.strict` files after `orca plugin install orca-plugin` in this repository.

## Tests

`bun run test:vscode` downloads newest VS Code server into `obj/vscode-server` once and shows it in one headless Chrome
(`CHROME_PATH` selects another one, never use Edge). Four editors in it run a quarter of the tests each, in temporary folders and below normal priority.

| Tested | Where |
| --- | --- |
| Grammar of extension and Orca with VS Code's own engine | `grammar.test.ts` |
| Texts of `strict` read by SCrunch, Problems, coverage and tasks | `nativeCompiler.test.ts`, `tasks.test.ts` |
| Completion, hover, navigation, hints, quick fixes, refactorings and suggestions | Unit test per source file |
| Typing with real `strict`: error, quick fix, failing test, hover, definition, completion and running a file, also with types of a project beside | `test/suite` in VS Code |

Not tested: colors on screen, starting a game with its window, Web and Android builds, the walkthrough, macOS and Linux.

## Compiler

Every test, check and run selects newest `strict.exe` from discovered Strict repositories. Without a repository,
selection falls back to PATH, then compiler bundled in installed extension. Base types come from same folder.
Rebuild compiler and next operation uses it. **Strict: Select Strict Folder** sets an explicit location;
Strict output channel shows selected path and version.

| Setting | Default | Meaning |
| --- | --- | --- |
| `strict.root` | Empty | Explicit compiler and base-types folder; empty selects automatically |
| `strict.timeoutSeconds` | `60` | Per-type test timeout |
| `strict.slowTestMilliseconds` | `20` | Threshold for slow tests and coverage lines |
| `strict.onDemandFolders` | Compiler, Bytecode, Runtime | Folders tested on save or explicit run rather than dependency changes |
| `strict.suggestImplementations` | `true` | Suggest implementations verified against method tests |
| `strict.checkExistingMethods` | `true` | Report methods already covered by existing methods |

## Tasks and CLI

**Tasks: Run Task → strict** lists workspace tests and checks, current-file builds and programs with argument-free `Run`.
Saved tasks can pass arguments:

```json
{
  "version": "2.0.0",
  "tasks": [{ "type": "strict", "file": "Examples/Sum.strict", "args": ["5", "10"], "label": "Sum" }]
}
```

Set `"command"` to `"run"` (at once on the Strict VM), `"test"`, `"check"`, `"build"` or `"update"` to run that command on `file` instead.
`$strict` problem matcher reads test failures, validation issues and errors relative to workspace folder.
`$strict-run` and `$strict-build` leave out failed tests, for a Strict that knows `strict test --last` (asked once with `strict help`).
There **Strict: Build and Run Native Executable** runs `strict build <file>`, starts the program and beside it `strict test --last`, whose red files are tested in the editor.
Tests, checks and traces of the editor run with `STRICT_LATER=0`, else each would repeat the red tests of the last build.

Extension runs commands in file's git repository, else workspace folder, else file's folder. Paths use `/`.
A pull does not replace strict.exe. Play and builds offer `strict build` in its folder once for each pull that brought newer compiler sources (`pulledStrict.ts`: the log of git against the build time of `strict version`), never with own edits or unpushed commits there.

Play (`strict run`) starts `strict follow` beside the program, which brings saved changes into it; Stop ends both. A `STRICT_RUN` of the user is passed on, with `vm` changes do not arrive.
On Windows it uses the resident server of Strict (`playedProgram.ts`), which compiles a changed game faster and serves the changes of the running one. The program itself runs in its own process, so Stop ends it and what it started, the server stays.
Until the Strict of 2026-12-28 14:50 the older VM runs a program inside the server, where it outlives Stop. So Play sets `STRICT_SERVER=0` for a Strict before 2026-12-28 00:29, for `STRICT_RUN=vm`, without an open folder and when `obj/<program>.steps` says the new VM refused the program. When it is refused right after an edit, Play finds the server its process is connected to and ends that one with it.
It starts in the program's own folder. Without git and `Content` it starts in the workspace folder, Strict finds the types of other folders only from there.
You can reproduce checks directly: `strict test <file>`, `strict check <folder>`, `strict build <file>`.
`strict test <file> -` reads edited source from stdin; coverage adds `lines`. Program arguments follow base-types root:
`strict <file> <root> <arguments>`. Package updates run as `strict update .` in target folder.

## Results and editing

SCrunch restores successful test results from valid `.strictbinary` source/data manifests and persists results and visible values across window reloads. Changed dependencies invalidate affected successful results. Failed results are also persisted; without a native success cache, their input check conservatively covers the project. Explicit test runs and **Time All Tests** do not force a retest either: Strict keeps passed unit tests in `obj/Name.strictbinary`, slow ones in `.slowpassed` and native ones in `.nativecache` with their test executable, only what changed runs again. `strict test <folder> full` wipes those caches.

- Formatting fixes whitespace, then uses `strict format` when its output preserves code meaning.
  Selection formatting fixes whitespace only. Enable `editor.formatOnSave` to format on save.
- **Shift+Enter** evaluates a selection inline. A test ending in `is` or `is ?` offers **Fill expected value**.
- Generated binaries and intermediate files are hidden by default. Editor uses tabs and a 120-character ruler.

For safe fixes on save:

```json
"[strict]": {
  "editor.codeActionsOnSave": { "source.fixAll.strict": "explicit" }
}
```

## Limits

Type information and navigation use a local source index until Strict provides a language server. Unknown receivers,
operators and ambiguous type names can reduce precision. Like Strict the index knows the types of git repositories beside
the project, without a Strict there also those beside Strict on the same drive: tracked folders in upper case. They come after
own and Strict types; workspace symbols, references and rename leave them out. Rename only edits workspace files. Quick fixes generally
edit one file, so review uses elsewhere after removing a parameter or renaming a member.

Evaluation uses member and parameter defaults; implementation locals are unavailable. Coverage builds tested types
natively and shows only their own lines. Testing summary duration measures publication, rather than test execution.
Task problem links can miss files outside task's workspace folder; terminal links resolve more locations.
Suggestions try up to 32 one-level calls and operators for the selected unfinished method using `strict test`.
Weak tests can accept wrong behavior; add distinguishing cases. Normal checks report duplicate bodies without searching
for replacements by running tests. Compilers providing `strict suggest` reuse compiled dependencies for the selected
method; older compilers use separate `strict test` processes.
