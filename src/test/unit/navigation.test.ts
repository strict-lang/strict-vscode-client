import * as assert from 'assert';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
	callers, calls, definitionAt, Edit, Hit, implementationsAt, implementationsOf, memberAt, nameError, nativeImplementation,
	references, renameEdits, Target, targetAt, typeAt
} from '../../navigationModel';
import { typeNameFromPath } from '../../scrunchDiscover';
import { parseType } from '../../strictIndex';

const sources = [
	['C:/Strict/Number.strict', 'has iterator', 'constant Epsilon = 0.00001', 'Clamp(minimum = 0, maximum = 1) Number',
		'\t1.7.Clamp(0.5, 1.5) is 1.5', '\tvalue > maximum then maximum else value < minimum then minimum else value',
		'Absolute Number', '\t-1.Absolute is 1', '\tvalue < 0 then -value else value'],
	['C:/Strict/Text.strict', 'has characters', 'Length Number', '\t"ab".Length is 2', '\tcharacters.Length'],
	['C:/Strict/List.strict', 'has iterator', 'has elements Generics', 'Length Number', '\t(1, 2).Length is 2', '\t2',
		'in(element Generic) Boolean', '\t2 is in (1, 2)', '\telements.Contains(element)'],
	['C:/Strict/Iterator.strict', 'has length', 'for Iterator(Generic)', 'in(element Generic) Boolean'],
	['C:/Strict/Logger.strict', 'has textWriter', 'Log(text)', '\ttextWriter.Write(text)'],
	['C:/Code/Temperature.strict', 'has celsius Number', 'Limited(low Number, high Number) Number',
		'\tTemperature(30).Limited(0, 20) is 20', '\tclamped = celsius.Clamp(low, high)', '\tlogger.Log("Clamp " + clamped)',
		'\t(clamped - low).Absolute + low'],
	['C:/Code/Cell.strict', 'has color Number', 'Brightness Number', '\tCell(5).Brightness is 5', '\tcolor'],
	['C:/Code/Board.strict', 'has cells', 'has origin Code/Cell', 'Paint(cell) Cells',
		'\tBoard(List(Cell)).Paint(Cell(2)) is (Cell(2))', '\tmutable painted = List(Mutable(Cell))',
		'\tcells + painted + cell + "Cell"'],
	['C:/Code/Game.strict', 'has board', 'Count Number', '\tGame(Board(List(Cell))).Count is 0', '\tboard.cells.Length',
		'Total Number', '\tGame(Board(List(Cell))).Total is 1', '\tfor board.cells', '\t\t1']
].map(([file, ...lines]) => ({ file, text: lines.join('\n') }));
const types = sources.map((source) => parseType(source.file, source.text));
const [number, text, , iterator, , temperature, cell] = types;
const source = (name: string) => sources.find((candidate) => typeNameFromPath(candidate.file) === name)!;
const target = (name: string, line: number, character: number) => targetAt(source(name), types, line, character);
const at = (hits: Array<{ file: string; line: number; character?: number }>) =>
	hits.map((hit) => [typeNameFromPath(hit.file), hit.line, hit.character].filter((part) => part !== undefined).join(':'));
const renamed = (edits: Edit[], name: string) => source(name).text.split('\n').map((line, index) => edits.filter((edit) =>
	edit.file === source(name).file && edit.line === index).sort((first, second) => second.character - first.character)
	.reduce((result, edit) => result.slice(0, edit.character) + edit.text + result.slice(edit.character + edit.length), line));
const rename = (renamedTarget: Target, name: string) =>
	renameEdits(renamedTarget, name, references(renamedTarget, sources, types));
