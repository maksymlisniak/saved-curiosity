import eslintPluginAstro from "eslint-plugin-astro";
import tseslint from "typescript-eslint";

const typescriptRules = Object.assign(
  {},
  ...tseslint.configs.recommended.map((config) => config.rules ?? {}),
);

// Module boundaries of src/server, see docs/adr/0002-server-module-boundaries.md.
// Patterns match the import path as written. They look for a folder or file name anywhere in
// it, so "./../scraping/index.ts" is found like "../scraping". Type-only imports are allowed.
const restrict = (regex, message, importNames) => ({
  regex,
  message,
  importNames,
  allowTypeImports: true,
});
const EXTENSION = "(\\.[jt]s)?";
const noImport = (name) =>
  restrict(
    `(^|/)${name}(/|${EXTENSION}$)`,
    `This file may not depend on ${name}. See ADR 0002 for the import direction.`,
  );
const outsideFolder = restrict(
  "(^|/)(\\.\\.(/|$)|server/)",
  "This module may not import other server modules. See ADR 0002.",
);
const linksInternals = restrict(
  `(^|/)links(/(?!repository${EXTENSION}$)|$)`,
  "Only links/repository.ts may be imported from links/ here. See ADR 0002.",
);
const providerInternals = restrict(
  `(^|/)providers/(?!(index${EXTENSION})?$)`,
  "Import providers/index.ts. Its other files are private. See ADR 0002.",
);
const entryPoint = restrict(
  `(^|/)\\.\\.(/(index|server|server/index)${EXTENSION})?/?$`,
  "Nothing may import the Worker entry point. See ADR 0002.",
);
const databaseAccess = [
  restrict(
    `(^|/)db(/(?!schema${EXTENSION}$)|$)`,
    "Only repositories open the database. Add a method to the module that owns the table. See ADR 0002.",
    ["getDb"],
  ),
  restrict(
    "^drizzle-orm/d1(/|$)",
    "Open the database with getDb in a repository. See ADR 0002.",
  ),
];

// Every table and the one file that may write it. Add new tables here.
const tableOwners = {
  links: "links/repository.ts",
  linkScrapes: "scraping/repository.ts",
  scrapeCleanup: "scraping/repository.ts",
  linkEnrichments: "enrichment/repository.ts",
  tags: "enrichment/repository.ts",
  linkTags: "enrichment/repository.ts",
  aiDailyUsage: "limits/index.ts",
  aiUserDailyUsage: "limits/index.ts",
  firecrawlReservations: "limits/index.ts",
  deadLetterReceipts: "background/dead-letters.ts",
};

const querySyntax = (file) => {
  const foreign = Object.keys(tableOwners)
    .filter((table) => tableOwners[table] !== file)
    .join("|");
  const write =
    "CallExpression[callee.property.name=/^(insert|update|delete)$/]";
  const writeMessage =
    "Only the module that owns a table writes it. Use its repository. See ADR 0002.";
  return [
    {
      selector: `${write}[arguments.0.name=/^(${foreign})$/]`,
      message: writeMessage,
    },
    {
      selector: `${write}[arguments.0.property.name=/^(${foreign})$/]`,
      message: writeMessage,
    },
    ...(file === "admin/repository.ts"
      ? []
      : [
          {
            selector: "CallExpression[callee.property.name='prepare']",
            message:
              "Use Drizzle's query builder. Only admin/repository.ts prepares SQL. See ADR 0002.",
          },
        ]),
    {
      selector: "MemberExpression[object.name='sql'][property.name='raw']",
      message:
        "sql.raw does not bind values. Use a sql template or the query builder. See ADR 0002.",
    },
    {
      selector:
        "CallExpression[callee.property.name=/^(run|get|all|values)$/] > TaggedTemplateExpression.arguments[tag.name='sql']",
      message:
        "Build the query with Drizzle and use sql only for a part the builder lacks. See ADR 0002.",
    },
    {
      selector: "ImportExpression",
      message:
        "Use a static import, so the module boundaries can be checked. See ADR 0002.",
    },
  ];
};

