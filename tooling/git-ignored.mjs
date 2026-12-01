/**
 * What git ignores under a directory, for the brand guards' walkers (the server's
 * `test/unit/branding/no-parent-brand.test.ts` and `no-external-references.test.ts`, the console's
 * and super-admin's `src/__tests__/branding/sourceScan.ts`, web-ui's `test/noParentBrand.test.ts`).
 *
 * A git-ignored path is never committed and never shipped: a local scratch folder, a build or test
 * report, a downloaded tool's cache. Its text is not this repo's, so a guard that scans it goes red
 * on a developer's machine for something no commit contains. One question to git, made once per
 * root: `git ls-files --others --ignored --exclude-standard --directory -z`, which answers every
 * untracked path the ignore rules cover (`.gitignore` at every level, `.git/info/exclude`, the
 * user's global excludes), a wholly ignored directory as one entry. A tracked file is never in the
 * answer, even one an ignore pattern matches (git keeps tracking it, and it ships), and neither is
 * an untracked file no rule covers (it can be committed as it stands): both are scanned.
 *
 * No git (a source tarball, a container without it), or not a work tree: nothing is ignored, and
 * the walker scans what it always did.
 *
 * What git ignores is not what a build sends: a local `docker build` takes the build context by
 * `.dockerignore`, not `.gitignore`, so a git-ignored file in the checkout (a local scratch file, a
 * report) can reach a locally built image though the guards skipped it. CI builds from a clean
 * checkout, where there are none, so a released image holds only what the guards scanned.
 */
import { execFileSync } from 'node:child_process';
import { relative, sep } from 'node:path';

/**
 * A predicate over absolute paths under `root`: true when git ignores the path or a directory
 * holding it. Answers false for a path outside `root`.
 */
export function gitIgnoredFilter(root) {
  let out;
  try {
    out = execFileSync('git', ['ls-files', '--others', '--ignored', '--exclude-standard', '--directory', '-z'], {
      cwd: root, encoding: 'utf8', maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'ignore'],
    });
  } catch {
    return () => false;
  }
  const files = new Set();
  const dirs = new Set();
  for (const entry of out.split('\0')) {
    if (entry === '') continue;
    if (entry.endsWith('/')) dirs.add(entry.slice(0, -1));
    else files.add(entry);
  }
  return (path) => {
    const rel = relative(root, path).split(sep).join('/');
    if (rel === '' || rel.startsWith('..')) return false;
    if (files.has(rel) || dirs.has(rel)) return true;
    for (let cut = rel.lastIndexOf('/'); cut > 0; cut = rel.lastIndexOf('/', cut - 1)) {
      if (dirs.has(rel.slice(0, cut))) return true;
    }
    return false;
  };
}