// Namesakes come first, Strict finds the types of the own package before those of other packages.
const game = [
	['C:/Arcade/Sound.strict', 'Play(name Text)', '\tSound.Play("a") is not Error', '\tname'],
	['C:/Engine/Games/Other/Art.strict', 'has colors Number', 'Play(name Text)', '\tArt(1).Play("a") is not Error', '\tcolors'],
	['C:/Engine/Games/Other/Menu.strict', 'has page Number'],
	['C:/Engine/Audio/Sound.strict', 'Play(name Text)'],
	['C:/Engine/Input.strict', 'has buttons Number', 'constant Screen = Screen(1)'],
	['C:/Engine/Screen.strict', 'has width Number'],
	['C:/Engine/Audio/Speaker.strict', 'has Sound', 'Play(name Text)', '\tSpeaker.Play("a") is not Error', '\tname'],
	['C:/Engine/Games/Starfall/Art.strict', 'has sounds Number', 'Play(name Text)', '\tArt(1).Play("a") is not Error', '\tsounds'],
	['C:/Engine/Games/Starfall/Menu.strict', 'has art Art', 'Opened Menu', '\tMenu(Art(1)).Opened is Menu(Art(1))', '\tvalue'],
	['C:/Engine/Games/Starfall/Starfall.strict', 'has menu Menu', 'has sound Sound', 'has last Input', 'Run', '\tStarfall(Menu(Art(1))).Run is not Error',
		'\tmenu.art.Play("Click")', '\tmenu.Opened.art.Play("Again")', '\tsound.Play("Hit")', '\tScreen(5).width',
		'\tshown = menu.Opened', '\tshown.art.Play("Shown")', '\tmissing.Play("Lost")']
].map(([file, ...lines]) => ({ file, text: lines.join('\n') }));
const gameTypes = game.map((gameSource) => parseType(gameSource.file, gameSource.text));
const starfall = game[game.length - 1];
const inStarfall = (line: number, word: string, occurrence = 0) => {
	const text = starfall.text.split('\n')[line];
	const character = text.split(word).slice(0, occurrence + 1).join(word).length + 1;
	return { line, character };
};
const places = (found: Array<{ file: string; line: number }>) => found.map((place) =>
	`${place.file.split('/').slice(-2).join('/')}:${place.line}`);

