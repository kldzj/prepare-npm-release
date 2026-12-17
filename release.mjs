import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

// The check runs before installing dependencies. Compare SemVer identifiers as numbers
// or ASCII strings, without losing precision or letting build metadata affect precedence.
function parse(version) {
  const match = typeof version === 'string' &&
    /^(\d+)\.(\d+)\.(\d+)(?:-([a-z0-9-]+(?:\.[a-z0-9-]+)*))?(?:\+[a-z0-9-]+(?:\.[a-z0-9-]+)*)?$/i.exec(version);
  if (!match) throw new Error(`Invalid version "${version}".`);
  const [, major, minor, patch, pre] = match;
  const parts = [major, minor, patch, ...(pre?.split('.') ?? [])].map((id) => {
    if (/^0\d+$/.test(id)) throw new Error(`Invalid version "${version}".`);
    return /^\d+$/.test(id) ? BigInt(id) : id;
  });
  return { major, parts, prerelease: pre !== undefined };
}

function compare(a, b) {
  for (let i = 0; i < Math.min(a.parts.length, b.parts.length); i++) {
    const x = a.parts[i], y = b.parts[i];
    if (x === y) continue;
    if (typeof x !== typeof y) return typeof x === 'bigint' ? -1 : 1;
    return x < y ? -1 : 1;
  }
  // A release follows its prereleases. Otherwise, a longer matching sequence wins.
  if (a.prerelease !== b.prerelease) return a.prerelease ? -1 : 1;
  return a.parts.length - b.parts.length;
}

// npm publishes this version when it stages a package that does not exist yet. It is not a release.
export const PLACEHOLDER = '0.0.0-stage';

export function selectTag(version, tags) {
  if (!tags || typeof tags !== 'object' || Array.isArray(tags)) throw new Error('Invalid npm dist-tags.');
  const candidate = parse(version);
  const { major, prerelease } = candidate;
  if (version.split('+')[0] === PLACEHOLDER) throw new Error(`${PLACEHOLDER} is npm's placeholder version.`);
  const current = new Map();
  for (const [tag, text] of Object.entries(tags)) {
    const value = parse(text);
    const order = compare(candidate, value);
    if (order === 0) throw new Error(`npm tag ${tag} already names ${text}.`);
    if (text !== PLACEHOLDER) current.set(tag, { ...value, older: order > 0 });
  }
  // A plain install should find a new package's first version, even a prerelease.
  if (current.size === 0) return { distTag: 'latest', prerelease, moveNext: false };
  const latest = current.get('latest');
  const next = current.get('next');

  // Keep advancing a major already on latest as a prerelease. Never replace a stable
  // latest with a prerelease, even for the same major.
  if ((!latest || latest.older) && (!prerelease || (latest?.prerelease && latest.major === major))) {
    return { distTag: 'latest', prerelease, moveNext: next?.older ?? false };
  }
  if (prerelease && (!latest || latest.older) && (!next || next.older)) {
    return { distTag: 'next', prerelease, moveNext: false };
  }

  const distTag = `${prerelease ? 'next' : 'latest'}-${major}`;
  const previous = current.get(distTag);
  if (previous && !previous.older) {
    throw new Error(`Refusing to move ${distTag} backwards from ${tags[distTag]} to ${version}.`);
  }
  return { distTag, prerelease, moveNext: false };
}

function isDate(text) {
  const time = Date.parse(text);
  // Date.parse rolls 2026-02-30 over into March.
  return /^\d{4}-\d{2}-\d{2}$/.test(text) && !Number.isNaN(time) && new Date(time).toISOString().startsWith(text);
}

