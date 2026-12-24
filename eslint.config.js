// @ts-check

import js from '@eslint/js';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  js.configs.recommended,
  ...tseslint.configs.recommendedTypeChecked,
  {
    languageOptions: {
      parserOptions: {
        projectService: true,
        tsconfigRootDir: import.meta.dirname,
      },
    },
  },
  {
    files: ['**/*.{js,mjs,cjs}'],
    ...tseslint.configs.disableTypeChecked,
  },
  {
    ignores: [
      '**/dist/',
      '**/build/',
      '**/node_modules/',
      '**/target/',
      '**/coverage/',
      'logs/',
      'site/',
      // Local Python venv for the runner shims (`make test-python-deps`); gitignored, local only.
      '**/.venv/',
      // Code-drawn explainer films, kept byte-identical to their source (docs/how-it-works)
      'docs/assets/films/',
      '**/.claude/',
      '**/.qwen/worktrees/',
      '**/.omp/worktrees/',
      'packages/types/src/generated/',
      'vitest.config.ts',
      'vitest.workspace.ts',
      '**/vitest.config.ts',
      '**/vitest.integration.config.ts',
      'dashboard/dist/',
      'dashboard/vite.config.ts',
      'dashboard/playwright.config.ts',
      '**/*.v1.tsx',
      '**/*.v1.ts',
    ],
  },
  {
    files: ['dashboard/e2e/**/*.ts'],
    languageOptions: {
      parserOptions: {
        projectService: false,
        project: ['./dashboard/tsconfig.e2e.json'],
        tsconfigRootDir: import.meta.dirname,
      },
    },
    rules: {
      // Playwright's fixture runtime introspects the destructured parameter names of the
      // first argument to determine fixture dependencies — `{}` for "no fixtures needed" is
      // required syntax, not an accidental empty pattern (see e2e/fixtures.ts).
      'no-empty-pattern': 'off',
    },
  },
  {
    // The cannery game (game/): plain browser ES modules with no build step, and a Node
    // playthrough test whose page callbacks run in the browser.
    files: ['game/src/**/*.js', 'game/tests/**/*.mjs'],
    languageOptions: {
      globals: {
        window: 'readonly',
        document: 'readonly',
        process: 'readonly',
        console: 'readonly',
        URL: 'readonly',
      },
    },
  },
  {
    // Maintainer CLI outside every tsconfig project: lint it without type information.
    files: ['control-plane/scripts/**/*.mts'],
    ...tseslint.configs.disableTypeChecked,
    languageOptions: {
      parserOptions: { projectService: false },
    },
  },
);
