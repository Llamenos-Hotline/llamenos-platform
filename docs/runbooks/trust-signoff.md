# Trust sign-off — the step that stops a client release

## Purpose

Every client we ship (Android, iOS, desktop) carries a TLS trust decision: which certificate
pins it accepts, what cleartext or loopback exemptions it allows, and which connections get a
pinner at all. A wrong value **disconnects every installed client**, and only an app-store
release undoes it — you cannot hot-fix a phone that refuses to talk to the server.

So the release asks two questions, and a human answers them **at the release, never on a PR**:

1. **Did the trust decision change since the last release?** (the *trust snapshot*: pins, cleartext and loopback policy,
   whether a client is built with the pinner.)
2. **Did the code that judges a release change since the last release?** (the *release-control files*: the ledger, the
   extractor, its CLI and its two tests, and `scripts/release/**`, which call the check.) This is the check
   that checks the check. A change to those files cannot be seen in the snapshot they produce, because the
   thing that would show it is the thing that changed.

What happens when the answer is yes depends on the **mode**, which lives in the ledger
(`docs/security/trust-signoffs.json`, top-level `"enforcement"`):

| Mode | When | What the release check does |
|---|---|---|
| `record` | **until M3**, the first release that carries live data. The default when the field is absent. | Prints the cumulative snapshot diff and release-control diff with their digests, writes them into the release record, and **exits 0**. Nothing waits on a human. |
| `enforce` | **from M3**. | Refuses a client artifact unless the ledger holds a sign-off by the approver naming each digest that changed. |

