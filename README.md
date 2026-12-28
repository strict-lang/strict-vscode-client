# Strict Language for VS Code

Edit, test, run and build [Strict](https://strict-lang.org/) programs through native `strict.exe`, written in Strict.

## Start

Open folder with `.strict` files. **Strict: Get Started** walks through Hello World, tests and native builds.
Use `run` snippet for a program, or write a method header followed by its tests and implementation.

| Action | Shortcut or command |
| --- | --- |
| Play current file or game | **Play** in the status bar, **F5** or editor play button |
| Stop it | **Stop** in the status bar while it runs |
| Release for a platform | **Release** in the status bar: builds for the chosen platform (yours first), then opens the folder with its files |
| Run with arguments | **Strict: Run File with Arguments...** |
| Build executable after testing | **Strict: Build Native Executable** or **Build Native** CodeLens |
| Build for a platform | **Strict: Build for Platform...** (Windows, Windows + Linux, Web; native Linux/macOS on those hosts) |
| Evaluate selection | **Shift+Enter** |
| Quick fix | **Alt+Enter** or **Ctrl+.** |
| Format document | **Shift+Alt+F** |
| Show method in Testing | Editor beaker or **SCrunch: Show in Testing window** |
| Refresh copied packages | **Strict: Update Packages** |

Right-click a file or game folder in Explorer to run or build it.
Play starts the program at once on the Strict VM, without a build or debugger. A saved change of a method is in the running program at once. On a helper file it looks for the game's entry point in its folder and the ones above, with several programs it asks which one. After a pull of the Strict folder it offers once to build the new Strict before the start.
Changed files are saved first, the program before is ended with everything it started. A red test of a changed file is marked and told in a short message, the program goes on. Click on `File.strict:line 4` of an error in the terminal to open that line.
**Strict: Build and Run Native Executable** (also in the context menus) builds the program first and starts its executable. With a Strict that tests in the background it starts at once: a red test is marked in its file and told in a short message, the program goes on.
Use **Strict: Select Strict Folder** to choose a compiler. The Strict output channel shows its path and version.

## Editing

- Use **F12** for definitions and **F2** to rename. Renaming a type also renames its file.
- Completion, hover and inlay hints follow local types. Review changes outside the current file.
- Types of git repositories next to your project or next to Strict work too, see [Development](Development.md#limits).
- After writing a method's tests, use **Tab** to accept a suggestion or **Alt+]** to cycle.
- Open Problems for validator errors and quick fixes. End a test in `is ?` to fill its expected value.

## SCrunch tests

Files save automatically. Tests run on opening a workspace and after changes to code or dependencies.
The active file takes priority. Gutter markers and the Testing view show results.
Unchanged tests may reuse stored results and timings.
Use **SCrunch: Show Slowest Tests** to find expensive cases. Run coverage for line counts and timings.

See [Development](Development.md) for settings, limitations, tasks and packaging.
