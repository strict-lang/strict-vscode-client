import * as assert from 'assert';
import { spawnSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { runStrict, runValues } from '../../nativeCompiler';
import { findStrictRoot } from '../../paths';
import { ownServers, stopOwnServers } from '../../strictServers';

suite('Strict servers', () => {
	test('a server belongs to the client running when its cmd started, not to a later process with the same id', () => {
		const processes = [{ id: 11, parent: 10, created: 1100 }, { id: 10, parent: 5, created: 1050 },
			{ id: 21, parent: 20, created: 9000 }, { id: 20, parent: 5, created: 8950 },
			{ id: 31, parent: 30, created: 1200 }, { id: 30, parent: 6, created: 1150 }, { id: 41, parent: 40, created: 1200 }];
		assert.deepStrictEqual(ownServers([11, 21, 31, 41, 51], processes, new Map([[5, { started: 1000, ended: 2000 }]])), [11]);
		assert.deepStrictEqual(ownServers([11, 21, 31], processes, new Map([[5, { started: 1000 }]])), [11, 21]);
	});

	test('values of a file leave no server behind', async function () {
		const root = findStrictRoot(undefined, [], path.resolve(__dirname, '../../..'));
		if (!root) {
			this.skip();
		}
		this.timeout(60000);
		const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-values-'));
		const objects = path.join(root!, 'obj');
		const name = `Valued${path.basename(folder).replace(/[^A-Za-z]/g, '')}`;
		const slot = process.env.STRICT_SLOT;
		process.env.STRICT_SLOT = name;
		const servers = () => fs.readdirSync(objects).filter((file) => file.startsWith('strict.server')).map((file) =>
			path.join(objects, file)).filter((stamp) => {
			try {
				return fs.readFileSync(stamp.replace('strict.server', 'server') + '.log', 'utf8').includes(name);
			} catch {
				return false;
			}
		});
		try {
			fs.writeFileSync(path.join(folder, `${name}.strict`), `has number\nTwice Number\n\t${name}(2).Twice is 4\n\tnumber * 2\n`);
			const run = await runValues(root!, `./${name}.strict`, root!.replace(/\\/g, '/'), folder);
			assert.ok(run.output.includes('Value '), run.output);
			assert.deepStrictEqual(servers(), []);
		} finally {
			servers().forEach((stamp) => ['strict.server', 'strict.free'].forEach((start) =>
				fs.rmSync(stamp.replace('strict.server', start), { force: true })));
			if (slot === undefined) { delete process.env.STRICT_SLOT; } else { process.env.STRICT_SLOT = slot; }
			fs.rmSync(folder, { recursive: true, force: true });
		}
	});

	test('stopOwnServers ends the idle server a run started, one of a terminal and a busy one stay', async function () {
		const root = findStrictRoot(undefined, [], path.resolve(__dirname, '../../..'));
		if (process.platform !== 'win32' || !root) {
			this.skip();
		}
		this.timeout(60000);
		const folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-servers-'));
		const objects = path.join(root!, 'obj');
		const slot = process.env.STRICT_SLOT;
		const stamps = () => new Set(fs.readdirSync(objects).filter((name) => name.startsWith('strict.server')));
		const started = async (name: string, run: () => unknown) => {
			process.env.STRICT_SLOT = `${path.basename(folder)}${name}`;
			const before = stamps();
			await run();
			// other programs start servers at the same time
			const server = [...stamps()].filter((stamp) => !before.has(stamp)).map((stamp) => path.join(objects, stamp)).find((stamp) =>
				fs.readFileSync(stamp.replace('strict.server', 'server') + '.log', 'utf8').includes(name));
			assert.ok(server, `no server for ${name}`);
			return server!;
		};
		const own: string[] = [];
		const ids: number[] = [];
		const runs = (id: number) => { try { return process.kill(id, 0); } catch { return false; } };
		// The cmd around a server holds its logs a moment longer.
		const removed = async (file: string) => {
			for (const end = Date.now() + 5000; fs.existsSync(file) && Date.now() < end;) {
				try {
					fs.rmSync(file);
				} catch {
					await new Promise((resolve) => setTimeout(resolve, 50));
				}
			}
		};
		const ended = async (id: number) => {
			for (const end = Date.now() + 10000; runs(id) && Date.now() < end;) {
				await new Promise((resolve) => setTimeout(resolve, 100));
			}
			return !runs(id);
		};
		try {
			const args = (name: string) => {
				fs.writeFileSync(path.join(folder, `${name}.strict`), 'has number\nTwice Number\n\t' + `${name}(2).Twice is 4\n\tnumber * 2\n`);
				return ['test', `./${name}.strict`, 'unit'];
			};
			own.push(await started('OwnIdle', () => runStrict(root!, args('OwnIdle'), { cwd: folder })));
			own.push(await started('OwnBusy', () => runStrict(root!, args('OwnBusy'), { cwd: folder })));
			own.push(await started('OfTerminal', () => spawnSync(path.join(root!, 'strict.exe'), args('OfTerminal'), { cwd: folder })));
			fs.renameSync(own[1].replace('strict.server', 'strict.free'), own[1].replace('strict.server', 'strict.free') + '.7');
			ids.push(...own.map((stamp) => Number(fs.readFileSync(stamp, 'utf8').split('\n')[1])));
			await stopOwnServers();
			assert.deepStrictEqual(own.map((stamp) => fs.existsSync(stamp)), [false, true, true]);
			assert.ok(await ended(ids[0]), 'the server still runs');
			assert.deepStrictEqual(ids.map(runs), [false, true, true]);
		} finally {
			own.forEach((stamp) => ['', '.7'].forEach((end) => {
				fs.rmSync(stamp, { force: true });
				fs.rmSync(stamp.replace('strict.server', 'strict.free') + end, { force: true });
			}));
			await Promise.all(ids.map(ended));
			await Promise.all(own.flatMap((stamp) => ['.log', '.errors.log'].map((end) =>
				removed(stamp.replace('strict.server', 'server') + end))));
			if (slot === undefined) { delete process.env.STRICT_SLOT; } else { process.env.STRICT_SLOT = slot; }
			fs.rmSync(folder, { recursive: true, force: true });
		}
	});
});
