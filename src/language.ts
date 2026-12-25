import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import { registerTypeFixes } from './codeActions';
import { Evaluator } from './evaluate';
import {
	implementationCandidates, passingBodies, pendingTests, sharedRun, SharedRun
} from './implementations';
import { registerInsight } from './insight';
import { calledMethods, expectedType, fits, fitsEntry, fitsType, memberTooltip, typeText } from './insightModel';
import { registerNavigation } from './navigation';
import { definitionAt, memberAt, nativeImplementation, passedAt } from './navigationModel';
import { besideProjects, compilerFile, displayPath, projectFolder, strictDocumentSelector } from './paths';
import { registerRefactorings } from './refactoringProviders';
import {
	callBefore, chainBefore, Entry, keywords, localsOf, membersOf, narrowedScope, parseType, resolve, Scope, scopeAt,
	statementBefore, StrictMethod, StrictParameter, StrictType, typeNamed, typesKnownTo
} from './strictIndex';
import { TypeFiles } from './typeFiles';

const cachedRuns = 100;
/** Building the text of every type for each new word takes a second, only the selected item needs it. */
const documentations = new WeakMap<vscode.CompletionItem, () => vscode.MarkdownString>();
type Found = { entries: Entry[]; type?: StrictType; line?: number; text?: string };

/** Completion, hover, go to definition, signature help and symbols from the parsed .strict files of the workspace and of
 * the Strict folder; selected unfinished methods get suggestions, `strict check` reports duplicate bodies. */
export class StrictLanguage implements vscode.Disposable {
	private readonly runs = new Map<string, SharedRun>();
	private readonly parsedDocuments = new Map<string, { version: number; all: StrictType[]; own: StrictType; types: StrictType[] }>();
	private readonly disposables: vscode.Disposable[];
	private isDisposed = false;
	/** Every language feature works, VS Code asks them for the open files then. */
	public readonly ready: Promise<void>;
	private readonly files = new TypeFiles(() => {
		const root = this.root();
		return [...new Set([...workspacePaths(), ...(root ? [root] : [])].map(path.normalize))];
	}, undefined, () => {
		const root = this.root();
		return root ? besideProjects(workspacePaths().map((folder) => projectFolder(folder, [folder])), root) : [];
	});

	constructor(public readonly root: () => string | undefined, private readonly project: (file: string) => string) {
		const watcher = vscode.workspace.createFileSystemWatcher('**/*.strict');
		const changed = (uri: vscode.Uri) => this.files.changed(uri.fsPath);
		this.disposables = [watcher, watcher.onDidCreate(changed), watcher.onDidDelete(changed), watcher.onDidChange(changed),
			vscode.workspace.onDidChangeConfiguration((event) => {
				if (event.affectsConfiguration('strict.root')) {
					void this.files.load();
				}
			})
		];
		this.ready = this.files.load().then(() => {
			if (!this.isDisposed) {
				this.disposables.push(...this.providers());
			}
		});
	}

	private providers(): vscode.Disposable[] {
		return [
			vscode.languages.registerCompletionItemProvider(strictDocumentSelector, { provideCompletionItems: (document, position,
				_token, context) => this.complete(document, position, context.triggerCharacter),
			resolveCompletionItem: (completion) => {
				completion.documentation = documentations.get(completion)?.();
				return completion;
			} }, '.', ' '),
			vscode.languages.registerHoverProvider(strictDocumentSelector,
				{ provideHover: (document, position) => this.hover(document, position) }),
			vscode.languages.registerDefinitionProvider(strictDocumentSelector,
				{ provideDefinition: (document, position) => this.definition(document, position) }),
			vscode.languages.registerSignatureHelpProvider(strictDocumentSelector,
				{ provideSignatureHelp: (document, position) => this.signature(document, position) }, '(', ','),
			vscode.languages.registerDocumentSymbolProvider(strictDocumentSelector,
				{ provideDocumentSymbols: (document) => symbols(document) }),
			vscode.languages.registerWorkspaceSymbolProvider({ provideWorkspaceSymbols: (query) => this.workspaceSymbols(query) }),
			vscode.languages.registerInlineCompletionItemProvider(strictDocumentSelector,
				{ provideInlineCompletionItems: (document, position, _context, token) => this.suggest(document, position, token) }),
			new Evaluator(this.root, this.project, (document, line) => this.scope(document, line)),
			...registerNavigation(this),
			...registerInsight((document) => this.types(document), this.root),
			registerTypeFixes((document) => this.types(document)),
			...registerRefactorings(this.root, this.project, (document, line) => this.scope(document, line))
		];
	}

