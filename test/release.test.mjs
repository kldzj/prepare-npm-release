import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareRelease, selectTag } from '../release.mjs';

// [version, tags before staging, tag to move, suggest advancing next after approval]
for (const [version, tags, distTag, moveNext = false] of [
  ['1.0.0', {}, 'latest'],
  ['1.0.0-rc.1', {}, 'latest'],
  ['1.0.0-rc.0', { latest: '0.0.0-stage' }, 'latest'],
  ['1.0.0', { latest: '0.0.0-stage' }, 'latest'],
  ['1.0.0-rc.9', { latest: '1.0.0-rc.10', next: '1.0.0-rc.10' }, 'next-1'],
  ['1.0.0-rc.9', { latest: '1.0.0-rc.10' }, 'next-1'],
  ['1.0.0-rc.10', { latest: '1.0.0-rc.9', next: '1.0.0-rc.9' }, 'latest', true],
  ['1.0.0-rc.10', { latest: '1.0.0-rc.9', next: '1.0.0-rc.11' }, 'latest'],
  ['1.0.0-rc.9', { latest: '0.9.0', next: '1.0.0-rc.10' }, 'next-1'],
  ['1.0.0-rc.9', { next: '1.0.0-rc.10' }, 'next-1'],
  ['1.0.0-rc.10', { latest: '0.9.0', next: '1.0.0-rc.9' }, 'next'],
  ['1.0.0-rc.1', { latest: '1.0.0' }, 'next-1'],
  ['1.1.0-rc.1', { latest: '1.0.0' }, 'next'],
  ['2.0.0-rc.1', { latest: '1.0.0-rc.2' }, 'next'],
  ['1.0.0', { latest: '1.0.0-rc.10', next: '1.0.0-rc.10' }, 'latest', true],
  ['1.0.0', { latest: '0.9.0', next: '2.0.0-rc.1' }, 'latest'],
  ['1.10.0', { latest: '1.9.0' }, 'latest'],
  ['1.2.1', { latest: '2.0.0', 'latest-1': '1.2.0' }, 'latest-1'],
  ['1.2.1-rc.2', { latest: '2.0.0', 'next-1': '1.2.1-rc.1' }, 'next-1'],
  ['1.0.0+build-1', { latest: '1.0.0-rc.1' }, 'latest'],
  ['1.0.0-beta.2', { next: '1.0.0-beta' }, 'next'],
  ['1.0.0-beta', { next: '1.0.0-beta.1' }, 'next-1'],
  ['1.0.0-beta.9', { next: '1.0.0-beta.a' }, 'next-1'],
  ['1.0.0-beta.A', { next: '1.0.0-beta.a' }, 'next-1'],
  ['1.0.0-beta.9007199254740993', { next: '1.0.0-beta.9007199254740992' }, 'next'],
]) {
  test(`${version} with ${JSON.stringify(tags)} goes to ${distTag}`, () => {
    assert.deepEqual(selectTag(version, tags), { distTag, prerelease: version.split('+')[0].includes('-'), moveNext });
  });
}

test('never roll back a numbered tag or republish a tagged version', () => {
  assert.throws(() => selectTag('1.2.0', { latest: '2.0.0', 'latest-1': '1.2.1' }), /latest-1/);
  assert.throws(() => selectTag('1.0.0-rc.9', { next: '2.0.0', 'next-1': '1.0.0-rc.10' }), /next-1/);
  assert.throws(() => selectTag('1.0.0', { latest: '1.0.0' }), /latest/);
  assert.throws(() => selectTag('1.0.0+build.2', { next: '1.0.0+build.1' }), /next/);
  assert.throws(() => selectTag('1.2.0', { latest: '2.0.0', 'latest-1': '1.2.0' }), /latest-1/);
  assert.throws(() => selectTag('1.0.0-rc.10', { 'next-1': '1.0.0-rc.10' }), /next-1/);
  assert.throws(() => selectTag('1.0.0', { legacy: '1.0.0' }), /legacy/);
  assert.throws(() => selectTag('0.0.0-stage+build.2', { latest: '0.0.0-stage' }), /placeholder/);
  assert.throws(() => selectTag('0.0.0-stage', {}), /placeholder/);
});

