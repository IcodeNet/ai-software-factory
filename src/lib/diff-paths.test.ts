import { describe, expect, it } from 'vitest';
import { parseDiffPaths, unquoteGitPath } from './diff-paths';

const SPACED = 'diff --git a/infra/my file.bicep b/infra/my file.bicep\nindex 1111111..2222222 100644\n--- a/infra/my file.bicep\t\n+++ b/infra/my file.bicep\t\n@@ -1 +1 @@\n-a\n+b\n';
const QUOTED_UTF8 = 'diff --git "a/infra/caf\\303\\251.bicep" "b/infra/caf\\303\\251.bicep"\nindex 1111111..2222222 100644\n--- "a/infra/caf\\303\\251.bicep"\n+++ "b/infra/caf\\303\\251.bicep"\n@@ -1 +1 @@\n-a\n+b\n';
const QUOTED_ESCAPES = 'diff --git "a/infra/t\\tab" "b/infra/n\\nl\\"q\\\\"\nsimilarity index 100%\nrename from "infra/t\\tab"\nrename to "infra/n\\nl\\"q\\\\"\n';
const RENAME_SPACED = 'diff --git a/src/my file.bicep b/infra/my file.bicep\nsimilarity index 100%\nrename from src/my file.bicep\nrename to infra/my file.bicep\n';
const RENAME_OUT = 'diff --git a/infra/main.bicep b/src/main.bicep\nsimilarity index 90%\nrename from infra/main.bicep\nrename to src/main.bicep\nindex 1111111..2222222 100644\n--- a/infra/main.bicep\n+++ b/src/main.bicep\n@@ -1 +1 @@\n-a\n+b\n';
const COPY = 'diff --git a/infra/a.bicep b/src/a.bicep\nsimilarity index 100%\ncopy from infra/a.bicep\ncopy to src/a.bicep\n';
const DELETE = 'diff --git a/infra/old.bicep b/infra/old.bicep\ndeleted file mode 100644\nindex 1111111..0000000\n--- a/infra/old.bicep\n+++ /dev/null\n@@ -1 +0,0 @@\n-a\n';
const ADD = 'diff --git a/infra/new.bicep b/infra/new.bicep\nnew file mode 100644\nindex 0000000..1111111\n--- /dev/null\n+++ b/infra/new.bicep\n@@ -0,0 +1 @@\n+a\n';
const BINARY = 'diff --git a/infra/new bin.dat b/infra/new bin.dat\nnew file mode 100644\nindex 0000000..8835708\nBinary files /dev/null and b/infra/new bin.dat differ\n';
const MODE_ONLY = 'diff --git a/infra/run.sh b/infra/run.sh\nold mode 100644\nnew mode 100755\n';
const CRLF = 'diff --git a/infra/main.bicep b/infra/main.bicep\r\nindex 1111111..2222222 100644\r\n--- a/infra/main.bicep\r\n+++ b/infra/main.bicep\r\n@@ -1 +1 @@\r\n-a\r\n+b\r\n';
const CONTENT_LOOKS_LIKE_HEADER = 'diff --git a/src/a.ts b/src/a.ts\nindex 1111111..2222222 100644\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1,2 +1,2 @@\n--- a/infra/fake\n+++ b/infra/fake\n';

describe('unquoteGitPath', () => {
  it('should decode octal escapes as UTF-8 when the name has non-ASCII letters', () => {
    expect(unquoteGitPath('"infra/caf\\303\\251.bicep"')).toBe('infra/café.bicep');
  });

  it('should decode tab, newline, quote and backslash escapes when the name has them', () => {
    expect(unquoteGitPath('"a\\tb\\nc\\"d\\\\e"')).toBe('a\tb\nc"d\\e');
  });

  it('should return undefined when the escape is unknown', () => {
    expect(unquoteGitPath('"a\\qb"')).toBeUndefined();
  });

  it('should return undefined when the closing quote is missing', () => {
    expect(unquoteGitPath('"infra/a')).toBeUndefined();
  });
});

