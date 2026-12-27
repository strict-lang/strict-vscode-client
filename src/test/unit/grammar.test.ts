import * as assert from 'assert';
import * as fs from 'fs';
import * as path from 'path';
import { loadWASM, OnigScanner, OnigString } from 'vscode-oniguruma';
import { IGrammar, INITIAL, parseRawGrammar, Registry } from 'vscode-textmate';

const folder = path.resolve(__dirname, '../../..');
const file = path.join(folder, 'syntaxes', 'strict.tmLanguage');

/** The engine of VS Code colours the text of each line, the way it looks until the types of the workspace are read. */
suite('grammar', () => {
	let grammar: IGrammar;
	suiteSetup(async () => {
		await loadWASM(new Uint8Array(fs.readFileSync(require.resolve('vscode-oniguruma/release/onig.wasm'))).buffer);
		const registry = new Registry({
			onigLib: Promise.resolve({ createOnigScanner: (sources) => new OnigScanner(sources), createOnigString: (text) => new OnigString(text) }),
			loadGrammar: () => Promise.resolve(parseRawGrammar(fs.readFileSync(file, 'utf8'), file))
		});
		grammar = (await registry.loadGrammar('source.strict'))!;
	});

	/** `text scope` of every token except blanks and punctuation, without the language at the end of the scope. */
	function colours(source: string): string[] {
		let state = INITIAL;
		return source.split('\n').flatMap((line) => {
			const { tokens, ruleStack } = grammar.tokenizeLine(line, state);
			state = ruleStack;
			const found: Array<{ text: string; scope: string }> = [];
			for (const token of tokens) {
				const text = line.slice(token.startIndex, token.endIndex);
				const scope = token.scopes[token.scopes.length - 1].replace(/\.strict$/, '');
				const last = found[found.length - 1];
				if (last?.scope === scope) {
					last.text += text;
				} else {
					found.push({ text, scope });
				}
			}
			return found.filter(({ text, scope }) => text.trim() && scope !== 'punctuation' && scope !== 'source')
				.map(({ text, scope }) => `${text} ${scope}`);
		});
	}

	test('members colour their name, type and value', () => {
		assert.deepStrictEqual(colours('has values Numbers with Length is 3'), ['has keyword.declaration', 'values variable',
			'Numbers entity.name.type', 'with keyword.other', 'Length variable', 'is keyword.operator.comparison', '3 constant.numeric']);
		assert.deepStrictEqual(colours('constant Limit = 1.5'), ['constant keyword.declaration', 'Limit variable', '= keyword.operator',
			'1.5 constant.numeric']);
		assert.deepStrictEqual(colours('mutable count Number'), ['mutable keyword.other', 'count variable', 'Number entity.name.type']);
	});

	test('method headers colour name, parameters, types and markers', () => {
		assert.deepStrictEqual(colours('Add(first Number, seconds List(Text)) Number or Error slow'), ['Add entity.name.function',
			'first variable.parameter', 'Number entity.name.type', 'seconds variable.parameter', 'List entity.name.type',
			'Text entity.name.type', 'Number entity.name.type', 'or keyword.operator.logical.or', 'Error entity.name.type',
			'slow keyword.other']);
		assert.deepStrictEqual(colours('Scale Number exact'), ['Scale entity.name.function', 'Number entity.name.type', 'exact keyword.other']);
		assert.deepStrictEqual(colours('Step slow exact'), ['Step entity.name.function', 'slow keyword.other', 'exact keyword.other']);
		assert.deepStrictEqual(colours('Add(x Number, mutable items Numbers) Number with Step 0.01 exact'), [
			'Add entity.name.function', 'x variable.parameter', 'Number entity.name.type', 'mutable keyword.other',
			'items variable.parameter', 'Numbers entity.name.type', 'Number entity.name.type', 'with keyword.other',
			'Step variable', '0.01 constant.numeric', 'exact keyword.other']);
	});

	test('base types, ignore and triple-quoted multiline strings have their colours', () => {
		assert.deepStrictEqual(colours('\tignore(Process.Elapsed + Duration.Zero)'), [
			'ignore keyword.control', 'Process entity.name.type', 'Elapsed variable.other.member',
			'+ keyword.operator', 'Duration entity.name.type', 'Zero variable.other.member']);
		assert.deepStrictEqual(colours('\tPath("a") + Byte(1) + PseudoRandom(7) + Time.Now'), [
			'Path entity.name.type', '"a" string', '+ keyword.operator', 'Byte entity.name.type', '1 constant.numeric',
			'+ keyword.operator', 'PseudoRandom entity.name.type', '7 constant.numeric', '+ keyword.operator',
			'Time entity.name.type', 'Now variable.other.member']);
		assert.deepStrictEqual(colours(['constant Launch = """', '\t%a = 1', '\t%b = """ + Running + """', '\t^end:"""'].join('\n')), [
			'constant keyword.declaration', 'Launch variable', '= keyword.operator', '""" string',
			'\t%a = 1 string', '\t%b = """ string', '+ keyword.operator', 'Running variable',
			'+ keyword.operator', '""" string', '\t^end:""" string']);
	});

	test('words in a call or a test are no types or functions, texts and numbers in it have their colour', () => {
		assert.deepStrictEqual(colours('\tif name.StartsWith("is 1", 2) and not done then return 3 else 4'), ['if keyword.control',
			'name variable', 'StartsWith entity.name.function', '"is 1" string', '2 constant.numeric',
			'and keyword.operator.logical.and', 'not keyword.operator.logical.not', 'done variable',
			'then keyword.control.conditional.then', 'return keyword.control', '3 constant.numeric',
			'else keyword.control.conditional.else', '4 constant.numeric']);
		assert.deepStrictEqual(colours('\tconstant sum = first + 1'), ['constant keyword.declaration', 'sum variable',
			'first variable', '+ keyword.operator', '1 constant.numeric']);
	});

	test('loops colour as long as, both names and in', () => {
		assert.deepStrictEqual(colours('\tfor as long as index < 5'), ['for keyword.control', 'as long as keyword.control',
			'index variable.language', '< keyword.operator.comparison', '5 constant.numeric']);
		assert.deepStrictEqual(colours('\tfor y, x in rows'), ['for keyword.control', 'y variable', 'x variable', 'in keyword.control',
			'rows variable']);
	});

	test('a text ends at its quote or line, an escaped quote does not end it', () => {
		assert.deepStrictEqual(colours('\tlogger.Log("a \\"b\\" c", 5)').slice(-2), ['"a \\"b\\" c" string', '5 constant.numeric']);
		assert.deepStrictEqual(colours('\t"open\n\tcount is 5'), ['"open string', 'count variable', 'is keyword.operator.comparison',
			'5 constant.numeric']);
	});

	test('texts in a content constant are texts, a file extension and a date have their own colour', () =>
		assert.deepStrictEqual(colours('constant scout = ImageContent("Arena Wars", ".png", "2026-11-23")'), [
			'constant keyword.declaration', 'scout variable', '= keyword.operator', 'ImageContent entity.name.function',
			'"Arena Wars" string', '".png" string.other.extension', '"2026-11-23" string.other.date']));

	test('Orca gets the same grammar', () => {
		const orca = path.join(folder, 'orca-plugin', 'syntaxes', 'grammar.tmLanguage.json');
		const rules = (name: string) => JSON.parse(JSON.stringify(parseRawGrammar(fs.readFileSync(name, 'utf8'), name)));
		assert.deepStrictEqual(rules(orca), rules(file));
	});
});
