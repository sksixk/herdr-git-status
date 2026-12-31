// Git status, split into the four places a file can sit on its way to
// the remote: untracked -> not yet staged -> staged -> committed, not pushed.
//
// Open it as a pane:  herdr-app do pane.split --direction right --mod git-status
// (or tab.new --mod git-status). It follows the focused pane's folder,
// or props().cwd / props().on when given.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, focused, exec, theme, props, watchFolder, checking, home } from "herdr";

// Reads only: no index refresh, no fsmonitor, no lock files.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

const EMPTY = () => ({ untracked: [], unstaged: [], staged: [], unpushed: [] });

const keyOf = (loc) => JSON.stringify([loc.on, loc.cwd]);

export default class GitStatus extends View {
  // Where to look: an explicit prop wins, then the focused pane's live folder,
  // then the focused terminal's, then the active space's folder. The machine is
  // the one owning the pane's tab, so remote panes run git there.
  //
  // When focus is on this mod pane itself its cwd is null, so remember the
  // last terminal pane seen (this.followedPane) and keep following *that*
  // pane's live folder — otherwise the fallback below would grab whichever
  // terminal happens to be first in the tab and the directory would jump
  // just by clicking the pane.
  locate() {
    const p = props() ?? {};
    if (p.cwd) return { cwd: p.cwd, on: p.on ?? null };
    const f = focused();
    const all = panes();
    const pane = f?.pane ? all.find((x) => x.pane === f.pane) ?? null : null;
    const tabId = pane?.tab ?? f?.tab ?? null;
    if (pane?.cwd) this.followedPane = pane.pane;
    const cwd = pane?.cwd
      || (this.followedPane ? all.find((x) => x.pane === this.followedPane)?.cwd : null)
      || (tabId ? all.find((x) => x.tab === tabId && x.cwd)?.cwd : null)
      || f?.cwd
      || spaces().find((s) => s.active)?.folder;
    const on = (tabId ? spaces().find((s) => s.tabs?.some((t) => t.id === tabId))?.machine : undefined)
      ?? (f?.terminal?.includes("/") ? f.terminal.split("/")[0] : null)
      ?? spaces().find((s) => s.active)?.machine ?? null;
    return { cwd, on };
  }

  init(_props, cx) {
    this.sections = EMPTY();
    this.branch = null; this.root = null; this.cwd = null; this.on = null;
    this.loading = false; this.busy = false; this.error = null;
    this.hasHead = false; this.upstream = null; this.unpushedCommits = []; this.noUpstream = false;
    this.remote = null; this.baseBranch = null; this.baseRef = null; this.baseHash = null; this.baseCache = {};
    this.pr = null; this.prError = false;
    this.contextKey = null; this.watchedRoot = null; this.followedPane = null;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(10000, (cx) => this.refresh(cx));
  }

