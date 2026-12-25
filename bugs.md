# Open faults

- Strict output parsing in `src/nativeCompiler.ts` misses `SelfBuild` notices without `the ` (`is older than Strict sources, rebuilding`, `is rebuilt by another strict`, `could not be rebuilt`, `can not build the pulled sources`) and does not filter Strict's step-timing lines (`05.9s: ...`), build total/stage summaries (`Total: 01.0s, ... built`), `  [build] ...` profile lines, `Building ...:` lines, or `Up to date:` lines from `printedText()`.
