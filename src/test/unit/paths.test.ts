import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	excludedFolders,compilerFile,
	displayPath,
	besideProjects,
	findStrictRoot,
	newestExistingFile,
	normalizeFsPath,
	projectFolder,
	resolveIn,
	strictDocumentSelector, terminalLinks,
	strictRoots
} from '../../paths';

suite('paths', () => {
	let tempRoot: string;

	setup(() => {
		tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-vscode-'));
	});

	teardown(() => {
		fs.rmSync(tempRoot, { recursive: true, force: true });
	});

	const now = Math.floor(Date.now() / 1000);

	function compilerIn(root: string, secondsAgo: number): string {
		const compiler = path.join(root, compilerFile);
		fs.mkdirSync(path.dirname(compiler), { recursive: true });
		fs.writeFileSync(compiler, '');
		fs.utimesSync(compiler, now - secondsAgo, now - secondsAgo);
		return root;
	}

	test('findStrictRoot uses the newest Strict repository and the bundled copy only without one', () => {
		const extension = path.join(tempRoot, 'strict-vscode-client');
		const bundled = compilerIn(path.join(extension, 'strict'), 0);
		assert.strictEqual(findStrictRoot(undefined, [], extension, ''), bundled);
		const sibling = compilerIn(path.join(tempRoot, 'Strict'), 120);
		assert.strictEqual(findStrictRoot(undefined, [], extension, ''), sibling);
		const workspace = compilerIn(path.join(tempRoot, 'Work'), 60);
		assert.strictEqual(findStrictRoot(undefined, [workspace], extension, ''), workspace);
	});

	test('findStrictRoot uses the first strict on PATH without a repository, before the bundled copy', () => {
		const extension = path.join(tempRoot, 'strict-vscode-client');
		compilerIn(path.join(extension, 'strict'), 0);
		const tools = compilerIn(path.join(tempRoot, 'Tools'), 60);
		const searchPath = [path.join(tempRoot, 'Empty'), tools, compilerIn(path.join(tempRoot, 'Later'), 0)].join(path.delimiter);
		assert.strictEqual(findStrictRoot(undefined, [], extension, searchPath), tools);
		const sibling = compilerIn(path.join(tempRoot, 'Strict'), 120);
		assert.strictEqual(findStrictRoot(undefined, [], extension, searchPath), sibling);
	});

	test('besideProjects are the repositories next to a project, those next to Strict only when no Strict is next to it', () => {
		const project = (...parts: string[]) => {
			const folder = path.join(tempRoot, ...parts);
			fs.mkdirSync(path.join(folder, '.git'), { recursive: true });
			return folder;
		};
		const root = project('Home', 'Strict');
		const [engine, old, distant, friend] = [project('Home', 'Engine'), project('Home', 'OldStrict'), project('Far', 'Distant'),
			project('Far', 'Friend')];
		project('Home', 'website');
		fs.mkdirSync(path.join(tempRoot, 'Home', 'Plain'));
		for (const folder of [root, old]) {
			fs.writeFileSync(path.join(folder, 'Any.strict'), '');
		}
		assert.deepStrictEqual(besideProjects([distant], root), [friend, engine]);
		assert.deepStrictEqual(besideProjects([engine], root), []);
		const near = project('Home', 'Near');
		assert.deepStrictEqual(besideProjects([near], root), [engine]);
		assert.deepStrictEqual(besideProjects([near, engine], root), []);
		assert.deepStrictEqual(besideProjects([path.join(tempRoot, 'Home')], root), [], 'the folder holds them already');
	});

	test('findStrictRoot only uses a configured root', () => {
		compilerIn(path.join(tempRoot, 'Strict'), 0);
		const configured = path.join(tempRoot, 'Configured');
		assert.strictEqual(findStrictRoot(configured, [path.join(tempRoot, 'Strict')]), undefined);
		assert.strictEqual(findStrictRoot(compilerIn(configured, 60), [path.join(tempRoot, 'Strict')]), configured);
	});

	test('newestExistingFile picks the later write', () => {
		const older = path.join(tempRoot, 'old.dll');
		const newer = path.join(tempRoot, 'new.dll');
		fs.writeFileSync(older, '');
		const then = Date.now() - 60_000;
		fs.utimesSync(older, then / 1000, then / 1000);
		fs.writeFileSync(newer, '');
		assert.strictEqual(newestExistingFile([older, newer]), newer);
	});

	test('normalizeFsPath matches the same file across slash and case differences', () => {
		assert.strictEqual(
			normalizeFsPath('C:\\repo\\BaseTypesTest.strict'),
			normalizeFsPath('c:/repo/BaseTypesTest.strict')
		);
	});

	test('document selector always includes a scheme', () => {
		assert.ok(strictDocumentSelector.length > 0);
		for (const selector of strictDocumentSelector) {
			assert.ok(selector.scheme, JSON.stringify(selector));
		}
	});

	test('strictRoots are the configured folder, repositories, PATH and the bundled copy that have strict, each once', () => {
		const extension = path.join(tempRoot, 'strict-vscode-client');
		const bundled = compilerIn(path.join(extension, 'strict'), 0);
		const sibling = compilerIn(path.join(tempRoot, 'Strict'), 0);
		const tools = compilerIn(path.join(tempRoot, 'Tools'), 0);
		const configured = compilerIn(path.join(tempRoot, 'Configured'), 0);
		const searchPath = [path.join(tempRoot, 'Empty'), tools, sibling + path.sep].join(path.delimiter);
		assert.deepStrictEqual(strictRoots(configured, [], extension, searchPath), [configured, sibling, tools, bundled]);
	});

	test('projectFolder is the repository of a file or folder, else the workspace folder holding it, else its own folder', () => {
		const repository = path.join(tempRoot, 'DeltaEngine');
		fs.mkdirSync(path.join(repository, '.git'), { recursive: true });
		const games = path.join(repository, 'Games');
		assert.strictEqual(projectFolder(path.join(games, 'WebWars', 'Scene.strict'), [games]), repository);
		assert.strictEqual(projectFolder(repository, []), repository);
		const plain = path.join(tempRoot, 'Plain');
		assert.strictEqual(projectFolder(path.join(plain, 'Shapes', 'Square.strict'), [tempRoot, plain]), plain);
		assert.strictEqual(projectFolder(path.join(plain, 'Square.strict'), []), plain);
	});

	test('resolveIn resolves a path Strict printed against the first folder that has it, else against the first folder', () => {
		const fonts = path.join(tempRoot, 'DeltaEngine', 'Fonts');
		const strict = path.join(tempRoot, 'Strict');
		fs.mkdirSync(fonts, { recursive: true });
		fs.mkdirSync(path.join(strict, 'Math'), { recursive: true });
		fs.writeFileSync(path.join(fonts, 'BitmapFont.strict'), '');
		fs.writeFileSync(path.join(strict, 'Math', 'Size.strict'), '');
		const folders = [fonts, path.dirname(fonts), strict];
		assert.deepStrictEqual(['BitmapFont.strict', 'Fonts/BitmapFont.strict', 'Math/Size.strict', 'Missing.strict']
			.map((printed) => resolveIn(printed, folders)), [path.join(fonts, 'BitmapFont.strict'),
			path.join(fonts, 'BitmapFont.strict'), path.join(strict, 'Math', 'Size.strict'), path.join(fonts, 'Missing.strict')]);
	});

	test('displayPath shows package/folder/filename relative to Strict root, repository or workspace', () => {
		const strict = path.join(tempRoot, 'Strict');
		const delta = path.join(tempRoot, 'DeltaEngine');
		fs.mkdirSync(path.join(delta, '.git'), { recursive: true });
		assert.strictEqual(displayPath(path.join(strict, 'Math', 'Vector2.strict'), strict, [delta]), 'Strict/Math/Vector2.strict');
		assert.strictEqual(displayPath(path.join(strict, 'Number.strict'), strict, [delta]), 'Strict/Number.strict');
		assert.strictEqual(displayPath(path.join(delta, 'Games', 'StarfallDefense', 'Art.strict'), strict, [delta]),
			'DeltaEngine/Games/StarfallDefense/Art.strict');
		assert.strictEqual(displayPath('C:/Custom/Sub/Widget.strict', undefined, []), 'Custom/Sub/Widget.strict');
	});

	test('excludedFolders are the given names and the outer folders git ignores in the folder, special characters stay out', () => {
		const ignored = new Set(['c:/code/server/data', 'c:/code/server/games/old copy', 'c:/code/server/obj', 'c:/code/other/data',
			'c:/code/server/a{b}']);
		assert.strictEqual(excludedFolders(['obj'], 'C:\\Code\\Server', ignored),
			'{**/obj/**,[dD][aA][tT][aA]/**,[gG][aA][mM][eE][sS]/[oO][lL][dD] [cC][oO][pP][yY]/**}');
		const many = new Set(Array.from({ length: 300 }, (_, index) => `c:/code/server/deep/${index}`).concat('c:/code/server/7'));
		assert.match(excludedFolders([], 'C:/Code/Server', many), /^\{7\/\*\*,(?:[^,]+,){98}[^,]+\}$/);
	});

	test('terminal lines link to files of the program folder, its project, else by name', () => {
		const project = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-links-'));
		try {
			const apps = path.join(project, 'Apps');
			const wrong = path.join(apps, 'Wrong.strict'), helper = path.join(project, 'Common', 'Helper.strict');
			fs.mkdirSync(apps); fs.mkdirSync(path.dirname(helper));
			fs.writeFileSync(wrong, ''); fs.writeFileSync(helper, '');
			const links = (line: string) => terminalLinks(line, [apps, project], [helper]).map((link) =>
				[line.substr(link.startIndex, link.length), link.file, link.line]);
			assert.deepStrictEqual(links('./Apps/Wrong.strict:line 2: NameNotFound: missing'), [['./Apps/Wrong.strict:line 2', wrong, 1]]);
			assert.deepStrictEqual(links('\tat Wrong.Run in Wrong.strict:line 4'), [['Wrong.strict:line 4', wrong, 3]]);
			assert.deepStrictEqual(links('\tat Helper.Half in Helper.strict:line 7'), [['Helper.strict:line 7', helper, 6]]);
			assert.deepStrictEqual(links('\tat Gone.Run in Gone.strict:line 4'), []);
		} finally {
			fs.rmSync(project, { recursive: true });
		}
	});
});