test('reject invalid versions and malformed tag responses', () => {
  for (const invalid of ['1.0', '01.0.0', '1.0.0-01', '1.0.0-rc..9', '1.0.0+', '1.0.0-α', '', null, 2]) {
    assert.throws(() => selectTag(invalid, {}), /version/);
    assert.throws(() => selectTag('1.0.0', { latest: invalid }), /version/);
    assert.throws(() => selectTag('1.0.0', { next: invalid }), /version/);
  }
  for (const invalid of [null, [], 'oops']) assert.throws(() => selectTag('1.0.0', invalid), /tags/);
});

function fixture(t, version = '1.0.0-rc.10') {
  const dir = mkdtempSync(join(tmpdir(), 'prepare-release-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workspace = join(dir, 'checkout');
  mkdirSync(workspace);
  const env = {
    GITHUB_WORKSPACE: workspace, GITHUB_REF_NAME: `v${version}`, RUNNER_TEMP: dir,
    GITHUB_OUTPUT: join(dir, 'output'), GITHUB_STEP_SUMMARY: join(dir, 'summary'),
  };
  writeFileSync(join(workspace, 'package.json'), JSON.stringify({ name: '@example/lib', version }));
  const changelog = join(workspace, 'CHANGELOG.md');
  const heading = `## ${version} — 2026-12-14`;
  writeFileSync(changelog, [heading, '', '- First', '  change.', '- Second.', '', '```js', 'a()', 'b()', '```',
    '', '## 1.0.0-rc.9 — 2026-12-13', 'Old.'].join('\r\n'));
  return { env, changelog, heading, notes: join(dir, 'release/notes.md') };
}

test('create release notes, outputs and conditional next guidance for the build job', async (t) => {
  for (const next of ['1.0.0-rc.9', '1.0.0-rc.11']) {
    const { env, notes } = fixture(t);
    await prepareRelease(env, async (url, options) => {
      assert.equal(url, 'https://registry.npmjs.org/-/package/@example%2flib/dist-tags');
      assert.equal(options.cache, 'no-store');
      return Response.json({ latest: '1.0.0-rc.9', next });
    });
    assert.equal(readFileSync(notes, 'utf8'), '- First change.\n- Second.\n\n```js\na()\nb()\n```\n');
    assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'dist-tag=latest\nprerelease=true\n');
    const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.equal(summary.includes('npm dist-tag add @example/lib@1.0.0-rc.10 next'), next === '1.0.0-rc.9');
  }
});

test('headings inside fenced examples do not start or end the newest release', async (t) => {
  const { env, changelog, heading, notes } = fixture(t);
  const body = [
    'Example:', '````markdown', '## Header', '```', '## Still an example', '````',
    'More examples:', '~~~md', '## Another header', '~~~~', 'Keep this', 'migration note.',
  ];
  writeFileSync(changelog, ['# Changelog', '```md', '## Sample release', '```', heading, ...body,
    '## 1.0.0-rc.9 — 2026-12-13', 'Old.'].join('\n'));
  await prepareRelease(env, async () => Response.json({ latest: '1.0.0-rc.9' }));
  assert.equal(readFileSync(notes, 'utf8'), [...body.slice(0, -2), 'Keep this migration note.', ''].join('\n'));
});

test('fences indented inside a list preserve the code and stop before the prior release', async (t) => {
  for (const start of ['  ```js', '    ```js', '- ```js', '1. ```js']) {
    const { env, changelog, heading, notes } = fixture(t);
    const body = ['- Usage', '', start, '    open();', '    close();', '    ```', '', '- Next change.', '```inline code```'];
    writeFileSync(changelog, [heading, ...body, '## 1.0.0-rc.9 — 2026-12-13', 'Old.'].join('\n'));
    await prepareRelease(env, async () => Response.json({ latest: '1.0.0-rc.9' }));
    assert.equal(readFileSync(notes, 'utf8'), body.join('\n') + '\n');
  }
});

test('wrapped lines that start with a number or a hash stay in their paragraph; real lists and headings do not', async (t) => {
  const { env, changelog, heading, notes } = fixture(t);
  const body = [
    '- Released in', '  2026. Next.', '- Fixed in', '  #12 and #13.', '', '#12 is', 'fixed.', '',
    'Steps:', '1. One', '   - sub', '2. Two', '   wraps', '3. Three', '', 'After the list', '4. still prose.',
    '### Heading', 'Text',
  ];
  writeFileSync(changelog, [heading, ...body, '## 1.0.0-rc.9 — 2026-12-13', 'Old.'].join('\n'));
  await prepareRelease(env, async () => Response.json({ latest: '1.0.0-rc.9' }));
  assert.equal(readFileSync(notes, 'utf8'), [
    '- Released in 2026. Next.', '- Fixed in #12 and #13.', '', '#12 is fixed.', '',
    'Steps:', '1. One', '   - sub', '2. Two wraps', '3. Three', '', 'After the list 4. still prose.',
    '### Heading', 'Text', '',
  ].join('\n'));
});

test('every item of a nested, renumbered or restarted list keeps its own line', async (t) => {
  const { env, changelog, heading, notes } = fixture(t);
  const body = [
    '1. One', '   1. sub a', '   2. sub b', '   wraps', '2. Two', '3. Three', '',
    '1. One', '3. Three', '4. Four', '',
    '- bullet', '2. Two', '',
    '- Released in', '2026. A list after a bullet', '',
    '2026. A list that starts', '2027. at 2026', '### Heading', '5. Five', '6. Six',
  ];
  writeFileSync(changelog, [heading, ...body, '## 1.0.0-rc.9 — 2026-12-13', 'Old.'].join('\n'));
  await prepareRelease(env, async () => Response.json({ latest: '1.0.0-rc.9' }));
  assert.equal(readFileSync(notes, 'utf8'), [
    ...body.slice(0, 2), '   2. sub b wraps', ...body.slice(4), '',
  ].join('\n'));
});

test('after a quote or a thematic break any marker starts a list, and an empty one continues a paragraph', async (t) => {
  const { env, changelog, heading, notes } = fixture(t);
  const body = [
    'Para', '+', 'more', '', 'Para', '1. ', 'more', '',
    '> 1. One', '> 2. Two', '3. Three', '', '> Note', '2. Two', '',
    '***', '2. Two', '', '- - -', '  2. Two', '', '- a', '-', '- b',
  ];
  writeFileSync(changelog, [heading, ...body, '## 1.0.0-rc.9 — 2026-12-13', 'Old.'].join('\n'));
  await prepareRelease(env, async () => Response.json({ latest: '1.0.0-rc.9' }));
  assert.equal(readFileSync(notes, 'utf8'), ['Para + more', '', 'Para 1. more', '', ...body.slice(8), ''].join('\n'));
});

test('give working approval instructions without latest and with build metadata', async (t) => {
  const { env } = fixture(t, '1.0.0+build-1');
  await prepareRelease(env, async () => Response.json({ next: '1.0.0-rc.10' }));
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.ok(summary.includes("curl -q -fsS --max-time 15 -H 'Cache-Control: no-cache' 'https://registry.npmjs.org/-/package/@example%2flib/dist-tags'"));
  assert.ok(summary.includes('Stop if the lookup fails or a previous change is missing'));
  assert.ok(summary.includes('npm dist-tag add @example/lib@1.0.0 next'));
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'dist-tag=latest\nprerelease=false\n');
});

