import { afterAll, describe, expect, test } from "bun:test";
import { cpSync, mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { z } from "zod";

const LintReportSchema = z.object({
  diagnostics: z.array(z.object({ code: z.string(), filename: z.string() })),
});

const FIXTURES: Readonly<Record<string, readonly [path: string, source: string]>> = {
  "aran(no-comments)": ["src/comment.ts", "// add one\nexport const one = 1;\n"],
  "aran(naming)": [
    "src/local-constant.ts",
    "export function read(): number {\n  const LOCAL_LIMIT = 1;\n  return LOCAL_LIMIT;\n}\n",
  ],
  "aran(top-level-return-type)": ["src/inferred.ts", "export const one = () => 1;\n"],
  "aran(readonly-properties)": ["src/mutable.ts", "export interface User {\n  id: string;\n}\n"],
  "aran(interface-over-intersection)": [
    "src/intersection.ts",
    "export type Both = { readonly a: string } & { readonly b: string };\n",
  ],
  "typescript(switch-exhaustiveness-check)": [
    "src/partial-switch.ts",
    'export function pick(kind: "a" | "b"): number {\n  switch (kind) {\n    case "a":\n      return 1;\n    default:\n      return 0;\n  }\n}\n',
  ],
  "typescript(no-unsafe-member-access)": [
    "src/unparsed.ts",
    "export function read(text: string): unknown {\n  return JSON.parse(text).id;\n}\n",
  ],
  "import(no-default-export)": ["src/default.ts", "export default 1;\n"],
  "import(consistent-type-specifier-style)": [
    "src/inline-type.ts",
    'import { z, type ZodType } from "zod";\nexport const text: ZodType<string> = z.string();\n',
  ],
  "unicorn(filename-case)": ["src/BadName.ts", "export const one = 1;\n"],
  "eslint(no-restricted-imports)": [
    "tests/mocked.test.ts",
    'import { mock } from "bun:test";\nexport const fake = mock(() => 1);\n',
  ],
};

const ALLOWED_COMMENTS = [
  "/** Returns the public identifier. */",
  "export const id = 1;",
  "",
  "export function wait(): number {",
  "  // https://github.com/oven-sh/bun/issues/1",
  "  return 1;",
  "}",
  "",
].join("\n");

const root = mkdtempSync(join(tmpdir(), "aran-lint-"));

function writeFixture(path: string, source: string): Promise<number> {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  return Bun.write(join(root, path), source);
}

afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

describe("lint rules that replace written conventions", () => {
  test("each convention is reported on a violating fixture and allowed comments pass", async () => {
    for (const path of [".oxlintrc.json", "tsconfig.json", "lint"]) {
      cpSync(resolve(path), join(root, path), { recursive: true });
    }
    symlinkSync(resolve("node_modules"), join(root, "node_modules"));
    for (const [path, source] of Object.values(FIXTURES)) {
      await writeFixture(path, source);
    }
    await writeFixture("src/allowed.ts", ALLOWED_COMMENTS);

    const proc = Bun.spawnSync([resolve("node_modules/.bin/oxlint"), "-f", "json"], { cwd: root });
    const { diagnostics } = LintReportSchema.parse(JSON.parse(proc.stdout.toString()));
    const reported = new Set(diagnostics.map((entry) => `${entry.code} ${entry.filename}`));

    for (const [code, [path]] of Object.entries(FIXTURES)) {
      expect(reported).toContain(`${code} ${path}`);
    }
    expect(diagnostics.filter((entry) => entry.filename === "src/allowed.ts")).toEqual([]);
  }, 30_000);

  test("no source file suppresses a lint or type error", () => {
    const suppression =
      /\/[/*]\s*(?:(?:eslint|oxlint)-disable|@ts-(?:ignore|expect-error|nocheck))/;
    const offenders = [...new Bun.Glob("{src,tests,lint}/**/*.ts").scanSync(".")].filter((path) =>
      suppression.test(readFileSync(path, "utf8")),
    );
    expect(offenders).toEqual([]);
  });
});
