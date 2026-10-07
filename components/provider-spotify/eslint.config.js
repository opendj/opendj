'use strict';

const js = require('@eslint/js');

module.exports = [
    js.configs.recommended,
    {
        languageOptions: {
            ecmaVersion: 2022,
            sourceType: 'commonjs',
            globals: {
                console: 'readonly',
                process: 'readonly',
                setTimeout: 'readonly',
                setInterval: 'readonly',
                setImmediate: 'readonly',
                clearTimeout: 'readonly',
                clearInterval: 'readonly',
                __dirname: 'readonly',
                __filename: 'readonly',
                module: 'readonly',
                require: 'readonly',
                exports: 'readonly',
                Buffer: 'readonly',
                URL: 'readonly',
                btoa: 'readonly',
                fetch: 'readonly',
                Headers: 'readonly',
                AbortSignal: 'readonly',
            },
        },
        rules: {
            'indent': ['error', 4],
            'space-before-function-paren': ['error', 'always'],
            'no-unused-vars': ['warn', { argsIgnorePattern: '^_' }],
        },
    },
    {
        ignores: ['node_modules/'],
    },
];