test('a stable approval can change the tag needed for a newer staged prerelease', async (t) => {
  const { env } = fixture(t, '1.1.0-rc.1');
  const tags = { latest: '1.0.0-rc.9', next: '1.0.0-rc.9' };
  await prepareRelease(env, async () => Response.json(tags));
  assert.equal(selectTag('1.0.0', tags).distTag, 'latest');
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'dist-tag=latest\nprerelease=true\n');
  assert.equal(selectTag('1.1.0-rc.1', { ...tags, latest: '1.0.0' }).distTag, 'next');
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.ok(summary.includes('an older prerelease of major 1'));
  assert.ok(summary.includes('reject and re-stage'));
  assert.ok(summary.includes('keep the Git tag'));
  assert.ok(summary.includes('rerun the build and its dependent jobs'));
});

test('check next again after approval, even when it appeared or advanced since staging', async (t) => {
  for (const tags of [{ latest: '1.0.0' }, { latest: '1.0.0', next: '2.0.0-rc.8' }]) {
    const { env } = fixture(t, '2.0.0');
    assert.equal(selectTag('2.0.0-rc.9', tags).distTag, 'next');
    await prepareRelease(env, async () => Response.json(tags));
    const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.ok(summary.includes('After approval, check the tags again'));
    assert.ok(summary.includes('`latest` names 2.0.0 and `next` exists and names an older version'));
    assert.equal(selectTag('2.0.0', { ...tags, next: '2.0.0-rc.9' }).moveNext, true);
    assert.equal(selectTag('2.0.0', { ...tags, next: '2.1.0-rc.1' }).moveNext, false);
  }
});