suite('navigation', () => {
	test('targetAt takes parameters and locals also where declared, members through receivers, types also from plurals', () => {
		const describe = (found?: Target) => found && `${found.owner.name}.${found.name}${found.method ? ` in ${found.method.name}`
			: ''}${found.isType ? ' type' : ''}`;
		assert.deepStrictEqual([target('Temperature', 1, 9), target('Temperature', 3, 4), target('Temperature', 3, 20),
			target('Temperature', 5, 20), target('Logger', 0, 5), target('Game', 6, 6), target('Board', 2, 13),
			target('Iterator', 2, 0), target('Temperature', 4, 15)].map(describe), ['Temperature.low in Limited',
			'Temperature.clamped in Limited', 'Number.Clamp', 'Number.Absolute', 'Logger.textWriter', 'Game.board',
			'Cell.Cell type', 'Iterator.in', undefined]);
	});

	test('a local is renamed from its declaration on, never to the name of another local', () => {
		const counter = { file: 'C:/Code/Counter.strict', text: ['has number', 'Next Number', '\tCounter(1).Next is 3',
			'\tdoubled = number * 2', '\tcount = doubled + 1', '\tother = 2', '\tcount + other'].join('\n') };
		const all = [...types, parseType(counter.file, counter.text)];
		const local = targetAt(counter, all, 4, 2)!;
		assert.deepStrictEqual(at(references(local, [...sources, counter], all)), ['Counter:4:1', 'Counter:6:1']);
		assert.strictEqual(nameError(local, 'other', all), 'other already exists');
	});

	test('references of a method are its declaration and the calls on its type, literals included, texts left out', () => {
		const referenced = (owner: typeof number, name: string) => at(references({ name, owner }, sources, types));
		assert.deepStrictEqual(referenced(number, 'Clamp'), ['Number:2:0', 'Number:3:5', 'Temperature:3:19']);
		assert.deepStrictEqual(referenced(number, 'Absolute'), ['Number:5:0', 'Number:6:4', 'Temperature:5:17']);
		assert.deepStrictEqual(referenced(text, 'Length'), ['Text:1:0', 'Text:2:6']);
	});

	test('references of a parameter stay inside its method', () => {
		assert.deepStrictEqual(at(references(target('Temperature', 1, 9)!, sources, types)),
			['Temperature:1:8', 'Temperature:3:25', 'Temperature:5:12', 'Temperature:5:28']);
	});

	test('renaming a type renames plurals, generic and package uses and the members and parameters named after it', () => {
		const edits = rename({ name: 'Cell', owner: cell, isType: true }, 'Tile');
		assert.deepStrictEqual(renamed(edits, 'Cell')[2], '\tTile(5).Brightness is 5');
		assert.deepStrictEqual(renamed(edits, 'Board'), ['has tiles', 'has origin Code/Tile', 'Paint(tile) Tiles',
			'\tBoard(List(Tile)).Paint(Tile(2)) is (Tile(2))', '\tmutable painted = List(Mutable(Tile))',
			'\ttiles + painted + tile + "Cell"']);
		assert.deepStrictEqual(renamed(edits, 'Game').slice(2, 4), ['\tGame(Board(List(Tile))).Count is 0',
			'\tboard.tiles.Length']);
	});

	test('renaming an implicitly typed member or parameter writes out the type it had', () => {
		const member = rename(target('Logger', 0, 5)!, 'output');
		assert.deepStrictEqual(renamed(member, 'Logger'), ['has output TextWriter', 'Log(text)', '\toutput.Write(text)']);
		const parameter = rename(target('Board', 2, 7)!, 'tile');
		assert.deepStrictEqual([renamed(parameter, 'Board')[2], renamed(parameter, 'Board')[5]],
			['Paint(tile Cell) Cells', '\tcells + painted + tile + "Cell"']);
	});

	test('nameError rejects keywords, value, too short or long names, lower case types and taken names', () => {
		const type: Target = { name: 'Cell', owner: cell, isType: true };
		assert.deepStrictEqual(['Tile', 'tile', 'Board', 'X', 'is', 'value', 'Ti_le', 'T'.repeat(51)].map((name) =>
			nameError(type, name, types) === undefined), [true, false, false, false, false, false, false, false]);
		const logger = types.find((type) => type.name === 'Logger')!;
		assert.deepStrictEqual(['output', 'Log'].map((name) =>
			nameError({ name: 'textWriter', owner: logger }, name, types) === undefined), [true, false]);
	});

	test('typeAt is the type of the expression before the cursor, lists give their element type', () => {
		assert.deepStrictEqual([typeAt(source('Temperature'), types, 1, 11), typeAt(source('Temperature'), types, 5, 9),
			typeAt(source('Temperature'), types, 3, 24), typeAt(source('Temperature'), types, 4, 7),
			typeAt(source('Board'), types, 0, 9)].map((type) => type?.name), ['Number', 'Number', 'Number', 'Logger', 'Cell']);
	});

	test('implementationsOf a trait are the types having it, of a trait method their methods of that name, else itself', () => {
		const implemented = (implementedTarget: Target) => at(implementationsOf(implementedTarget, types));
		assert.deepStrictEqual(implemented({ name: 'Iterator', owner: iterator, isType: true }), ['Number:0', 'List:0']);
		assert.deepStrictEqual(implemented({ name: 'iterator', owner: number }), ['Number:0', 'List:0']);
		assert.deepStrictEqual(implemented(target('Iterator', 2, 0)!), ['List:5']);
		assert.deepStrictEqual(implemented({ name: 'Number', owner: number, isType: true }), ['Number:0']);
	});

	test('definitions follow the real types of members, member chains and return types, never a namesake or a constant of a member type', () => {
		const defined = (line: number, word: string, occurrence = 0) => {
			const position = inStarfall(line, word, occurrence);
			return places([definitionAt(starfall, gameTypes, position.line, position.character)!])[0];
		};
		assert.deepStrictEqual([defined(5, 'menu'), defined(5, 'art'), defined(5, 'Play'), defined(6, 'Opened'),
			defined(6, 'art'), defined(6, 'Play'), defined(0, 'Menu'), defined(7, 'Play'), defined(8, 'Screen')],
			['Starfall/Starfall.strict:0', 'Starfall/Menu.strict:0', 'Starfall/Art.strict:1', 'Starfall/Menu.strict:1',
			'Starfall/Menu.strict:0', 'Starfall/Art.strict:1', 'Starfall/Menu.strict:0', 'Audio/Sound.strict:0',
			'Engine/Screen.strict:0']);
	});

	test('implementations of a trait method called on a member are the methods of the types having the trait, of a local its declaration', () => {
		const implemented = (line: number, word: string) => {
			const position = inStarfall(line, word);
			return places(implementationsAt(starfall, gameTypes, position.line, position.character));
		};
		assert.deepStrictEqual([implemented(7, 'Play'), implemented(5, 'Play'), implemented(10, 'shown')],
			[['Audio/Speaker.strict:1'], ['Starfall/Art.strict:1'], ['Starfall/Starfall.strict:9']]);
	});

	test('hover shows the member a receiver of known type has, nothing for an unknown receiver with namesakes', () => {
		const hovered = (line: number, word: string) => {
			const position = inStarfall(line, word);
			const entry = memberAt(starfall, gameTypes, position.line, position.character);
			return entry && places([{ file: entry.owner.file, line: entry.method?.line ?? entry.member!.line }])[0];
		};
		assert.deepStrictEqual([hovered(10, 'art'), hovered(10, 'Play'), hovered(11, 'Play'), hovered(8, 'Screen')],
			['Starfall/Menu.strict:0', 'Starfall/Art.strict:1', undefined, undefined]);
	});

	test('callers group the references by calling method, tests apart, calls are the methods an implementation calls', () => {
		const groups = callers(references({ name: 'Clamp', owner: number }, sources, types));
		assert.deepStrictEqual(groups.map((group: Hit[]) => `${typeNameFromPath(group[0].file)}.${group[0].method?.name}${
			group[0].isTest ? ' test' : ''}`), ['Number.Clamp test', 'Temperature.Limited']);
		assert.deepStrictEqual(calls(source('Temperature'), 1, types).map((call) => `${call.entry.owner.name}.${call.entry.name}`),
			['Number.Clamp', 'Logger.Log', 'Number.Absolute']);
	});

	test('F12 and hover resolve members on parenthesized arithmetic expressions like (value / Length).Floor', () => {
		const floorNumber = { file: 'C:/Strict/Number.strict', text: ['has iterator', 'Floor Number', '\t2.4.Floor is 2',
			'\tvalue', '/(other) Number', '\tvalue / other'].join('\n') };
		const building = { file: 'C:/Code/Building.strict', text: 'has height Number\nFloor Number\n\theight\n' };
		const averaging = { file: 'C:/Code/Averaging.strict', text: ['has numbers', 'Length Number', '\tnumbers.Length',
			'Floored Number', '\tfor numbers', '\t\t(value / Length).Floor'].join('\n') };
		const allSources = [floorNumber, building, averaging, source('List')];
		const allTypes = allSources.map((item) => parseType(item.file, item.text));
		const floorColumn = averaging.text.split('\n')[5].indexOf('Floor') + 1;
		assert.deepStrictEqual(definitionAt(averaging, allTypes, 5, floorColumn), { file: floorNumber.file, line: 1 });
		assert.strictEqual(memberAt(averaging, allTypes, 5, floorColumn)?.owner.name, 'Number');
	});

	test('native C lookup navigates from traits and bodyless methods to native/*.c functions', () => {
		const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'strict-native-'));
		try {
			const frameworks = path.join(tempRoot, 'Frameworks');
			const nativeFolder = path.join(frameworks, 'native');
			fs.mkdirSync(nativeFolder, { recursive: true });
			const steamFile = path.join(frameworks, 'SteamNative.strict');
			const steamSource = {
				file: steamFile,
				text: 'Opened Number\nAvatarData Numbers\nAvatarPixels Numbers\n\tAvatarPixels.Length >= 0\n\tAvatarData\n'
			};
			const steamC = path.join(nativeFolder, 'SteamNative.c');
			fs.writeFileSync(steamC, [
				'#include "strict.h"',
				'STRICT_EXPORT double SteamNative_Opened(double self)',
				'{',
				'\treturn 1;',
				'}',
				'STRICT_EXPORT double SteamNative_AvatarData(double self)',
				'{',
				'\treturn 0;',
				'}'
			].join('\n'));
			const artFile = path.join(tempRoot, 'Games', 'Art.strict');
			const artSource = { file: artFile, text: 'Loaded Number\n\tSteamNative.AvatarData.Length\n' };
			const steamType = parseType(steamFile, steamSource.text);
			const allTypes = [steamType, parseType(artFile, artSource.text), ...types];
			assert.deepStrictEqual(nativeImplementation(steamType, 'AvatarData'), {
				file: steamC, line: 5, preview: 'STRICT_EXPORT double SteamNative_AvatarData(double self)'
			});
			assert.strictEqual(nativeImplementation(steamType, 'AvatarPixels'), undefined);
			assert.deepStrictEqual(definitionAt(artSource, allTypes, 1, 15), { file: steamC, line: 5 });
			assert.deepStrictEqual(definitionAt(artSource, allTypes, 1, 3), { file: steamC, line: 1 });
			assert.deepStrictEqual(definitionAt(steamSource, allTypes, 1, 2), { file: steamC, line: 5 });
			assert.deepStrictEqual(implementationsAt(artSource, allTypes, 1, 15), [{ file: steamC, line: 5 }]);
		} finally {
			fs.rmSync(tempRoot, { recursive: true, force: true });
		}
	});

	// found by looking up every name of two games: 1 of 30 had no definition
	const place = [
		['C:/Code/Number.strict', 'Absolute Number', '\tvalue'],
		['C:/Code/List.strict', 'has iterator', 'has elements Generics', 'First Generic', '\telements(0)', 'Length Number', '\t2'],
		['C:/Code/Iterator.strict', 'has length', 'for Iterator(Generic)'],
		['C:/Code/Spot.strict', 'has left Number', 'has top Number', 'constant Home = Moved(1)', 'Moved(by Number, down = 0) Spot',
			'\tSpot(1, 2).Moved(3, down = 1).left is 4', '\tSpot(left + by, top + down)', '-(other) Spot', '\tSpot(1, 2) - Spot(1, 2) is Spot(0, 0)',
			'\tSpot(left - other.left, top - other.top)'],
		['C:/Code/Marker.strict', 'has spot', 'has size = 1', 'Marker(times Number) Number', '\ttimes', 'Spots(from Number, to Number) List(Spot)',
			'\t(spot, spot)', 'Wide(size Number) Number', '\tother = Marker(spot, size = size)', '\tother.Spots(1, 2)(0).left + Marker(',
			'\t\tSpot(1, 2),', '\t\tsize = 3).spot.top', 'Far Number', '\t(spot - Spot(1, 2)).left + Spot.Home.top',
			'Both Number', '\tfor first, second in (1, 2), (3, 4)', '\t\tfirst * second', 'Named Number', '\touter.Marker(spot, size = 2).size']
	].map(([file, ...lines]) => ({ file, text: lines.join('\n') }));
	const placeTypes = place.map((source) => parseType(source.file, source.text));
	const marker = place[4];
	const where = (line: number, word: string, last = false) => {
		const text = marker.text.split('\n')[line];
		const found = definitionAt(marker, placeTypes, line, last ? text.lastIndexOf(word) : text.indexOf(word));
		return found && `${typeNameFromPath(found.file)}:${found.line}`;
	};
	const uses = (type: number, line: number, character: number) =>
		references(targetAt(place[type], placeTypes, line, character)!, place, placeTypes).map((hit) =>
			`${typeNameFromPath(hit.file)}:${hit.line}:${hit.character}`);

	test('definition finds names after two brackets, operators, constants made by a method and in statements of several lines', () => {
		assert.deepStrictEqual([where(8, 'left'), where(10, 'top'), where(12, 'left'), where(12, 'top')],
			['Spot:0', 'Spot:1', 'Spot:0', 'Spot:1']);
	});

	test('definition finds both names of a loop and the type outer names next to a method called like it', () => {
		assert.deepStrictEqual([where(15, 'first'), where(15, 'second'), where(17, 'Marker')], ['Marker:14', 'Marker:14', 'Marker:0']);
	});

	test('definition finds names after a backslash in a text, of pairs, of lists of lists and of a type a method is called like', () => {
		const files = [['C:/Base/Text.strict', 'has characters', 'Clean Text', '\tvalue', 'Size Number', '\t1'],
			['C:/Base/Number.strict', 'has iterator', 'Half Number', '\tvalue / 2'],
			['C:/Base/List.strict', 'has elements Generics', 'Last Generic', '\telements(-1)', 'Key Generic', '\telements(0)',
				'Value Generic', '\telements(1)', 'Count Number', '\t1'],
			['C:/Base/Dictionary.strict', 'has keysAndValues List(key Generic, mappedValue Generic)'],
			['C:/Code/Race.strict', 'has laps Number', 'constant Start = Race(1)', 'constant Prize = 5'],
			['C:/Code/Prize.strict', 'has amount Number', 'constant Best = Prize(5)', 'Total Number', '\tamount'],
			['C:/Code/Use.strict', 'has race = Race.Start', 'constant prizes = List(Prize) + Prize(1) + Prize(2)',
				'constant totals = Prize(2).Total', 'Prize Number', '\tPrize(3).Total', 'Race(size Number) Number', '\tRace.Start.laps',
				'Read(path Text, rows List(List(Text)), shared Dictionary(Text, Prize))', '\tslashed = path.Clean("\\\\", "(")',
				'\tslashed.Size', '\tisLong =path.Size > 1', '\tisLong', '\tprizes.Last.amount', '\ttotals.Half', '\tfor rows',
				'\t\tvalue.Count', '\tfor shared', '\t\tvalue.Key.Size + value.Value.Total', '\tfor key, prize in shared',
				'\t\tprize.amount + key.Size', '\tbest = path + Code/Prize.Best.amount', '\tbest.Half', '\tfor Code/Use.prizes', '\t\tvalue.Total',
				'\tfor row, cell in rows, row.Count', '\t\tcell'],
			['C:/Code/Other.strict', 'has use', 'Laps Number', '\tuse.laps']].map(([file, ...lines]) => ({ file, text: lines.join('\n') }));
		const known = files.map((file) => parseType(file.file, file.text));
		const find = (file: number, line: number, word: string, last = false) => {
			const text = files[file].text.split('\n')[line];
			const found = definitionAt(files[file], known, line, last ? text.lastIndexOf(word) : text.indexOf(word));
			return `${typeNameFromPath(found?.file ?? 'none')}:${found?.line}`;
		};
		assert.deepStrictEqual([find(6, 9, 'slashed'), find(6, 9, 'Size'), find(6, 11, 'isLong'), find(6, 12, 'amount'),
			find(6, 13, 'Half')], ['Use:8', 'Text:3', 'Use:10', 'Prize:0', 'Number:1']);
		assert.deepStrictEqual([find(6, 15, 'Count'), find(6, 17, 'Key'), find(6, 17, 'Size'), find(6, 17, 'Total'),
			find(6, 19, 'amount'), find(6, 19, 'Size')], ['List:7', 'List:3', 'Text:3', 'Prize:2', 'Prize:0', 'Text:3']);
		assert.deepStrictEqual([find(6, 4, 'Prize'), find(6, 4, 'Total'), find(6, 6, 'Race'), find(6, 6, 'laps'), find(6, 3, 'Prize'),
			find(7, 2, 'laps'), find(6, 23, 'Total'), find(6, 24, 'Count')], ['Prize:0', 'Prize:2', 'Race:0', 'Race:0', 'Use:3', 'Race:0', 'Prize:2', 'List:7']);
	});

	test('a name passed to a call is the member or parameter of the called one, its value the one here', () => {
		assert.deepStrictEqual([where(7, 'size'), where(7, 'size', true), where(10, 'size')], ['Marker:1', 'Marker:6', 'Marker:1']);
		const moved = definitionAt(place[3], placeTypes, 4, place[3].text.split('\n')[4].indexOf('down'));
		assert.deepStrictEqual(moved, { file: 'C:/Code/Spot.strict', line: 3 });
	});

	test('F12 and hover fall back to the type when an uppercase constant of the same name lacks the called method', () => {
		const sizeSource = { file: 'C:/Strict/Size.strict', text: 'has Width Number\n' };
		const designSource = { file: 'C:/Code/Design.strict', text: 'Read Design\n\tDesign\n' };
		const levelsSource = {
			file: 'C:/Code/Levels.strict',
			text: 'constant Design = Size(1920, 1080)\nMatches Number\n\tdesign = Design.Read\n\t0\n'
		};
		const allTypes = [sizeSource, designSource, levelsSource].map((item) => parseType(item.file, item.text));
		const readCol = levelsSource.text.split('\n')[2].indexOf('Read');
		assert.strictEqual(memberAt(levelsSource, allTypes, 2, readCol)?.owner.name, 'Design');
		assert.deepStrictEqual(definitionAt(levelsSource, allTypes, 2, readCol), { file: designSource.file, line: 0 });
	});

	test('references and rename take names passed to calls, a parameter of that name in the calling method stays', () => {
		assert.deepStrictEqual(uses(4, 1, 5), ['Marker:1:4', 'Marker:7:22', 'Marker:10:2', 'Marker:17:20', 'Marker:17:30']);
		assert.deepStrictEqual(uses(4, 6, 6), ['Marker:6:5', 'Marker:7:29']);
		assert.deepStrictEqual(uses(3, 3, 18), ['Spot:3:17', 'Spot:5:23', 'Spot:4:21']);
	});

	test('references looked up file by file, so typing goes on meanwhile, are the same as all at once', () => {
		const targets = [targetAt(place[3], placeTypes, 5, 1)!, targetAt(place[4], placeTypes, 1, 5)!, targetAt(place[3], placeTypes, 3, 18)!];
		assert.deepStrictEqual(targets.map((found) => [found.name, found.isType === true, found.method?.name]),
			[['Spot', true, undefined], ['size', false, undefined], ['down', false, 'Moved']]);
		for (const found of targets) {
			const all = references(found, place, placeTypes);
			assert.ok(all.length > 2);
			const key = (hits: typeof all) => hits.map((hit) => `${hit.file}:${hit.line}:${hit.character}`).sort();
			assert.deepStrictEqual(key(place.flatMap((part) => references(found, place, placeTypes, [part]))), key(all));
		}
		const cellTarget = { name: 'Cell', owner: cell, isType: true };
		const cellAll = references(cellTarget, sources, types);
		const key = (hits: typeof cellAll) => hits.map((hit) => `${hit.file}:${hit.line}:${hit.character}`).sort();
		assert.deepStrictEqual(key(sources.flatMap((part) => references(cellTarget, sources, types, [part]))), key(cellAll));
		const many = Array.from({ length: 120 }, (_, index) => ({
			file: `C:/Code/Holder${index}.strict`,
			text: `has cell\nShow(cell Cell) Number\n\tHolder${index}(Cell(1)).Show(cell = Cell(2)) is 1\n\tcell.color\n`
		}));
		const manySources = [...sources, ...many];
		const manyTypes = [...types, ...many.map((item) => parseType(item.file, item.text))];
		const started = performance.now();
		const manyHits = manySources.flatMap((part) => references(cellTarget, manySources, manyTypes, [part]));
		assert.ok(manyHits.length > 400, String(manyHits.length));
		assert.ok(performance.now() - started < 500, 'type references scaled quadratically across files');
	});
});
