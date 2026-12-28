// Finds strict like the extension does (newest Strict repository like ../Strict, else the first on PATH) and prints its
// version. `bun strict.mjs package` also packages the .vsix with a copy of it and the base .strict types in strict/, so
// the installed extension works without a Strict repository, a path behind it is the file to write.
// vsce lists every file of its folder before .vscodeignore counts, obj alone took over 12 GB: it gets a folder with the rest.
import { execFileSync } from 'child_process';
import { cpSync, mkdirSync, readdirSync, rmSync } from 'fs';
import { join, resolve } from 'path';
import { compilerFile, findStrictRoot, strictNotFound } from './out/paths.js';

const packaging = process.argv[2] === 'package';
const root = findStrictRoot(process.env.STRICT_ROOT, [], process.cwd());
if (!root) {
	console.error(`${strictNotFound}, or set STRICT_ROOT`);
	process.exit(packaging ? 1 : 0);
}
const compiler = join(root, compilerFile);
console.log(`${packaging ? 'Bundling' : 'Using'} ${compiler} ${execFileSync(compiler, ['version'], { encoding: 'utf8' }).trim()}`);
if (packaging) {
	const folder = join('obj', 'package');
	const left = /^(?:obj|node_modules|strict|\..*|.*\.vsix)$/;
	rmSync(folder, { recursive: true, force: true });
	mkdirSync(folder, { recursive: true });
	try {
		for (const name of ['.vscodeignore', ...readdirSync('.').filter((entry) => !left.test(entry))]) {
			cpSync(name, join(folder, name), { recursive: true });
		}
		for (const file of [compilerFile, ...readdirSync(root).filter((name) => name.endsWith('.strict'))]) {
			cpSync(join(root, file), join(folder, 'strict', file));
		}
		const { createVSIX } = await import('@vscode/vsce');
		await createVSIX({ cwd: resolve(folder), dependencies: false, target: `${process.platform}-${process.arch}`,
			packagePath: resolve(process.argv[3] ?? '.') });
	} finally {
		rmSync(folder, { recursive: true, force: true });
	}
}