test('finish a stable approval and its next update before approving a newer RC', async (t) => {
  const tags = { latest: '0.9.9', next: '1.0.0-rc.9' };
  for (const [version, tag] of [['1.0.0', 'latest'], ['1.1.0-rc.1', 'next']]) {
    const { env } = fixture(t, version);
    await prepareRelease(env, async () => Response.json(tags));
    const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.ok(summary.includes(`under \`${tag}\``));
    assert.ok(summary.includes('One maintainer at a time'));
    assert.ok(summary.includes('Finish each approval and all tag updates before starting the next'));
  }
});

test('check the Git tag and newest changelog section before contacting npm', async (t) => {
  const { env, changelog, heading } = fixture(t);
  const unexpected = () => assert.fail('unexpected fetch');
  await assert.rejects(prepareRelease({ ...env, GITHUB_REF_NAME: 'v1.0.0' }, unexpected), /does not match/);
  const misdated = ['2026-13-01', '2026-02-30', '2026-12-1'].map((date) => `## 1.0.0-rc.10 — ${date}\nNew`);
  for (const text of ['No headings', '## Unreleased\nNew', heading + '\n\n## Older\nOld', ...misdated]) {
    writeFileSync(changelog, text);
    await assert.rejects(prepareRelease(env, unexpected), /CHANGELOG/);
  }
  assert.equal(existsSync(env.GITHUB_OUTPUT), false);
});

test('fail closed when npm cannot report the current tags', async (t) => {
  const { env } = fixture(t);
  // The package document decides whether a package exists. Only its 404 means a new package.
  for (const [tagStatus, packageStatus] of [[401, 200], [404, 200], [500, 200], [500, 404], [401, 401], [404, 503]]) {
    const registry = async (url) => new Response(null, { status: url.includes('/-/package/') ? tagStatus : packageStatus });
    const shown = tagStatus === 500 ? `HTTP 500\\)` : `HTTP ${tagStatus}, then HTTP ${packageStatus} for the package`;
    await assert.rejects(prepareRelease(env, registry), new RegExp(shown));
  }
  await assert.rejects(prepareRelease(env, async () => new Response('oops')), /registry/);
  for (const body of [null, [], 'oops']) {
    await assert.rejects(prepareRelease(env, async () => Response.json(body)), /tags/);
  }
  await assert.rejects(prepareRelease(env, async () => { throw new Error('offline'); }), /offline/);
  const offline = async (url) => {
    if (url.includes('/-/package/')) return new Response(null, { status: 401 });
    throw new Error('offline');
  };
  await assert.rejects(prepareRelease(env, offline), /offline/);
  assert.equal(existsSync(env.GITHUB_OUTPUT), false);
});

