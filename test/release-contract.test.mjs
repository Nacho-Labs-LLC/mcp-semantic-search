import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { resolve } from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const repositoryRoot = resolve(fileURLToPath(new URL('..', import.meta.url)));
test('both MCP modes use shared package-derived runtime release metadata', async () => {
  const pkg = JSON.parse(await readFile(resolve(repositoryRoot, 'package.json'), 'utf8'));
  const { VERSION } = await import('../dist/version.js');
  assert.equal(VERSION, pkg.version);
  for (const mode of ['local', 'remote']) {
    const source = await readFile(resolve(repositoryRoot, `src/${mode}-index.ts`), 'utf8');
    assert.match(source, /import \{ VERSION \} from '\.\/version\.js'/);
    assert.match(source, /version: VERSION/);
    assert.doesNotMatch(source, /const VERSION\s*=|version: ['"]\d/);
  }
});

const checkoutAction = 'actions/checkout@34e114876b0b11c390a56381ad16ebd13914f8d5';
const setupNodeAction = 'actions/setup-node@949feb2413d6458794dcd2491c4babbbce0c15c1';

// Structural contract for this deliberately single-job, block-style workflow.
// Not a general YAML parser: reject alternate step layouts instead of silently
// accepting syntax this oracle cannot interpret. actionlint validates YAML too.
function releaseSteps(workflow) {
  const steps = workflow.split(/^ {6}- /m).slice(1);
  assert.ok(steps.length > 0, 'publisher steps must use the reviewed block layout');
  return steps;
}

function assertPublisherActions(workflow) {
  const uses = [...workflow.matchAll(/^\s*(?:- )?uses:\s*(\S+)/gm)].map((match) => match[1]);
  assert.ok(uses.length > 0);
  for (const action of uses) {
    assert.match(action, /^[\w.-]+\/[\w./-]+@[a-f0-9]{40}$/, 'every trusted action must be immutable');
  }
  assert.deepEqual(uses, [checkoutAction, setupNodeAction], 'only reviewed checkout v4 and setup-node v7');
  assert.doesNotMatch(workflow, /^\s*(?:- )?(?:cache|cache-dependency-path):/m, 'no explicit package cache');
  assert.doesNotMatch(workflow, /actions\/cache@|Cache Transformers model artifacts/, 'no model restore/save action');
  const setup = releaseSteps(workflow).find((step) => step.startsWith(`uses: ${setupNodeAction}`));
  assert.ok(setup, 'setup-node step required');
  assert.match(setup, /^ {10}package-manager-cache: false\s*$/m, 'automatic caching explicitly disabled');
  assert.match(setup, /^ {10}node-version: 24\s*$/m);
  assert.match(setup, /^ {10}registry-url: https:\/\/registry\.npmjs\.org\s*$/m);
}

const releaseCommands = [
  'actual_tag="v$(node -p "require(\'./package.json\').version")"\ntest "$RELEASE_TAG" = "$actual_tag"',
  'npm ci',
  'npm run format:check',
  'npm run lint',
  'npm run typecheck',
  'npm run build',
  'npm run test',
  'npm run test:integration',
  'npm pack --dry-run',
  'npm publish --provenance --access public',
];

function assertReleaseGateOrder(workflow) {
  const steps = releaseSteps(workflow);
  const commands = steps.flatMap((step) => {
    assert.doesNotMatch(step, /^(?: {8})?(?:if|continue-on-error):/m, 'release gates cannot be conditional or ignored');
    const run = step.match(/^(?:run:| {8}run:) (.+)$/m);
    if (!run) return [];
    if (run[1] !== '|') return [run[1].trim()];
    return [[...step.matchAll(/^ {10}(.+)$/gm)].map((match) => match[1]).join('\n')];
  });
  assert.deepEqual(commands, releaseCommands, 'all release checks must execute in order before publish');
  assert.equal(steps.length, releaseCommands.length + 2, 'no hidden extra steps');
}

test('publisher never restores or saves privileged package or model caches', async () => {
  const workflow = await readRepositoryFile('.github/workflows/npm-publish.yml');
  assert.doesNotMatch(workflow, /^\s*(?:- )?cache:/m, 'no explicit npm cache');
  assert.doesNotMatch(workflow, /actions\/cache@/, 'no model cache restore/save');
  assert.match(workflow, /^ {10}package-manager-cache: false$/m, 'automatic cache disabled');
});

test('publisher action and cache contracts reject unsafe variants', async () => {
  const workflow = await readRepositoryFile('.github/workflows/npm-publish.yml');
  assertPublisherActions(workflow);
  for (const mutation of [
    workflow.replace(checkoutAction, 'actions/checkout@v4'),
    workflow.replace(setupNodeAction, 'actions/setup-node@v7'),
    `${workflow}\n      - uses: other/action@main\n`,
    workflow.replace('package-manager-cache: false', 'package-manager-cache: false\n          cache: npm'),
    workflow.replace('package-manager-cache: false', 'package-manager-cache: true'),
    workflow.replace('          package-manager-cache: false\n', ''),
    `${workflow}\n      - uses: actions/cache@${'a'.repeat(40)}\n`,
  ]) {
    assert.notEqual(mutation, workflow, 'negative fixture must actually change the subject');
    assert.throws(() => assertPublisherActions(mutation));
  }
});

test('publisher gate contract rejects missing, reordered and bypassed release checks', async () => {
  const workflow = await readRepositoryFile('.github/workflows/npm-publish.yml');
  assertReleaseGateOrder(workflow);
  for (const command of releaseCommands.slice(1)) {
    const mutation = workflow.replace(
      new RegExp(`^      - (?:run: ${command.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\n)`, 'm'),
      '',
    );
    // Named integration steps are removed as a whole, not mistaken for a direct run step.
    if (command === 'npm run test:integration') continue;
    assert.notEqual(mutation, workflow);
    assert.throws(() => assertReleaseGateOrder(mutation), command);
  }
  for (const mutation of [
    workflow.replace(/ {6}- name: Run network MCP integration smoke\n[\s\S]*?(?= {6}- run: npm pack)/, ''),
    workflow.replace(/ {6}- name: Verify release tag matches package version\n[\s\S]*?(?= {6}- run: npm ci)/, ''),
    workflow
      .replace('npm run lint\n', 'npm run typecheck\n')
      .replace('npm run typecheck\n      - run: npm run build', 'npm run lint\n      - run: npm run build'),
    workflow.replace('      - run: npm run lint', '      - if: false\n        run: npm run lint'),
    workflow.replace('      - run: npm run lint', '      - run: npm run lint\n        continue-on-error: true'),
  ]) {
    assert.notEqual(mutation, workflow);
    assert.throws(() => assertReleaseGateOrder(mutation));
  }
});

test('publisher retains the release boundary and least privilege', async () => {
  const workflow = await readRepositoryFile('.github/workflows/npm-publish.yml');
  assert.match(
    workflow,
    /^on:\n {2}release:\n {4}types: \[published\]\n {2}workflow_dispatch:\n {4}inputs:\n {6}release_tag:\n {8}description: Existing release tag to publish \(for example, v0\.3\.2\)\n {8}required: true\n {8}type: string\n/m,
  );
  assert.match(workflow, /^permissions:\n {2}contents: read\n {2}id-token: write\n/m);
  assert.match(
    workflow,
    /^ {2}RELEASE_TAG: \$\{\{ github\.event_name == 'workflow_dispatch' && inputs\.release_tag \|\| github\.event\.release\.tag_name \}\}$/m,
  );
  assert.match(workflow, /^ {4}environment: npm-publish$/m);
  assert.deepEqual(
    [...workflow.matchAll(/^ {2}([\w-]+):$/gm)].map((match) => match[1]),
    ['release', 'workflow_dispatch', 'publish'],
  );
});

async function readRepositoryFile(path) {
  return (await readFile(resolve(repositoryRoot, path), 'utf8')).replace(/\r\n/g, '\n');
}

test('the default test gate is deterministic and integration is explicit', async () => {
  const packageJson = JSON.parse(await readRepositoryFile('package.json'));

  assert.match(packageJson.scripts.test, /test:unit/);
  assert.doesNotMatch(packageJson.scripts.test, /test:integration|stdio-smoke/);
  assert.match(packageJson.scripts['test:integration'], /npm run build/);
  assert.match(packageJson.scripts['test:integration'], /stdio-smoke/);
});

test('the release workflow verifies all quality gates and integration coverage before publishing', async () => {
  const workflow = await readRepositoryFile('.github/workflows/npm-publish.yml');
  const expectedTransformerCachePath = '${{ github.workspace }}/.cache/mcp-semantic-search/transformers';

  for (const command of ['lint', 'typecheck', 'build', 'test', 'test:integration']) {
    assert.match(workflow, new RegExp(`npm run ${command}`));
  }
  assertPublisherActions(workflow);
  assertReleaseGateOrder(workflow);
  assert.match(
    workflow,
    new RegExp(`MCP_SEMANTIC_TEST_CACHE_DIR: ${expectedTransformerCachePath.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`),
  );
  assert.match(workflow, /npm publish --provenance --access public/);
  assert.match(workflow, /npm run format:check/);
  assert.match(workflow, /workflow_dispatch:/);
  assert.match(workflow, /release_tag:/);
  assert.match(workflow, /ref: \$\{\{ env\.RELEASE_TAG \}\}/);
  assert.match(workflow, /actual_tag="v\$\(node -p "require\('\.\/package\.json'\)\.version"\)"/);
  assert.match(workflow, /test "\$RELEASE_TAG" = "\$actual_tag"/);
});

test('the published Node support contract matches the README and release workflow', async () => {
  const packageJson = JSON.parse(await readRepositoryFile('package.json'));
  const packageLock = JSON.parse(await readRepositoryFile('package-lock.json'));
  const readme = await readRepositoryFile('README.md');
  const workflow = await readRepositoryFile('.github/workflows/npm-publish.yml');

  assert.equal(packageJson.engines.node, '>=20.9.0');
  assert.equal(packageJson.repository.url, 'git+https://github.com/Nacho-Labs-LLC/mcp-semantic-search.git');
  assert.equal(packageLock.packages[''].engines.node, packageJson.engines.node);
  assert.match(readme, /\*\*Node\.js 20\.9\+\*\*/);
  assert.match(workflow, /node-version:\s*24/);
});

test('the README separates deterministic unit contracts from the network-backed MCP smoke', async () => {
  const readme = await readRepositoryFile('README.md');

  assert.match(readme, /`npm test`[\s\S]*?deterministic unit\/contract tests only/i);
  assert.match(readme, /`npm run test:integration`[\s\S]*?network\/model-backed compiled MCP stdio\s+smoke/i);
  assert.match(readme, /first\s+run[\s\S]*?download/i);
  assert.match(readme, /CI[\s\S]*?cache/i);
});

test('format checking includes checked-in JSON configuration', async () => {
  const prettierIgnore = await readRepositoryFile('.prettierignore');

  assert.doesNotMatch(prettierIgnore, /^server\.json$/m);
  assert.doesNotMatch(prettierIgnore, /^tsconfig\.json$/m);
  assert.match(prettierIgnore, /^dist\/$/m);
  assert.match(prettierIgnore, /^node_modules\/$/m);
  const prettierConfig = JSON.parse(await readRepositoryFile('.prettierrc.json'));
  assert.equal(prettierConfig.endOfLine, 'auto', 'documented and CI checks accept checkout-native line endings');
});

test('CI separates modern lint tooling from Node 20 runtime gates', async () => {
  const ci = await readRepositoryFile('.github/workflows/ci.yml');
  assert.match(ci, /node: \[20, 24\]/);
  assert.match(ci, /- if: matrix.node == 24\n\s+run: npm run lint/);
  assert.match(ci, /- if: matrix.node == 24\n\s+run: npm run format:check/);
  for (const gate of ['typecheck', 'test:unit']) assert.match(ci, new RegExp(`- run: npm run ${gate}`));
  assert.match(ci, /name: MCP integration tests \(real model\)\n\s+run: npm run test:integration/);
});