	public dispose(): void {
		this.isDisposed = true;
		this.disposables.forEach((disposable) => disposable.dispose());
	}

	/** Reloads the type index after Strict (and its base .strict files) was replaced on disk. */
	public reload(): void {
		if (!this.isDisposed) {
			void this.files.load();
		}
	}

	public allTypes(): StrictType[] {
		return this.files.types();
	}

	/** Without the types of projects beside, a list of all methods or uses is about the own ones and Strict. */
	public ownTypes(): StrictType[] {
		return this.files.own();
	}

	private types(document: vscode.TextDocument): { own: StrictType; types: StrictType[] } {
		const all = this.allTypes();
		const key = document.uri.toString();
		const cached = this.parsedDocuments.get(key);
		if (cached && cached.version === document.version && cached.all === all) {
			return cached;
		}
		const own = parseType(document.fileName, document.getText());
		const entry = { version: document.version, all, own, types: typesKnownTo(own, all) };
		if (this.parsedDocuments.size > 32) {
			this.parsedDocuments.delete(this.parsedDocuments.keys().next().value!);
		}
		this.parsedDocuments.set(key, entry);
		return entry;
	}

	private scope(document: vscode.TextDocument, line: number, withLine = false): Scope {
		const { own, types } = this.types(document);
		return scopeAt(types, own, document.getText().split(/\r?\n/), line, withLine);
	}

	/** Items of the expected type come first, `has ` completes member names on the space. */
	private complete(document: vscode.TextDocument, position: vscode.Position, trigger?: string): vscode.CompletionItem[] {
		const before = document.lineAt(position.line).text.slice(0, position.character).replace(/\w*$/, '');
		if (trigger === ' ' && before !== 'has ') {
			return [];
		}
		const scope = this.scope(document, position.line);
		const expected = expectedType(before, scope, position.line);
		if (before.endsWith('.')) {
			const statement = statementBefore(document.getText().split(/\r?\n/), position.line, before.length - 1);
			const chain = chainBefore(statement);
			const receiver = resolve(chain, narrowedScope(scope, statement));
			return receiver ? unique(membersOf(receiver, scope.types)).map((entry) =>
				promoted(entryItem(entry, scope.types, this.root(), receiver.isType), fitsEntry(entry, receiver, expected, scope.types)))
				: anyMethodItems(scope.types.filter((type) => !type.beside));
		}
		const root = this.root();
		const typeItems = unique(scope.types.map((type) => ({ owner: type, name: type.name }))).map((entry) => {
			const completion = promoted(item(entry.name, vscode.CompletionItemKind.Class, relativeFile(entry.owner.file, root),
				entry.owner.beside ? '4' : '2'), fitsType(entry.name, expected));
			documentations.set(completion, () => appendType(new vscode.MarkdownString(), entry.owner, scope.types, root));
			return completion;
		});
		if (before === 'has ') {
			return unique(scope.types.map((type) => ({ owner: type, name: type.name[0].toLowerCase() + type.name.slice(1) })))
				.map((entry) => item(entry.name, vscode.CompletionItemKind.Field, `has ${entry.name} (${entry.owner.name})`, '1'));
		}
		if (!/^\s/.test(before)) {
			const keywordItems = ['has', 'constant', 'mutable'].map((name) => item(name, vscode.CompletionItemKind.Keyword, '', '0'));
			// a method named like a type hides it: Fibonacci(5).Fibonacci calls the method instead of creating a Fibonacci
			return before === '' ? [...keywordItems, item('Get', vscode.CompletionItemKind.Method, 'Get ReturnType', '1')]
				: [...keywordItems, ...typeItems];
		}
		const ownMembers = membersOf({ type: scope.own }, scope.types).filter((entry) => entry.owner === scope.own);
		const hasLogger = scope.method?.parameters.some((parameter) => parameter.name === 'logger') === true ||
			scope.own.members.some((member) => member.name === 'logger');
		const ownReceiver = { type: scope.own };
		return [
			...ranked([
				...(scope.method?.parameters ?? []).map((parameter) =>
					item(parameter.name, vscode.CompletionItemKind.Variable, `${parameter.name} ${parameter.type}`, '0')),
				...[...scope.locals.keys()].map((name) => item(name, vscode.CompletionItemKind.Variable, 'local', '0')),
				...scope.method && !hasLogger ? [item('logger', vscode.CompletionItemKind.Variable, 'logger Logger', '0')] : [],
				...['value', 'index'].map((name) => item(name, vscode.CompletionItemKind.Keyword, '', '3'))
			], expected, scope),
			...ownMembers.map((entry) => promoted(entryItem(entry, scope.types, root), fitsEntry(entry, ownReceiver, expected, scope.types))),
			...['true', 'false'].map((name) => promoted(item(name, vscode.CompletionItemKind.Keyword, '', '3'), fitsType('Boolean', expected))),
			...ignoreItem(),
			...[...keywords].map((name) => item(name, vscode.CompletionItemKind.Keyword, '', '3')),
			...typeItems
		];
	}