test('stage the first version of a new package under latest', async (t) => {
  // For a scoped name npm answers 401 on the tags and 404 on the package; for an unscoped name, 404 on both.
  for (const [version, tagStatus] of [['1.0.0-rc.0', 401], ['1.0.0', 404]]) {
    const { env } = fixture(t, version);
    const urls = [];
    await prepareRelease(env, async (url, options) => {
      urls.push(url);
      assert.equal(options.cache, 'no-store');
      return new Response(null, { status: url.includes('/-/package/') ? tagStatus : 404 });
    });
    assert.deepEqual(urls, [
      'https://registry.npmjs.org/-/package/@example%2flib/dist-tags',
      'https://registry.npmjs.org/@example%2flib',
    ]);
    assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), `dist-tag=latest\nprerelease=${version.includes('-')}\n`);
    const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.ok(summary.includes('the public registry showed no package named @example/lib'));
    assert.ok(summary.includes('`npm view @example/lib@0.0.0-stage versions --json`, run logged in, lists nothing else'));
    assert.ok(summary.includes(`Stage ${version} under \`latest\``));
    assert.ok(summary.includes('Only approve if no tag names a version other than npm\'s 0.0.0-stage placeholder'));
    assert.equal(summary.includes('After approval, check the tags again'), false);
  }
});

// A package that npm created for a staged first version: the placeholder is its only version.
const placeholderOnly = async (url) => url.includes('/-/package/')
  ? Response.json({ latest: '0.0.0-stage' })
  : Response.json({ name: '@example/lib', versions: { '0.0.0-stage': {} } });

test('a first prerelease is approved only while no tag names a real version', async (t) => {
  const { env } = fixture(t, '1.0.0-rc.2');
  await prepareRelease(env, placeholderOnly);
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.ok(summary.includes('Only approve if no tag names a version other than npm\'s 0.0.0-stage placeholder'));
  assert.equal(selectTag('1.0.0-rc.2', { latest: '0.0.0-stage', next: '1.0.0-rc.1' }).distTag, 'next');
});

test('a rerun after npm created the placeholder still stages under latest', async (t) => {
  const { env } = fixture(t, '1.0.0-rc.0');
  await prepareRelease(env, placeholderOnly);
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'dist-tag=latest\nprerelease=true\n');
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.ok(summary.includes('`latest` named 0.0.0-stage'));
  assert.ok(summary.includes('Only approve if no tag names a version other than npm\'s 0.0.0-stage placeholder'));
  assert.equal(summary.includes('After approval, check the tags again'), false);
});

test('refuse the first-release rule for a package with versions that no tag names', async (t) => {
  const { env } = fixture(t, '2.0.0-rc.1');
  for (const [tags, versions] of [[{}, { '1.0.0': {} }], [{ latest: '0.0.0-stage' }, { '0.0.0-stage': {}, '1.0.0': {} }]]) {
    const registry = async (url, options) => {
      if (url.includes('/-/package/')) return Response.json(tags);
      assert.equal(url, 'https://registry.npmjs.org/@example%2flib');
      assert.equal(options.cache, 'no-store');
      return Response.json({ name: '@example/lib', versions });
    };
    await assert.rejects(prepareRelease(env, registry), /1\.0\.0/);
  }
  for (const document of [{}, { versions: [] }, null]) {
    const registry = async (url) => url.includes('/-/package/') ? Response.json({}) : Response.json(document);
    await assert.rejects(prepareRelease(env, registry), /versions/);
  }
  assert.equal(existsSync(env.GITHUB_OUTPUT), false);
});

