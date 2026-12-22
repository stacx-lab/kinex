import { linkSync, lstatSync, mkdirSync, readFileSync, readlinkSync, renameSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import path from "node:path"
import { lock } from "proper-lockfile"
import { NamedError } from "@kinex/core/util/error"
import { shortID } from "@kinex/core/util/id"

// Pi-created child sessions use agentDir/auth.json. Keep the credentials in
// Kinex data storage, but use this same entrypoint (and lock path) in the host.
export async function prepareAuthPath(agent: string, state: string, campaign = false): Promise<string> {
  const auth = await linkAuth(agent, state, false)
  if (campaign) await linkAuth(state, path.join(state, "credentials"), true)
  return auth
}

// Campaigns share only the directory containing the real file and Pi's adjacent
// lock. Keep both existing entry points and the original credential inode.
async function linkAuth(agent: string, state: string, move: boolean): Promise<string> {
  const auth = path.resolve(agent, "auth.json")
  const target = path.resolve(state, "auth.json")
  if (auth === target) return auth
  const linked = () => lstatSync(auth, { throwIfNoEntry: false })?.isSymbolicLink()
    && path.resolve(path.dirname(auth), readlinkSync(auth)) === target
  mkdirSync(path.dirname(auth), { recursive: true, mode: 0o700 })
  mkdirSync(path.dirname(target), { recursive: true, mode: 0o700 })
  if (move && !lstatSync(state).isDirectory()) throw new NamedError("AuthPathConflict", `Expected a credential directory at ${state}`)
  // Recreate missing data directories even if the configuration link survived.
  if (linked() && (!move || lstatSync(target, { throwIfNoEntry: false }))) return auth
  const unlock = await lock(auth, { realpath: false, retries: { retries: 10, minTimeout: 20, maxTimeout: 100 } })
  try {
    if (linked()) {
      if (move && !lstatSync(target, { throwIfNoEntry: false })) writeFileSync(target, "{}", { flag: "wx", mode: 0o600 })
      return auth
    }
    const existing = lstatSync(auth, { throwIfNoEntry: false })
    if (move) {
      const saved = lstatSync(target, { throwIfNoEntry: false })
      if ((existing && !existing.isFile()) || (saved && (!existing || existing.ino !== saved.ino || existing.dev !== saved.dev))) {
        throw new NamedError("AuthPathConflict", `Cannot move ${auth} into ${state} without replacing a different entry.`)
      }
      if (!existing) writeFileSync(auth, "{}", { flag: "wx", mode: 0o600 })
      if (!saved) linkSync(auth, target)
    } else if (existing) {
      // A child SDK session may already have created an empty auth file.
      if (!existing.isFile() || !/^\s*\{\s*\}\s*$/.test(readFileSync(auth, "utf8"))) {
        throw new NamedError("AuthPathConflict", `Cannot link ${auth} to ${target}: the SDK auth path already contains credentials or a different filesystem entry. Reconcile it before restarting Kinex; neither path was changed.`)
      }
    }
    const temporary = `${auth}.${shortID()}.tmp`
    try {
      symlinkSync(path.relative(path.dirname(auth), target), temporary, "file")
      renameSync(temporary, auth)
    } finally { rmSync(temporary, { force: true }) }
    return auth
  } finally { await unlock() }
}
