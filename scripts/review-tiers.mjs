import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {readFileSync} from 'node:fs';
import {fileURLToPath} from 'node:url';

/** Review tiers, lowest to highest. A pull request takes the highest tier of any file it changes. */
export const TIERS = Object.freeze(['routine', 'material', 'sensitive', 'control']);

/** GitHub returns at most this many files for one pull request; reaching it means the list may be cut short. */
export const FILE_LIST_LIMIT = 3000;

const CATCH_ALL = Object.freeze(['**/*', '**/.*', '**/.*/**/*']);
const compiled = new Map();

/**
 * Path patterns: `**` followed by a slash spans any number of directories, `*` and `?` stay inside one
 * path segment, and a pattern without a slash matches that name at any depth, as GitHub's
 * required-reviewer rule does (bota-dev/shared-infra#206, S2b). The map writes directories as
 * `dir/**` + `/*` and any-depth names with a leading `**` + `/`. Matching is case-sensitive.
 */
export function patternToRegExp(pattern) {
  let source = compiled.get(pattern);
  if (source === undefined) {
    assert.ok(typeof pattern === 'string' && pattern.length > 0 && !pattern.startsWith('/') && !/[\\[\]{}]/.test(pattern), `Unsupported pattern ${pattern}`);
    source = pattern.includes('/') ? '' : '(?:[^/]+/)*';
    for (let index = 0; index < pattern.length;) {
      if (pattern.startsWith('**/', index)) { source += '(?:[^/]+/)*'; index += 3; }
      else if (pattern.startsWith('**', index)) { source += '.*'; index += 2; }
      else if (pattern[index] === '*') { source += '[^/]*'; index += 1; }
      else if (pattern[index] === '?') { source += '[^/]'; index += 1; }
      else { source += pattern[index].replace(/[.+^$()|]/g, '\\$&'); index += 1; }
    }
    compiled.set(pattern, source);
  }
  return new RegExp(`^${source}$`);
}

/** Patterns apply in order; a later `!pattern` un-matches what an earlier pattern matched. */
export function matchesOrdered(patterns, path) {
  let matched = false;
  for (const raw of patterns) {
    const negated = raw.startsWith('!');
    if (patternToRegExp(negated ? raw.slice(1) : raw).test(path)) matched = !negated;
  }
  return matched;
}

export function validateMap(map) {
  assert.equal(map.schema, 1, 'Unknown review-tier map schema');
  assert.match(map.organization, /^[A-Za-z0-9-]+$/, 'Organization name required');
  // A negation in the control list could un-match a sensitive pattern when the two are rendered as one rule.
  for (const pattern of map.control) assert.ok(!pattern.startsWith('!'), 'Control patterns cannot be negated');
  const seen = new Set();
  for (const [name, family] of Object.entries(map.families)) {
    assert.ok(Array.isArray(family.repos) && family.repos.length > 0, `${name}: repositories required`);
    for (const repo of family.repos) {
      assert.ok(!seen.has(repo), `${repo} is listed in two families`);
      seen.add(repo);
    }
    if (family.always_human) { assert.ok(!family.lanes && !family.sensitive, `${name}: an always-human family has no lanes`); continue; }
    for (const lane of family.lanes) assert.ok(map.lanes[lane], `${name}: unknown lane ${lane}`);
  }
  for (const [name, lane] of Object.entries(map.lanes)) assert.ok(lane.patterns.length > 0, `${name}: lane patterns required`);
  const lists = [map.control, ...Object.values(map.lanes).map(lane => lane.patterns), ...Object.values(map.families).map(family => family.sensitive ?? [])];
  for (const pattern of lists.flat()) patternToRegExp(pattern.replace(/^!/, ''));
  return map;
}

export function loadMap(location = new URL('../config/review-tiers.json', import.meta.url)) {
  return validateMap(JSON.parse(readFileSync(location, 'utf8')));
}

export function familyOf(map, repo) {
  for (const [name, family] of Object.entries(map.families)) if (family.repos.includes(repo)) return {name, ...family};
  return null;
}

