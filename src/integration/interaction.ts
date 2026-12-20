import { setupPermissionDefaults } from "@kinex/setup"
import { AsyncLocalStorage } from "node:async_hooks"
import type { ExtensionContext } from "@earendil-works/pi-coding-agent"
import { PermissionDeniedError, QuestionDeclinedError, kinexPermissionAction, loadPermissionRules, type RuntimeOptions, type Question } from "@kinex/core"
import YOLO from "./yolo-answer.txt"
import UNATTENDED from "./unattended-answer.txt"

// A permission granted for the rest of a session.
const grant = (ctx: ExtensionContext, permission: string) => `${ctx.sessionManager.getSessionId()}:${permission}`

export type Mode = "ask" | "auto" | "yolo"
export class Interaction {
  private calls = new AsyncLocalStorage<{ ctx: ExtensionContext; signal: AbortSignal }>()
  private lifetime = new AbortController()
  private queue: Promise<unknown> = Promise.resolve()
  private grants = new Set<string>()
  constructor(public mode: Mode) {}

  preapproved(ctx: ExtensionContext, permission: string) {
    return this.mode !== "ask" || this.grants.has(grant(ctx, permission))
  }

  reset() {
    this.lifetime.abort(new Error("Session ended"))
    this.lifetime = new AbortController()
    this.grants.clear()
  }

  run<T>(ctx: ExtensionContext, signal: AbortSignal | undefined, action: (signal: AbortSignal) => Promise<T>): Promise<T> {
    const combined = AbortSignal.any([this.lifetime.signal, ...(ctx.signal ? [ctx.signal] : []), ...(signal ? [signal] : [])])
    return this.calls.run({ ctx, signal: combined }, () => action(combined))
  }

  private current() {
    const call = this.calls.getStore()
    if (!call) throw new Error("Kinex interaction requires an active invocation")
    call.signal.throwIfAborted()
    return call
  }

  private dialog<T>(action: () => Promise<T>): Promise<T> {
    const { signal } = this.current()
    const pending = this.queue.then(() => { signal.throwIfAborted(); return action() })
    this.queue = pending.catch(() => {})
    return pending
  }

  readonly host: NonNullable<RuntimeOptions["host"]> = {
    ask: async request => {
      const { ctx, signal } = this.current()
      if (this.preapproved(ctx, request.permission)) return
      const action = kinexPermissionAction(request.permission, await loadPermissionRules(ctx.cwd), setupPermissionDefaults)
      if (action === "allow") return
      if (action === "ask" && ctx.hasUI) {
        const choice = await this.dialog(() => ctx.ui.select(`Kinex: ${request.permission}\n${request.description}`, ["Allow once", "Allow for this session", "Deny"], { signal, blockedKind: "permission" }))
        signal.throwIfAborted()
        if (choice === "Allow for this session") this.grants.add(grant(ctx, request.permission))
        if (choice === "Allow once" || choice === "Allow for this session") return
      }
      throw new PermissionDeniedError(request.permission)
    },
    questions: async questions => this.questions(questions),
  }

  async questions(questions: Question[]): Promise<Record<string, string>> {
    const { ctx, signal } = this.current()
    if (this.mode === "yolo" || !ctx.hasUI) return Object.fromEntries(questions.map(question => [question.question, (this.mode === "yolo" ? YOLO : UNATTENDED).trim()]))
    const answers: Record<string, string> = {}
    for (const question of questions) {
      const choices = question.options.map(option => `${option.label}${option.description ? ` — ${option.description}` : ""}`)
      const answer = await this.dialog(async () => {
        if (question.multiple || !choices.length) return ctx.ui.input(`${question.header}: ${question.question}\n${choices.join("\n")}`, undefined, { signal })
        const selected = await ctx.ui.select(question.question, [...choices, "Write an answer"], { signal })
        if (selected === "Write an answer") return ctx.ui.input(question.question, undefined, { signal })
        return selected === undefined ? undefined : question.options[choices.indexOf(selected)]?.label
      })
      signal.throwIfAborted()
      if (answer === undefined) throw new QuestionDeclinedError()
      answers[question.question] = answer
    }
    return answers
  }
}