	private find(document: vscode.TextDocument, position: vscode.Position): (Found & { range: vscode.Range }) | undefined {
		const range = document.getWordRangeAtPosition(position, /[A-Za-z_]\w*/);
		if (!range) {
			return undefined;
		}
		const word = document.getText(range);
		const scope = this.scope(document, position.line, true);
		const before = document.lineAt(position.line).text.slice(0, range.start.character);
		const source = { file: document.fileName, text: document.getText() };
		const entry = memberAt(source, this.allTypes(), position.line, position.character);
		const passed = passedAt(source, this.allTypes(), position.line, position.character);
		if (passed?.method) {
			return { range, entries: [], text: `${word} ${passed.method.parameters.find((known) => known.name === word)!.type}` };
		}
		if (/(?<!\bouter)\.$/.test(before) || passed) {
			return { range, entries: entry ? [entry] : [] };
		}
		const method = scope.method ?? (before ? scope.own.methods.find((candidate) => candidate.line === position.line) : undefined);
		const parameter = method?.parameters.find((candidate) => candidate.name === word);
		const local = scope.locals.get(word);
		if (!parameter && !local && scope.method && (word === 'value' || word === 'index' || word === 'logger')) {
			const type = resolve(word, scope);
			return type && { range, entries: [], text: `${word} ${typeText(type)}`, type: word === 'logger' ? type.type : undefined };
		}
		const type = local && resolve(word, scope);
		const lines = document.getText().split(/\r?\n/);
		const localLine = local && scope.method ? lines.findIndex((text, index) => index > scope.method!.line &&
			localsOf(text).some((declared) => declared.name === word)) : -1;
		if (parameter || local) {
			return { range, entries: [], line: parameter ? method!.line : localLine, text: parameter ? `${word} ${parameter.type}`
				: `${word}${type ? ` ${typeText(type)}` : ''} ${local!.keyword === 'for' ? 'in' : '='} ${local!.expression}` };
		}
		return entry ? { range, entries: [entry] } : { range, entries: [], type: typeNamed(word, scope.types)?.type };
	}

	private hover(document: vscode.TextDocument, position: vscode.Position): vscode.Hover | undefined {
		const found = this.find(document, position);
		const markdown = new vscode.MarkdownString();
		const types = this.allTypes();
		const root = this.root();
		if (found?.text) {
			markdown.appendCodeblock(found.text, 'strict');
		}
		for (const entry of found?.entries ?? []) {
			appendEntry(markdown, entry, types, root);
		}
		if (found?.type) {
			appendType(markdown, found.type, types, root);
		}
		return markdown.value ? new vscode.Hover(markdown, found!.range) : undefined;
	}

	/** One place, so F12 opens it and never lists namesakes, logger goes to the Logger type. */
	private definition(document: vscode.TextDocument, position: vscode.Position): vscode.Location | undefined {
		const found = definitionAt({ file: document.fileName, text: document.getText() }, this.allTypes(), position.line,
			position.character);
		const logger = found ? undefined : this.find(document, position)?.type;
		return found ? location(found.file, found.line) : logger && location(logger.file, 0);
	}

	private signature(document: vscode.TextDocument, position: vscode.Position): vscode.SignatureHelp | undefined {
		const call = callBefore(document.lineAt(position.line).text.slice(0, position.character));
		if (!call) {
			return undefined;
		}
		const methods = calledMethods(call.callee, this.scope(document, position.line), true).slice(0, 10);
		const help = new vscode.SignatureHelp();
		help.signatures = methods.map((method) => {
			const signature = new vscode.SignatureInformation(method.header, testsMarkdown(method));
			signature.parameters = method.parameters.map((parameter) => {
				const start = method.header.indexOf(parameter.name, method.header.indexOf('('));
				return new vscode.ParameterInformation([start, start + parameter.name.length]);
			});
			return signature;
		});
		help.activeParameter = call.argument;
		return help.signatures.length > 0 ? help : undefined;
	}

