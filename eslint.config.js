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

/** Inside a module calls go one way: handlers -> services -> repositories -> models. */
const upward = (...layers) => ({
  regex: `(^|/)(${layers.join("|")})(/|$)`,
  message: "Calls inside a module go one way: handlers -> services -> repositories -> models.",
});

/** Index, HEAD and branches are shared with the owner and with other runs: nothing there may be undone or thrown away. */
const GIT_THAT_THROWS_WORK_AWAY = ["--abort", "--hard", "stash"].map((word) => ({
  selector: `ArrayExpression > Literal[value="${word}"]`,
  message: `git ${word} can destroy work of the owner or of another run. Check before a git step instead of undoing one afterwards.`,
}));

/** A plain user of Windows may make a junction to a folder, but no symbolic link. Elsewhere the word changes nothing. */
const LINK_WINDOWS_REFUSES = {
  selector: 'CallExpression[callee.name="symlinkSync"][arguments.2.value="dir"]',
  message: 'Windows refuses this to a plain user. Link folders with "junction".',
};

/** Agents choose the names of runs freely. A run "shop-tax-fix" once stood under the plan "shop", with its release button. */
const RUN_OF_A_PLAN_BY_ITS_NAME = {
  selector: 'CallExpression[callee.property.name=/^(startsWith|includes|indexOf|match)$/]:has(Identifier[name="planId"])',
  message: "Whether a run belongs to a plan is written in the run. Ask bigPlanOfRun or belongsToPlan.",
};

const REFERENCE_PATTERN = {
  group: ["**/reference/**", "@/reference/**"],
  message: "reference/ is a quarantined read-only archive and must never be imported.",
};

export default [
  {
    ignores: [
      "dist/**",
      "coverage/**",
      "node_modules/**",
      "reference/**",
      "skills/*/references/**",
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
      "no-restricted-syntax": ["error", ...GIT_THAT_THROWS_WORK_AWAY, LINK_WINDOWS_REFUSES],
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
            upward("server", "handlers", "services", "repositories", "ui"),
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
            upward("handlers", "ui"),
            CROSS_MODULE_DEEP_IMPORT_PATTERN,
          ],
        },
      ],
    },
  },
  {
    files: ["src/modules/*/server/repositories/**/*.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        { patterns: [upward("handlers", "services", "ui"), REFERENCE_PATTERN, CROSS_MODULE_DEEP_IMPORT_PATTERN] },
      ],
    },
  },
  {
    files: ["host.ts", "src/modules/*/server/host.ts"],
    rules: {
      "no-restricted-imports": [
        "error",
        {
          patterns: [
            {
              regex: "(/server(/index)?|better-sqlite3|sqlite-repo)$",
              message: "The host bundle has no database library. Import the module's server/host barrel.",
            },
            REFERENCE_PATTERN,
          ],
        },
      ],
    },
  },
  {
    files: ["app.tsx", "src/modules/*/ui/**/*.{ts,tsx}"],
    rules: {
      "no-restricted-syntax": ["error", ...GIT_THAT_THROWS_WORK_AWAY, RUN_OF_A_PLAN_BY_ITS_NAME],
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
  {
    // Test files share a process, and a shared file is loaded once in it: its clean-up would belong to the first test file only.
    files: ["tests/support/**", "tests/fixtures/**"],
    rules: {
      "no-restricted-syntax": ["error", ...GIT_THAT_THROWS_WORK_AWAY, {
        selector: "Program > ExpressionStatement > CallExpression[callee.name=/^(before|after)(Each|All)$/]",
        message: "Only the first test file of a process would get this. Export a function that every test file calls.",
      }],
    },
  },
];