  refresh(cx, fromRender = false) {
    const loc = this.locate();
    this.cwd = loc.cwd;
    const key = keyOf(loc);
    if (key !== this.contextKey) {
      this.contextKey = key; this.root = null; this.branch = null; this.error = null;
      this.sections = EMPTY(); this.hasHead = false; this.upstream = null; this.unpushedCommits = []; this.noUpstream = false; this.remote = null; this.baseBranch = null; this.baseRef = null; this.baseHash = null; this.pr = null; this.prError = false;
    }
    if (!loc.cwd || this.busy) return;
    this.busy = true; this.loading = true;
    if (!fromRender) cx.notify();
    const git = (args, cwd = loc.cwd) => exec("git", [...READ, ...args], { cwd, on: loc.on });
    cx.spawn(async (cx) => {
      try {
        const top = await git(["rev-parse", "--show-toplevel"]);
        if (keyOf(this.locate()) !== key) return;
        if (top.code !== 0) {
          this.root = null; this.sections = EMPTY(); this.error = "Not a git repository";
          return;
        }
        const root = top.stdout.trim();
        this.root = root; this.on = loc.on;
        if (!loc.on && this.watchedRoot !== root) {
          this.watchedRoot = root;
          cx.spawn(async (cx) => {
            try {
              for (;;) {
                const paths = await watchFolder(root);
                if (paths.length && this.root === root) this.refresh(cx);
              }
            } catch { /* folder gone or watch limit: the 10s poll still refreshes */ }
          });
        }
        const [status, branch, head] = await Promise.all([
          git(["status", "--porcelain=v1", "-z", "--no-renames", "--untracked-files=all"], root),
          git(["symbolic-ref", "--short", "-q", "HEAD"], root),
          git(["rev-parse", "--verify", "-q", "HEAD"], root),
        ]);
        if (keyOf(this.locate()) !== key) return;
        if (status.code !== 0) throw new Error(status.stderr.trim() || "git status failed");
        this.branch = branch.code === 0 ? branch.stdout.trim() || null : null;
        this.hasHead = head.code === 0;
        const sections = EMPTY();
        for (const entry of status.stdout.split("\0").filter(Boolean)) {
          const xy = entry.slice(0, 2), path = entry.slice(3);
          if (xy === "??") sections.untracked.push({ path });
          else {
            if (xy[0] !== " ") sections.staged.push({ path, badge: xy });
            if (xy[1] !== " ") sections.unstaged.push({ path, badge: xy });
          }
        }
        // The remote: `origin` when there is one, else the first configured.
        // `remote get-url` reads local config only — no network.
        const names = await git(["remote"], root);
        this.remote = null;
        if (names.code === 0 && names.stdout.trim()) {
          const list = names.stdout.split("\n").map((s) => s.trim()).filter(Boolean);
          const name = list.includes("origin") ? "origin" : list[0];
          const url = await git(["remote", "get-url", name], root);
          if (url.code === 0 && url.stdout.trim()) this.remote = { name, url: url.stdout.trim() };
        }
        // Base branch: where this branch branched from — the other branch
        // whose tip is the closest ancestor of HEAD. Fall back to the
        // remote's default branch when no other branch is an ancestor.
        this.baseBranch = null; this.baseRef = null;
        // On the remote's default branch itself there is no base: the
        // closest-ancestor heuristic would just pick the last branch
        // merged into it (e.g. `pr-line` on `main`).
        let defaultBranch = null;
        if (this.remote) {
          const sym = await git(["symbolic-ref", "--short", "-q", `refs/remotes/${this.remote.name}/HEAD`], root);
          if (sym.code === 0 && sym.stdout.trim()) defaultBranch = sym.stdout.trim().split("/").pop();
        }
        const isDefaultBranch = !!this.branch && this.branch === defaultBranch;
        if (this.hasHead && this.branch && !isDefaultBranch) {
          try {
            const refs = await git(["for-each-ref", "--format=%(refname)", "refs/heads/", "refs/remotes/"], root);
            let best = null;
            for (const ref of refs.stdout.split("\n").map((s) => s.trim()).filter(Boolean)) {
              const local = ref.startsWith("refs/heads/");
              const name = ref.replace(/^refs\/(heads|remotes)\//, "");
              if (name.endsWith("/HEAD")) continue; // the remote's HEAD symref
              const bare = local ? name : name.replace(/^[^/]+\//, "");
              if (bare === this.branch) continue; // this branch itself
              if ((await git(["merge-base", "--is-ancestor", ref, "HEAD"], root)).code !== 0) continue;
              const ahead = await git(["rev-list", "--count", `${ref}..HEAD`], root);
              const count = Number(ahead.stdout.trim()) || 0;
              if (!best || count < best.count || (count === best.count && local && !best.local)) {
                best = { count, local, ref, name };
              }
            }
            if (best) { this.baseBranch = best.name; this.baseRef = best.ref; }
          } catch { /* no base branch shown */ }
        }
        if (!this.baseBranch && this.remote && !isDefaultBranch) {
          try {
            const sym = await git(["symbolic-ref", "--short", "-q", `refs/remotes/${this.remote.name}/HEAD`], root);
            if (sym.code === 0 && sym.stdout.trim()) this.baseBranch = sym.stdout.trim().split("/").pop();
            else if (!(this.remote.url in this.baseCache) || Date.now() - this.baseCache[this.remote.url].at > 300000) {
              const ls = await git(["ls-remote", "--symref", this.remote.name, "HEAD"], root);
              const m = ls.code === 0 ? /^ref: refs\/(?:heads\/|remotes\/[^/]+\/)?([^/\s]+)\s+HEAD$/m.exec(ls.stdout) : null;
              this.baseBranch = m ? m[1] : null;
              if (this.baseBranch) this.baseCache[this.remote.url] = { value: this.baseBranch, at: Date.now() };
            } else this.baseBranch = this.baseCache[this.remote.url].value;
            if (this.baseBranch) {
              for (const cand of [`${this.remote.name}/${this.baseBranch}`, this.baseBranch]) {
                if ((await git(["rev-parse", "--verify", "-q", cand], root)).code === 0) { this.baseRef = cand; break; }
              }
            }
          } catch { /* offline or no HEAD: no base branch shown */ }
        }
        // The base branch tip's short hash, shown next to "Base:".
        this.baseHash = null;
        if (this.baseRef) {
          const h = await git(["rev-parse", "--short", this.baseRef], root);
          if (h.code === 0 && h.stdout.trim()) this.baseHash = h.stdout.trim();
        }
        // Committed but not yet pushed: commits HEAD has that its upstream lacks.
        // With no upstream, scope to this branch only: commits the base branch
        // doesn't have. With no base either, every commit counts.
        const upstream = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], root);
        this.upstream = upstream.code === 0 ? upstream.stdout.trim() || null : null;
        this.noUpstream = !this.upstream;
        this.unpushedCommits = [];
        sections.unpushed = [];
        if (this.hasHead) {
          const range = this.upstream ? `${this.upstream}..HEAD` : this.baseRef ? `${this.baseRef}..HEAD` : "HEAD";
          const [log, files] = await Promise.all([
            git(["log", "--no-renames", "--pretty=format:%h%x09%s", range], root),
            git(["log", "--no-renames", "--pretty=format:", "--name-only", range], root),
          ]);
          if (log.code === 0 && files.code === 0) {
            this.unpushedCommits = log.stdout.split("\n").filter(Boolean).map((line) => {
              const [hash, ...rest] = line.split("\t");
              return { hash, subject: rest.join("\t") };
            });
            const seen = new Set();
            for (const line of files.stdout.split("\n")) {
              if (line && !seen.has(line)) { seen.add(line); sections.unpushed.push({ path: line }); }
            }
          }
        }
        // PR for the current branch, via `gh`. Loud on failure: any
        // problem determining the PR shows "Error getting PR link".
        this.pr = null; this.prError = false;
        if (this.branch && this.remote) {
          try {
            const prRes = await exec("gh",
              ["pr", "list", "--head", this.branch, "--state", "open",
               "--json", "number,title,url,baseRefName", "--limit", "1"],
              { cwd: root, on: loc.on, timeout: 10000 });
            if (keyOf(this.locate()) !== key) return;
            if (prRes.code !== 0) throw new Error(prRes.stderr.trim() || "gh pr list failed");
            const parsed = JSON.parse(prRes.stdout);
            if (!Array.isArray(parsed)) throw new Error("unexpected gh output");
            const first = parsed[0] ?? null;
            if (first && (typeof first.url !== "string" || !/^https?:\/\//.test(first.url))) throw new Error("PR has no usable URL");
            this.pr = first ? { number: first.number, title: first.title, url: first.url, baseRefName: first.baseRefName } : null;
          } catch {
            this.pr = null; this.prError = true;
          }
        }
        if (keyOf(this.locate()) !== key) return;
        this.sections = sections; this.error = null;
      } catch (e) {
        if (keyOf(this.locate()) === key) this.error = String(e);
      } finally {
        this.busy = false; this.loading = false;
        cx.notify();
      }
    });
  }

  // One section: header with count, then rows, then an honest empty state.
  section(title, files, color, empty, t, cx) {
    const children = [
      h_flex().h(28).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().text_size(12).font_semibold().text_color(t.foreground).child(title))
        .child(div().px(5).py(1).rounded(4).border_1().border_color(t.border).text_size(10).text_color(t.muted)
          .child(String(files.length))),
    ];
    if (!files.length) {
      children.push(div().px(12).py(6).text_size(12).text_color(t.dim).child(empty));
    } else {
      for (const file of files) {
        const parts = file.path.split("/"), name = parts.pop();
        children.push(
          h_flex().h(28).flex_none().px(12).gap(8).items_center().hover((s) => s.bg(t.hover))
            .child(div().w(22).flex_none().text_size(11).text_color(color).child(file.badge ?? "●"))
            .child(h_flex().flex_1().min_w(0)
              .child(div().text_color(t.dim).truncate().child(parts.length ? parts.join("/") + "/" : ""))
              .child(div().max_w(320).min_w(0).truncate().text_color(t.foreground).child(name)))
        );
      }
    }
    return v_flex().flex_none().children(children);
  }

  render(cx) {
    if (keyOf(this.locate()) !== this.contextKey && !this.busy) this.refresh(cx, true);
    const t = theme();
    const h = home();
    const cwdDisplay = this.cwd ? (this.cwd === h ? "~" : this.cwd.startsWith(h + "/") ? "~" + this.cwd.slice(h.length) : this.cwd) : null;
    const unpushedEmpty = !this.hasHead
      ? "No commits yet — commit first, then this lists what's waiting to push."
      : this.unpushedCommits.length === 0
        ? (this.noUpstream && this.baseRef ? "No commits unique to this branch yet." : "Up to date with upstream.")
        : "No files in unpushed commits.";
    const body = [
      this.section("Untracked", this.sections.untracked, t.ansi1,
        "Clean — nothing untracked.", t, cx),
      this.section("Not yet staged", this.sections.unstaged, t.blocked,
        "Clean — no changes waiting to be staged.", t, cx),
      this.section("Staged, not committed", this.sections.staged, t.ansi2,
        "Nothing staged.", t, cx),
      this.section("Committed, not pushed", this.sections.unpushed, t.accent,
        unpushedEmpty, t, cx),
    ];
    const noUpstreamNote = this.noUpstream
      ? (this.baseRef
          ? `No upstream yet — showing commits unique to this branch (vs ${this.baseBranch}). Push once with: git push -u ${this.remote?.name ?? "origin"} ${this.branch ?? "HEAD"}`
          : this.remote
            ? `No upstream yet — all commits are unpushed. Push once with: git push -u ${this.remote.name} ${this.branch ?? "HEAD"}`
            : `No remote configured — add one with: git remote add origin <url>, then git push -u origin ${this.branch ?? "HEAD"}`)
      : null;
    if (noUpstreamNote) {
      body.push(v_flex().flex_none().px(12).py(6)
        .child(div().text_size(11).text_color(t.dim).child(noUpstreamNote)));
    }
    return v_flex().id("git-status").size_full().min_h(0).overflow_hidden()
      .text_color(t.foreground).text_size(13)
      .child(h_flex().h(38).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Git Status"))
        .child(div().flex_1())
        .when(this.loading, (e) => e.child(div().text_size(11).text_color(t.dim).child("Loading...")))
        .child(div().id("git-status-refresh").px(6).rounded(4).text_size(14).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.refresh(cx)).child("↻")))
      .when(this.branch || this.cwd || this.remote || (this.baseBranch && this.baseBranch !== this.branch) || this.pr || this.prError, (e) => e.child(v_flex().flex_none().border_b(1).border_color(t.border)
        .when(this.branch, (e) => e.child(h_flex().h(22).px(12).gap(4).items_center().text_size(11).text_color(t.dim)
          .child(div().font_semibold().text_color(t.accent).child("Branch:"))
          .child(div().flex_1().min_w(0).text_ellipsis_start().child(this.branch))))
        .when(this.cwd, (e) => e.child(h_flex().h(22).px(12).gap(4).items_center().text_size(11).text_color(t.dim)
          .child(div().font_semibold().text_color(t.accent).child("CWD:"))
          .child(div().flex_1().min_w(0).text_ellipsis_start().child(cwdDisplay))))
        .when(this.remote && this.upstream, (e) => e.child(h_flex().h(26).px(12).gap(4).items_center().text_size(11).text_color(t.dim)
          .child(div().font_semibold().text_color(t.accent).child(`${this.remote.name.charAt(0).toUpperCase()}${this.remote.name.slice(1)}:`))
          .when(this.upstream, (e) => e.child(div().flex_none().child(`↑ ${this.upstream}`)))))
        .when(this.baseBranch && this.baseBranch !== this.branch, (e) => e.child(h_flex().h(22).px(12).gap(4).items_center()
          .text_size(11).text_color(t.dim)
          .child(div().font_semibold().text_color(t.accent).child("Base:"))
          .child(div().child(this.baseHash ? `${this.baseBranch} (${this.baseHash})` : this.baseBranch))))
        .when(this.pr || this.prError, (e) => e.child(h_flex().h(22).px(12).gap(4).items_center()
          .text_size(11).text_color(t.dim)
          .child(div().font_semibold().text_color(t.accent).child("PR:"))
          .when(this.prError, (e) => e.child(div().text_size(11).text_color(t.ansi1).child("Error getting PR link")))
          .when(this.pr, (e) => e.child(div().id("git-status-pr").cursor_pointer()
            .on_click((_e, cx) => { cx.spawn(async () => {
              try {
                // No -n: that forces a fresh browser instance. Without it,
                // `open` hands the URL to the already-running browser.
                const res = await exec("open", [this.pr.url]);
                if (res.code !== 0) cx.open_url(this.pr.url);
              } catch { cx.open_url(this.pr.url); }
            }); })
            .flex_1().min_w(0).text_size(11).text_color(t.accent).underline().truncate()
            .child(`#${this.pr.number}`)))))))
      .child(div().flex_1().min_h(0).overflow_y_scroll()
        .when(this.error, (e) => e.child(div().px(12).py(8).text_size(12).text_color(t.ansi1).child(this.error)))
        .when(!this.error, (e) => e.children(body)));
  }
}
