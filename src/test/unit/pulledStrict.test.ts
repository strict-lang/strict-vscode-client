import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runProcess } from '../../nativeCompiler';
import { compilerFile, findStrictRoot } from '../../paths';
import { builtMs, pullAfter, pullWithoutBuild } from '../../pulledStrict';

suite('pulled Strict', () => {
	test('builtMs reads the build time strict version prints in local time, to the end of its minute', () => {
		assert.strictEqual(builtMs('1.0 2026-12-27 18:03\n'), new Date(2026, 11, 27, 18, 3, 59, 999).getTime());
		assert.strictEqual(builtMs('strict: tool not found'), undefined);
	});

	test('pullAfter finds the last pull after the build and the commit it was built from', () => {
		const log = 'HEAD@{90} f commit: own\nHEAD@{80} e pull: Fast-forward\nHEAD@{70} d merge origin/master: Fast-forward\n' +
			'HEAD@{50} c commit: pull more\nHEAD@{40} b pull --rebase (finish): returning\nHEAD@{10} a clone: from x';
		assert.deepStrictEqual(pullAfter(log, 60000), { pull: '80000 e', before: 'c' });
		assert.deepStrictEqual(pullAfter(log, 45000), { pull: '80000 e', before: 'b' });
		assert.deepStrictEqual(pullAfter(log, 5000), { pull: '80000 e', before: undefined });
		assert.strictEqual(pullAfter(log, 80000), undefined, 'only an own commit came later');
		assert.strictEqual(pullAfter('', 0), undefined);
	});

	suite('pullWithoutBuild', function () {
		this.timeout(60000);
		let folder: string, origin: string, root: string;
		let seconds: number;
		const [longAgo, afterBuild] = [1500000000, 1900000000];
		const git = async (repository: string, ...args: string[]) => {
			const run = await runProcess('git', ['-c', 'user.name=a', '-c', 'user.email=a@b', '-c', 'core.hooksPath=none', ...args],
				repository, { env: { GIT_COMMITTER_DATE: `${seconds += 100} +0000` } });
			assert.strictEqual(run.exitCode, 0, `${args}: ${run.output}`);
		};
		const write = (repository: string, name: string, text: string) => {
			fs.mkdirSync(path.dirname(path.join(repository, name)), { recursive: true });
			fs.writeFileSync(path.join(repository, name), text);
		};
		const push = async (name: string, text: string) => {
			write(origin, name, text);
			await git(origin, 'add', '.');
			await git(origin, 'commit', '-q', '-m', name);
		};
		const pull = () => git(root, 'pull', '-q', '--no-rebase', 'origin', 'main');
		setup(async function () {
			const installed = findStrictRoot(undefined, [], path.resolve(__dirname, '../../..'));
			if (!installed) {
				this.skip();
			}
			seconds = longAgo;
			folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-pulled-'));
			[origin, root] = ['Origin', 'Strict'].map((name) => path.join(folder, name));
			for (const repository of [origin, root]) {
				fs.mkdirSync(repository);
				await git(repository, 'init', '-q', '-b', 'main');
			}
			await git(root, 'remote', 'add', 'origin', origin);
			write(origin, '.gitignore', 'obj/\n*.exe\n/strict\n');
			write(origin, 'Any.strict', '');
			await push('Compiler/Strict.strict', 'Run\n');
			await pull();
			await push('Runtime/Run.strict', 'Run\n');
			seconds = afterBuild;
			fs.copyFileSync(path.join(installed!, compilerFile), path.join(root, compilerFile));
		});
		teardown(() => fs.rmSync(folder, { recursive: true, force: true, maxRetries: 10, retryDelay: 200 }));

		test('is the pull that brought newer sources, a new one for the next pull', async () => {
			assert.strictEqual(await pullWithoutBuild(root), undefined, 'built after the pull');
			await pull();
			const first = await pullWithoutBuild(root);
			assert.ok(first);
			assert.strictEqual(await pullWithoutBuild(root), first);
			await push('Runtime/Core/Process.strict', 'has id Number\n');
			await pull();
			const second = await pullWithoutBuild(root);
			assert.ok(second && second !== first);
			assert.strictEqual(await pullWithoutBuild(origin), undefined, 'without strict and a pull');
		});

		test('is undefined for who edits Strict, has an own commit or holds its strict', async () => {
			await pull();
			write(root, 'Notes.md', 'own');
			assert.ok(await pullWithoutBuild(root), 'notes are no source');
			write(root, 'Compiler/New.strict', 'Run\n');
			assert.strictEqual(await pullWithoutBuild(root), undefined, 'a new source');
			await git(root, 'add', '.');
			await git(root, 'commit', '-q', '-m', 'own');
			assert.strictEqual(await pullWithoutBuild(root), undefined, 'not pushed');
			await git(root, 'push', '-q', 'origin', 'main:own');
			assert.ok(await pullWithoutBuild(root));
			write(root, 'obj/Strict.hold', `${process.pid} now`);
			assert.strictEqual(await pullWithoutBuild(root), undefined, 'held');
			write(root, 'obj/Strict.hold', '99999999 gone');
			assert.ok(await pullWithoutBuild(root));
		});

		test('is undefined when the pull after the build brought no source of the compiler', async () => {
			seconds = longAgo + 1000;
			await pull();
			seconds = afterBuild + 1000;
			await push('Examples/Sum.strict', 'Run\n');
			await pull();
			assert.strictEqual(await pullWithoutBuild(root), undefined, 'only an example');
			await push('Json/native/Read.c', 'int a;\n');
			await pull();
			assert.ok(await pullWithoutBuild(root));
		});
	});
});
