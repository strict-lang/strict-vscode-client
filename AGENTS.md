Read and follow [../Strict/AGENTS.md](../Strict/AGENTS.md) before starting.
Never force push, expose secrets or copy, clone or junction a repository.
Leave sibling repositories and other sessions' edits untouched.
Release or install only after all tests and checks pass. Never drop tests or raise limits.
Never change version in package.json. Only the owner raises it and makes the packages for release. No counter behind the date.

- Use the existing sibling Strict checkout. See [Development](Development.md) for Bun tests, compiler discovery and packaging.
- Keep the extension walkthrough files in media. Check the VSIX contents when changing packaging.
