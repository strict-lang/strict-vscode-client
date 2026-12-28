import * as assert from 'assert';
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { compilerFile, findStrictRoot } from '../../paths';
import { connections, hasNewVm, PlayedProgram, runsBesideServer, startedBy } from '../../playedProgram';
import { listProcesses, serversIn } from '../../strictServers';

suite('Played program', () => {
	test('strict of the first new VM and later ones start programs in their own process', () => {
		assert.deepStrictEqual(['1.0 2026-12-28 00:29\n', '1.0 2026-12-28 09:22\r\n', '1.1 2027-01-02 08:00', '1.0 2026-12-27 18:03\n', 'unknown', '']
			.map(hasNewVm), [true, true, true, false, false, false]);
	});

	test('connections are those of the process in any language of Windows', () => {
		const printed = 'Aktive Verbindungen\r\n\r\n  Proto  Lokale Adresse  Remoteadresse  Status  PID\r\n' +
			'  TCP    127.0.0.1:5001    127.0.0.1:64152    HERGESTELLT     77\r\n' +
			'  TCP    127.0.0.1:64152   127.0.0.1:5001     HERGESTELLT     9\r\n' +
			'  TCP    192.168.1.2:5002  10.0.0.1:443       ESTABLISHED     77\r\n';
		assert.deepStrictEqual([connections(printed, 77), connections(printed, 7)], [[[5001, 64152]], []]);
	});

	test('what a program started is ended without strict servers and older processes', () => {
		const processes = [{ id: 1, parent: 0, created: 100 }, { id: 2, parent: 1, created: 110 }, { id: 3, parent: 2, created: 120 },
			{ id: 4, parent: 1, created: 50 }, { id: 5, parent: 1, created: 130 }, { id: 6, parent: 5, created: 140, isServer: true },
			{ id: 7, parent: 6, created: 150 }, { id: 8, parent: 7, created: 160 }, { id: 9, parent: 0, created: 170 }];
		assert.deepStrictEqual(startedBy(1, 100, processes), [2, 3]);
		assert.deepStrictEqual(startedBy(1, 100, processes.slice(1)), [2, 3], 'also when it is gone');
	});

	suite('with the installed strict', function () {
		this.timeout(60000);
		const ticking = 'Run\n\tfor Range(0, 1200)\n\t\tFile("ticks.txt").Append("tick ")\n\t\tProcess.Wait(0.05)\n';
		const slot = process.env.STRICT_SLOT;
		const root = findStrictRoot(undefined, [], path.resolve(__dirname, '../../..'))!;
		const servers = new Set<number>();
		const children: ChildProcess[] = [];
		let folder: string;
		suiteSetup(async function () {
			if (process.platform !== 'win32' || !root || process.env.STRICT_RUN === 'vm') {
				this.skip();
			}
			folder = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-played-'));
			process.env.STRICT_SLOT = path.basename(folder);
		});
		suiteTeardown(async () => {
			children.forEach((child) => child.kill());
			for (const { id, stamp } of root ? await serversIn(path.join(root, 'obj')) : []) {
				if (servers.has(id)) {
					try { process.kill(id); } catch { /* ended */ }
					[stamp, stamp.replace('strict.server', 'strict.free')].forEach((file) => fs.rmSync(file, { force: true }));
				}
			}
			if (slot === undefined) { delete process.env.STRICT_SLOT; } else { process.env.STRICT_SLOT = slot; }
			if (folder) { fs.rmSync(folder, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 }); }
		});

		const until = async (what: string, isDone: () => boolean | Promise<boolean>) => {
			for (const end = Date.now() + 20000; !await isDone(); await new Promise((resolve) => setTimeout(resolve, 20))) {
				assert.ok(Date.now() < end, what);
			}
		};
		const ticks = (name: string) => fs.statSync(path.join(folder, name, 'ticks.txt'), { throwIfNoEntry: false })?.size ?? 0;
		const write = (name: string) => {
			fs.mkdirSync(path.join(folder, name), { recursive: true });
			const source = path.join(folder, name, `${name}.strict`);
			fs.writeFileSync(source, ticking);
			return source;
		};
		const start = (source: string) => {
			const child = spawn(path.join(root, compilerFile), ['run', path.basename(source)], { cwd: path.dirname(source), windowsHide: true, stdio: 'ignore' });
			children.push(child);
			return { child, program: new PlayedProgram(child.pid!, root, source) };
		};
		const running = async (name: string) => {
			const before = ticks(name);
			await new Promise((resolve) => setTimeout(resolve, 500));
			return ticks(name) > before;
		};
		/** The servers of this test: those its clients started. */
		const own = async () => {
			const listed = await listProcesses();
			const parents = new Map(listed.map(({ id, parent }) => [id, parent]));
			const found = listed.filter(({ id, isServer }) => isServer &&
				children.some((child) => child.pid === parents.get(parents.get(id) ?? 0))).map(({ id }) => id);
			found.forEach((id) => servers.add(id));
			return found;
		};

		test('stopped, its server stays and serves the next start, two programs run beside each other', async () => {
			const [first, second] = [write('First'), write('Second')];
			assert.ok(await runsBesideServer(root, first));
			const one = start(first);
			await until('the first starts', () => ticks('First') > 0);
			const started = await own();
			assert.strictEqual(started.length, 1, 'one server');
			const two = start(second);
			await until('the second starts', () => ticks('Second') > 0);
			const going = async (name: string) => {
				const before = ticks(name);
				await until(`${name} goes on`, () => ticks(name) > before);
			};
			await going('First');
			await one.program.stop();
			assert.strictEqual(await running('First'), false);
			await going('Second');
			assert.ok(process.kill(started[0], 0), 'the server goes on');
			await Promise.all([two.program.stop(), two.program.stop()]);
			assert.strictEqual(await running('Second'), false);
			assert.deepStrictEqual((await own()).filter((id) => !started.includes(id)), []);
		});

		test('stopped while it is compiled it never starts', async () => {
			for (const wait of [0, 30, 60]) {
				const { program } = start(write(`Early${'abc'[wait / 30]}`));
				await new Promise((resolve) => setTimeout(resolve, wait));
				await program.stop();
			}
			await new Promise((resolve) => setTimeout(resolve, 1500));
			const left = fs.readdirSync(folder).filter((name) => name.startsWith('Early'));
			for (const name of left) {
				assert.strictEqual(await running(name), false, name);
			}
			await own();
		});

		test('one the new VM refuses runs inside the server, Stop and the end of its process end it there', async () => {
			const source = write('Refused');
			const image = path.join(folder, 'Refused', 'obj', 'Refused.steps');
			const linked = start(source);
			await until('it starts', () => ticks('Refused') > 0);
			await linked.program.stop();
			const text = fs.readFileSync(image, 'latin1');
			for (const end of ['stop', 'process']) {
				fs.writeFileSync(image, `${text.slice(0, text.indexOf('\n\n'))}\n\nrefused unsupported: a test`, 'latin1');
				assert.strictEqual(await runsBesideServer(root, source), false, 'the next Play starts it without a server');
				const { child, program } = start(source);
				const before = ticks('Refused');
				await until(`it starts for ${end}`, () => ticks('Refused') > before);
				await own();
				if (end === 'process') {
					await new Promise((resolve) => setTimeout(resolve, 1500));
					child.kill();
					await program.ended();
				} else {
					await program.stop();
				}
				assert.strictEqual(await running('Refused'), false, end);
			}
		});
	});
});
