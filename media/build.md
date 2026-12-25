# Build

```
strict build Hello.strict
Total: 01.0s, Hello.exe built
```

`strict` installs the LLVM tools it needs (`mlir-opt`, `mlir-translate`, `clang`) when they are missing.

| More | Command |
| --- | --- |
| Fast web edit build | `strict build Hello.strict web edit` |
| Quick CPU-only local build | `strict build Hello.strict fast` |
| Shared library + C# binding | `strict build Hello.strict library` |
| Validate a folder | `strict check .` |
| Count how often each line runs | `strict test Celsius.strict lines` |
| Canonical formatting | `strict format Hello.strict` |
| Refresh copied packages | `strict update .` |