// A later block replaces the options of an earlier one, so each block lists all restrictions
// of its files. A file with its own block repeats the imports of its folder.
const serverFiles = (files, imports, owner) => ({
  files: files.map((file) => `src/server/${file}`),
  ignores: ["**/*.test.ts"],
  plugins: { "@typescript-eslint": tseslint.plugin },
  rules: {
    "@typescript-eslint/no-restricted-imports": [
      "error",
      { patterns: [entryPoint, ...imports] },
    ],
    "no-restricted-syntax": ["error", ...querySyntax(owner)],
  },
});

const enrichmentImports = [
  ...["scraping", "admin", "background", "middlewares"].map(noImport),
  linksInternals,
  providerInternals,
];
const scrapingImports = [
  ...["admin", "background", "middlewares"].map(noImport),
  linksInternals,
  providerInternals,
];
const backgroundImports = [
  "links",
  "scraping",
  "enrichment",
  "admin",
  "limits",
  "providers",
  "content",
  "middlewares",
].map(noImport);

const moduleBoundaries = [
  {
    files: ["src/**/*.{js,ts,tsx,astro}"],
    ignores: ["src/server/**", "**/*.test.{ts,tsx}"],
    plugins: { "@typescript-eslint": tseslint.plugin },
    rules: {
      "@typescript-eslint/no-restricted-imports": [
        "error",
        { patterns: [providerInternals] },
      ],
    },
  },
  serverFiles(["**"], [providerInternals, ...databaseAccess]),
  serverFiles(
    ["links/**"],
    [noImport("admin"), providerInternals, ...databaseAccess],
  ),
  // The bindings need the job types, but no code of the jobs.
  serverFiles(
    ["middlewares/**"],
    [
      ...["admin", "scraping", "enrichment"].map(noImport),
      linksInternals,
      providerInternals,
      ...databaseAccess,
    ],
  ),
  serverFiles(["providers/**"], [outsideFolder, ...databaseAccess]),
  serverFiles(
    ["limits/**"],
    [
      restrict(
        `^(?!\\.\\./db/(db|schema)${EXTENSION}$)(.*/)?(\\.\\.(/|$)|server/)`,
        "limits/ may import only ../db/db and ../db/schema from the server. See ADR 0002.",
      ),
    ],
    "limits/index.ts",
  ),
  serverFiles(
    ["content.ts", "log.ts", "retry.ts", "public-url.ts"],
    [
      restrict(
        "^\\.|(^|/)server/",
        "Shared files may not import other server files. See ADR 0002.",
      ),
      ...databaseAccess,
    ],
  ),
  serverFiles(["db/**"], [outsideFolder]),
  serverFiles(
    ["links/repository.ts"],
    [
      ...[
        "scraping",
        "enrichment",
        "limits",
        "providers",
        "content",
        "background",
        "admin",
        "middlewares",
      ].map(noImport),
      restrict(
        "^\\.(/|$)|(^|/)links(/|$)",
        "links/repository.ts may not import the other files of links/. See ADR 0002.",
      ),
    ],
    "links/repository.ts",
  ),
  serverFiles(["enrichment/**"], [...enrichmentImports, ...databaseAccess]),
  serverFiles(
    ["enrichment/repository.ts"],
    enrichmentImports,
    "enrichment/repository.ts",
  ),
  serverFiles(["scraping/**"], [...scrapingImports, ...databaseAccess]),
  serverFiles(
    ["scraping/repository.ts"],
    scrapingImports,
    "scraping/repository.ts",
  ),
  serverFiles(["background/**"], [...backgroundImports, ...databaseAccess]),
  serverFiles(
    ["background/dead-letters.ts"],
    backgroundImports,
    "background/dead-letters.ts",
  ),
  serverFiles(
    ["admin/repository.ts"],
    [providerInternals, ...databaseAccess],
    "admin/repository.ts",
  ),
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
