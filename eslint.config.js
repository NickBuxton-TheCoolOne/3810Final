// eslint.config.js — lint rules for every JavaScript file (`npm run lint`, run in CI).
// ESLint's recommended rules, plus camelCase naming (AGENTS.md §2).
'use strict';

const js = require('@eslint/js');
const globals = require('globals');

const shared = {
  ...js.configs.recommended.rules,
  // `_label`-style names mark arguments a callback must accept but does not use.
  'no-unused-vars': ['error', { argsIgnorePattern: '^_', caughtErrors: 'none' }],
  camelcase: ['error', { properties: 'always' }],
  eqeqeq: ['error', 'always'],
  'prefer-const': 'error',
  'no-var': 'error',
};

module.exports = [
  { ignores: ['node_modules/', 'coverage/'] },

  // Server, worker, seed scripts and this config: Node, CommonJS.
  {
    files: ['**/*.js'],
    languageOptions: {
      ecmaVersion: 'latest',
      sourceType: 'commonjs',
      globals: { ...globals.node },
    },
    rules: shared,
  },

  // Jest tests.
  {
    files: ['js/TestingScripts/**/*.js'],
    languageOptions: { globals: { ...globals.node, ...globals.jest } },
  },

  // Browser scripts loaded with <script> tags. components.js also exports its pure
  // helpers to Jest through `module.exports`, guarded by `typeof module`.
  {
    files: ['UI_Elements/scripts/**/*.js'],
    languageOptions: {
      sourceType: 'script',
      globals: { ...globals.browser, module: 'readonly' },
    },
  },
];
