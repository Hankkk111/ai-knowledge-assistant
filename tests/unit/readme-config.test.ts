import { test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { join } from "node:path";

const root = join(__dirname, "..", "..");

function sourceFiles(dir: string): string[] {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return entry.name.endsWith(".ts") ? [path] : [];
  });
}

/**
 * Environment variables the API reads: `env.NAME` / `process.env.NAME`, and
 * the ports read with readPortVariable(env, "NAME", ...).
 */
function variablesReadBySource(): Set<string> {
  const names = new Set<string>();
  for (const file of sourceFiles(join(root, "src"))) {
    const code = readFileSync(file, "utf8");
    for (const match of code.matchAll(/\benv\.([A-Z][A-Z0-9_]*)\b/g)) names.add(match[1]);
    for (const match of code.matchAll(/readPortVariable\(\s*env,\s*"([A-Z][A-Z0-9_]*)"/g)) {
      names.add(match[1]);
    }
  }
  return names;
}

/** Variable names in the first column of the README's configuration table. */
function variablesInReadmeTable(): Set<string> {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const start = readme.indexOf("| Variable | Default | Used for |");
  assert.ok(start >= 0, "README.md has no configuration table");

  const names = new Set<string>();
  for (const line of readme.slice(start).split("\n").slice(2)) {
    if (!line.startsWith("|")) break;
    const firstCell = line.split("|")[1];
    for (const name of firstCell.split("/")) names.add(name.trim());
  }
  return names;
}

test("the source scan finds the variables it is meant to find", () => {
  const found = variablesReadBySource();
  for (const name of ["PORT", "DB_PORT", "DB_HOST", "CHUNK_LIMIT"]) {
    assert.ok(found.has(name), name);
  }
});

test("every environment variable the API reads is listed in the README configuration table", () => {
  const documented = variablesInReadmeTable();
  const missing = [...variablesReadBySource()].filter((name) => !documented.has(name)).sort();
  assert.deepEqual(missing, [], `add these to the table in README.md: ${missing.join(", ")}`);
});

test("the README configuration table lists no variable the API does not read", () => {
  const read = variablesReadBySource();
  const stale = [...variablesInReadmeTable()].filter((name) => !read.has(name)).sort();
  assert.deepEqual(stale, [], `remove these from the table in README.md: ${stale.join(", ")}`);
});

/**
 * Source files that should each have an entry in the README's project
 * structure list: every module under src/ and frontend/src/, except tests and
 * type declaration files (those are covered by the `*.test.ts` entries, and
 * vite-env.d.ts only declares Vite's types).
 */
function modulesNeedingAnEntry(): string[] {
  const files = [
    ...sourceFiles(join(root, "src")),
    ...readdirSync(join(root, "frontend", "src"))
      .filter((name) => /\.tsx?$/.test(name))
      .map((name) => join(root, "frontend", "src", name)),
  ];
  return files
    .filter((file) => !file.endsWith(".test.ts") && !file.endsWith(".d.ts"))
    .map((file) => file.slice(root.length + 1).split("\\").join("/"))
    .sort();
}

/** Paths at the start of each `- path, description` line under "## Project structure". */
function pathsInProjectStructure(): Set<string> {
  const readme = readFileSync(join(root, "README.md"), "utf8");
  const start = readme.indexOf("## Project structure");
  assert.ok(start >= 0, "README.md has no Project structure section");
  const end = readme.indexOf("\n## ", start + 1);

  const paths = new Set<string>();
  for (const line of readme.slice(start, end === -1 ? undefined : end).split("\n")) {
    const match = /^- ([^,\s]+),/.exec(line);
    if (match) paths.add(match[1]);
  }
  return paths;
}

test("the module scan finds the files it is meant to find", () => {
  const found = modulesNeedingAnEntry();
  for (const file of ["src/app.ts", "src/handlers/chat.ts", "frontend/src/App.tsx", "frontend/src/api.ts"]) {
    assert.ok(found.includes(file), file);
  }
  assert.ok(!found.some((file) => file.endsWith(".test.ts")), "tests are excluded");
});

test("every backend and frontend module is listed in the README project structure", () => {
  const listed = pathsInProjectStructure();
  const missing = modulesNeedingAnEntry().filter((file) => !listed.has(file));
  assert.deepEqual(missing, [], `add these to "Project structure" in README.md: ${missing.join(", ")}`);
});
