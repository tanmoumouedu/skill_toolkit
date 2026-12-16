import js from '@eslint/js';
import globals from 'globals';
import eslintConfigPrettier from 'eslint-config-prettier';

export default [
  {
    // 工作记忆/测试产物/依赖目录不入 lint 面（.kilo 为 gitignore 代理工作记忆，非业务源码）。
    ignores: ['.kilo/**', 'test-artifacts/**', 'node_modules/**'],
  },
  js.configs.recommended,
  {
    files: ['**/*.mjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'module', globals: { ...globals.node } },
    rules: { 'no-unused-vars': 'error', 'no-console': 'off' },
  },
  {
    files: ['**/*.cjs'],
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: { ...globals.node } },
    rules: { 'no-unused-vars': 'error', 'no-console': 'off' },
  },
  {
    files: ['**/*.js'],
    // 本仓 .js 全在 mcp/（package.json type:commonjs，require/module.exports）；显式 commonjs，不依赖 ESLint 自动推断。
    languageOptions: { ecmaVersion: 'latest', sourceType: 'commonjs', globals: { ...globals.node } },
    rules: { 'no-unused-vars': 'error', 'no-console': 'off' },
  },
  eslintConfigPrettier,
];
