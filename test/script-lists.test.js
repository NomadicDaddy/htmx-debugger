import { expect, test } from 'bun:test';
import { readdirSync } from 'node:fs';
import { URL } from 'node:url';
import { backgroundModules, CONTENT_SCRIPTS, firefoxManifest, manifest, pageScripts, PAGE_WORLD_SCRIPTS, PANEL_SCRIPTS, readSource } from './runtime-scripts.js';

// audit-code-quality-1794580819: the runtime is split across sibling scripts, so both manifests,
// the extension's pages and the build's copy list must name the same files, in the same order.
test('Firefox loads the same isolated-world scripts and background module as Chrome', () => {
	expect(firefoxManifest.content_scripts.map((entry) => entry.js)).toEqual([CONTENT_SCRIPTS]);
	expect(manifest.background).toEqual({ service_worker: 'background.js', type: 'module' });
	expect(firefoxManifest.background).toEqual({ scripts: ['background.js'], type: 'module' });
});

test('the Firefox manifest declares that the extension collects no data', () => {
	expect(firefoxManifest.browser_specific_settings.gecko.data_collection_permissions).toEqual({ required: ['none'] });
	expect(JSON.stringify(manifest)).not.toContain('data_collection_permissions');
});

test('each world loads the shared capture helpers first and its own consumer last', () => {
	expect(PAGE_WORLD_SCRIPTS).toEqual(['capture-core.js', 'capture-serialize.js', 'page-capture.js']);
	expect(CONTENT_SCRIPTS).toEqual(['capture-core.js', 'capture-serialize.js', 'content-relay.js', 'content-connection.js', 'content.js']);
	expect(PANEL_SCRIPTS.at(0)).toBe('panel-a11y.js');
	expect(PANEL_SCRIPTS.at(-1)).toBe('panel.js');
});

test('every root script is loaded by the extension and copied by the build', () => {
	const loaded = new Set([...PAGE_WORLD_SCRIPTS, ...CONTENT_SCRIPTS, ...PANEL_SCRIPTS, ...pageScripts('devtools.html'), ...backgroundModules()]);
	const rootScripts = readdirSync(new URL('../', import.meta.url)).filter((name) => name.endsWith('.js'));
	const copied = Array.from(readSource('.build.ps1').matchAll(/Copy-Item -Path '\.\\([^']+\.js)'/g), (match) => match[1]);
	expect(new Set(rootScripts)).toEqual(loaded);
	expect(new Set(copied)).toEqual(loaded);
});
