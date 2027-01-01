import { execFileSync } from "child_process"
import fs from "fs"
import os from "os"
import path from "path"
import rimraf from "rimraf"
import { ChangeType, needsBuild } from "../src/build"
import { cache } from "../src/git"
import { HASH_FILE } from "../src/options"
import { getWorkspace } from "../src/workspace"

jest.setTimeout(30000)

let tmpDir: string | undefined

type PackageDef = {
  name: string
  scripts: Record<string, string>
  dependencies?: string[]
}

function runGit(cwd: string, args: string[]) {
  execFileSync("git", args, { cwd, stdio: "ignore" })
}

function writeJson(file: string, value: Record<string, unknown>) {
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, JSON.stringify(value, undefined, 2))
}

async function setupRepo(defs: PackageDef[]) {
  const repoRoot = fs.mkdtempSync(path.join(os.tmpdir(), "ultra-runner-build-"))
  tmpDir = repoRoot
  cache.clear()
  writeJson(path.join(repoRoot, "package.json"), {
    name: "root",
    private: true,
    workspaces: ["packages/*"],
  })
  const roots: Record<string, string> = {}
  defs.forEach((def) => {
    const dir = path.join(repoRoot, "packages", def.name)
    roots[def.name] = dir
    const dependencies: Record<string, string> = {}
    const depNames = def.dependencies || []
    depNames.forEach((dep) => {
      dependencies[dep] = "*"
    })
    const pkg: Record<string, unknown> = {
      name: def.name,
      version: "1.0.0",
      scripts: def.scripts,
    }
    if (Object.keys(dependencies).length) pkg.dependencies = dependencies
    writeJson(path.join(dir, "package.json"), pkg)
  })
  runGit(repoRoot, ["init"])
  runGit(repoRoot, ["config", "user.email", "test@example.com"])
  runGit(repoRoot, ["config", "user.name", "Test"])
  runGit(repoRoot, ["add", "."])
  runGit(repoRoot, ["commit", "-m", "init"])
  const workspace = await getWorkspace({ cwd: repoRoot })
  if (!workspace) throw new Error("Could not create workspace")
  return { roots, workspace }
}

afterEach(() => {
  cache.clear()
  if (tmpDir) {
    rimraf.sync(tmpDir)
    tmpDir = undefined
  }
})

test("does not invalidate cache for dependency without build script", async () => {
  const { roots, workspace } = await setupRepo([
    { name: "dep", scripts: { lint: "echo lint" } },
    {
      name: "consumer",
      scripts: { build: "echo build" },
      dependencies: ["dep"],
    },
  ])
  const first = await needsBuild(roots["consumer"], workspace)
  expect(first).toBeDefined()
  if (!first) throw new Error("Expected first build")
  await first.onBuild()
  const second = await needsBuild(roots["consumer"], workspace)
  expect(second).toBeUndefined()
})

test("invalidates cache for dependency with build script", async () => {
  const { roots, workspace } = await setupRepo([
    { name: "dep", scripts: { build: "echo build" } },
    {
      name: "consumer",
      scripts: { build: "echo build" },
      dependencies: ["dep"],
    },
  ])
  const depRoot = roots["dep"]
  const consumerRoot = roots["consumer"]

  const first = await needsBuild(consumerRoot, workspace)
  expect(first).toBeDefined()
  if (!first) throw new Error("Expected first build")
  await first.onBuild()

  const second = await needsBuild(consumerRoot, workspace)
  expect(second).toBeDefined()
  if (!second) throw new Error("Expected second build")
  expect(second.changes).toContainEqual({
    file: "dep",
    type: ChangeType.added,
  })
  await second.onBuild()

  fs.writeFileSync(path.join(depRoot, HASH_FILE), "{}")
  cache.clear()

  const third = await needsBuild(consumerRoot, workspace)
  expect(third).toBeDefined()
  if (!third) throw new Error("Expected third build")
  await third.onBuild()
  expect(await needsBuild(consumerRoot, workspace)).toBeUndefined()

  const depCacheFile = path.join(depRoot, HASH_FILE)
  const newer = new Date(Date.now() + 10000)
  fs.utimesSync(depCacheFile, newer, newer)

  const fifth = await needsBuild(consumerRoot, workspace)
  expect(fifth).toBeDefined()
  if (!fifth) throw new Error("Expected fifth build")
  expect(fifth.changes).toContainEqual({
    file: "dep",
    type: ChangeType.modified,
  })
})

test("uses custom buildCmd for dependency cache checks", async () => {
  const { roots, workspace } = await setupRepo([
    { name: "buildonly", scripts: { build: "echo build" } },
    { name: "compiledep", scripts: { compile: "echo compile" } },
    {
      name: "consumer",
      scripts: { compile: "echo compile" },
      dependencies: ["buildonly", "compiledep"],
    },
  ])
  const consumerRoot = roots["consumer"]

  const first = await needsBuild(consumerRoot, workspace, false, "compile")
  expect(first).toBeDefined()
  if (!first) throw new Error("Expected first build")
  await first.onBuild()

  const second = await needsBuild(consumerRoot, workspace, false, "compile")
  expect(second).toBeDefined()
  if (!second) throw new Error("Expected second build")
  const changedFiles = second.changes.map((change) => change.file)
  expect(changedFiles).toContain("compiledep")
  expect(changedFiles).not.toContain("buildonly")
  await second.onBuild()

  fs.writeFileSync(path.join(roots["compiledep"], HASH_FILE), "{}")
  cache.clear()

  const third = await needsBuild(consumerRoot, workspace, false, "compile")
  expect(third).toBeDefined()
  if (!third) throw new Error("Expected third build")
  await third.onBuild()
  expect(
    await needsBuild(consumerRoot, workspace, false, "compile")
  ).toBeUndefined()
})
