# Prepare an npm release

A GitHub Action for the release workflows in `@kldzj` libraries. It checks a
version tag against the package and changelog, writes the GitHub release
notes and chooses the npm dist-tag for staging. The caller builds and stages
the package. A maintainer approves it on npm.

## Usage

Run the action in a read-only build job on a `v*` tag, after checking out
the package and before installing its dependencies. Replace `<commit>` with
the full SHA of a reviewed commit in this repository.

```yaml
on:
  push:
    tags: ['v*']

permissions:
  contents: read

jobs:
  prepare:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@3d3c42e5aac5ba805825da76410c181273ba90b1 # v7.0.1
        with:
          persist-credentials: false
      - uses: kldzj/prepare-npm-release@<commit>
        id: release
      - name: Read the release notes
        run: cat "$RUNNER_TEMP/release/notes.md"
```

The action runs on Node.js 24 and has no inputs or package dependencies.
It reads two files at the root of the checkout.

- `package.json` names the package on the public npm registry. Its version
  must match the Git tag after the leading `v`.
- `CHANGELOG.md` must start its release entries with a heading that names
  the tagged version and its release date, such as
  `## 2.0.0-rc.1 — 2026-12-14`, and a nonempty body. Until the release
  commit, write the heading without the date (`## 2.0.0-rc.1`).

The action writes the newest section to `$RUNNER_TEMP/release/notes.md`,
joining hard-wrapped lines, since GitHub shows each newline in a release
body as a line break. It sets `steps.release.outputs.dist-tag` for
`npm stage publish --tag` and `steps.release.outputs.prerelease` to `true`
or `false` for the GitHub draft.

Each release candidate gets its own section with the changes since the
previous candidate, so its release notes show what to retest. A stable
release folds those sections into one that lists everything since the
previous stable release.

## Which tag moves?

- A new package's first version goes to `latest`, even a prerelease, so
  that a plain install finds it. npm's `0.0.0-stage` placeholder doesn't
  count as a version, and the action refuses to stage that version. A
  package counts as new only while npm lists no other version.
- A newer stable version goes to `latest`.
- A prerelease advances `latest` only if that tag already names an older
  prerelease of the same major. Otherwise it goes to `next` if it is newer
  than both `latest` and `next`.
- Older releases use `latest-<major>` or `next-<major>`. The action fails
  if that would roll the numbered tag back, if a tag already names the
  version, if it cannot read the registry tags, or if the package name
  uses a character other than letters, digits, `.`, `_`, `~`, `-` and a
  scope's `@` and `/`.

npm fixes the dist-tag when the package is staged. Follow the build summary
before approving. Handle one approval at a time for each package, oldest
first, and recheck the public tags before approval and after each change.
If the chosen tag is stale, reject the stage and prepare it again. The
summary also tells you when to advance an existing `next` after approval.

## A new package

Trusted publishing can only be set up for a package that already exists,
so the first version needs a token to stage. On npmjs.com, create a
granular access token with **Read and write (stage only)** for the
package's scope, the shortest expiry that covers the release and no 2FA
bypass, and pass it to the staging step. A stage-only token can't publish
directly. Staging creates the package with npm's public `0.0.0-stage`
placeholder and keeps the real version pending until approval. Before
approving, run `npm view <package>@0.0.0-stage versions --json` logged
in. It should list nothing but the placeholder.

After approving, add the trusted publisher and then delete the secret and
revoke the token:

```sh
npm trust github <package> --repo <owner>/<repo> --file publish.yml --allow-stage-publish
```

npm expires a trusted publisher that hasn't published within two days of
its creation, so add it shortly before the second release, or add it again.

## Tests

Run `node --test` on Node.js 24. The tests use temporary checkouts and a
simulated registry. They run offline.

## License

[MIT](LICENSE)
