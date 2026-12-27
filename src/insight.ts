import * as path from 'path';
import * as vscode from 'vscode';
import { folderStats, inlayHints, semanticTokens, tokenModifiers, tokenTypes } from './insightModel';
import { strictDocumentSelector } from './paths';
import { StrictType } from './strictIndex';

const legend = new vscode.SemanticTokensLegend(tokenTypes, tokenModifiers);

/** Inlay hints, semantic highlighting and the counts of the folder of the active file in the status bar, from the types
 * StrictLanguage parsed for a document. */
export function registerInsight(typesOf: (document: vscode.TextDocument) => { own: StrictType; types: StrictType[] },
	root: () => string | undefined): vscode.Disposable[] {
	const stats = vscode.window.createStatusBarItem('strict.folder', vscode.StatusBarAlignment.Left);
	stats.name = 'Strict Folder';
	const showStats = () => {
		const document = vscode.window.activeTextEditor?.document;
		if (!document || vscode.languages.match(strictDocumentSelector, document) === 0) {
			return stats.hide();
		}
		const folder = path.dirname(document.fileName);
		const counts = Object.entries(folderStats(typesOf(document).types, folder)).map(([name, count]) =>
			`${count.toLocaleString()} ${name}`);
		stats.text = `$(symbol-class) ${counts.slice(0, 2).join(', ')}`;
		stats.tooltip = `${path.basename(folder)}: ${counts.join(', ')}`;
		stats.show();
	};
	showStats();
	return [
		stats, vscode.window.onDidChangeActiveTextEditor(showStats), vscode.workspace.onDidSaveTextDocument(showStats),
		vscode.languages.registerInlayHintsProvider(strictDocumentSelector, {
			provideInlayHints: (document, range) => {
				const { own, types } = typesOf(document);
				return inlayHints(document.getText().split(/\r?\n/), own, types, range.start.line, range.end.line).map((hint) =>
					Object.assign(new vscode.InlayHint(new vscode.Position(hint.line, hint.character), hint.label, hint.parameter
						? vscode.InlayHintKind.Parameter : vscode.InlayHintKind.Type), { paddingRight: hint.parameter }));
			}
		}),
		vscode.languages.registerDocumentSemanticTokensProvider(strictDocumentSelector, {
			provideDocumentSemanticTokens: (document) => {
				const { own, types } = typesOf(document);
				const builder = new vscode.SemanticTokensBuilder(legend);
				semanticTokens(document.getText().split(/\r?\n/), own, types, root()).forEach((token) => builder.push(
					new vscode.Range(token.line, token.character, token.line, token.character + token.length), token.type,
					token.modifiers));
				return builder.build();
			}
		}, legend)
	];
}