function releaseNotes(version, changelog) {
  // GitHub shows every newline in a release body as a line break, so rejoin wrapped lines.
  const startsBlock = /^\s*(#{1,6}(\s|$)|>|\||```|~~~)/;
  const standsAlone = /^\s*(#{1,6}(\s|$)|\||```|~~~)/;
  // In CommonMark, a bullet or an item numbered 1 can interrupt a paragraph unless it is empty. Another number does
  // so only left of the innermost open item's content, so "  2026. Next" under "- Released in" continues the
  // paragraph. After a quote line or a thematic break, any marker starts a list.
  const marker = /^(\s*)(?:([-*+])|(\d{1,9})[.)])( +|$)/;
  const quoteOrBreak = /^\s*(>|([-*_])( *\2){2,} *$)/;
  const lines = [];
  const open = []; // content columns of the open list items, outermost first
  let title, fence;
  for (const line of changelog.replaceAll('\r\n', '\n').split('\n')) {
    // A heading in a Markdown example is part of the example, even before the first release.
    if (fence) {
      if (title !== undefined) lines.push(line);
      const closing = line.trim();
      if (closing.startsWith(fence) && /^(`+|~+)$/.test(closing)) fence = undefined;
      continue;
    }
    // A list item can start with a fence. Backtick info strings cannot contain backticks.
    const opening = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}|~{3,})(.*)$/.exec(line);
    if (opening && (opening[1][0] === '~' || !opening[2].includes('`'))) {
      fence = opening[1];
    } else if (line.startsWith('## ')) {
      if (title !== undefined) break;
      title = line.slice(3).trim();
      continue;
    }
    if (title === undefined) continue;
    const previous = lines.at(-1);
    const item = marker.exec(line);
    const indent = line.search(/\S/);
    const listItem = item && (indent < (open.at(-1) ?? 0) || quoteOrBreak.test(previous ?? '') ||
      ((item[2] || +item[3] === 1) && line.slice(item[0].length).trim() !== ''));
    if (line.trim() && previous?.trim() && !startsBlock.test(line) && !listItem && !standsAlone.test(previous)) {
      lines[lines.length - 1] = `${previous.trimEnd()} ${line.trim()}`;
    } else {
      lines.push(line);
      if (!line.trim()) continue;
      while (open.length && indent < open.at(-1)) open.pop();
      // A marker that opens a block starts a list item, even "2026. " after a blank line.
      if (item) open.push(item[0].length);
    }
  }

  if (title === undefined) throw new Error('CHANGELOG.md has no "## <version>" section.');
  const prefix = `${version} — `;
  if (!title.startsWith(prefix) || !isDate(title.slice(prefix.length))) {
    throw new Error(`The newest CHANGELOG heading is "## ${title}", and it must be "## ${version} — YYYY-MM-DD".`);
  }
  const notes = lines.join('\n').trim();
  if (!notes) throw new Error(`The CHANGELOG section "## ${title}" is empty.`);
  return notes;
}

const registry = 'https://registry.npmjs.org';
const tagsUrl = (name) => `${registry}/-/package/${name.replace('/', '%2f')}/dist-tags`;
const documentUrl = (name) => `${registry}/${name.replace('/', '%2f')}`;
const options = () => ({ cache: 'no-store', signal: AbortSignal.timeout(15_000) });

// npm trims a name before staging, so a padded name would look up a different package than it stages. The
// summary also puts the name into shell commands. npm itself refuses other invalid names when staging.
function checkName(name) {
  if (typeof name !== 'string' || !/^(?:@[\w.~-]+\/)?[\w.~-]+$/.test(name)) {
    throw new Error(`Invalid package name ${JSON.stringify(name)} in package.json.`);
  }
}

// A failed lookup cannot tell us which tags are safe to move.
async function readTags(name, fetchImpl) {
  try {
    const response = await fetchImpl(tagsUrl(name), options());
    if (response.status === 200) return { exists: true, tags: await response.json() };
    // The tags of a missing package answer 404, or 401 for a scoped name. Only the package document's 404
    // shows that it is missing.
    if (response.status === 401 || response.status === 404) {
      const document = await fetchImpl(documentUrl(name), options());
      if (document.status === 404) return { exists: false, tags: {} };
      throw new Error(`HTTP ${response.status}, then HTTP ${document.status} for the package`);
    }
    throw new Error(`HTTP ${response.status}`);
  } catch (error) {
    throw new Error(`Could not read the npm registry tags for ${name} (${error.cause?.code ?? error.message}).`);
  }
}

// Tags can be moved off every release. Only the package's version list shows that it has none yet.
async function checkUnreleased(name, fetchImpl) {
  let versions;
  try {
    const response = await fetchImpl(documentUrl(name), options());
    if (response.status !== 200) throw new Error(`HTTP ${response.status}`);
    versions = (await response.json())?.versions;
  } catch (error) {
    throw new Error(`Could not read the npm registry versions of ${name} (${error.cause?.code ?? error.message}).`);
  }
  if (!versions || typeof versions !== 'object' || Array.isArray(versions)) {
    throw new Error(`The npm registry sent no versions list for ${name}.`);
  }
  const released = Object.keys(versions).filter((version) => version !== PLACEHOLDER);
  if (released.length > 0) {
    throw new Error(`npm lists ${released.join(', ')} for ${name}, but no tag names a release. Point latest at one first.`);
  }
}

export async function prepareRelease(env, fetchImpl) {
  const read = (file) => readFileSync(join(env.GITHUB_WORKSPACE, file), 'utf8');
  const { name, version } = JSON.parse(read('package.json'));
  checkName(name);
  if (env.GITHUB_REF_NAME !== `v${version}`) {
    throw new Error(`The tag ${env.GITHUB_REF_NAME} does not match the version in package.json (${version}).`);
  }
  const notes = releaseNotes(version, read('CHANGELOG.md'));
  const { exists, tags } = await readTags(name, fetchImpl);
  const { distTag, prerelease, moveNext } = selectTag(version, tags);
  const first = Object.values(tags).every((text) => text === PLACEHOLDER);
  if (exists && first) await checkUnreleased(name, fetchImpl);
  const npmVersion = version.split('+')[0]; // npm strips build metadata when staging.
  // npm fixes the tag at staging time. Check the policy again at approval, especially
  // if another approval has put a stable version on latest in the meantime.
  let condition = `\`${distTag}\` is missing or names an older version`;
  if (first) {
    // Logged in, npm view also sees a private package that the public registry answers 404 for.
    condition = `no tag names a version other than npm's ${PLACEHOLDER} placeholder, and ` +
      `\`npm view ${name}@${PLACEHOLDER} versions --json\`, run logged in, lists nothing else`;
  } else if (distTag === 'latest' && prerelease) {
    condition = `\`latest\` still names an older prerelease of major ${version.split('.')[0]}`;
  } else if (distTag === 'next') {
    condition = 'neither `next` nor `latest` names this version or a newer one';
  }
  const state = exists
    ? `When this ran, \`latest\` named ${tags.latest ?? 'nothing'} and \`next\` named ${tags.next ?? 'nothing'}.`
    : `When this ran, the public registry showed no package named ${name}. Staging creates it with a public ${PLACEHOLDER} placeholder.`;
  if (!first && Object.values(tags).includes(PLACEHOLDER)) condition += ` (npm's ${PLACEHOLDER} placeholder doesn't count)`;
  const summary = [
    '### npm tags',
    `${state} Stage ${npmVersion} under \`${distTag}\`.`,
    'One maintainer at a time should handle approvals for this package, oldest version first. Finish each approval and all tag updates before starting the next.',
    'Read the public tags before approval and after each change. Stop if the lookup fails or a previous change is missing.',
    `\`curl -q -fsS --max-time 15 -H 'Cache-Control: no-cache' '${tagsUrl(name)}'\``,
    `Only approve if ${condition}. Otherwise reject and re-stage. After rejection, save any edits to the obsolete GitHub draft, discard that draft, keep the Git tag and rerun the build and its dependent jobs to choose the new npm tag.`,
  ];
  if (distTag === 'latest' && !first && (moveNext || !tags.next || tags.next === PLACEHOLDER)) {
    const advance = moveNext ? `run \`npm dist-tag add ${name}@${npmVersion} next\`` : `advance \`next\` to ${npmVersion} too`;
    summary.push(`After approval, check the tags again. Only if \`latest\` names ${npmVersion} and \`next\` exists and names an older version, ${advance}.`);
  }

  const dir = join(env.RUNNER_TEMP, 'release');
  mkdirSync(dir, { recursive: true });
  writeFileSync(join(dir, 'notes.md'), `${notes}\n`);
  appendFileSync(env.GITHUB_STEP_SUMMARY, `${summary.join('\n\n')}\n\n`);
  appendFileSync(env.GITHUB_OUTPUT, `dist-tag=${distTag}\nprerelease=${prerelease}\n`);
}
