# Open faults

- **Strict: Build for Platform...** is missing `Web (Fast Edit)` (`web edit`), `Fast` (`fast`), `Library` (`library`), and `iOS` (`ios` on macOS), and the walkthrough (`package.json`, `media/build.md`) still assumes plain `strict build` always runs tests and prints `All tests passed`.
- Strict output parsing in `src/nativeCompiler.ts` misses `SelfBuild` notices without `the ` (`is older than Strict sources, rebuilding`, `is rebuilt by another strict`, `could not be rebuilt`, `can not build the pulled sources`) and does not filter Strict's step-timing lines (`05.9s: ...`), build total/stage summaries (`Total: 01.0s, ... built`), `  [build] ...` profile lines, `Building ...:` lines, or `Up to date:` lines from `printedText()`.
