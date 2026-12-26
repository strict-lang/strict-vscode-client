import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { strictBinaries, strictBinaryPath } from '../../scrunchCache';

suite('stored results', () => {
	let folder: string;
	const write = (name: string, seconds: number) => {
		const file = path.join(folder, 'obj', name);
		fs.writeFileSync(file, '');
		fs.utimesSync(file, seconds, seconds);
		return file;
	};
	setup(() => {
		folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-binaries-'));
		fs.mkdirSync(path.join(folder, 'obj'));
	});
	teardown(() => fs.rmSync(folder, { recursive: true, force: true }));

	test('each version of strict has its own, the newest is used, a namesake or side file is not', () => {
		const file = path.join(folder, 'Vector2.strict');
		assert.deepStrictEqual(strictBinaries(file), []);
		assert.strictEqual(strictBinaryPath(file), path.join(folder, 'obj', 'Vector2.strictbinary'));
		const legacy = write('Vector2.strictbinary', 1000), first = write('Vector2.706034383.strictbinary', 3000),
			second = write('Vector2.3104625202566656.strictbinary', 2000);
		for (const other of ['Vector2.706034383.used', 'Vector2Next.706034383.strictbinary', 'Vector2.706034383.strictbinary.gate']) {
			write(other, 9000);
		}
		assert.deepStrictEqual(strictBinaries(file), [first, second, legacy]);
		fs.utimesSync(second, 5000, 5000);
		assert.strictEqual(strictBinaryPath(file), second, 'written again by the other version');
		fs.rmSync(second);
		assert.strictEqual(strictBinaryPath(file), first);
	});

	test('a deleted obj folder has none', () => {
		write('Vector2.1.strictbinary', 1000);
		fs.rmSync(path.join(folder, 'obj'), { recursive: true });
		assert.deepStrictEqual(strictBinaries(path.join(folder, 'Vector2.strict')), []);
	});
});
