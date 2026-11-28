import { readFileSync } from 'node:fs';
import { URL } from 'node:url';
import { runInContext, SourceTextModule } from 'node:vm';

// The script sequences the extension loads, read from manifest.json and panel.html, so each test
// runs in its vm context exactly the scripts a browser would, in the same order.
const root = new URL('../', import.meta.url);
export const readSource = (path) => readFileSync(new URL(path, root), 'utf8');
export const manifest = JSON.parse(readSource('manifest.json'));
export const firefoxManifest = JSON.parse(readSource('manifest-firefox.json'));

export const PAGE_WORLD_SCRIPTS = manifest.content_scripts.find((entry) => entry.world === 'MAIN').js;
export const CONTENT_SCRIPTS = manifest.content_scripts.find((entry) => entry.world === undefined).js;
// The capture helpers both worlds load ahead of their own consumer.
export const CAPTURE_SCRIPTS = CONTENT_SCRIPTS.slice(
	0,
	CONTENT_SCRIPTS.findIndex((path, index) => PAGE_WORLD_SCRIPTS[index] !== path)
);
export const pageScripts = (page) => Array.from(readSource(page).matchAll(/<script src="([^"]+)"><\/script>/g), (match) => match[1]);
export const PANEL_SCRIPTS = pageScripts('panel.html');

export function runScripts(context, paths) {
	for (const path of paths) runInContext(readSource(path), context, { filename: path });
}

// background.js is a module service worker: its module graph is linked and evaluated in the
// context. The returned probe evaluates an expression in the entry module's own scope, where its
// state and the state it imports live, as runInContext once did when the worker was one script.
export async function runBackground(context) {
	const entryPath = manifest.background.service_worker;
	const modules = new Map();
	const entry = new SourceTextModule(`${readSource(entryPath)}\nexport const probe = (expression) => eval(expression);\n`, { context, identifier: entryPath });
	await entry.link((specifier, referencing) => {
		const path = new URL(specifier, new URL(referencing.identifier, root)).href.slice(root.href.length);
		if (!modules.has(path)) modules.set(path, new SourceTextModule(readSource(path), { context, identifier: path }));
		return modules.get(path);
	});
	await entry.evaluate();
	return entry.namespace.probe;
}

// Every module the background entry imports, directly or through another, for the build check.
export function backgroundModules(path = manifest.background.service_worker, found = new Set()) {
	found.add(path);
	for (const [, specifier] of readSource(path).matchAll(/^import [^;]* from '([^']+)';$/gm)) {
		const imported = new URL(specifier, new URL(path, root)).href.slice(root.href.length);
		if (!found.has(imported)) backgroundModules(imported, found);
	}
	return [...found];
}
