// @ts-check
import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', '.data/**', 'docs/**'] },
  js.configs.recommended,
  ...tseslint.configs.recommended,
  {
    rules: {
      '@typescript-eslint/no-unused-vars': ['error', { argsIgnorePattern: '^_', varsIgnorePattern: '^_' }],
      // Workflow code catches errors to journal or report them; an empty catch is sometimes intended.
      'no-empty': ['error', { allowEmptyCatch: true }],
    },
  },
  {
    // Determinism guard: workflow bodies must use ctx.now()/ctx.random()/ctx.uuid() (docs/semantics.md N2).
    files: ['examples/**/*.ts'],
    rules: {
      'no-restricted-properties': [
        'error',
        { object: 'Date', property: 'now', message: 'Use ctx.now() inside workflows (recorded for replay).' },
        { object: 'Math', property: 'random', message: 'Use ctx.random() inside workflows (recorded for replay).' },
      ],
    },
  },
);
