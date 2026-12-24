# Deployment and security

How code gets from a branch to a user's machine, and where the trust boundaries sit once it
runs. ampline-claude has no server, so "deployment" means a package on npm. The realistic risks
are a broken or tampered tarball, a hostile repo or payload that reaches the terminal, and
anything that could make a statusline read a secret or reach the network. The full policy is in
[`../SECURITY.md`](../SECURITY.md). This shows the mechanism behind it.

## Branch to user

```mermaid
flowchart TB
    dev["Branch on a<br/>developer machine"] -->|"git push"| gh["GitHub"]
    gh -->|"pull_request, and push to main"| ci

    subgraph ci["CI: .github/workflows/ci.yml · permissions: contents read"]
        direction LR
        test["<b>test</b> job<br/>ubuntu, macos, windows · Node 24<br/>syntax-check, then fixture tests"]
        pack["<b>pack</b> job<br/>ubuntu, macos, windows<br/>verify-pack, npm pack,<br/>global install, --version"]
    end

    ci --> gate{"Branch protection on main<br/>PR required,<br/>test and pack green on all 3 OSes"}
    gate -->|"blocked"| dev
    gate -->|"merged"| main["main"]

    main --> maint["Maintainer machine<br/>npm publish"]
    maint --> pre["prepublishOnly<br/>syntax-check, test, verify-pack"]
    pre --> tar["Tarball<br/>package.json files allowlist:<br/>bin, lib, .amplinerc.json.example,<br/>README.md, LICENSE"]
    tar --> npm[("📦 npm registry")]
    npm -->|"npx ampline-claude --install"| user(["User machine"])

    style ci fill:transparent,stroke:#2E7D32,stroke-width:2px
    style gate fill:transparent,stroke:#BB0000,stroke-width:2px
    style tar fill:transparent,stroke:#BB0000,stroke-width:2px
```

**CI is a merge gate, not a deploy.** No workflow publishes anything. Publishing is a manual
`npm publish` from the maintainer's machine, and `prepublishOnly` runs the same syntax check,
fixture tests, and tarball check first. Branch protection itself is a GitHub repository
setting, so it is not visible in the repo files. The diagram shows it as configured.

**Why the `pack` job installs the real tarball.** A file-list check cannot see file contents.
v0.2.0 shipped with a CRLF shebang (`#!/usr/bin/env node` followed by a carriage return) that
broke `npx` on every non-Windows machine, and no check caught it because the fixture tests call
the binary through `node` and skip the shebang. Three things close that gap now.
`.gitattributes` forces LF line endings, `scripts/verify-pack.js` fails on any CR byte in the
entry file and checks the exact shebang line, and the `pack` job runs `npm pack`, installs the
tarball globally, and runs `ampline-claude --version` through the real shim. See D18 in
[`../DECISIONS.md`](../DECISIONS.md).

**What `scripts/verify-pack.js` asserts.** It runs `npm pack --dry-run --json` and fails unless
`bin/`, `lib/`, `README.md`, `LICENSE`, `.amplinerc.json.example`, and `package.json` are present
and `test/`, `scripts/`, `.github/`, any other `.md` file, and any implementation-plan file are
absent. `diagrams/` is not in the allowlist, so these files never ship.

**Actions are referenced by version tag** (`actions/checkout@v7`, `actions/setup-node@v7`), not by
commit SHA. The workflow uses no secrets and has read-only repository permissions, so a
compromised action would have no token to misuse beyond reading the repo.

## What runs on the user's machine

