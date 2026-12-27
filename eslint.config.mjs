import pluginJs from '@eslint/js';

export default [
	// The build's own copies of the scripts below.
	{ ignores: ['dist/'] },
	{
		languageOptions: {
			globals: {
				browser: true,
				es2021: true,
				worker: true,
				webextensions: true,
				chrome: 'readonly',
				console: 'readonly',
				document: 'readonly',
				htmx: 'readonly',
				window: 'readonly',
				setTimeout: 'readonly',
				setInterval: 'readonly',
				clearTimeout: 'readonly',
				clearInterval: 'readonly',
			},
			parserOptions: {
				ecmaVersion: 'latest',
				sourceType: 'module',
			},
		},
		ignores: ['node_modules/*'],
		rules: {},
	},
	{
		// panel.html loads these as classic scripts sharing one global scope. Each names what it
		// takes from the others in a global comment and what it gives them in an exported comment.
		files: ['panel*.js'],
		languageOptions: { sourceType: 'script' },
	},
	pluginJs.configs.recommended,
];