function classifyPath(map, family, path, authorKind, status) {
  if (family.always_human) return {tier: 'control', reason: 'every change in this repository needs a control owner'};
  // Control names are compared without regard to case: agents.md is AGENTS.md on a case-insensitive checkout.
  if (matchesOrdered(map.control.map(pattern => pattern.toLowerCase()), path.toLowerCase())) return {tier: 'control', reason: `${path} defines a gate`};
  if (matchesOrdered(family.sensitive ?? [], path)) return {tier: 'sensitive', reason: `${path} is on the sensitive list`};
  for (const name of family.lanes) {
    const lane = map.lanes[name];
    if (!matchesOrdered(lane.patterns, path)) continue;
    if (lane.author && lane.author !== authorKind) return {tier: 'material', reason: `${path}: the ${name} lane is open to ${lane.author} only`};
    if (lane.forbid_status?.includes(status)) return {tier: 'material', reason: `${path}: ${status} in the ${name} lane`};
    return {tier: 'routine', lane: name};
  }
  return {tier: 'material', reason: `${path} is in no open lane`};
}

/**
 * Classifies one pull request from its changed paths. `files` holds {path, previousPath, status} with
 * GitHub's status words. Anything the map does not cover moves up, never down: an unknown repository
 * is control, an empty or cut-short file list is control, an unmapped file is material.
 * Path rules only: rules that read the diff (a skipped test, a new suppression, a compliance claim in a
 * document, a lockfile host) are not evaluated here.
 */
export function classifyPullRequest(map, repo, {author = '', files = []} = {}) {
  const family = familyOf(map, repo);
  if (!family) return {tier: 'control', family: null, lanes: [], reasons: [`${repo} is not in the map`]};
  if (files.length === 0 || files.length >= FILE_LIST_LIMIT) {
    return {tier: 'control', family: family.name, lanes: [], reasons: ['the file list is empty or may be cut short']};
  }
  const authorKind = /^(app\/)?dependabot(\[bot\])?$/.test(author) ? 'dependabot' : 'other';
  let top = 0;
  const lanes = new Set();
  const reasons = [];
  for (const file of files) {
    for (const path of [file.path, file.previousPath]) {
      if (!path) continue;
      const result = classifyPath(map, family, path, authorKind, file.status);
      const rank = TIERS.indexOf(result.tier);
      if (result.lane) lanes.add(result.lane);
      if (rank > top) { top = rank; reasons.length = 0; }
      if (rank === top && result.reason && reasons.length < 5) reasons.push(result.reason);
    }
  }
  return {tier: TIERS[top], family: family.name, lanes: [...lanes].sort(), reasons};
}

/** The GitHub Actions app, as the live "Require SAST (Scan)" ruleset names it: only its check runs count. */
export const GITHUB_ACTIONS_INTEGRATION_ID = 15368;

/**
 * GitHub refuses a required-reviewer entry with more than 15 file patterns ("Exceeded limit of 15 file
 * patterns per required reviewer"), a team named in two entries ("Required reviewers must be unique") and,
 * by its documentation, more than 15 entries. Seen on 2026-12-06 (bota-dev/shared-infra#206, S2f).
 */
export const REVIEWER_PATTERN_LIMIT = 15;
export const REVIEWER_ENTRY_LIMIT = 15;

/**
 * Splits one ordered pattern list into lists of at most `limit` patterns that together match exactly the
 * paths the whole list matches. A negation only un-matches patterns before it, so each part keeps its
 * positive patterns in order followed by every negation that comes after the first of them.
 */
export function splitPatterns(patterns, limit = REVIEWER_PATTERN_LIMIT) {
  const positive = patterns.flatMap((pattern, index) => (pattern.startsWith('!') ? [] : [index]));
  const negationsAfter = index => patterns.filter((pattern, at) => at > index && pattern.startsWith('!')).length;
  const parts = [];
  for (let start = 0; start < positive.length;) {
    const room = limit - negationsAfter(positive[start]);
    assert.ok(room >= 1, `${patterns[positive[start]]} is followed by too many negations to fit ${limit} patterns`);
    const taken = new Set(positive.slice(start, start + room));
    parts.push(patterns.filter((pattern, at) => (pattern.startsWith('!') ? at > positive[start] : taken.has(at))));
    start += taken.size;
  }
  return parts;
}

function teamIds(value) {
  const ids = [value].flat();
  assert.ok(ids.length > 0 && ids.every(id => Number.isInteger(id) && id > 0), 'Team ids required');
  return ids;
}