```mermaid
flowchart LR
    subgraph foreign["Untrusted input"]
        direction TB
        payload["stdin payload<br/>model name, repo name, pr.url,<br/>pr.review_state, subagent labels"]
        repo["Repo content<br/>.git/HEAD branch name, .git/config,<br/>.amplinerc.json found by walking up"]
        todos["Todo files<br/>text authored by the model"]
    end

    subgraph controls["Controls before stdout"]
        direction TB
        san["<b>sanitize()</b><br/>strips C0 and C1 controls,<br/>line separators, bidi overrides,<br/>zero-width and tag characters"]
        link["<b>safeLinkUrl()</b><br/>https only, printable ASCII,<br/>2048 chars max, no credentials"]
        own["Own-property lookup<br/>review_state, exact match on pr.kind"]
        gitscan["<b>Repo-config scan</b><br/>skip git status if the repo's own config<br/>has a filter, include or includeIf"]
        gitcall["<b>Constrained git call</b><br/>-c core.fsmonitor= · --no-optional-locks<br/>started at the scanned .git entry · --ignore-submodules=dirty<br/>400ms timeout · no shell"]
        cfgval["Config validation<br/>segment allowlist, length caps,<br/>bounded regular-file reads"]
    end

    out(["stdout<br/>to Claude Code"])

    payload --> san
    payload --> link
    payload --> own
    repo --> san
    repo --> gitscan
    gitscan -->|"clean config only"| gitcall
    repo --> cfgval
    todos --> san
    san --> out
    link --> out
    own --> out
    gitcall -->|"two counts and a boolean,<br/>never git's text"| out
    cfgval --> out

    style foreign fill:transparent,stroke:#BB0000,stroke-width:2px,stroke-dasharray: 4 3
    style controls fill:transparent,stroke:#2E7D32,stroke-width:2px
```

## The controls, and what each one stops

