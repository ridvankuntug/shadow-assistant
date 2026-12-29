/**
 * The Claude login in the two daily cards (docs/19 D8, D9): a closed login is said first, an open
 * one is never mentioned. The login item of claude-login.ts is told once; these cards repeat it.
 */
import type { ModelProvider } from "../model-provider.js";
import { JobFailure, type JobResult, type ReadJobDef } from "./types.js";

export const LOGIN_LINE = "Claude oturumu kapanmış, Pi'de yeniden giriş yapman gerekiyor.";

/** The tiny model call that shows whether the login still works; its answer is not used. */
export const askModel = (provider: Pick<ModelProvider, "oneShot">) => (signal: AbortSignal) =>
  provider.oneShot({ model: "haiku", prompt: 'Yalnızca "tamam" yaz.', maxTokens: 16, signal });

/** `loginDown`: asks the model once and says whether the login is rejected; a rejection of it counts as "not known to be down". */
export function withLoginLine(def: ReadJobDef, loginDown: (signal: AbortSignal) => Promise<boolean>): ReadJobDef {
  return {
    ...def,
    async run(read, ctx) {
      const asked = loginDown(ctx.signal).catch(() => false);
      let result: JobResult;
      try {
        result = await def.run(read, ctx);
      } catch (err) {
        if (err instanceof JobFailure && (await asked)) throw new JobFailure(`${LOGIN_LINE} ${err.message}`);
        throw err;
      }
      if (!(await asked)) return result;
      const note = `Claude oturumu kapalı; ${result.note}`;
      if (result.kind === "clear") return { kind: "card", title: `${def.title}: Claude oturumu kapalı`, body: LOGIN_LINE, spoken: LOGIN_LINE, note };
      return { ...result, body: `${LOGIN_LINE}\n${result.body}`, spoken: `${LOGIN_LINE} ${result.spoken}`, note };
    },
  };
}