/** One entry per part, each for the next team in `ids`; fails when there are more parts than teams. */
function reviewerEntries(label, patterns, ids) {
  const parts = splitPatterns(patterns);
  assert.ok(parts.length <= ids.length, `${label} needs ${parts.length} teams for ${patterns.length} patterns (GitHub allows ${REVIEWER_PATTERN_LIMIT} per team); ${ids.length} given`);
  return parts.map((file_patterns, index) => ({file_patterns, minimum_approvals: 1, reviewer: {id: ids[index], type: 'Team'}}));
}

/**
 * Renders the organization ruleset for one family in the shape GitHub's rulesets API accepts. Stage A
 * asks a control owner for every file. Stage B asks a human reviewer for every file outside the open
 * lanes and a control owner for control and sensitive paths. Stage C (the shared approver,
 * docs/agent-identity.md) asks a control owner for control and sensitive paths only and always requires
 * the `risk-tier` check, which makes a person approve everything else unless the task's issue is low or
 * moderate risk. The result is always `disabled`: an
 * organization owner reviews it, tries it in a sandbox and applies it by hand.
 *
 * `humanReviewers` and `controlOwners` are a team id or a list of them. A pattern list longer than GitHub
 * accepts for one team is split across the next teams in its list (`splitPatterns`); give each list
 * enough teams with the same members.
 */
export function renderRuleset(map, familyName, {humanReviewers, controlOwners, breakGlass}, {stage = 'B'} = {}) {
  const family = map.families[familyName];
  assert.ok(family, `Unknown family ${familyName}`);
  assert.ok(['A', 'B', 'C'].includes(stage), 'Stage must be A, B or C');
  const humanIds = teamIds(humanReviewers);
  const controlIds = teamIds(controlOwners);
  const required = [];
  const rules = [];
  const humanOnly = family.always_human || stage === 'A';
  if (humanOnly) {
    required.push(...reviewerEntries('Control owners', [...CATCH_ALL], controlIds));
  } else {
    const lanes = family.lanes.map(name => map.lanes[name]);
    const outsideLanes = lanes.flatMap(lane => lane.patterns.map(pattern => (pattern.startsWith('!') ? pattern.slice(1) : `!${pattern}`)));
    if (stage === 'B') required.push(...reviewerEntries('Human reviewers', [...CATCH_ALL, ...outsideLanes], humanIds));
    // Control comes last so that a negation in a sensitive list can never un-match a control pattern.
    required.push(...reviewerEntries('Control owners', [...(family.sensitive ?? []), ...map.control], controlIds));
    // A lane with a condition GitHub cannot express by path is only safe behind the risk-tier check.
    if (stage === 'C' || lanes.some(lane => lane.author || lane.forbid_status)) {
      rules.push({type: 'required_status_checks', parameters: {strict_required_status_checks_policy: false, required_status_checks: [{context: 'risk-tier', integration_id: GITHUB_ACTIONS_INTEGRATION_ID}]}});
    }
  }
  const reviewers = required.map(entry => entry.reviewer.id);
  assert.equal(new Set(reviewers).size, reviewers.length, 'A team is both a human reviewer and a control owner');
  assert.ok(required.length <= REVIEWER_ENTRY_LIMIT, `${required.length} reviewer teams; GitHub allows ${REVIEWER_ENTRY_LIMIT}`);
  rules.unshift({type: 'pull_request', parameters: {
    required_approving_review_count: 0,
    dismiss_stale_reviews_on_push: true,
    require_code_owner_review: false,
    // With lanes, "last push must be approved" makes even a pull request that needs no reviewer wait for an
    // approval (bota-dev/shared-infra#206, S1). A push still dismisses an earlier approval.
    require_last_push_approval: humanOnly,
    required_review_thread_resolution: true,
    allowed_merge_methods: ['squash'],
    required_reviewers: required,
  }});
  return {
    name: humanOnly ? `Human review, no bypass: ${familyName}` : `Tiered review: ${familyName}`,
    target: 'branch',
    enforcement: 'disabled',
    conditions: {ref_name: {include: ['~DEFAULT_BRANCH'], exclude: []}, repository_name: {include: [...family.repos].sort(), exclude: []}},
    bypass_actors: Number.isInteger(breakGlass) ? [{actor_id: breakGlass, actor_type: 'Team', bypass_mode: 'pull_request'}] : [],
    rules,
  };
}

function listedRepos(map, repos) {
  assert.ok(Array.isArray(repos) && repos.length > 0 && repos.every(repo => repo.length > 0), 'Repository list required');
  for (const repo of repos) assert.ok(familyOf(map, repo), `${repo} is not in the map`);
  assert.equal(new Set(repos).size, repos.length, 'A repository is listed twice');
  return [...repos].sort();
}