	private workspaceSymbols(query: string): vscode.SymbolInformation[] {
		const lower = query.toLowerCase();
		const matches = (name: string) => [...name.toLowerCase()].reduce((found, character) =>
			found + (character === lower[found] ? 1 : 0), 0) === lower.length;
		return this.ownTypes().flatMap((type) => [
			new vscode.SymbolInformation(type.name, vscode.SymbolKind.Class, '', location(type.file, 0)),
			...type.methods.map((method) => new vscode.SymbolInformation(method.name, vscode.SymbolKind.Method, type.name,
				location(type.file, method.line)))
		]).filter((symbol) => matches(symbol.name)).slice(0, 1000);
	}

	private async suggest(document: vscode.TextDocument, position: vscode.Position, token: vscode.CancellationToken):
		Promise<vscode.InlineCompletionItem[]> {
		const indent = document.lineAt(position.line).text;
		const root = this.root();
		if (!root || document.uri.scheme !== 'file' || !/^\t?$/.test(indent) || !isEnabled('suggestImplementations')) {
			return [];
		}
		const { own, types } = this.types(document);
		const method = own.methods.find((candidate) => candidate.line < position.line && position.line <= candidate.endLine);
		if (!method || !pendingTests(method)) {
			return [];
		}
		const passing = await this.passing(root, document, method, () => implementationCandidates(method, own, types), token);
		return token.isCancellationRequested ? [] : passing.map((body) =>
			new vscode.InlineCompletionItem(`\t${body}`, new vscode.Range(position.line, 0, position.line, indent.length)));
	}

	/** Bodies passing all tests of method, cached while the rest of the file stays the same, see sharedRun. */
	private passing(root: string, document: vscode.TextDocument, method: StrictMethod, bodies: () => string[],
		token?: vscode.CancellationToken): Promise<string[]> {
		const source = document.getText();
		const compiler = path.join(root, compilerFile);
		const mtime = fs.statSync(compiler, { throwIfNoEntry: false })?.mtimeMs;
		if (mtime === undefined) {
			return Promise.resolve([]);
		}
		const key = `${compiler}:${mtime}:${this.files.revision}:${document.fileName}:${method.line}:${source}`;
		const passing = sharedRun(this.runs, key, () => token?.isCancellationRequested === true,
			(isCancelled) => passingBodies(root, this.project(document.fileName), document.fileName, source, method, bodies,
				isCancelled));
		if (this.runs.size > cachedRuns) {
			this.runs.delete(this.runs.keys().next().value!);
		}
		return passing;
	}

}

function isEnabled(setting: 'suggestImplementations'): boolean {
	return vscode.workspace.getConfiguration('strict').get<boolean>(setting, true);
}

function symbols(document: vscode.TextDocument): vscode.DocumentSymbol[] {
	const type = parseType(document.fileName, document.getText());
	const lineRange = (line: number, endLine = line) => new vscode.Range(line, 0, endLine, document.lineAt(endLine).text.length);
	return [
		...type.members.map((member) => new vscode.DocumentSymbol(member.name, member.type, member.text.startsWith('constant ')
			? vscode.SymbolKind.Constant : vscode.SymbolKind.Field, lineRange(member.line), lineRange(member.line))),
		...type.methods.map((method) => new vscode.DocumentSymbol(method.name, method.header.slice(method.name.length).trim(),
			vscode.SymbolKind.Method, lineRange(method.line, method.endLine), lineRange(method.line)))
	];
}

function unique<T extends { name: string }>(entries: T[]): T[] {
	const names = new Set<string>();
	return entries.filter((entry) => !names.has(entry.name) && names.add(entry.name));
}

function item(label: string, kind: vscode.CompletionItemKind, detail: string, sort: string): vscode.CompletionItem {
	const completion = new vscode.CompletionItem(label, kind);
	completion.detail = detail;
	completion.sortText = sort + label;
	return completion;
}

function ignoreItem(): vscode.CompletionItem[] {
	const completion = item('ignore', vscode.CompletionItemKind.Keyword, 'ignore(call) drops result and Error', '3');
	completion.insertText = new vscode.SnippetString('ignore(${1:call})');
	return [completion];
}

