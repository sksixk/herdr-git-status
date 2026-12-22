// Git status, split into the four places a file can sit on its way to
// the remote: untracked -> not yet staged -> staged -> committed, not pushed.
//
// Open it as a pane:  herdr-app do pane.split --direction right --mod git-status
// (or tab.new --mod git-status). It follows the focused pane's folder,
// or props().cwd / props().on when given.

import { View, div } from "gpui-kit";
import { v_flex, h_flex } from "gpui-base";
import { spaces, panes, focused, exec, theme, props, window, watchFolder, checking } from "herdr";

// Reads only: no index refresh, no fsmonitor, no lock files.
const READ = ["--no-optional-locks", "-c", "core.fsmonitor=false", "-c", "diff.autoRefreshIndex=false"];

const EMPTY = () => ({ untracked: [], unstaged: [], staged: [], unpushed: [] });

// Where to look: an explicit prop wins, then the focused pane's live folder,
// then the focused terminal's, then the active space's folder. The machine is
// the one owning the pane's tab, so remote panes run git there.
function locate() {
  const p = props() ?? {};
  if (p.cwd) return { cwd: p.cwd, on: p.on ?? null };
  const f = focused();
  const all = panes();
  const pane = f?.pane ? all.find((x) => x.pane === f.pane) ?? null : null;
  const tabId = pane?.tab ?? f?.tab ?? null;
  // This pane is a mod pane: its own cwd is null. Take the live folder from a
  // terminal pane in the same tab (the pane this one was split from).
  const cwd = pane?.cwd
    || (tabId ? all.find((x) => x.tab === tabId && x.cwd)?.cwd : null)
    || f?.cwd
    || spaces().find((s) => s.active)?.folder;
  const on = (tabId ? spaces().find((s) => s.tabs?.some((t) => t.id === tabId))?.machine : undefined)
    ?? (f?.terminal?.includes("/") ? f.terminal.split("/")[0] : null)
    ?? spaces().find((s) => s.active)?.machine ?? null;
  return { cwd, on };
}
const keyOf = (loc) => JSON.stringify([loc.on, loc.cwd]);

export default class GitStatus extends View {
  init(_props, cx) {
    this.sections = EMPTY();
    this.branch = null; this.root = null; this.on = null;
    this.loading = false; this.busy = false; this.error = null;
    this.hasHead = false; this.upstream = null; this.unpushedCommits = []; this.noUpstream = false;
    this.remote = null;
    this.contextKey = null; this.watchedRoot = null;
    if (checking()) return;
    this.refresh(cx);
    cx.timer.every(10000, (cx) => { if (window()?.active !== false) this.refresh(cx); });
  }

  refresh(cx) {
    const loc = locate();
    const key = keyOf(loc);
    if (key !== this.contextKey) {
      this.contextKey = key; this.root = null; this.branch = null; this.error = null;
      this.sections = EMPTY(); this.hasHead = false; this.upstream = null; this.unpushedCommits = []; this.noUpstream = false; this.remote = null;
    }
    if (!loc.cwd || this.busy) return;
    this.busy = true;
    const git = (args, cwd = loc.cwd) => exec("git", [...READ, ...args], { cwd, on: loc.on });
    cx.spawn(async (cx) => {
      try {
        const top = await git(["rev-parse", "--show-toplevel"]);
        if (keyOf(locate()) !== key) return;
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
        if (keyOf(locate()) !== key) return;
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
        // Committed but not yet pushed: commits HEAD has that its upstream lacks.
        // With no upstream at all, every commit is unpushed by definition.
        const upstream = await git(["rev-parse", "--abbrev-ref", "--symbolic-full-name", "@{upstream}"], root);
        this.upstream = upstream.code === 0 ? upstream.stdout.trim() || null : null;
        this.noUpstream = !this.upstream;
        this.unpushedCommits = [];
        sections.unpushed = [];
        if (this.hasHead) {
          const range = this.upstream ? `${this.upstream}..HEAD` : "HEAD";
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
        if (keyOf(locate()) !== key) return;
        this.sections = sections; this.error = null;
      } catch (e) {
        if (keyOf(locate()) === key) this.error = String(e);
      } finally {
        this.busy = false;
        cx.notify();
      }
    });
  }

  // One section: header with count, then rows, then an honest empty state.
  section(title, files, color, empty, t, cx) {
    const children = [
      h_flex().h(28).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().w(8).h(8).rounded(4).bg(color))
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
    if (keyOf(locate()) !== this.contextKey && !this.busy) this.refresh(cx);
    const t = theme();
    const rootName = this.root ? this.root.replace(/\/+$/, "").split("/").pop() : null;
    const unpushedEmpty = !this.hasHead
      ? "No commits yet — commit first, then this lists what's waiting to push."
      : this.unpushedCommits.length === 0
        ? "Up to date with upstream."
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
      ? (this.remote
          ? `No upstream yet — all commits are unpushed. Push once with: git push -u ${this.remote.name} ${this.branch ?? "HEAD"}`
          : `No remote configured — add one with: git remote add origin <url>, then git push -u origin ${this.branch ?? "HEAD"}`)
      : null;
    if (this.unpushedCommits.length) {
      body.push(v_flex().flex_none().px(12).py(6).gap(1)
        .when(noUpstreamNote, (e) => e.child(div().text_size(11).text_color(t.dim).child(noUpstreamNote)))
        .child(div().text_size(11).text_color(t.dim).child("Commits:"))
        .children(this.unpushedCommits.map((c) => h_flex().gap(8)
          .child(div().text_size(11).text_color(t.dim).child(c.hash))
          .child(div().flex_1().min_w(0).truncate().text_size(12).text_color(t.muted).child(c.subject)))));
    }
    return v_flex().id("git-status").size_full().min_h(0).overflow_hidden()
      .text_color(t.foreground).text_size(13)
      .child(h_flex().h(38).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .child(div().font_semibold().child("Git Status"))
        .when(this.branch, (e) => e.child(div().px(6).py(1).rounded(4).bg(t.raised).text_size(11).text_color(t.accent).child(this.branch)))
        .when(rootName, (e) => e.child(div().text_size(11).text_color(t.dim).child(rootName)))
        .child(div().flex_1())
        .when(this.loading, (e) => e.child(div().text_size(11).text_color(t.dim).child("Loading…")))
        .child(div().id("git-status-refresh").px(6).rounded(4).text_size(14).cursor_pointer().hover((s) => s.bg(t.hover))
          .on_click((_e, cx) => this.refresh(cx)).child("↻")))
      .child(h_flex().h(26).flex_none().px(12).gap(8).items_center().border_b(1).border_color(t.border)
        .text_size(11).text_color(t.dim)
        .when(this.remote, (e) => e.child(div().font_semibold().text_color(t.accent).child(this.remote.name)))
        .when(this.remote, (e) => e.child(div().flex_1().min_w(0).truncate().child(this.remote.url)))
        .when(!this.remote, (e) => e.child(div().flex_1().min_w(0).truncate().child("No remote configured")))
        .when(this.upstream, (e) => e.child(div().flex_none().child(`↑ ${this.upstream}`))))
      .child(div().flex_1().min_h(0).overflow_y_scroll()
        .when(this.error, (e) => e.child(div().px(12).py(8).text_size(12).text_color(t.ansi1).child(this.error)))
        .when(!this.error && !this.loading, (e) => e.children(body)));
  }
}