describe('parseDiffPaths', () => {
  it('should read the whole path when the name has spaces', () => {
    expect(parseDiffPaths(SPACED)).toEqual({ ok: true, paths: ['infra/my file.bicep'] });
  });

  it('should unquote and decode the path when git quoted a non-ASCII name', () => {
    expect(parseDiffPaths(QUOTED_UTF8)).toEqual({ ok: true, paths: ['infra/café.bicep'] });
  });

  it('should unquote tab, newline, quote and backslash when git quoted them', () => {
    expect(parseDiffPaths(QUOTED_ESCAPES)).toEqual({ ok: true, paths: ['infra/t\tab', 'infra/n\nl"q\\'] });
  });

  it('should read both sides from the rename lines when an unquoted rename has spaces', () => {
    expect(parseDiffPaths(RENAME_SPACED)).toEqual({ ok: true, paths: ['src/my file.bicep', 'infra/my file.bicep'] });
  });

  it('should list the old path when a file is renamed out of a folder', () => {
    expect(parseDiffPaths(RENAME_OUT)).toEqual({ ok: true, paths: ['infra/main.bicep', 'src/main.bicep'] });
  });

  it('should list the source path when a file is copied', () => {
    expect(parseDiffPaths(COPY)).toEqual({ ok: true, paths: ['infra/a.bicep', 'src/a.bicep'] });
  });

  it('should list the path when a file is deleted', () => {
    expect(parseDiffPaths(DELETE)).toEqual({ ok: true, paths: ['infra/old.bicep'] });
  });

  it('should list the path when a file is added', () => {
    expect(parseDiffPaths(ADD)).toEqual({ ok: true, paths: ['infra/new.bicep'] });
  });

  it('should read the path from the header when the file is binary', () => {
    expect(parseDiffPaths(BINARY)).toEqual({ ok: true, paths: ['infra/new bin.dat'] });
  });

  it('should list the path when only the file mode changed', () => {
    expect(parseDiffPaths(MODE_ONLY)).toEqual({ ok: true, paths: ['infra/run.sh'] });
  });

  it('should read the path when the diff has CRLF line endings', () => {
    expect(parseDiffPaths(CRLF)).toEqual({ ok: true, paths: ['infra/main.bicep'] });
  });

  it('should ignore hunk lines when they look like file lines', () => {
    expect(parseDiffPaths(CONTENT_LOOKS_LIKE_HEADER)).toEqual({ ok: true, paths: ['src/a.ts'] });
  });

  it('should list every path once when the diff has several sections', () => {
    expect(parseDiffPaths(`${DELETE}${ADD}${DELETE}`)).toEqual({ ok: true, paths: ['infra/old.bicep', 'infra/new.bicep'] });
  });

  it('should return no paths when the diff is empty', () => {
    expect(parseDiffPaths('')).toEqual({ ok: true, paths: [] });
  });

  it('should fail when the header uses other prefixes', () => {
    expect(parseDiffPaths('diff --git c/infra/a i/infra/a\nold mode 100644\nnew mode 100755\n')).toEqual({ ok: false, reason: 'cannot read the paths in "diff --git c/infra/a i/infra/a"' });
  });

  it('should fail when an unquoted rename with spaces has no rename lines', () => {
    expect(parseDiffPaths('diff --git a/src/my file b/infra/my other\nold mode 100644\nnew mode 100755\n')).toEqual({ ok: false, reason: 'cannot read the paths in "diff --git a/src/my file b/infra/my other"' });
  });

  it('should fail when a quoted header name is not closed', () => {
    expect(parseDiffPaths('diff --git "a/infra/x b/infra/x\nold mode 100644\nnew mode 100755\n')).toEqual({ ok: false, reason: 'cannot read the paths in "diff --git "a/infra/x b/infra/x"' });
  });

  it('should fail when a header line is unknown', () => {
    expect(parseDiffPaths('diff --git a/src/a.ts b/src/a.ts\nsomething else\n')).toEqual({ ok: false, reason: 'unexpected line in the header of "diff --git a/src/a.ts b/src/a.ts"' });
  });

  it('should fail when a file line has no a/ prefix', () => {
    expect(parseDiffPaths('diff --git a/src/a.ts b/src/a.ts\n--- infra/a.ts\n+++ b/src/a.ts\n')).toEqual({ ok: false, reason: 'cannot read the path in "--- infra/a.ts"' });
  });

  it('should fail when a combined diff follows a hunk', () => {
    expect(parseDiffPaths('diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+b\ndiff --cc infra/x\n--- a/infra/x\n+++ b/infra/x\n')).toEqual({ ok: false, reason: 'unexpected line after the header of "diff --git a/src/a.ts b/src/a.ts"' });
  });

  it('should fail when a merge note follows a hunk', () => {
    expect(parseDiffPaths('diff --git a/src/a.ts b/src/a.ts\n--- a/src/a.ts\n+++ b/src/a.ts\n@@ -1 +1 @@\n+b\n* Unmerged path infra/x\n')).toEqual({ ok: false, reason: 'unexpected line after the header of "diff --git a/src/a.ts b/src/a.ts"' });
  });

  it('should fail when text follows the binary summary line', () => {
    expect(parseDiffPaths('diff --git a/a.bin b/a.bin\nindex 1111111..2222222 100644\nBinary files a/a.bin and b/a.bin differ\n* Unmerged path infra/x\n')).toEqual({ ok: false, reason: 'unexpected line after the header of "diff --git a/a.bin b/a.bin"' });
  });

  it('should read the path when the section holds a binary patch', () => {
    expect(parseDiffPaths('diff --git a/infra/k.bin b/infra/k.bin\nnew file mode 100644\nindex 0000000000000000000000000000000000000000..1111111111111111111111111111111111111111\nGIT binary patch\nliteral 2\nJcmZQzWB>pF\n\nliteral 0\nHcmV?d00001\n\n')).toEqual({ ok: true, paths: ['infra/k.bin'] });
  });

  it('should fail when text comes before the first section', () => {
    expect(parseDiffPaths('\u001b[1mdiff --git a/infra/a b/infra/a\n')).toEqual({ ok: false, reason: 'the diff has text that is not part of a file section' });
  });
});