test('reject a package name npm would trim or a shell would read, before contacting npm', async (t) => {
  for (const name of [' @example/lib', '@example/lib ', '\t@example/lib', '', 7, undefined, '@example/a b',
    '@example/lib;id', '@example/$(id)', '@example/`id`', "@example/'lib'", '@example/lib/x', '@/lib']) {
    const { env } = fixture(t);
    writeFileSync(join(env.GITHUB_WORKSPACE, 'package.json'), JSON.stringify({ name, version: '1.0.0-rc.10' }));
    await assert.rejects(prepareRelease(env, () => assert.fail('unexpected fetch')), /package name/);
  }
});

test('a scoped name may start with an underscore', async (t) => {
  const { env } = fixture(t);
  writeFileSync(join(env.GITHUB_WORKSPACE, 'package.json'), JSON.stringify({ name: '@example/_lib', version: '1.0.0-rc.10' }));
  await prepareRelease(env, async () => Response.json({ latest: '1.0.0-rc.9' }));
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'dist-tag=latest\nprerelease=true\n');
});

test('approval conditions say the placeholder does not count', async (t) => {
  const { env } = fixture(t, '0.0.0-rc.2');
  const tags = { latest: '0.0.0-stage', next: '0.0.0-rc.1' };
  assert.equal(selectTag('0.0.0-rc.2', tags).distTag, 'next');
  await prepareRelease(env, async () => Response.json(tags));
  const summary = readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.ok(summary.includes("names this version or a newer one (npm's 0.0.0-stage placeholder doesn't count)"));
});

test('a placeholder on next counts as no next when deciding the recheck', async (t) => {
  const { env } = fixture(t, '1.1.0');
  const tags = { latest: '1.0.0', next: '0.0.0-stage' };
  assert.deepEqual(selectTag('1.1.0', tags), { distTag: 'latest', prerelease: false, moveNext: false });
  await prepareRelease(env, async () => Response.json(tags));
  assert.ok(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8').includes('After approval, check the tags again'));
});

function runAction(env) {
  // Start the actual entry point in a separate process, as the Actions runner does.
  const registry = join(env.RUNNER_TEMP, 'registry.mjs');
  writeFileSync(registry, `
    globalThis.fetch = async (url) => {
      if (url !== 'https://registry.npmjs.org/-/package/@example%2flib/dist-tags') throw new Error('Unexpected package');
      return Response.json({ latest: '1.0.0-rc.9' });
    };
  `);
  const entry = join(import.meta.dirname, '..', 'index.mjs');
  const result = spawnSync(process.execPath, ['--import', registry, entry], {
    cwd: env.GITHUB_WORKSPACE, env, encoding: 'utf8',
  });
  assert.ifError(result.error);
  return result;
}

test('the external action reads the caller checkout and writes the build outputs', (t) => {
  const { env, notes } = fixture(t);
  const result = runAction(env);
  assert.equal(result.status, 0, result.stderr);
  assert.equal(readFileSync(notes, 'utf8'), '- First change.\n- Second.\n\n```js\na()\nb()\n```\n');
  assert.equal(readFileSync(env.GITHUB_OUTPUT, 'utf8'), 'dist-tag=latest\nprerelease=true\n');
  assert.match(readFileSync(env.GITHUB_STEP_SUMMARY, 'utf8'), /Stage 1\.0\.0-rc\.10 under `latest`/);
});

test('the external action fails the step on a mismatched tag without producing outputs', (t) => {
  const { env, notes } = fixture(t);
  const result = runAction({ ...env, GITHUB_REF_NAME: 'v1.0.0' });
  assert.equal(result.status, 1);
  assert.match(result.stderr, /^::error::The tag v1\.0\.0 does not match/);
  for (const file of [notes, env.GITHUB_OUTPUT, env.GITHUB_STEP_SUMMARY]) assert.equal(existsSync(file), false);
});
