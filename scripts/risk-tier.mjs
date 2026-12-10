import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {appendFileSync, readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';
import {FILE_LIST_LIMIT, TIERS, classifyPullRequest, listMergedPullRequests, loadMap, matchesOrdered, patternToRegExp} from './review-tiers.mjs';

/**
 * Change-type rules that paths cannot express. Each one can only add a human; none can lower a tier.
 * The summary prints this fixed text and sanitized paths, never pull-request prose.
 */
export const TRIGGERS = Object.freeze({
  'issue-risk': 'Neither the pull request nor its linked issue carries exactly one risk label, set by a person, of low or moderate.',
  'needs-human-label': 'The pull request has the needs-human label.',
  'too-many-files': 'More files change than the limit in config/risk-tier.json.',
  'diff-unreadable': 'Part of the change could not be read completely.',
  'test-deleted': 'A test file is deleted.',
  'test-renamed-away': 'A test file is renamed to a path that is not a test.',
  'test-skipped': 'A test file gains a skip, only, todo or expected-failure marker.',
  'suppression-added': 'A lint, type, scanner or coverage suppression is added.',
  'baseline-raised': 'A ratchet baseline allows more than before, or is added or removed.',
  'package-json': 'A package.json changes outside the versions of its existing dependencies.',
  'lockfile-author': 'A lockfile changes and a commit in the pull request is not authored by Dependabot with a verified signature.',
  'lockfile-host': 'A lockfile gains a resolved source that is not on the allow-list.',
  'compliance-word': 'A compliance-claim word is added to public documentation.',
  'compliance-words-undefined': 'Public documentation changes and no compliance-claim word list is committed, so a claim cannot be ruled out.',
  'symlink': 'A changed path is a symbolic link.',
  'submodule': 'A changed path is a submodule pointer.',
  'case-collision': 'A changed path differs only in letter case from another path.',
});

const SHA = /^[0-9a-f]{40}$/;
const DEPENDENCY_FIELDS = Object.freeze(['dependencies', 'devDependencies', 'peerDependencies', 'optionalDependencies']);
/** GitHub lists at most this many commits for one pull request. */
const COMMIT_LIST_LIMIT = 250;
const PATH_LIMIT = 20;

/** Markers that skip, narrow or excuse tests. Counted in test files only, as added minus removed. */
const SKIP_MARKERS = Object.freeze([
  /\b(?:describe|it|test|suite|context|bench)\s*\.\s*(?:skip|skipIf|runIf|only|todo|fails)\b/g,
  /(?<![\w.$])(?:xit|xtest|xdescribe|xcontext|fit|fdescribe)\s*\(/g,
  /\bt\s*\.\s*(?:skip|todo)\s*\(/g,
  /[{,]\s*(?:skip|todo|only)\s*:(?!\s*false\b)/g,
  /@pytest\.mark\.(?:skip|skipif|xfail)\b|\bpytest\.skip\s*\(|@unittest\.skip|\.skipTest\s*\(/g,
  /\bXCTSkip|#\[ignore\]|@Disabled\b|@Ignore\b/g,
]);

/** Markers that silence a lint, type, scanner or coverage rule. Counted in every changed file. */
const SUPPRESSION_MARKERS = Object.freeze([
  /eslint-disable|oxlint-disable|biome-ignore|@ts-ignore|@ts-expect-error|@ts-nocheck/g,
  /\bnosemgrep\b|\bnosec\b|gitleaks:allow|#\s*noqa\b|#\s*type:\s*ignore\b|pylint:\s*disable/g,
  /swiftlint:disable|rubocop:disable|shellcheck\s+disable=|markdownlint-disable|#!?\[allow\(|\bNOLINT|\/\/\s*nolint\b|@SuppressWarnings\b/g,
  /\b(?:istanbul|c8|v8)\s+ignore\b/g,
]);

/** Test files by name, in any letter case: what a test runner would pick up. */
const TEST_FILE = /[._-](?:test|spec)s?\.(?:[cm]?[jt]sx?|py|swift|rs|go|kts?|java|rb|dart)$|(?:^|\/)test_[^/]+\.py$|tests?\.swift$/i;
/** Test directories, in any letter case: fixtures and helpers count as tests when they are deleted. */
const TEST_DIRECTORY = /(?:^|\/)(?:tests?|__tests__|specs?|e2e)\//i;

export function isTestFile(map, path) {
  return matchesOrdered(map.lanes.tests?.patterns ?? [], path) || TEST_FILE.test(path);
}

export function isTestPath(map, path) {
  return isTestFile(map, path) || TEST_DIRECTORY.test(path);
}

/** A rename leaves the tests when a test file stops being one, or a test path leaves every test directory. */
const renamedAway = (map, from, to) => (isTestFile(map, from) && !isTestFile(map, to)) || (isTestPath(map, from) && !isTestPath(map, to));

const stringList = (value, name) => {
  assert.ok(Array.isArray(value) && value.every(item => typeof item === 'string' && item.length > 0), `${name}: a list of names required`);
  return value;
};

/**
 * The triggers that ask a person to approve. A trigger in `triggers_without_human` is reported but does not:
 * a low or moderate task covers it, and without one `issue-risk` asks for a person anyway.
 */
export function holdingTriggers(config, result) {
  return result.triggers.filter(trigger => !config.triggers_without_human.includes(trigger.code));
}

export function validateConfig(config) {
  assert.equal(config.schema, 1, 'Unknown risk-tier configuration schema');
  assert.ok(Number.isInteger(config.max_files) && config.max_files > 0, 'max_files: a positive integer required');
  assert.ok(Number.isInteger(config.max_unpatched_bytes) && config.max_unpatched_bytes > 0, 'max_unpatched_bytes: a positive integer required');
  for (const name of ['dependabot_logins', 'lockfiles', 'lockfile_hosts']) stringList(config[name], name);
  assert.ok(typeof config.risk_label_prefix === 'string' && config.risk_label_prefix.length > 0, 'risk_label_prefix required');
  stringList(config.risk_labels_without_human, 'risk_labels_without_human');
  for (const code of stringList(config.triggers_without_human, 'triggers_without_human')) {
    assert.ok(TRIGGERS[code] && code !== 'issue-risk', `triggers_without_human: ${code} cannot be reported only`);
  }
  assert.ok(typeof config.needs_human_label === 'string' && config.needs_human_label.length > 0, 'needs_human_label required');
  for (const [repo, paths] of Object.entries(config.baselines)) stringList(paths, `baselines.${repo}`);
  stringList(config.public_documentation.repos, 'public_documentation.repos');
  for (const pattern of stringList(config.public_documentation.patterns, 'public_documentation.patterns')) patternToRegExp(pattern);
  // An empty list would turn the rule off silently; null says that no list is committed yet.
  assert.ok(config.compliance_words === null || stringList(config.compliance_words, 'compliance_words').length > 0, 'compliance_words: null or a non-empty list');
  return config;
}

export function loadConfig(location = new URL('../config/risk-tier.json', import.meta.url)) {
  return validateConfig(JSON.parse(readFileSync(location, 'utf8')));
}

const ROUTE = /^repos\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/(?:pulls(?:\/\d+(?:\/files|\/commits|\/reviews)?)?|issues\/\d+(?:\/comments)?|collaborators\/[A-Za-z0-9-]+\/permission|compare\/[0-9a-f]{40}\.\.\.[0-9a-f]{40}|git\/trees\/[0-9a-f]{40}|git\/blobs\/[0-9a-f]{40})(?:\?[A-Za-z0-9_=&.-]*)?$/;

/** Read-only GitHub access through the gh CLI: GET requests on pull requests, comparisons, trees and blobs only. */
export function createGitHubReader({run = execFileSync} = {}) {
  return route => {
    assert.ok(ROUTE.test(route), 'Unexpected GitHub read route');
    return JSON.parse(String(run('gh', ['api', '--hostname', 'github.com', '--method', 'GET', route], {encoding: 'utf8', timeout: 60000, maxBuffer: 256 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']})));
  };
}

function listFiles(read, organization, repo, number) {
  const files = [];
  for (let page = 1; files.length < FILE_LIST_LIMIT; page += 1) {
    const batch = read(`repos/${organization}/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
    for (const file of batch) files.push({path: file.filename, previousPath: file.previous_filename, status: file.status, sha: file.sha, changes: file.changes, patch: file.patch});
    if (batch.length < 100) break;
  }
  return files;
}

function listCommits(read, organization, repo, number) {
  const commits = [];
  for (let page = 1; commits.length < COMMIT_LIST_LIMIT; page += 1) {
    const batch = read(`repos/${organization}/${repo}/pulls/${number}/commits?per_page=100&page=${page}`);
    commits.push(...batch);
    if (batch.length < 100) break;
  }
  return commits;
}

function readTree(read, organization, repo, sha) {
  const tree = read(`repos/${organization}/${repo}/git/trees/${sha}?recursive=1`);
  assert.ok(tree.truncated === false && Array.isArray(tree.tree), 'tree truncated');
  return new Map(tree.tree.map(entry => [entry.path, entry]));
}

/** Counts marker matches on added lines minus removed lines of a unified-diff patch. */
export function netCount(patch, markers) {
  let net = 0;
  for (const line of patch.split('\n')) {
    const sign = line[0] === '+' ? 1 : line[0] === '-' ? -1 : 0;
    if (sign !== 0) for (const marker of markers) net += sign * (line.slice(1).match(marker)?.length ?? 0);
  }
  return net;
}

function canonical(value) {
  if (Array.isArray(value)) return `[${value.map(canonical).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.keys(value).sort().map(key => `${JSON.stringify(key)}:${canonical(value[key])}`).join(',')}}`;
  return JSON.stringify(value) ?? 'undefined';
}

/**
 * Where a ratchet baseline allows more at head than at base: a count that grew, a new key with a
 * positive count, a list entry that is new, or any other value that changed. Lower counts and removed
 * entries are what a ratchet is for and are not reported.
 */
export function baselineRaises(base, head, pointer = '') {
  if (typeof head === 'number') return typeof base === 'number' ? (head > base ? [pointer] : []) : (base === undefined && head <= 0 ? [] : [pointer]);
  if (Array.isArray(head)) {
    const before = new Set((Array.isArray(base) ? base : []).map(canonical));
    return head.flatMap((item, index) => (before.has(canonical(item)) ? [] : [`${pointer}/${index}`]));
  }
  if (head && typeof head === 'object') {
    const before = base && typeof base === 'object' && !Array.isArray(base) ? base : {};
    return Object.keys(head).flatMap(key => baselineRaises(before[key], head[key], `${pointer}/${key}`));
  }
  return canonical(base) === canonical(head) ? [] : [pointer];
}

const isPlainObject = value => value !== null && typeof value === 'object' && !Array.isArray(value);
/** A version from the registry: no protocol, path, alias or repository shorthand. */
const isRegistryVersion = value => typeof value === 'string' && !/[:/\\]/.test(value);

/** Fixed descriptions of what changed in a package.json beyond the versions of existing dependencies. */
export function packageJsonChanges(base, head) {
  if (!isPlainObject(base) || !isPlainObject(head)) return ['the file is not a JSON object'];
  const changes = [];
  for (const key of [...new Set([...Object.keys(base), ...Object.keys(head)])].sort()) {
    if (!DEPENDENCY_FIELDS.includes(key)) {
      if (canonical(base[key]) !== canonical(head[key])) changes.push(`a field other than the dependency lists changed`);
      continue;
    }
    const before = base[key] ?? {};
    const after = head[key] ?? {};
    if (!isPlainObject(before) || !isPlainObject(after)) { changes.push(`${key} is not an object`); continue; }
    for (const name of new Set([...Object.keys(before), ...Object.keys(after)])) {
      if (!Object.hasOwn(before, name) || !Object.hasOwn(after, name)) changes.push(`${key}: a package is added or removed`);
      else if (before[name] !== after[name] && !isRegistryVersion(after[name])) changes.push(`${key}: a version is not a registry version`);
    }
  }
  return [...new Set(changes)];
}

/** Every string value of a `resolved` key, wherever it sits: lockfile versions 1, 2 and 3 alike. */
export function resolvedSources(lockfile) {
  const found = new Set();
  const walk = value => {
    if (Array.isArray(value)) value.forEach(walk);
    else if (isPlainObject(value)) {
      for (const [key, inner] of Object.entries(value)) {
        if (key === 'resolved' && typeof inner === 'string') found.add(inner);
        else walk(inner);
      }
    }
  };
  walk(lockfile);
  return found;
}

function allowedSource(source, hosts) {
  try {
    const url = new URL(source);
    return url.protocol === 'https:' && url.port === '' && url.username === '' && url.password === '' && hosts.includes(url.hostname);
  } catch {
    return false;
  }
}

const escapeRegExp = text => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
/** A whole word in any letter case, with any spacing inside it: `SOC 2` also finds `soc2`. */
const wordPattern = word => new RegExp(`(?<![A-Za-z0-9])${escapeRegExp(word.trim()).replace(/\s+/g, '\\s*')}(?![A-Za-z0-9])`, 'gi');
const baseName = path => path.slice(path.lastIndexOf('/') + 1).toLowerCase();

/**
 * Evaluates one pull request: the path tier from config/review-tiers.json plus every change-type rule
 * that fires. It reads the pull request, its file list, its commits, and the trees and blobs at the merge
 * base and at head through the GitHub API; it never checks out or runs pull-request code. The map and the
 * configuration are the caller's, loaded from the base branch, so nothing in the pull request can lower
 * a tier. Anything it cannot read completely counts as a trigger.
 */
export function evaluatePullRequest({map, config, read, repo, number, base = null, head = null}) {
  const organization = map.organization;
  const fired = new Map();
  const fire = (code, path = undefined, detail = undefined) => {
    assert.ok(TRIGGERS[code], `Unknown trigger ${code}`);
    const entry = fired.get(code) ?? {code, message: TRIGGERS[code], details: [], paths: [], count: 0};
    entry.count += 1;
    if (path && entry.paths.length < PATH_LIMIT && !entry.paths.includes(path)) entry.paths.push(path);
    if (detail && !entry.details.includes(detail)) entry.details.push(detail);
    fired.set(code, entry);
  };
  const result = {schema: 1, repo, number, base, head, mergeBase: null, author: '', fileCount: 0, tier: 'control', family: null, lanes: [], reasons: [], triggers: [], needsHuman: true, reviewer: 'control-owners', risk: null};
  const finish = files => {
    Object.assign(result, classifyPullRequest(map, repo, {author: result.author, files: files.map(({path, previousPath, status}) => ({path, previousPath, status}))}));
    result.triggers = Object.keys(TRIGGERS).filter(code => fired.has(code)).map(code => fired.get(code));
    result.needsHuman = TIERS.indexOf(result.tier) >= TIERS.indexOf('sensitive') || holdingTriggers(config, result).length > 0;
    result.reviewer = TIERS.indexOf(result.tier) >= TIERS.indexOf('sensitive') ? 'control-owners' : result.needsHuman ? 'human-reviewers' : 'none';
    return result;
  };

  let pull;
  let files;
  try {
    pull = read(`repos/${organization}/${repo}/pulls/${number}`);
    files = listFiles(read, organization, repo, number);
  } catch {
    fire('diff-unreadable', undefined, 'the pull request or its file list could not be read');
    return finish([]);
  }
  result.base = base ?? pull.base?.sha ?? null;
  result.head = head ?? pull.head?.sha ?? null;
  result.author = String(pull.user?.login ?? '');
  result.fileCount = files.length;
  if (pull.head?.sha !== result.head) fire('diff-unreadable', undefined, 'the pull request head is not the head that was asked for');
  if (files.length >= FILE_LIST_LIMIT || files.length !== pull.changed_files) fire('diff-unreadable', undefined, 'the file list is cut short or does not match the pull request');
  if (!config.dependabot_logins.includes(result.author)) {
    const risk = taskRisk(read, organization, repo, pull, config);
    if (risk.label) result.risk = {label: risk.label, from: risk.from};
    if (risk.problem) fire('issue-risk', undefined, risk.problem);
  }
  if ((pull.labels ?? []).some(label => String(label?.name ?? '').toLowerCase() === config.needs_human_label.toLowerCase())) fire('needs-human-label');
  const fileTotal = Math.max(files.length, Number.isInteger(pull.changed_files) ? pull.changed_files : 0);
  if (fileTotal > config.max_files) {
    // The pull request needs a human whatever its content, so its content is not read.
    fire('too-many-files', undefined, `${fileTotal} files, limit ${config.max_files}`);
    return finish(files);
  }

  const publicRepo = config.public_documentation.repos.includes(repo) || pull.base?.repo?.private === false;
  const words = (config.compliance_words ?? []).map(wordPattern);
  /** The content rules, over a unified-diff patch. */
  const checkPatch = (file, patch) => {
    const testNow = file.status !== 'removed' && isTestPath(map, file.path);
    if (netCount(patch, SUPPRESSION_MARKERS) > 0) fire('suppression-added', file.path);
    if (testNow && netCount(patch, SKIP_MARKERS) > 0) fire('test-skipped', file.path);
    if (publicRepo && words.length > 0 && matchesOrdered(config.public_documentation.patterns, file.path) && netCount(patch, words) > 0) fire('compliance-word', file.path);
  };
  const unpatched = [];
  for (const file of files) {
    if (file.status === 'removed' && isTestPath(map, file.path)) fire('test-deleted', file.path);
    if (file.previousPath && renamedAway(map, file.previousPath, file.path)) fire('test-renamed-away', file.previousPath);
    if (publicRepo && file.status !== 'removed' && matchesOrdered(config.public_documentation.patterns, file.path) && config.compliance_words === null) fire('compliance-words-undefined', file.path);
    if (typeof file.patch !== 'string' || file.patch === '') {
      // GitHub leaves out the patch of a large or binary file; it is read from the trees below.
      if (file.changes !== 0) unpatched.push(file);
      continue;
    }
    checkPatch(file, file.patch);
  }

  let baseTree;
  let headTree;
  try {
    result.mergeBase = read(`repos/${organization}/${repo}/compare/${result.base}...${result.head}?per_page=1`).merge_base_commit.sha;
    assert.match(result.mergeBase, SHA);
    baseTree = readTree(read, organization, repo, result.mergeBase);
    headTree = readTree(read, organization, repo, result.head);
  } catch {
    fire('diff-unreadable', undefined, 'the trees at the merge base and at head could not be read completely');
    return finish(files);
  }

  const byLowerCase = new Map();
  for (const path of headTree.keys()) {
    const key = path.toLowerCase();
    if (!byLowerCase.has(key)) byLowerCase.set(key, new Set());
    byLowerCase.get(key).add(path);
  }
  const collides = path => path.split('/').some((_, index, parts) => (byLowerCase.get(parts.slice(0, index + 1).join('/').toLowerCase())?.size ?? 0) > 1);
  const checkEntry = (entry, path) => {
    if (entry.mode === '120000') fire('symlink', path);
    if (entry.mode === '160000' || entry.type === 'commit') fire('submodule', path);
  };
  for (const file of files) {
    if (file.status !== 'removed') {
      const entry = headTree.get(file.path);
      if (!entry || entry.sha !== file.sha) fire('diff-unreadable', file.path, 'the file list and the head tree disagree');
      else checkEntry(entry, file.path);
      if (collides(file.path)) fire('case-collision', file.path);
    }
    if (file.status !== 'added') {
      const entry = baseTree.get(file.previousPath ?? file.path);
      if (!entry) fire('diff-unreadable', file.previousPath ?? file.path, 'the file list and the merge-base tree disagree');
      else checkEntry(entry, file.previousPath ?? file.path);
    }
  }

  // Both versions of a file without a patch, as removed and added lines: every content rule counts
  // added minus removed matches, so unchanged lines cancel and the result equals the real diff.
  const readText = (tree, path) => {
    const entry = tree.get(path);
    assert.ok(entry && Number.isInteger(entry.size) && entry.size <= config.max_unpatched_bytes, 'missing or too large');
    const blob = read(`repos/${organization}/${repo}/git/blobs/${entry.sha}`);
    assert.equal(blob.encoding, 'base64');
    const bytes = Buffer.from(blob.content, 'base64');
    assert.equal(bytes.length, entry.size);
    assert.ok(!bytes.includes(0), 'binary');
    return bytes.toString('utf8').split('\n');
  };
  for (const file of unpatched) {
    let patch;
    try {
      const before = file.status === 'added' ? [] : readText(baseTree, file.previousPath ?? file.path);
      const after = file.status === 'removed' ? [] : readText(headTree, file.path);
      patch = [...before.map(line => `-${line}`), ...after.map(line => `+${line}`)].join('\n');
    } catch {
      fire('diff-unreadable', file.path, `a file has no readable patch and is binary or over ${config.max_unpatched_bytes} bytes`);
      continue;
    }
    checkPatch(file, patch);
  }

  /** Returns {value} with the parsed JSON, {missing: true} when the path is absent, or null after firing. */
  const readJson = (tree, path) => {
    const entry = tree.get(path);
    if (!entry) return {missing: true};
    try {
      const blob = read(`repos/${organization}/${repo}/git/blobs/${entry.sha}`);
      assert.equal(blob.encoding, 'base64');
      return {value: JSON.parse(Buffer.from(blob.content, 'base64').toString('utf8'))};
    } catch {
      fire('diff-unreadable', path, 'a JSON file could not be read or parsed');
      return null;
    }
  };

  let lockfileChanged = false;
  for (const file of files) {
    const names = [file.path, file.previousPath].filter(Boolean).map(baseName);
    if (names.includes('package.json')) {
      if (file.status !== 'modified' || baseName(file.path) !== 'package.json') fire('package-json', file.path, 'a package.json is added, removed, renamed or copied');
      else {
        const before = readJson(baseTree, file.path);
        const after = readJson(headTree, file.path);
        if (before?.value !== undefined && after?.value !== undefined) for (const change of packageJsonChanges(before.value, after.value)) fire('package-json', file.path, change);
      }
    }
    if (names.some(name => config.lockfiles.includes(name))) {
      lockfileChanged = true;
      if (file.status === 'removed') continue;
      const after = readJson(headTree, file.path);
      const before = file.status === 'added' ? {missing: true} : readJson(baseTree, file.previousPath ?? file.path);
      if (after?.value === undefined || before === null) continue;
      const known = before.missing ? new Set() : resolvedSources(before.value);
      for (const source of resolvedSources(after.value)) {
        if (!known.has(source) && !allowedSource(source, config.lockfile_hosts)) fire('lockfile-host', file.path, 'a new resolved source is not https from an allowed host');
      }
    }
  }

  const changedPaths = new Set(files.flatMap(file => [file.path, file.previousPath].filter(Boolean)));
  for (const path of config.baselines[repo] ?? []) {
    if (!changedPaths.has(path)) continue;
    const before = readJson(baseTree, path);
    const after = readJson(headTree, path);
    if (before === null || after === null) continue;
    if (before.missing && after.missing) continue;
    if (before.missing) fire('baseline-raised', path, 'a baseline is added');
    else if (after.missing) fire('baseline-raised', path, 'a baseline is removed or renamed');
    else if (baselineRaises(before.value, after.value).length > 0) fire('baseline-raised', path, 'a baseline allows more than before');
  }

  if (lockfileChanged) {
    try {
      const commits = listCommits(read, organization, repo, number);
      if (commits.length >= COMMIT_LIST_LIMIT) fire('lockfile-author', undefined, 'the commit list may be cut short');
      if (commits.length === 0 || commits.some(commit => !config.dependabot_logins.includes(commit.author?.login ?? '') || commit.commit?.verification?.verified !== true)) fire('lockfile-author');
    } catch {
      fire('diff-unreadable', undefined, 'the commit list could not be read');
    }
  }
  return finish(files);
}

const LOGIN = /^[A-Za-z0-9-]+$/;
const REVIEW_STATES = new Set(['APPROVED', 'CHANGES_REQUESTED', 'DISMISSED']);

/**
 * Returns the login of someone other than the author, with write access to the repository, whose latest
 * review approves the current head, or null. A comment does not change a reviewer's latest state. Anything
 * that cannot be read counts as no approval.
 */
export function findApproval(read, organization, repo, number, {author, head}) {
  const latest = new Map();
  try {
    for (let page = 1; ; page += 1) {
      const batch = read(`repos/${organization}/${repo}/pulls/${number}/reviews?per_page=100&page=${page}`);
      for (const review of batch) if (REVIEW_STATES.has(review.state)) latest.set(String(review.user?.login ?? ''), review);
      if (batch.length < 100) break;
    }
  } catch {
    return null;
  }
  for (const [login, review] of latest) {
    if (review.state !== 'APPROVED' || review.commit_id !== head || login === author || review.user?.type !== 'User' || !LOGIN.test(login)) continue;
    try {
      if (['admin', 'write'].includes(read(`repos/${organization}/${repo}/collaborators/${login}/permission`).permission)) return login;
    } catch {
      // An unreadable permission is no approval.
    }
  }
  return null;
}

const ISSUE_LINK = /\b(?:task|closes|closed|close|fixes|fixed|fix|resolves|resolved|resolve)\b:?\s+(?:https:\/\/github\.com\/([A-Za-z0-9-]+)\/([\w.-]+)\/issues\/|([A-Za-z0-9-]+)\/([\w.-]+)#|#)(\d+)\b/i;

/**
 * Reads the risk a person set on the task's issue. The pull request body links it with `Task: #N`, a
 * closing keyword, `OWNER/REPO#N` or the issue URL, in the same organization. Returns `{problem}` when no
 * issue is linked, it cannot be read, it is a pull request, or its risk labels are not exactly one of
 * `risk_labels_without_human`.
 */
export function linkedIssueRisk(read, organization, repo, body, config) {
  const match = ISSUE_LINK.exec(body);
  if (!match) return {problem: 'no linked issue'};
  const owner = match[1] ?? match[3] ?? organization;
  const issueRepo = match[2] ?? match[4] ?? repo;
  if (owner.toLowerCase() !== organization.toLowerCase()) return {problem: 'the linked issue is outside the organization'};
  let issue;
  try {
    issue = read(`repos/${organization}/${issueRepo}/issues/${match[5]}`);
  } catch {
    return {problem: 'the linked issue cannot be read'};
  }
  if (issue?.pull_request) return {problem: 'the link names a pull request, not an issue'};
  const prefix = config.risk_label_prefix.toLowerCase();
  const risks = (issue?.labels ?? []).map(label => String(label?.name ?? '').toLowerCase()).filter(name => name.startsWith(prefix));
  if (risks.length === 0) return {problem: 'the linked issue has no risk label'};
  if (risks.length > 1) return {problem: 'the linked issue has more than one risk label'};
  if (!config.risk_labels_without_human.map(label => label.toLowerCase()).includes(risks[0])) return {problem: `the linked issue is ${risks[0]}`};
  return {problem: null, label: risks[0], issue: `${issueRepo}#${match[5]}`};
}

/**
 * The task's risk level. A `risk:` label on the pull request decides first, so a fix with no issue, or one
 * change of a multi-repository task whose issue lives elsewhere, can carry it; without one, the linked issue
 * decides as before. Returns `{label, from}` or `{problem}`.
 */
export function taskRisk(read, organization, repo, pull, config) {
  const prefix = config.risk_label_prefix.toLowerCase();
  const risks = (pull?.labels ?? []).map(label => String(label?.name ?? '').toLowerCase()).filter(name => name.startsWith(prefix));
  if (risks.length === 0) {
    const linked = linkedIssueRisk(read, organization, repo, String(pull?.body ?? ''), config);
    return linked.problem ? linked : {problem: null, label: linked.label, from: linked.issue, issue: linked.issue};
  }
  if (risks.length > 1) return {problem: 'the pull request has more than one risk label'};
  if (!config.risk_labels_without_human.map(label => label.toLowerCase()).includes(risks[0])) return {problem: `the pull request is ${risks[0]}`};
  return {problem: null, label: risks[0], from: `${repo}#${pull.number}`};
}

/**
 * The blocking form of the check. It holds a pull request below Sensitive that a trigger moves up, which
 * includes a linked issue a person did not mark low or moderate; the required-reviewer rule holds
 * Sensitive and Control paths. A held pull request passes once `findApproval` finds a person's approval of
 * the current head.
 */
export function gatePullRequest({map, config, read, repo, number, head}) {
  const result = evaluatePullRequest({map, config, read, repo, number, head});
  const held = TIERS.indexOf(result.tier) < TIERS.indexOf('sensitive') && holdingTriggers(config, result).length > 0;
  const approvedBy = held ? findApproval(read, map.organization, repo, number, {author: result.author, head: result.head}) : null;
  return {result, held, approvedBy, pass: !held || approvedBy !== null};
}

/** Text safe to place in a Markdown table cell: no markup, links, code-span breaks or line breaks. */
const safe = text => String(text).replace(/[^\w .,/@+():'-]/g, '?').slice(0, 200);
const code = text => `\`${safe(text)}\``;

/**
 * First line of the pull request comment the action keeps. The action finds its earlier comment by the
 * `risk-tier` part and posts a new one only when a person must approve (`needs-person=true`).
 */
export const COMMENT_MARKER = '<!-- risk-tier needs-person=NEEDS -->';

/** One plain sentence on who may approve, and why the shared approver cannot when it cannot. */
export function approverLine(result) {
  if (TIERS.indexOf(result.tier) >= TIERS.indexOf('sensitive')) {
    return `Who may approve: a control owner. The files are ${result.tier}, which always needs a control owner, whatever the risk label says; \`bota-agent\` cannot approve it.`;
  }
  if (result.needsHuman) {
    const codes = result.triggers.map(trigger => trigger.code).join(', ');
    return `Who may approve: a person with write access other than the author, because of: ${safe(codes)}. \`bota-agent\` cannot approve it until those are gone.`;
  }
  return 'Who may approve: anyone, including `bota-agent` (scripts/agent-approve.mjs), since the risk level is low or moderate and no trigger asks for a person.';
}

export function renderMarkdown(result, gate = null) {
  const who = result.reviewer === 'none' ? 'No human approval would be needed.' : `A \`${result.reviewer}\` member would need to approve the current head.`;
  const count = result.triggers.length;
  const lines = [
    gate ? '### risk-tier' : '### risk-tier (report only)', '',
    `Pull request #${result.number}: the paths give tier **${result.tier}**; ${count} trigger${count === 1 ? '' : 's'} fired. ${who}`,
    '', result.risk ? `Risk level: ${code(result.risk.label)}, from \`${String(result.risk.from).replace(/[^\w.#-]/g, '?')}\`.` : 'Risk level: none that counts (see `issue-risk` below).',
    '', approverLine(result),
  ];
  if (count > 0) {
    lines.push('', '| Trigger | What fired | Paths |', '|---|---|---|');
    for (const trigger of result.triggers) {
      const what = [trigger.message, ...trigger.details.map(detail => `(${safe(detail)})`)].join(' ');
      const more = trigger.count > trigger.paths.length && trigger.paths.length > 0 ? ` and ${trigger.count - trigger.paths.length} more` : '';
      lines.push(`| \`${trigger.code}\` | ${what} | ${trigger.paths.slice(0, 5).map(code).join(', ')}${trigger.paths.length > 5 ? ` and ${trigger.paths.length - 5} more` : more} |`);
    }
  }
  if (result.reasons.length > 0) lines.push('', 'Why the paths give this tier:', ...result.reasons.map(reason => `- ${safe(reason)}`));
  if (!gate) {
    lines.push('', 'This check reports only. It does not block the merge. The tier map and this configuration come from the base commit; the pull request is read through the GitHub API and nothing from it is run.');
  } else if (!gate.held) {
    lines.push('', 'Passed: this check holds only a pull request below Sensitive that a trigger moves up. The required-reviewer rule decides Sensitive and Control paths.');
  } else if (gate.approvedBy) {
    lines.push('', `Passed: ${code(gate.approvedBy)} approved the current head.`);
  } else {
    lines.push('', 'Held: someone with write access other than the author must approve the current head. A review does not start this check, so re-run it after approving.');
  }
  return `${lines.join('\n')}\n`;
}

/** Evaluates every pull request merged in the window. Reads only; it changes nothing on GitHub. */
export function replay({map, config, read, since, until = undefined, repos, log = /** @type {(line: string) => void} */ (() => {})}) {
  const results = [];
  for (const repo of repos) {
    const pulls = listMergedPullRequests(read, map.organization, repo, {since, until});
    log(`${repo}: ${pulls.length} merged`);
    for (const pull of pulls) results.push({...evaluatePullRequest({map, config, read, repo, number: pull.number}), mergedAt: pull.mergedAt});
  }
  return results;
}

export function summarize(results) {
  const rows = new Map();
  const triggers = new Map();
  const empty = repo => ({repo, merged: 0, routine: 0, material: 0, sensitive: 0, control: 0, triggered: 0, routineTriggered: 0, needsHuman: 0});
  for (const result of results) {
    const row = rows.get(result.repo) ?? empty(result.repo);
    row.merged += 1;
    row[result.tier] += 1;
    if (result.triggers.length > 0) row.triggered += 1;
    if (result.tier === 'routine' && result.triggers.length > 0) row.routineTriggered += 1;
    if (result.needsHuman) row.needsHuman += 1;
    rows.set(result.repo, row);
    for (const trigger of result.triggers) {
      const counts = triggers.get(trigger.code) ?? {};
      counts[result.repo] = (counts[result.repo] ?? 0) + 1;
      triggers.set(trigger.code, counts);
    }
  }
  const perRepo = [...rows.values()];
  const total = empty('total');
  for (const row of perRepo) for (const key of Object.keys(total)) if (key !== 'repo') total[key] += row[key];
  return {perRepo, total, triggers: Object.keys(TRIGGERS).filter(code => triggers.has(code)).map(code => ({code, counts: triggers.get(code)}))};
}

export function renderReplay({perRepo, total, triggers}) {
  const repos = perRepo.map(row => row.repo);
  const lines = ['| Repository | Merged | Routine by path | Material | Sensitive | Control | Any trigger | Routine moved up by a trigger | Needs a human |', '|---|---|---|---|---|---|---|---|---|'];
  for (const row of [...perRepo, total]) lines.push(`| ${row.repo} | ${row.merged} | ${row.routine} | ${row.material} | ${row.sensitive} | ${row.control} | ${row.triggered} | ${row.routineTriggered} | ${row.needsHuman} |`);
  lines.push('', `| Trigger (pull requests it fired on) | ${repos.join(' | ')} | Total |`, `|---|${repos.map(() => '---|').join('')}---|`);
  for (const {code: name, counts} of triggers) lines.push(`| \`${name}\` | ${repos.map(repo => counts[repo] ?? 0).join(' | ')} | ${Object.values(counts).reduce((sum, value) => sum + value, 0)} |`);
  return `${lines.join('\n')}\n`;
}

const USAGE = 'Usage: node scripts/risk-tier.mjs check --repo NAME --pr N --base SHA --head SHA [--json] [--summary FILE]\n'
  + '       node scripts/risk-tier.mjs replay --since YYYY-MM-DD [--until YYYY-MM-DD] --repos a,b [--json]\n'
  + '       node scripts/risk-tier.mjs gate --repo NAME --pr N --head SHA [--summary FILE] [--comment FILE]\n'
  + 'Reads through `gh api` (GET only). check and replay report and exit 0. gate exits 1 when it holds the pull request. Wrong arguments exit 2.\n';

function options(args) {
  /** @type {Record<string, any>} */
  const parsed = {json: false};
  for (let index = 1; index < args.length; index += 1) {
    const name = args[index];
    if (name === '--json') parsed.json = true;
    else if (/^--(?:repo|pr|base|head|summary|comment|since|until|repos)$/.test(name) && args[index + 1] !== undefined) parsed[name.slice(2)] = args[index += 1];
    else return null;
  }
  return parsed;
}

/** Returns the exit code: 0 after a report or a pass, 1 when gate holds the pull request, 2 for a usage error. */
export function main(args, {stdout = process.stdout, stderr = process.stderr, read = createGitHubReader(), append = appendFileSync, map = loadMap(), config = loadConfig()} = {}) {
  const parsed = options(args);
  if (args[0] === 'gate' && parsed) {
    const [owner, name] = parsed.repo?.includes('/') ? parsed.repo.split('/') : [map.organization, parsed.repo];
    if (owner === map.organization && /^[A-Za-z0-9._-]+$/.test(name ?? '') && /^[1-9]\d*$/.test(parsed.pr ?? '') && SHA.test(parsed.head ?? '') && parsed.base === undefined) {
      const gate = gatePullRequest({map, config, read, repo: name, number: Number(parsed.pr), head: parsed.head});
      const markdown = renderMarkdown(gate.result, gate);
      if (parsed.summary) append(parsed.summary, markdown);
      if (parsed.comment) append(parsed.comment, `${COMMENT_MARKER.replace('NEEDS', String(gate.result.needsHuman))}\n${markdown}`);
      stdout.write(markdown);
      return gate.pass ? 0 : 1;
    }
  } else if (args[0] === 'check' && parsed) {
    const [owner, name] = parsed.repo?.includes('/') ? parsed.repo.split('/') : [map.organization, parsed.repo];
    if (owner === map.organization && /^[A-Za-z0-9._-]+$/.test(name ?? '') && /^[1-9]\d*$/.test(parsed.pr ?? '') && SHA.test(parsed.base ?? '') && SHA.test(parsed.head ?? '')) {
      const result = evaluatePullRequest({map, config, read, repo: name, number: Number(parsed.pr), base: parsed.base, head: parsed.head});
      const markdown = renderMarkdown(result);
      if (parsed.summary) append(parsed.summary, markdown);
      stdout.write(parsed.json ? `${JSON.stringify(result, null, 2)}\n` : markdown);
      return 0;
    }
  } else if (args[0] === 'replay' && parsed && /^\d{4}-\d{2}-\d{2}$/.test(parsed.since ?? '') && (parsed.until === undefined || /^\d{4}-\d{2}-\d{2}$/.test(parsed.until)) && parsed.repos) {
    const results = replay({map, config, read, since: parsed.since, until: parsed.until, repos: parsed.repos.split(','), log: line => stderr.write(`${line}\n`)});
    stdout.write(parsed.json ? `${JSON.stringify({since: parsed.since, until: parsed.until, results}, null, 2)}\n` : renderReplay(summarize(results)));
    return 0;
  }
  stderr.write(USAGE);
  return 2;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) process.exitCode = main(process.argv.slice(2));
