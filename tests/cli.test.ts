import { describe, expect, test } from "bun:test";

function descriptionColumns(entrypoint: string): readonly number[] {
  const help = Bun.spawnSync(["bun", entrypoint, "--help"]).stdout.toString();
  return help.split("\n").flatMap((line) => {
    const match = /^ {2}\S.*? {2,}(?=\S)/.exec(line);
    return match ? [match[0].length] : [];
  });
}

describe("CLI help text", () => {
  test.each(["src/inspect.ts", "src/run.ts"])("%s aligns every description", (entrypoint) => {
    const columns = descriptionColumns(entrypoint);
    expect(columns.length).toBeGreaterThan(1);
    expect(new Set(columns).size).toBe(1);
  });
});