/**
 * Renders the organization ruleset that requires one always-reporting check on the default branch of the
 * listed repositories. It has no bypass actor: a broken gate is fixed forward, or the owner takes one
 * repository off the list. Always `disabled`, like every ruleset rendered here.
 */
export function renderGateRuleset(map, repos, {check = 'pr-gate'} = {}) {
  assert.match(check, /^[A-Za-z0-9._-]+$/, 'Check name required');
  return {
    name: `Require ${check}`,
    target: 'branch',
    enforcement: 'disabled',
    conditions: {ref_name: {include: ['~DEFAULT_BRANCH'], exclude: []}, repository_name: {include: listedRepos(map, repos), exclude: []}},
    bypass_actors: [],
    rules: [{type: 'required_status_checks', parameters: {
      strict_required_status_checks_policy: false,
      do_not_enforce_on_create: false,
      required_status_checks: [{context: check, integration_id: GITHUB_ACTIONS_INTEGRATION_ID}],
    }}],
  };
}

export const SHARED_INFRA_REPOSITORY_ID = 1146232671;
export const FILE_COUNT_WORKFLOW = '.github/workflows/file-count.yml';

/**
 * Renders the organization ruleset that runs `file-count.yml` from shared-infra, pinned to one commit, on
 * pull requests to the default branch of the listed repositories. The pull request cannot change a workflow
 * that GitHub takes from another repository, so this closes the 3,000-file gap in the required-reviewer
 * rule (S2e in bota-dev/shared-infra#206). No bypass actor; `disabled` like every ruleset rendered here.
 */
export function renderFileCountRuleset(map, repos, {sha = ''} = {}) {
  return requiredWorkflowRuleset(map, repos, {name: 'Require file-count', path: FILE_COUNT_WORKFLOW, sha});
}

export const RISK_TIER_WORKFLOW = '.github/workflows/risk-tier-required.yml';

/**
 * Renders "Require risk-tier": GitHub runs `risk-tier-required.yml` from shared-infra, pinned to one commit,
 * on pull requests to the default branch of the listed repositories. That workflow loads the `risk-tier`
 * action at its own pinned commit, so the pull request cannot change the check (docs/risk-tier.md).
 * `bypassTeamId` adds that team as the only pull-request bypass; without it there is none. `disabled` like
 * every ruleset rendered here.
 *
 * @param {any} map
 * @param {string[] | undefined} repos
 * @param {{sha?: string, bypassTeamId?: number}} [options]
 */
export function renderRiskTierRuleset(map, repos, {sha = '', bypassTeamId} = {}) {
  return requiredWorkflowRuleset(map, repos, {name: 'Require risk-tier', path: RISK_TIER_WORKFLOW, sha, bypassTeamId});
}

/**
 * @param {any} map
 * @param {string[] | undefined} repos
 * @param {{name: string, path: string, sha: string, bypassTeamId?: number}} options
 */
function requiredWorkflowRuleset(map, repos, {name, path, sha, bypassTeamId}) {
  assert.match(sha, /^[0-9a-f]{40}$/, 'A full shared-infra commit sha is required');
  return {
    name,
    target: 'branch',
    enforcement: 'disabled',
    conditions: {ref_name: {include: ['~DEFAULT_BRANCH'], exclude: []}, repository_name: {include: listedRepos(map, repos), exclude: []}},
    bypass_actors: Number.isInteger(bypassTeamId) ? [{actor_id: bypassTeamId, actor_type: 'Team', bypass_mode: 'pull_request'}] : [],
    rules: [{type: 'workflows', parameters: {
      do_not_enforce_on_create: false,
      workflows: [{path, repository_id: SHARED_INFRA_REPOSITORY_ID, ref: 'refs/heads/main', sha}],
    }}],
  };
}

export const RELEASE_REFS = Object.freeze(['refs/heads/prod', 'refs/heads/gamma']);

/**
 * Renders "Release refs": only one organization-owned GitHub App may create, move, force-push or delete
 * `prod` and `gamma` in the listed repositories. The sandbox trial (S5 in bota-dev/shared-infra#206) found
 * that GitHub refuses GitHub Actions as a bypass actor and deploy keys are off for the organization; with an
 * organization App as the only bypass, an owner's push and a `GITHUB_TOKEN` push were both refused. Every
 * workflow that moves these branches must therefore push with that App's token before this is made Active.
 * `disabled` like every ruleset rendered here.
 * @param {any} map
 * @param {string[] | undefined} repos
 * @param {{releaseAppId?: number}} [options]
 */
