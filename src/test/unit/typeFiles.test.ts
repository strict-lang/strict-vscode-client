import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { normalizeFsPath } from '../../paths';
import { visibleFrom } from '../../strictIndex';
import { TypeFiles } from '../../typeFiles';

suite('type files', () => {
	let folder: string;
	const write = (name: string, text: string) => {
		fs.writeFileSync(path.join(folder, name), text);
		return path.join(folder, name);
	};
	const names = (files: TypeFiles) => files.types().map((type) => `${type.name} ${type.members.map((member) => member.name).join(' ')}`);
	setup(() => folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-types-')));
	teardown(() => fs.rmSync(folder, { recursive: true, force: true }));

	test('a changed file is read again alone, the others are not scanned', () => {
		const first = write('First.strict', 'has number\n');
		write('Second.strict', 'has text\n');
		const files = new TypeFiles(() => [folder]);
		const [, second] = files.types();
		assert.deepStrictEqual(names(files), ['First number', 'Second text']);
		write('First.strict', 'has number\nhas other Text\n');
		fs.utimesSync(first, new Date(), new Date(Date.now() + 2000));
		write('Third.strict', 'has name\n');
		files.changed(first);
		assert.deepStrictEqual(names(files), ['First number other', 'Second text']);
		assert.strictEqual(files.types()[1], second);
	});

	test('load reads without blocking, a file changed meanwhile is read again', async () => {
		const first = write('First.strict', 'has number\n');
		const files = new TypeFiles(() => [folder]);
		const read = fs.readFileSync;
		const readFolder = fs.readdirSync;
		const blocked: unknown[] = [];
		// in VS Code the extension reads other files at the same time
		const note = (file: unknown) => String(file).startsWith(folder) && blocked.push(file);
		const real = require('fs');
		real.readFileSync = (...args: Parameters<typeof read>) => { note(args[0]); return read(...args); };
		real.readdirSync = (...args: Parameters<typeof readFolder>) => { note(args[0]); return readFolder(...args); };
		try {
			const loading = files.load();
			write('First.strict', 'has number\nhas other Text\n');
			fs.utimesSync(first, new Date(), new Date(Date.now() + 2000));
			files.changed(first);
			await loading;
			assert.deepStrictEqual(names(files), ['First number other']);
			assert.deepStrictEqual(blocked, []);
		} finally {
			Object.assign(real, { readFileSync: read, readdirSync: readFolder });
		}
	});

	test('a file that came or went is updated alone, one in obj is not listed', () => {
		const first = write('First.strict', 'has number\n');
		const files = new TypeFiles(() => [folder]);
		assert.deepStrictEqual(names(files), ['First number']);
		files.changed(write('Second.strict', 'has text\n'));
		fs.mkdirSync(path.join(folder, 'obj'));
		files.changed(write(path.join('obj', 'Third.strict'), 'has text\n'));
		assert.deepStrictEqual(names(files), ['First number', 'Second text']);
		fs.unlinkSync(first);
		files.changed(first);
		assert.deepStrictEqual(names(files), ['Second text']);
	});

	test('unwatched folders are scanned in the background every 30 s, unchanged types keep their array', async () => {
		write('First.strict', 'has number\n');
		const files = new TypeFiles(() => [folder]);
		const types = files.types();
		const now = Date.now;
		const later = async (seconds: number) => {
			Date.now = () => now() + seconds * 1000;
			try {
				assert.strictEqual(files.types(), types);
			} finally {
				Date.now = now;
			}
			await new Promise((resolve) => setTimeout(resolve, 100));
		};
		await later(31);
		assert.strictEqual(files.types(), types);
		write('Second.strict', 'has text\n');
		await later(62);
		for (const end = Date.now() + 5000; names(files).length < 2 && Date.now() < end;) {
			await new Promise((resolve) => setTimeout(resolve, 20));
		}
		assert.deepStrictEqual(names(files), ['First number', 'Second text']);
	});

	test('types of projects beside are known after the own and Strict ones, only from folders with tracked files', async () => {
		const [own, strict, beside] = ['Own', 'Strict', 'Beside'].map((name) => path.join(folder, name));
		for (const name of ['Own/Games', 'Strict/Math', 'Beside/Fonts', 'Beside/Data']) {
			fs.mkdirSync(path.join(folder, name), { recursive: true });
		}
		write('Own/Games/Player.strict', 'has number\n');
		write('Strict/Math/Size.strict', 'has width Number\n');
		write('Beside/Size.strict', 'has old Number\n');
		write('Beside/Fonts/Font.strict', 'has name\n');
		write('Beside/Data/Saved.strict', 'has number\n');
		write('Beside/Fonts/Glyph.strict', 'has number\n');
		const files = new TypeFiles(() => [own, strict], undefined, () => [beside],
			async () => ['.', 'Fonts']);
		await files.load();
		assert.deepStrictEqual(files.types().map((type) => type.name).sort(), ['Font', 'Glyph', 'Player', 'Size', 'Size']);
		assert.deepStrictEqual(files.own().map((type) => type.name).sort(), ['Player', 'Size']);
		const sizeFrom = (file: string) => visibleFrom(path.join(folder, file), files.types()).find((type) => type.name === 'Size')!.members[0].name;
		assert.deepStrictEqual([sizeFrom('Own/Games/Player.strict'), sizeFrom('Beside/Fonts/Font.strict')], ['width', 'old']);
	});

	test('files git ignores like copied packages are no types, git is asked again only for new files', async () => {
		fs.mkdirSync(path.join(folder, 'Copies'));
		write('First.strict', 'has number\n');
		write(path.join('Copies', 'First.strict'), 'has old Number\n');
		let asked = 0;
		const files = new TypeFiles(() => [folder], async () => {
			asked++;
			return new Set([normalizeFsPath(path.join(folder, 'Copies'))]);
		});
		const readFolder = fs.promises.readdir;
		const read: string[] = [];
		Object.assign(fs.promises, { readdir: (...args: Parameters<typeof readFolder>) => {
			read.push(path.relative(folder, String(args[0])));
			return readFolder(...args);
		} });
		try {
			await files.load();
		} finally {
			Object.assign(fs.promises, { readdir: readFolder });
		}
		assert.deepStrictEqual(read.filter((name) => !name.startsWith('..')), [''], 'an ignored folder may hold a hundred thousand others');
		assert.deepStrictEqual(names(files), ['First number']);
		files.changed(write(path.join('Copies', 'Second.strict'), 'has text\n'));
		await files.load();
		assert.deepStrictEqual([names(files), asked], [['First number'], 1]);
		files.changed(write('Third.strict', 'has text\n'));
		await files.load();
		assert.deepStrictEqual([names(files), asked], [['First number', 'Third text'], 2]);
	});
});
