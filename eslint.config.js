import parser from "@typescript-eslint/parser";

const CROSS_MODULE_DEEP_IMPORT_PATTERN = {
  group: [
    "@/src/modules/*/models/**",
    "@/src/modules/*/server/services/**",
    "@/src/modules/*/server/repositories/**",
    "@/src/modules/*/server/handlers/**",
    "@/src/modules/*/ui/*",
  ],
  message: "Cross-module imports must use module barrels (@/src/modules/<mod>, /server, /server/host, or /ui).",
};

export default [
  {
    ignores: [
      "dist/**",
      "coverage/**",
      "node_modules/**",
      "reference/**",
      "**/.*/**",
    ],
  },
  {
    files: ["**/*.{ts,tsx}"],
    languageOptions: { parser },
    rules: {
      "eqeqeq": "error",
      "no-constant-binary-expression": "error",
      "no-duplicate-imports": ["error", { allowSeparateTypeImports: true }],
      "no-fallthrough": "error",
      "no-trailing-spaces": "error",
      "no-unreachable": "error",
      "no-unsafe-finally": "error",
      "prefer-const": "error",
      "semi": ["error", "always"],
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: ["**/reference/**", "@/reference/**", "./reference/**", "../reference/**"],
              message: "reference/ is a quarantined read-only archive and must never be imported.",
            },
            CROSS_MODULE_DEEP_IMPORT_PATTERN,
          ],
        },
      ],
    },
  },
  {
    files: ["src/modules/*/models/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "fs",
                "fs/*",
                "node:fs",
                "node:fs/*",
                "child_process",
                "node:child_process",
                "better-sqlite3",
                "@get-bb/plugin-sdk",
                "@get-bb/plugin-sdk/*",
                "**/reference/**",
                "@/reference/**",
              ],
              message: "Domain models must remain pure (zero I/O and zero BB SDK runtime imports).",
            },
            CROSS_MODULE_DEEP_IMPORT_PATTERN,
          ],
        },
      ],
    },
  },
  {
    files: ["src/modules/*/server/services/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "fs",
                "fs/*",
                "node:fs",
                "node:fs/*",
                "child_process",
                "node:child_process",
                "better-sqlite3",
                "**/reference/**",
                "@/reference/**",
              ],
              message: "Move filesystem and process access into a repository.",
            },
            CROSS_MODULE_DEEP_IMPORT_PATTERN,
          ],
        },
      ],
    },
  },
  {
    files: ["app.tsx", "src/modules/*/ui/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              group: [
                "node:*",
                "fs",
                "child_process",
                "better-sqlite3",
                "**/server/**",
                "**/reference/**",
                "@/reference/**",
              ],
              message: "UI code must communicate with server exclusively via typed RPC contracts.",
            },
            CROSS_MODULE_DEEP_IMPORT_PATTERN,
          ],
        },
      ],
    },
  },
];
