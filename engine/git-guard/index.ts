// Trusted plugin shipped with docs-sentinel and loaded from the isolated config setup writes.
// OpenCode 2.6.4's grep/glob apply permission rules to the search pattern, not the search path, so
// `grep path:.git` can return .git/config even when read/edit under .git are denied. This hook runs
// before the five file tools and refuses a call whose path (or glob path-pattern/filter) can reach
// a `.git` directory. It needs no imports and reads nothing from the repository.

const hasGitSegment = (value: string) =>
  value.replace(/\\/g, "/").split("/").some((part) => part.toLowerCase() === ".git")

// Relative paths resolve from the repository root (the server's cwd); joining keeps `a/../.git` visible.
const resolvesUnderGit = (value: string) => hasGitSegment(value.startsWith("/") ? value : `${process.cwd()}/${value}`)

export default {
  id: "docs-sentinel.git-guard",
  async setup(ctx: any) {
    await ctx.tool.hook("execute.before", (event: any) => {
      const name = event?.tool
      if (name !== "read" && name !== "edit" && name !== "write" && name !== "grep" && name !== "glob") return
      const input = event?.input ?? {}
      if (typeof input.path === "string" && input.path !== "" && resolvesUnderGit(input.path)) {
        throw new Error("docs-sentinel: access to .git is not allowed")
      }
      // grep's `pattern` is a content regex, not a path; its `include` is a file glob. glob's `pattern` is a path glob.
      const pathPatterns = name === "glob" ? [input.pattern] : name === "grep" ? [input.include] : []
      for (const value of pathPatterns) {
        if (typeof value === "string" && hasGitSegment(value)) {
          throw new Error("docs-sentinel: searches inside .git are not allowed")
        }
      }
    })
  },
}