| Control | Where | Stops |
| --- | --- | --- |
| `sanitize()` | applied to branch name, repo name, directory name, todo text, subagent label and description, model name (including the subagent row's model id), and the config `separator` | Terminal escape sequences, bidirectional overrides that reorder the rest of the line, and zero-width or tag characters that blank or hide text (D43), all smuggled in through text the user did not write. A committed `.amplinerc.json` loads automatically, so an unsanitized `separator` was a live OSC 8 injection (D19) |
| `safeLinkUrl()` in `lib/segments/pr.js` | `pr.url` before it goes inside an OSC 8 hyperlink | A BEL or ESC in a URL ending the link early and injecting more. Only a plain `https` URL with no credentials becomes a link, and the parsed `href` is emitted, not the raw string (D38) |
| `Object.hasOwn` lookup, exact `pr.kind` match | `review_state` color table, subagent `status` color table, `!N` versus `#N` label | `review_state: "constructor"` or `status: "constructor"` printing function source. The `kind` string itself is never interpolated (D38, D41) |
| Type and range checks | `repo.name` and `display_name` must be strings, a non-string `current_dir` falls back to `cwd`, cost must be in 0 to 1e9 and line counts non-negative integers | A sanitized `String({})` is still `[object Object]`, and a bare finite number printed as `1e+21`, `$-5.00` or `+-3` (D42) |
| Repo-local config scan (`repoConfigIsTrusted`) | before the `git status` call; reads `config` and `config.worktree` of the gitdir, plus the common directory's for a linked worktree | A repository's own config naming a content filter driver (`[filter ...]`) or an `include`/`includeIf` file, which `git status` would honor. The call is skipped: the branch still shows, with no ahead/behind/dirty marker and no cache entry. Unreadable or malformed config, a `commondir` or `.git` file with odd whitespace, and a bare-looking directory on the way up also skip it. A partial clone is a normal repository and is not skipped. Global and system config are not scanned, and the rest of a repository's own config is trusted as when you run git there yourself (D20 follow-up). A narrowing, not a sandbox |
| `-c core.fsmonitor=` | the one `execFileSync('git', ...)` call | A repo's `.git/config` naming an fsmonitor hook command that git would run on every render. This overrides fsmonitor only (D20) |
| `--no-optional-locks` | the same call | A real defense, not only a courtesy: without it `git status` refreshes and writes the index, and a repository-local post-index-change hook can run. It also stops contending for the index lock with the user's own git commands |
| cwd = the real path of the work tree holding the scanned `.git` entry, `GIT_CEILING_DIRECTORIES` = that real path's parent, `GIT_NO_LAZY_FETCH=1`, `-c safe.bareRepository=explicit` | the same call | Git's discovery starting somewhere other than the entry whose config was scanned, or climbing past it into a repository that was never scanned (for example when a `.git` directory fails git's own `is_git_directory` check). Git is started in the scanned work tree by its real path, so a work tree reached through a symlink or junction is handled, and the ceiling makes a rejected entry fail instead of climb; the call is skipped if the real path cannot be resolved. Git keeps its own ownership (`safe.directory`) check, which is why `--git-dir` and `--work-tree` are deliberately not used. ampline's reading of `.git` files and `commondir` is stricter than git's and resolved by real path, and it mirrors `is_git_directory` (HEAD read untrimmed, `objects/` and `refs/` searchable), skipping the call when those checks fail; the mirror is not complete, and the ceiling at the real path backstops any gap in it. This reduces, and does not eliminate, what git can be made to do; it is not a sandbox. The call is also skipped when the parent of the real path contains the path-list separator (`:` on POSIX, `;` on Windows). Older git: before 2.39.4/2.45.1 (depending on the release series) `GIT_NO_LAZY_FETCH` is ignored, so a lazy fetch can run the transport the repository's own config names, and before 2.38 `safe.bareRepository` is ignored (D20 follow-up) |
| `--ignore-submodules=dirty` | the same call | `git status` recursing into submodules, whose own config is never scanned. Trade-off: a dirty submodule work tree no longer sets the dirty marker; a moved submodule commit still does |
| 400ms timeout, argv array, stderr ignored | the same call | A slow or hung `git` blocking a render. There is no shell, so no argument is parsed as a command line |
| Config validation | `lib/config.js` | A config file naming unknown segments or nonsense numbers. Config is data only, with no path or command keys. The separator is at most 16 code points and the two length settings clamp at 200, with a value under 5 or a non-number falling back to the default (D48) |
| Bounded, regular-file-only reads (`lib/safeRead.js`) | `.amplinerc.json`, the `.git` file and `HEAD` (64 KB), the repository's own git config (256 KB), stdin (8 Mi characters, 8,388,608: past that nothing renders and the exit code stays 0) | A checkout shipping a symlink to a device or a FIFO, or a huge file, so that a render hangs or floods. The config and git searches each check at most 30 directories (D48) |
| `stripAnsi()` | width math in `lib/layout.js`, and the whole line when `config.color` is `false` | Wrong wrapping from escape bytes, and any escape (including a link) when color is off. It is not the injection defense on the default path, `sanitize()` is |
| `NO_COLOR` | `lib/colors.js`, and `lib/segments/pr.js` for links | Color and hyperlink escapes when the user asked for plain text |

## Absent by design

| Rule | What it means in the code |
| --- | --- |
| No network | No HTTP, socket, or DNS module is required anywhere in `bin/` or `lib/`. See [`c4-context.md`](c4-context.md) |
| No credential reads | The only environment variables the code reads directly are `NO_COLOR`, `CLAUDE_CONFIG_DIR`, and `COLUMNS`. `os.homedir()` also resolves the home directory from `HOME` or `USERPROFILE` |
| No runtime dependencies | `package.json` has no `dependencies` field, so `npx` fetches one package and there is no transitive supply chain |
| Writes stay under the Claude config directory | `~/.claude` or the `CLAUDE_CONFIG_DIR` override holds `settings.json` and its backups, the installed runtime, and the cache. See [`install-flow.md`](install-flow.md) |
| stdout is the product, stderr is debug only | The one exception is a one-line install hint on genuinely empty stdin, which never happens during a real render |

## Known gap

The `git` call is the only one with a real timeout. The synchronous file reads in `lib/cache.js`
and `lib/segments/task.js` have no ceiling, so a network-mounted `~/.claude` could stall a
render for as long as that I/O takes. [`../CLAUDE.md`](../CLAUDE.md) records this as unaddressed.
See [`cache-tiers.md`](cache-tiers.md) for where those reads happen.

## Reporting

Only the latest published version is supported. Vulnerabilities go through GitHub's private
vulnerability reporting, never a public issue. In scope: reading a credential, making a network
call, writing outside the Claude config directory, executing unintended code, and injecting
terminal control sequences from untrusted input. Problems in Claude Code, `git`, or the `gh`
CLI are out of scope. See [`../SECURITY.md`](../SECURITY.md).

---
_Last updated: 2026-12-23 · reflects v1.0.2_
