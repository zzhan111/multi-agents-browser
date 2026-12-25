import { test } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { MAX_GROUP_NAME, defaultGroupName, projectNameFor } from "../project-name.js";

test("the default tab group is the git repository's name, else the folder's", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ma-project-name-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const dir = (...parts: string[]) => {
    const d = path.join(root, ...parts);
    mkdirSync(d, { recursive: true });
    return d;
  };

  dir("my-repo", ".git");
  assert.equal(projectNameFor(path.join(root, "my-repo")), "my-repo");
  assert.equal(projectNameFor(dir("my-repo", "packages", "deep")), "my-repo", "a folder deep inside counts as the repository");

  // A worktree has a .git file; so does a submodule, which is the nearest repository.
  writeFileSync(path.join(dir("my-worktree"), ".git"), "gitdir: /elsewhere\n");
  assert.equal(projectNameFor(path.join(root, "my-worktree")), "my-worktree");
  writeFileSync(path.join(dir("my-repo", "sub"), ".git"), "gitdir: ../.git/modules/sub\n");
  assert.equal(projectNameFor(path.join(root, "my-repo", "sub")), "sub");

  // Outside a repository. (A .git above the temporary directory would win; no machine should have one.)
  assert.equal(projectNameFor(dir("普通 文件夹")), "普通 文件夹");
  assert.equal(projectNameFor(path.parse(root).root), undefined, "the file system root has no name");
});

test("defaultGroupName follows the working directory and keeps to the length limit", (t) => {
  const root = mkdtempSync(path.join(tmpdir(), "ma-project-name-"));
  const before = process.cwd();
  t.after(() => {
    process.chdir(before);
    rmSync(root, { recursive: true, force: true });
  });
  const long = path.join(root, "n".repeat(MAX_GROUP_NAME + 20));
  mkdirSync(long);
  process.chdir(long);
  assert.equal(defaultGroupName(), "n".repeat(MAX_GROUP_NAME));
});