function entryItem(entry: Entry, types: StrictType[], root: string | undefined, isType = false): vscode.CompletionItem {
	const isConstant = entry.member?.text.startsWith('constant ');
	const completion = item(entry.name, entry.method ? vscode.CompletionItemKind.Method : isConstant
		? vscode.CompletionItemKind.Constant : vscode.CompletionItemKind.Field, `${entry.owner.name}.${entry.method?.header ??
		entry.member!.text.replace(/^\w+ /, '')}`, isType && isConstant ? '0' : '1');
	documentations.set(completion, () => appendEntry(new vscode.MarkdownString(), entry, types, root));
	return withArguments(completion, entry.name, entry.method?.parameters ?? []);
}

/** Inserts `name(${1:first}, ...)` with the required parameters and shows their signature. */
function withArguments(completion: vscode.CompletionItem, name: string, parameters: StrictParameter[]): vscode.CompletionItem {
	const required = parameters.filter((parameter) => !parameter.optional);
	if (required.length > 0) {
		completion.insertText = new vscode.SnippetString(`${name}(${required.map((parameter, index) =>
			`\${${index + 1}:${parameter.name}}`).join(', ')})`);
		completion.command = { command: 'editor.action.triggerParameterHints', title: 'Parameters' };
	}
	return completion;
}

function promoted(completion: vscode.CompletionItem, matches: boolean): vscode.CompletionItem {
	if (matches) {
		completion.sortText = `!${completion.sortText}`;
	}
	return completion;
}

function ranked(items: vscode.CompletionItem[], expected: string | undefined, scope: Scope): vscode.CompletionItem[] {
	if (!expected) {
		return items;
	}
	return items.map((completion) => promoted(completion, fits(String(completion.label), expected, scope)));
}

function anyMethodItems(types: StrictType[]): vscode.CompletionItem[] {
	const owners = new Map<string, Entry[]>();
	for (const entry of types.flatMap((type) => membersOf({ type }, []).filter((candidate) => candidate.method))) {
		owners.set(entry.name, [...owners.get(entry.name) ?? [], entry]);
	}
	return [...owners.values()].map((entries) => {
		const completion = entryItem(entries[0], types, undefined);
		completion.detail = entries.map((entry) => entry.owner.name).join(', ');
		return completion;
	});
}

function workspacePaths(): string[] {
	return (vscode.workspace.workspaceFolders ?? []).map((folder) => folder.uri.fsPath);
}

function appendEntry(markdown: vscode.MarkdownString, entry: Entry, types: StrictType[], root?: string): vscode.MarkdownString {
	markdown.appendCodeblock(entry.method ? [entry.method.header, ...entry.method.tests.map((test) => `\t${test}`)].join('\n')
		: memberTooltip(entry.member!, entry.owner, types), 'strict');
	markdown.appendMarkdown(link(entry.owner.file, entry.method?.line ?? entry.member!.line));
	const native = entry.method ? nativeImplementation(entry.owner, entry.method.name) : undefined;
	if (native) {
		if (native.preview) {
			markdown.appendCodeblock(native.preview, 'c');
		}
		markdown.appendMarkdown(link(native.file, native.line,
			`${displayPath(native.file, root, workspacePaths())}:${native.line + 1}`));
	}
	return markdown;
}

function appendType(markdown: vscode.MarkdownString, type: StrictType, types: StrictType[], root?: string): vscode.MarkdownString {
	const workspaces = workspacePaths();
	markdown.appendMarkdown(link(type.file, 0, displayPath(type.file, root, workspaces)));
	markdown.appendCodeblock([...type.members.map((member) => memberTooltip(member, type, types, false)),
		...type.methods.map((method) => method.header)].join('\n'), 'strict');
	const native = nativeImplementation(type);
	if (native) {
		if (native.preview) {
			markdown.appendCodeblock(native.preview, 'c');
		}
		markdown.appendMarkdown(link(native.file, native.line,
			`${displayPath(native.file, root, workspaces)}:${native.line + 1}`));
	}
	return markdown;
}

function testsMarkdown(method: StrictMethod): vscode.MarkdownString | undefined {
	return method.tests.length > 0 ? new vscode.MarkdownString().appendCodeblock(method.tests.join('\n'), 'strict') : undefined;
}

function link(file: string, line: number, label = `${path.basename(file)}:${line + 1}`): string {
	return `[${label}](${vscode.Uri.file(file).with({ fragment: `L${line + 1}` })})\n\n`;
}

function location(file: string, line: number): vscode.Location {
	return new vscode.Location(vscode.Uri.file(file), new vscode.Position(line, 0));
}

function relativeFile(file: string, root: string | undefined): string {
	const relative = root ? path.relative(root, file) : file;
	return relative.startsWith('..') ? file : relative.replace(/\\/g, '/');
}