export function renderReleaseRefsRuleset(map, repos, {releaseAppId} = {}) {
  assert.ok(Number.isInteger(releaseAppId) && releaseAppId > 0, 'The release GitHub App id is required');
  return {
    name: 'Release refs',
    target: 'branch',
    enforcement: 'disabled',
    conditions: {ref_name: {include: [...RELEASE_REFS], exclude: []}, repository_name: {include: listedRepos(map, repos), exclude: []}},
    bypass_actors: [{actor_id: releaseAppId, actor_type: 'Integration', bypass_mode: 'always'}],
    rules: [{type: 'creation'}, {type: 'update', parameters: {update_allows_fetch_and_merge: false}}, {type: 'deletion'}, {type: 'non_fast_forward'}],
  };
}

/**
 * Renders "Human review, no bypass" for an explicit repository list, which grows one cutover wave at a
 * time and does not follow the families. The rule is the Stage A rule: a control owner for every file.
 */
export function renderHumanReviewRuleset(map, repos, {controlOwners, breakGlass}) {
  const list = {...map, families: {list: {always_human: true, repos: listedRepos(map, repos)}}};
  // Stage A never asks the human-reviewers team, so the control owners stand in for that argument.
  return {...renderRuleset(list, 'list', {humanReviewers: controlOwners, controlOwners, breakGlass}), name: 'Human review, no bypass'};
}

/** Read-only GitHub access through the gh CLI: GET requests only. */
export function createGitHubReader({run = execFileSync} = {}) {
  return route => {
    assert.ok(/^repos\/[A-Za-z0-9-]+\/[A-Za-z0-9._-]+\/pulls[/?]/.test(route) && !/[\r\n\0 ]/.test(route), 'Unexpected GitHub read route');
    return JSON.parse(String(run('gh', ['api', '--hostname', 'github.com', route], {encoding: 'utf8', timeout: 60000, maxBuffer: 64 * 1024 * 1024, stdio: ['ignore', 'pipe', 'pipe']})));
  };
}

export function listMergedPullRequests(read, organization, repo, {since, until}) {
  const merged = [];
  for (let page = 1; ; page += 1) {
    const batch = read(`repos/${organization}/${repo}/pulls?state=closed&sort=updated&direction=desc&per_page=100&page=${page}`);
    for (const pull of batch) {
      if (pull.merged_at && pull.merged_at >= since && (!until || pull.merged_at < until)) {
        merged.push({number: pull.number, title: pull.title, author: pull.user?.login ?? '', mergedAt: pull.merged_at});
      }
    }
    // Sorted by last update, newest first: once a page ends before the window, nothing older can be inside it.
    if (batch.length < 100 || batch.at(-1).updated_at < since) return merged;
  }
}

export function listChangedFiles(read, organization, repo, number) {
  const files = [];
  for (let page = 1; files.length < FILE_LIST_LIMIT; page += 1) {
    const batch = read(`repos/${organization}/${repo}/pulls/${number}/files?per_page=100&page=${page}`);
    for (const file of batch) files.push({path: file.filename, previousPath: file.previous_filename, status: file.status});
    if (batch.length < 100) break;
  }
  return files;
}

/** Classifies every pull request merged in the window. Reports only; it changes nothing on GitHub. */
export function replay(map, {read, since, until = undefined, repos = undefined, log = /** @type {(line: string) => void} */ (() => {})}) {
  const results = [];
  for (const repo of repos ?? Object.values(map.families).flatMap(family => family.repos).sort()) {
    const pulls = listMergedPullRequests(read, map.organization, repo, {since, until});
    log(`${repo}: ${pulls.length} merged`);
    for (const pull of pulls) {
      const files = listChangedFiles(read, map.organization, repo, pull.number);
      results.push({repo, ...pull, fileCount: files.length, ...classifyPullRequest(map, repo, {author: pull.author, files})});
    }
  }
  return results;
}