There is no override in either mode. See [If the gate seems wrong](#if-the-gate-seems-wrong).

### Why the check runs from the *last release's* tree

A check run from the candidate's own tree is the candidate judging itself: a release that weakened
`trust-snapshot.ts` (say, `releaseVerdict` always returns OK) would run its own weakened check and pass. So
`scripts/release/trust-check.sh` exports the **previous whole `vX.Y.Z` release** (`git archive`: data, no
`.git`), installs *that* tree's dependencies from *its* lockfile, and runs *its* copy of the CLI against the
candidate's git objects. The candidate is only ever read. The baseline's tool sees that the control files
changed and, in `enforce` mode, demands a sign-off naming their digest. Nothing from the candidate runs, and
nothing of it is installed, before the baseline has decided.

Two runs have no baseline that can judge, and say so in their output (`bootstrap`): the first release ever,
and the first release after this mechanism landed (its baseline predates it). They run the candidate's own
CLI, which **records and will not enforce**: enforcement the candidate performs on itself is no enforcement.

## When to do this

**Before you cut the release**, not after. The sign-off has to be merged to `main` before the
release PR merges and the tag is cut (see [Order matters](#order-matters-the-sign-off-lands-before-the-tag)).

Run it on every release: if nothing changed it takes one command and prints `OK`.

## Where the check runs

All of these call `scripts/release/trust-check.sh`, which runs the last release's check (above):

| Where | What you see |
|---|---|
| CI on the release PR (branch `release`) — `packages/protocol/tools/trust-release.test.ts`, in the `repo` suite | the test is red (`enforce` mode only), the release PR cannot merge |
| CI after the release PR merges — the `Release trust check` step of `release.yml`'s `check` job, before any tag, draft or build exists | the job is red (`enforce` mode only), no tag is cut; the step summary carries the release record in both modes |
| `scripts/release/sign-artifacts.sh` (local, signing) | `FATAL: refusing to sign — the release trust check refused: the TLS trust snapshot or a release-control file changed since the last release and no sign-off names it.` and exit code 3. It writes `trust-release-record.json` into the work directory and signs it with the artifacts |
| `scripts/release/promote-release.sh` (local, promotion) | `FATAL: refusing to promote — the release trust check refused: the TLS trust snapshot or a release-control file changed since the last release and no sign-off names it.` and exit code 3 |

CI only gates; publishing is local. The local scripts are the last line, and they check the release
**tag**, not your working tree, so what is checked is what was built.

## 1. Check, before you cut the release

You need full history and tags — the check finds "the last release" from git tags.

```bash
git fetch origin --tags
git rev-parse --is-shallow-repository     # must print: false   (if true: git fetch --unshallow --tags)
git checkout main && git pull
bun install --frozen-lockfile
bun run trust:check
bun run trust:release-check --against v<last-release>
```

`trust:release-check` is `scripts/release/trust-check.sh`: it judges `HEAD` (or `--candidate <ref>`) with the
check from `v<last-release>`'s tree, so what you see here is what the release will see.

- `<last-release>` is the newest whole release tag, e.g. `v0.21.25`. Whole releases only — **not**
  the per-platform `v0.21.25-android` / `-desktop` / `-ios` tags.
- Name it with `--against`. Between releases `package.json` still carries the *last* release's
  version, and the default baseline is the newest tag strictly *lower* than that version, so a bare
  `bun run trust:release-check` compares against the release before the last one. (Seen on a real
  tree: `package.json` at `0.21.25`, bare check ran `against v0.21.24`.)
- `trust:check` must say `trust snapshot is current (digest …)`. If it says
  `packages/protocol/trust.snapshot.json is stale`, the committed snapshot file is behind the tree:
  review the printed lines, then `bun run trust:snapshot` and commit that file in its own PR first.

If the release check exits 0 and prints `OK — the trust snapshot (<12 hex>) is unchanged since the last release`,
**stop here: no sign-off is needed.** Cut the release. If it prints `RECORDED` (the ledger is in `record`
mode), it passed and told you what it would have asked you to sign: read it, and keep going only if you want
the sign-off on file anyway.

## 2. If it refuses

It prints this (digest and tag will differ; the `+` / `-` / `~` lines are the diff you have to read —
those shown are the real ones from the Android trust refactor, #3075):

```
$ bun run trust:release-check --against v0.21.25
trust-check: judging HEAD (…) with the check from v0.21.25's tree
trust release check against v0.21.25: REFUSED — the trust snapshot changed since the last release and no sign-off names its digest 3c34177153f15a7307f1c30cc3f57f0c41b356e2920b4185bfc899106cb0c32d. A wrong trust value disconnects every installed client and only an app-store release undoes it, so rhonda-rodododo must record a sign-off (bun run trust:signoff) in docs/security/trust-signoffs.json after checking the changes above
  mode: enforce
  trust snapshot digest: 3c34177153f15a7307f1c30cc3f57f0c41b356e2920b4185bfc899106cb0c32d (changed)
  release-control digest: anchors-sha256:<64 hex> (unchanged)
  + connections.android.apps/android/app/src/main/java/org/llamenos/hotline/api/ApiService.kt.derived[]: "newBuilder pinner=[CertificatePins.pinnerFor(hostname)]"
  + logic.apps/android/app/src/main/java/org/llamenos/hotline/api/CertificatePins.kt::buildPinner#0: "a1788385388bd164"
  - logic.apps/android/app/src/main/java/org/llamenos/hotline/api/ApiService.kt::buildPinner#0: "a1788385388bd164"
  ~ logic.apps/android/app/src/main/java/org/llamenos/hotline/api/ApiService.kt::configurePinning#0: "7ec41c036dbf200b" → "ea403f00846a573b"
  (… more lines)
error: script "trust:release-check" exited with code 1
```

Copy the 64-character digest. That is the thing you will sign. (A `release-control` change prints the same
way, with the files that changed and `anchors-sha256:<digest>`: see
[The release-control files](#the-release-control-files-the-check-that-checks-the-check).)

If the first line instead says `(no previous release to compare against: every value is new)`, the
tool found no earlier release tag — fetch tags (step 1) before you sign anything.

## 3. Decide: read the diff, do not skim it

`+` is a value that is new, `-` one that is gone, `~` one that changed. Each line starts with the
part of the trust decision it belongs to:

| Line starts with | What it is | A change here means |
|---|---|---|
| `pins.` | the certificate pin hashes each client accepts | **A value change.** Every pin must still match a certificate in the chain the production server actually serves, or clients cannot connect. |
| `android.networkSecurityConfigs`, `android.manifests`, `android.buildWiring` | Android's trust anchors, `<pin-set>`, cleartext policy | **A value change.** |
| `ios.` | App Transport Security from `Info.plist` and `project.yml` | **A value change.** |
| `loopbackExemptions.` | the predicates that skip pinning for `localhost` / `127.0.0.1` | A *different condition* is a value change (a widened exemption turns pinning off for more hosts). The *same condition moved to another file* is not. |
| `connections.` | each place a client opens a connection, and **the pinner it is handed** | A connection handed no pinner, or `DEFAULT`, is a client built without pinning: **a value change.** A different expression that resolves to the same pinner is not. |
| `logic.` | a 16-hex digest of one enforcing function's body | Says *that* the body changed, never *how*. Read the source: `git diff v<last-release> HEAD -- <path-before-the-::>`. |

Pin hashes and policy are what you must actually understand. `logic.` digests you must go and read.

### What you are attesting to

By signing, you are saying — in your own words, not the tool's:

> I looked at every trust value that changed. Each one is a change I meant to make. I did not
> sign because the tool nagged me or because the release is late.

If you cannot say that about a line, do not sign. Find out who changed it and why. Nothing here is
urgent enough to ship a trust value you do not understand: the failure is every installed client
going dark with only an app-store release to fix it.

### Pure refactor: values identical, shape moved

This will be the first case you meet (the diff above). The trust *decision* is unchanged; the code
that expresses it moved. Signing it off is **correct**.

Tell it apart from a value change:

```bash
bun run trust:diff v<last-release>
```

It is a refactor only if **all** of these hold:

1. No `pins.` lines at all, and no `android.networkSecurityConfigs`, `android.manifests`,
   `android.buildWiring` or `ios.` lines. (In the diff above there are none.)
2. Every `-` line in `connections.` / `loopbackExemptions.` has a `+` partner that makes the same
   decision. In the example: the loopback predicate `hostname == "localhost" || hostname == "127.0.0.1"`
   is character-for-character the same, now in `CertificatePins.kt` instead of `ApiService.kt`; the
   pinner handed to the connection went from a local `pinner` to `CertificatePins.pinnerFor(hostname)`,
   and `pinnerFor` still returns `CertificatePinner.DEFAULT` only for that loopback predicate.
3. A function that moved shows the **same digest** on its `-` and `+` line (`buildPinner` is
   `a1788385388bd164` on both sides: the body is byte-identical, only the file changed). A `~` line is
   a function whose body *changed*: open the source diff and read it (`configurePinning` did: it now
   calls the new helper, and it no longer takes a `hashes` override parameter — which the digest cannot
   tell you and only reading the source does).
4. You have read the source diff for each `~` and each new `+ logic.` line and can say what it does.

Anything else — a single `pins.` line, an exemption with a different condition, a connection with no
pinner, a `~` you did not read — is a value change. Treat it as one.

## 4. Record the sign-off

Only the named approver (printed in the refusal: `rhonda-rodododo`) can do this, and it is a human
act: nobody and nothing signs on their behalf — not CI, not an agent.

On `main`, at the commit you intend to release (the digest is of *this tree's* trust inputs):

```bash
git checkout main && git pull
bun run trust:check                                      # prints the digest; must be "current"
export TRUST_SIGNOFF_AS=rhonda-rodododo
bun run trust:signoff <the-64-char-digest>
```

Expected:

```
recorded sign-off for <digest> by rhonda-rodododo in docs/security/trust-signoffs.json
```

The tool refuses, with these exact messages, if you get it wrong:

| You did | It prints |
|---|---|
| left `TRUST_SIGNOFF_AS` unset or wrong | `refusing: set TRUST_SIGNOFF_AS to an approver (rhonda-rodododo); signing is a human act` |
| gave a digest that is neither this tree's snapshot nor its release-control change | `refusing: the digest must name THIS tree's snapshot (<digest>) or the release-control change since <last release> (anchors-sha256:<digest>); review it with trust:diff first` |

Then commit `docs/security/trust-signoffs.json` on a branch and open a PR. No fleet gate holds that PR:
the ledger is a release-control file, so `fleet/verify` shows the change and refuses nothing (see "The
release-control files" below). It merges on the codeowner review its `CODEOWNERS` entry requires, and that
approval is not tied to the head commit: a later push does not dismiss it. Merge it.

**Nothing authenticates a sign-off.** The command only appends a line to a file, anyone can write that line
with your name in it, and an *appended* sign-off is deliberately outside the release-control digest (a
sign-off cannot be part of the digest it is recorded under), so no check notices one you did not write.
What stands between a forged sign-off and a release is you, at the release: before you sign artifacts, read
every sign-off added since the last release and confirm each one is yours:

```bash
git diff v<last-release> <tag> -- docs/security/trust-signoffs.json
```

## Order matters: the sign-off lands before the tag

The check reads the sign-off ledger **from the release candidate's own tree** — the release tag.
A sign-off merged after the tag exists is not in the tag's tree, and does not count for that tag.
(Tried: tag cut, then sign-off committed on top: still `REFUSED`.)

So:

1. Run steps 1–4 and **merge the sign-off PR to `main`**.
2. Only then merge the release PR / cut the tag.
3. A tag is never moved to pick up a late sign-off. If the tag already exists without one, that
   release does not ship; merge the sign-off and cut the next release.

A sign-off names **one digest**. If any trust input changes again after you signed — another PR
touching a pin, a manifest, the ATS keys, or an enforcing function — the digest is different and the
sign-off no longer matches. Re-run from step 1. (Tried: a one-line loopback change after sign-off →
`REFUSED` again, and the new line was in the diff.)

## 5. Confirm it clears

After the release PR merges and the tag exists, check the thing that will actually be built:

```bash
bun run trust:release-check --candidate v<new-version>
```

Expected first line:

```
trust release check against v<last-release>: OK — the changed trust snapshot <digest> is signed off by rhonda-rodododo (<timestamp>)
```

Exit code 0. Only now sign and promote (`scripts/release/sign-artifacts.sh`, then
`scripts/release/promote-release.sh`); both repeat this check against the same tag.

## The release-control files: the check that checks the check

The release-control files are `docs/security/trust-signoffs.json`, `packages/protocol/tools/trust-snapshot.ts`,
`packages/protocol/tools/trust-snapshot-cli.ts`, `packages/protocol/tools/trust-release.test.ts`,
`packages/protocol/tools/trust-snapshot.test.ts`, and everything under `scripts/release/`. (`scripts/release/`
is CODEOWNERS-owned and a high-impact path, but is not a grant-excluded path class, so it is in the set.)

On a PR they are **shown, never held**: `fleet/verify` prints the file and the digest of the PR's change and
refuses nothing. At the release, the baseline's check computes one digest over every one of them that differs
between the last release and the candidate (the same canonical digest as the per-PR one: `trustAnchorDigest`),
and in `enforce` mode refuses until the ledger names it:

```bash
bun run trust:control-diff v<last-release>          # the files, the digest, and the git diff command to read them
export TRUST_SIGNOFF_AS=rhonda-rodododo
bun run trust:signoff <the-64-char-anchors-digest> --from v<last-release>   # appends { "anchorsSha256": … } to the ledger
```

Read the change with the `git diff v<last-release> -- <files>` it prints. You are signing code that decides
what every future release is allowed to ship. A change to the ledger itself shows up here too: flipping
`enforcement`, or removing or altering an existing sign-off, is part of the digest. **Appending** a sign-off
is not, because a sign-off cannot be part of the digest it is recorded under.

### Flipping `enforce` back to `record`

The mode in force is the **stricter** of the baseline's ledger and the candidate's. A candidate that flips
`enforce` to `record` is therefore still judged by the baseline's `enforce`, and the flip is a change to the
ledger, a release-control file, so that release is refused until you sign the digest that includes it. Do
not flip it to get a release out.

## The M3 baseline attestation: the one human act that turns enforcement on

In `record` mode a control-file change can ship without anyone reading it. So the first `enforce` release
cannot take its baseline on trust: the previous release's tool is what will judge it, and nobody may have
read that tool. The PR that sets `"enforcement": "enforce"` therefore also names where the trust starts and
carries the sign-off for it:

```json
{
  "enforcement": "enforce",
  "enforcementBaseline": { "tag": "v<last-release>", "reviewed": "<a git revision whose release-control files you read>" },
  "signoffs": [ … ]
}
```

1. Pick `reviewed`: a commit at which you have read every release-control file (today's `main` is fine).
2. Pick `tag`: the release that will be the baseline of the first enforcing release (normally the latest).
3. Sign the control-file change from one to the other:

   ```bash
   export TRUST_SIGNOFF_AS=rhonda-rodododo
   bun run trust:signoff <digest> --from <reviewed> --to <tag>   # digest printed by: bun run trust:control-diff <reviewed> <tag>
   ```

4. Because the ledger changed from `record` to `enforce`, that release's own control-file digest is a
   change too: sign it as in the section above.

The check refuses the first enforcing release unless all of this holds: `enforcementBaseline` is present, `tag`
is a whole release tag that exists, `reviewed` is an ancestor of it, no release-control file changed between
`tag` and the previous release the check actually uses, and an approver's entry names the control digest from
`reviewed` to `tag`. Each missing piece is printed by name. An enforcing release also needs a previous release
whose own check can judge it, so **cut one release in `record` mode with this mechanism in it first**.

## What this does not cover

- The wrapper (`trust-check.sh`) is itself candidate code and is the root of this chain: it is in the
  release-control set, so a change to it is *shown* by the baseline's check, but a candidate that edited it to
  skip the baseline run would never run the baseline. That is why the operator running a release reads it, and
  why CODEOWNERS puts a human on every PR touching `scripts/release/`.
- The workflow files that call the wrapper (`release.yml`, `ci.yml`) are not in the set (they change for
  reasons unrelated to the check) and are reviewed at merge like any workflow.
- `v*` tags are mutable. The baseline is the newest whole release tag **strictly below** the candidate's version
  and never the candidate's own commit; protecting `v*` tags in the repository settings is still the control
  that stops one being moved.

## If the gate seems wrong

Do not route around it. There is no `--force`, no environment variable that skips it, no "ship now,
sign later", and you must not hand-edit `docs/security/trust-signoffs.json` to add an entry the tool
did not write: the point of the ledger is that the approver checked the values.

If the diff is noise, or the extractor cannot read a file it should (it fails closed with
`could not read the trust configuration: …`), the fix is in
`packages/protocol/tools/trust-snapshot.ts`, in its own PR with its own review. A release waits for it.

| Symptom | Cause | Fix |
|---|---|---|
| `this is a shallow clone with no release tags, so the previous release cannot be found — fetch with full history and tags (git fetch --unshallow --tags) and re-run` | CI-style shallow checkout | `git fetch --unshallow --tags` |
| refusal lists changes you did not make | bare check compared against the release *before* the last | name the baseline: `--against v<last-release>` |
| `refusing to sign` / `refusing to promote`, exit 3 | the tag's tree has no sign-off for its digest | merge the sign-off, cut the next release (see order above) |
| sign-off merged but still refused | trust inputs changed after you signed, or the sign-off landed after the tag | re-run from step 1 |
| `... release-control file(s) changed since the last release and no sign-off names anchors-sha256:<digest>` | `enforce` mode, and a file the check is made of changed | read it (`bun run trust:control-diff v<last-release>`), then `bun run trust:signoff <digest> --from v<last-release>` |
| `bootstrap: the baseline … predates the baseline-run check` | the previous release has no check that can judge this one | expected exactly once, in `record` mode; it records and passes |
| `enforcement needs a previous release whose own check judges this one … cut a release in record mode first` | `enforce` on a bootstrap run or a first release | cut a `record`-mode release first |

## Related

- Android: [android-release.md](android-release.md) · Desktop: [desktop-update-release.md](desktop-update-release.md) ·
  iOS: [../deployment/ios-distribution.md](../deployment/ios-distribution.md)
- Rollback of a bad client release: [rollback.md](rollback.md)
