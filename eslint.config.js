import eslintPluginAstro from "eslint-plugin-astro";
import tseslint from "typescript-eslint";

const typescriptRules = Object.assign(
  {},
  ...tseslint.configs.recommended.map((config) => config.rules ?? {}),
);

// Module boundaries of src/server, see docs/adr/0002-server-module-boundaries.md.
const forbid = (regex, message, importNames) => ({
  regex,
  message: `${message} See ADR 0002.`,
  importNames,
  allowTypeImports: true,
});
const openDatabase = forbid(
  "/db/db$",
  "Only the file that owns a table opens the database. Add a method there.",
  ["getDb"],
);
const providerFiles = forbid(
  "/providers/",
  'Import "../providers". Its other files are private.',
);
const scraping = forbid(
  "/scraping(/|$)",
  "Scraping starts enrichment, so enrichment may not import scraping.",
);
const serverModules = forbid(
  "^\\.\\./",
  "Providers may not import other server modules.",
);
const rawSql = [
  "CallExpression[callee.property.name='prepare']",
  "MemberExpression[object.name='sql'][property.name='raw']",
  "CallExpression[callee.property.name=/^(run|get|all|values)$/] > TaggedTemplateExpression.arguments[tag.name='sql']",
].map((selector) => ({
  selector,
  message:
    "Use Drizzle's query builder. Only the dashboard writes whole SQL queries. See ADR 0002.",
}));

// A later block replaces the import list of an earlier one, so each list is complete.
const imports = (files, ...patterns) => ({
  files: files.map((file) => `src/server/${file}`),
  ignores: ["**/*.test.ts"],
  rules: {
    "@typescript-eslint/no-restricted-imports": ["error", { patterns }],
  },
});

const moduleBoundaries = [
  imports(["**/*.ts"], openDatabase, providerFiles),
  imports(
    [
      "links/repository.ts",
      "scraping/repository.ts",
      "limits/index.ts",
      "background/dead-letters.ts",
    ],
    providerFiles,
  ),
  imports(["enrichment/**/*.ts"], openDatabase, providerFiles, scraping),
  imports(["enrichment/repository.ts"], providerFiles, scraping),
  imports(["providers/**/*.ts"], serverModules),
  {
    files: ["src/server/**/*.ts"],
    ignores: ["**/*.test.ts", "src/server/admin/repository.ts"],
    rules: { "no-restricted-syntax": ["error", ...rawSql] },
  },
];

export default [
  ...eslintPluginAstro.configs.recommended,
  {
    files: ["**/*.{astro,ts,tsx}"],
    plugins: {
      "@typescript-eslint": tseslint.plugin,
    },
    rules: typescriptRules,
  },
  {
    files: ["**/*.{ts,tsx,mts,cts}"],
    languageOptions: {
      parser: tseslint.parser,
    },
  },
  ...moduleBoundaries,
];