export function summarize(results) {
  const rows = new Map();
  for (const result of results) {
    const row = rows.get(result.repo) ?? {repo: result.repo, merged: 0, routine: 0, material: 0, sensitive: 0, control: 0};
    row.merged += 1;
    row[result.tier] += 1;
    rows.set(result.repo, row);
  }
  const perRepo = [...rows.values()].sort((left, right) => right.merged - left.merged);
  const total = {repo: 'total', merged: 0, routine: 0, material: 0, sensitive: 0, control: 0};
  for (const row of perRepo) for (const key of ['merged', ...TIERS]) total[key] += row[key];
  return {perRepo, total};
}

function formatSummary({perRepo, total}) {
  const lines = ['repository                 merged  routine  material  sensitive  control  needs a human'];
  for (const row of [...perRepo, total]) {
    const human = row.merged - row.routine;
    const share = row.merged ? `${Math.round((human / row.merged) * 100)}%` : '-';
    lines.push([row.repo.padEnd(25), ...[row.merged, row.routine, row.material, row.sensitive, row.control].map(count => String(count).padStart(8)), `${String(human).padStart(8)} (${share})`].join(' '));
  }
  return lines.join('\n');
}

function option(args, name) {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
}

function main(args) {
  const map = loadMap();
  const command = args[0];
  const id = name => (option(args, name) === undefined ? undefined : Number(option(args, name)));
  // A comma list gives several teams with the same members, for pattern lists longer than one team takes.
  const ids = name => option(args, name)?.split(',').map(Number);
  if (command === 'check') {
    console.log(`Map is valid: ${Object.keys(map.families).length} families, ${Object.values(map.families).flatMap(family => family.repos).length} repositories. Nothing here is enforced.`);
  } else if (command === 'render') {
    const family = option(args, '--family');
    const ruleset = renderRuleset(map, family, {humanReviewers: ids('--human-reviewers-team-id'), controlOwners: ids('--control-owners-team-id'), breakGlass: id('--break-glass-team-id')}, {stage: option(args, '--stage') ?? 'B'});
    console.log(JSON.stringify(ruleset, null, 2));
  } else if (command === 'render-gate') {
    console.log(JSON.stringify(renderGateRuleset(map, option(args, '--repos')?.split(','), {check: option(args, '--check')}), null, 2));
  } else if (command === 'render-file-count') {
    console.log(JSON.stringify(renderFileCountRuleset(map, option(args, '--repos')?.split(','), {sha: option(args, '--sha')}), null, 2));
  } else if (command === 'render-risk-tier') {
    console.log(JSON.stringify(renderRiskTierRuleset(map, option(args, '--repos')?.split(','), {sha: option(args, '--sha'), bypassTeamId: option(args, '--bypass-team-id') === undefined ? undefined : Number(option(args, '--bypass-team-id'))}), null, 2));
  } else if (command === 'render-release-refs') {
    console.log(JSON.stringify(renderReleaseRefsRuleset(map, option(args, '--repos')?.split(','), {releaseAppId: id('--release-app-id')}), null, 2));
  } else if (command === 'render-human-review') {
    console.log(JSON.stringify(renderHumanReviewRuleset(map, option(args, '--repos')?.split(','), {controlOwners: ids('--control-owners-team-id'), breakGlass: id('--break-glass-team-id')}), null, 2));
  } else if (command === 'replay') {
    const since = option(args, '--since');
    const until = option(args, '--until');
    assert.match(since ?? '', /^\d{4}-\d{2}-\d{2}/, 'replay needs --since YYYY-MM-DD');
    const repos = option(args, '--repos')?.split(',');
    const results = replay(map, {read: createGitHubReader(), since, until, repos, log: line => console.error(line)});
    console.log(args.includes('--json') ? JSON.stringify({since, until, results}, null, 2) : formatSummary(summarize(results)));
  } else {
    console.error('Usage: node scripts/review-tiers.mjs check | render --family NAME --human-reviewers-team-id N[,N...] --control-owners-team-id N[,N...] [--break-glass-team-id N] [--stage A|B|C] | render-gate --repos a,b [--check pr-gate] | render-file-count --repos a,b --sha SHA | render-risk-tier --repos a,b --sha SHA | render-release-refs --repos a,b --release-app-id N | render-human-review --repos a,b --control-owners-team-id N [--break-glass-team-id N] | replay --since YYYY-MM-DD [--until YYYY-MM-DD] [--repos a,b] [--json]');
    process.exitCode = 2;
  }
}

if (process.argv[1] === fileURLToPath(import.meta.url)) main(process.argv.slice(2));
