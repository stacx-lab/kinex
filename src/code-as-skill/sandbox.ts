import { execFile } from "node:child_process"
import { existsSync, lstatSync, mkdirSync, readlinkSync, realpathSync } from "node:fs"
import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"
import { promisify } from "node:util"
import { Global } from "@kinex/core/global"
import { paths } from "../settings.ts"

// Every child of a campaign, a worker or a principal, runs in a sandbox built from an
// empty root: bubblewrap's, or where that cannot run a Docker container's; there is
// no other way to run one. It sees the system, Node, Kinex, the campaign's shared
// Python environment and Kinex's configuration, and writes its workspace, its record
// and Kinex's agent folders, where credentials are refreshed under a lock every child
// shares. The campaign folder, kinex-sim and the verdicts have no name inside. It
// shares the host's network, which DDS to a worker's simulator and the model's API need.
export type Sandbox = "bwrap" | "docker"

/** The Kinex every child runs: this installation's own entry point. */
export const KINEX = fileURLToPath(new URL("../../bin/kinex.mjs", import.meta.url))
// A container's root is its image's, under the host's system folders bound over it.
const IMAGE = "ubuntu:24.04"
const exec = promisify(execFile)

// The system folders as the host has them: on merged-/usr hosts /bin and /lib are links into /usr.
function system(): { folders: string[]; links: [target: string, link: string][] } {
  const folders = ["/usr", "/etc"]
  const links: [string, string][] = []
  for (const name of ["bin", "sbin", "lib", "lib64", "lib32", "libx32"]) {
    const entry = path.join("/", name)
    const stat = lstatSync(entry, { throwIfNoEntry: false })
    if (stat?.isSymbolicLink()) links.push([readlinkSync(entry), entry])
    else if (stat?.isDirectory()) folders.push(entry)
  }
  // systemd-resolved keeps the resolver file outside /etc.
  const resolver = existsSync("/etc/resolv.conf") ? path.dirname(realpathSync("/etc/resolv.conf")) : "/etc"
  if (resolver !== "/etc" && !resolver.startsWith("/etc/")) folders.push(resolver)
  return { folders, links }
}

// Installed Kinex lives at <prefix>/node_modules/kinex with its dependencies beside it; a checkout keeps them in its own.
function kinexRoot(): string {
  const real = realpathSync(KINEX)
  const installed = real.indexOf(`${path.sep}node_modules${path.sep}`)
  return installed > 0 ? real.slice(0, installed) : path.dirname(path.dirname(real))
}

function binds(python: string) {
  const agent = path.join(Global.Path.config, "agent")
  // The credentials live in the data folder's agent folder behind a link from the configuration's; Pi locks them
  // beside the real file, so that folder is shared, less the sessions each child keeps to itself.
  const state = path.join(paths().data, "agent")
  const sessions = path.join(state, "sessions")
  // Made here, as the host user: a mount point Docker makes is root's, and the child could not write it.
  mkdirSync(sessions, { recursive: true })
  return {
    readOnly: [path.dirname(path.dirname(realpathSync(process.execPath))), kinexRoot(), python, Global.Path.config].filter(existsSync),
    writable: [agent, state].filter(existsSync),
    sessions,
  }
}

/** `argv` run inside the sandbox in `cwd`, which may write `own` (the child's workspace and record). */
export function sandboxed(kind: Sandbox, argv: readonly string[], cwd: string, own: readonly string[],
  { python, name, env = {} }: { python: string; name?: string; env?: NodeJS.ProcessEnv }): string[] {
  const { folders, links } = system()
  const { readOnly, writable, sessions } = binds(python)
  if (kind === "docker") {
    const mount = (target: string, readonly: boolean) => ["--mount", `type=bind,source=${target},target=${target}${readonly ? ",readonly" : ""}`]
    const { uid, gid } = os.userInfo()
    // No --init: Docker puts its init at /sbin, which here is the host's.
    return ["docker", "run", "--rm", ...name ? ["--name", name] : [], "--network", "host", "--cap-drop", "ALL", "--security-opt", "no-new-privileges",
      "--user", `${uid}:${gid}`, "--tmpfs", "/tmp:exec,mode=1777", "--tmpfs", `${os.homedir()}:exec,mode=1777`,
      ...[...folders, ...readOnly].flatMap(target => mount(target, true)), ...[...writable, ...own].flatMap(target => mount(target, false)),
      "--tmpfs", `${sessions}:exec,mode=1777`, "--workdir", cwd,
      // A container starts with the image's environment, so the child's own is named variable by variable.
      ...Object.keys(env).filter(variable => /^[A-Za-z_]\w*$/.test(variable)).flatMap(variable => ["--env", variable]),
      // /dev/shm is the sandbox's own, so DDS reaches the simulator over UDP rather than shared memory.
      "--env", "FASTDDS_BUILTIN_TRANSPORTS=UDPv4", IMAGE, ...argv]
  }
  return ["bwrap", "--unshare-all", "--share-net", "--die-with-parent", "--new-session", "--cap-drop", "ALL",
    ...folders.flatMap(folder => ["--ro-bind", folder, folder]), ...links.flatMap(([target, link]) => ["--symlink", target, link]),
    // Mounted before the binds, which may lie below them (Node under the home folder, a test run under /tmp).
    "--proc", "/proc", "--dev", "/dev", "--tmpfs", "/tmp", "--tmpfs", os.homedir(),
    ...readOnly.flatMap(target => ["--ro-bind", target, target]), ...[...writable, ...own].flatMap(target => ["--bind", target, target]),
    "--tmpfs", sessions, "--chdir", cwd, "--setenv", "FASTDDS_BUILTIN_TRANSPORTS", "UDPv4", "--", ...argv]
}

/** The sandbox children use here: bubblewrap where it can start one, else Docker; a host with neither runs no job. */
export async function sandboxOf(python: string): Promise<Sandbox> {
  const reasons: string[] = []
  for (const kind of ["bwrap", "docker"] as const) {
    const [file = kind, ...args] = sandboxed(kind, ["true"], "/", [], { python })
    const reason = await exec(file, args).then(() => undefined, (error: Error & { stderr?: string }) => error.stderr?.trim().split("\n")[0] || error.message)
    if (!reason) return kind
    reasons.push(`${kind}: ${reason}`)
  }
  throw new Error(`A campaign runs its workers and principals in a sandbox, and none can start here (${reasons.join("; ")}). `
    + "Install bubblewrap and allow unprivileged user namespaces, or give this user a Docker that can bind Node, Kinex and its folders.")
}

/** Removes the containers whose names start with `prefix`: a killed `docker run` leaves its container running. */
export async function removeContainers(prefix: string): Promise<void> {
  const { stdout } = await exec("docker", ["ps", "--all", "--quiet", "--filter", `name=^${prefix}`])
  const ids = stdout.split("\n").filter(Boolean)
  if (ids.length) await exec("docker", ["rm", "--force", ...ids])
}
