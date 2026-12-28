import * as path from 'path';
import Mocha = require('mocha');
import { glob } from 'glob';
import { stopOwnServers } from '../../strictServers';

/** Leaves the tests of one part, STRICT_TEST_PART is e.g. 0/4 for the first of four: every count-th suite, a suite with its own
 * setup is split by tests. Returns how many tests all parts have. */
function keepPart(all: Mocha.Suite, part: number, count: number): number {
	const total = all.total();
	const isOwn = (_: unknown, index: number) => index % count === part;
	const split = all.suites.filter((suite) => suite.title === 'editing with the installed strict');
	split.forEach((suite) => suite.tests = suite.tests.filter(isOwn));
	all.suites = [...all.suites.filter((suite) => !split.includes(suite)).filter(isOwn), ...split];
	return total;
}

export async function run(): Promise<void> {
	const mocha = new Mocha({
		ui: 'tdd',
		color: true
	});
	const testsRoot = path.resolve(__dirname, '..');
	const files = (await glob('**/*.test.js', { cwd: testsRoot })).sort();
	for (const file of files) {
		mocha.addFile(path.resolve(testsRoot, file));
	}
	await mocha.loadFilesAsync();
	mocha.files = [];
	const [part, count] = (process.env.STRICT_TEST_PART ?? '0/1').split('/').map(Number);
	console.log(`Part ${part + 1} of ${count}, ${keepPart(mocha.suite, part, count)} tests in all parts`);
	return new Promise<void>((resolve, reject) => {
		try {
			mocha.run((failures: number) => {
				if (failures > 0) {
					reject(new Error(`${failures} tests failed.`));
				} else {
					resolve();
				}
			});
		} catch (err) {
			console.error(err);
			reject(err);
		}
	}).finally(stopOwnServers); // VS Code is ended without its deactivate, servers would keep their memory for hours
}
