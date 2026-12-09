import test from "node:test";
import assert from "node:assert/strict";
import { normalizeDockerWorkspacePath as normalize } from "./rakazo/packages/adapters/src/docker-workspace-paths.mjs";

const relative = "workspace/tko-november/DEPLOY_CASE.md";
test("absolute shell paths and relative file paths identify the same file", () => {
  for (const value of [relative, `/${relative}`, `/home/rakazo/${relative}`,
    `//home//rakazo//${relative}`, `\\home\\rakazo\\${relative.replaceAll("/", "\\")}`]) {
    assert.equal(normalize(value), relative);
  }
  for (const value of ["", "/", "/home/rakazo", "/home/rakazo/"]) {
    assert.equal(normalize(value), "");
  }
});
test("home stripping is exact, absolute-only and applied once", () => {
  for (const value of ["home/rakazo/notes.md", "/home/rakazo-other/notes.md",
    "/home/other/notes.md", "/etc/passwd", "/shared/brief.md", "/bots/other/a.md"]) {
    assert.equal(normalize(value), value.replace(/^\//, ""));
  }
  assert.equal(normalize("/home/rakazo/home/rakazo/a.md"), "home/rakazo/a.md");
});
test("reject traversal and malformed input before transport", () => {
  for (const value of ["../file", "./file", "/home/rakazo/../secret", "/home/rakazo/./file",
    "workspace\\..\\secret", "a/../b", "a\0b", null, 42]) {
    assert.throws(() => normalize(value));
  }
});
test("normalization is idempotent and cannot construct an absolute target", () => {
  for (let n = 0; n < 300; n++) {
    const relative = `workspace/case-${n}/file ${n}.md`;
    for (const prefix of ["", "/", "/home/rakazo/", "//home//rakazo//"]) {
      const result = normalize(prefix + relative);
      assert.equal(result, relative);
      assert.equal(normalize(result), result);
      assert.equal(result.startsWith("/"), false);
    }
  }
});
