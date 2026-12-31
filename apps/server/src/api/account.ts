import { eq } from "drizzle-orm";
import { Schema } from "effect";
import { AuthError } from "../auth/errors.ts";
import {
  changePassword,
  readAccount,
  readPlaybackPreferences,
  setDisplayName,
  writePlaybackPreferences,
} from "../auth/profile.ts";
import type { Database } from "../db/client.ts";
import { users } from "../db/schema/index.ts";
import { authenticated, authenticatedMutation } from "./context.ts";
import { fromHost, runApi } from "./errors.ts";

const Account = Schema.Struct({
  username: Schema.String,
  displayName: Schema.String,
  email: Schema.NullOr(Schema.String),
  /** set: local password; empty: passwordless local account; external: SSO-only. */
  password: Schema.Literal("set", "empty", "external"),
  preferDirectStream: Schema.Boolean,
  autoplayNextEpisode: Schema.Boolean,
  /** The language of the audio Stream the user last picked. */
  audioLanguage: Schema.NullOr(Schema.String),
  /** The same for subtitles; `off` when the user last turned them off. */
  subtitleLanguage: Schema.NullOr(Schema.String),
});
const accountOutput = Schema.standardSchemaV1(Account);
/** A Stream's language tag; 35 characters fits any BCP 47 tag. */
const Language = Schema.String.pipe(Schema.minLength(1), Schema.maxLength(35));
const emptyOutput = Schema.standardSchemaV1(Schema.Struct({}));

async function accountOf(context: {
  db: Database;
  caller: { user: { id: string } };
}) {
  const me = context.caller.user.id;
  const account = await runApi(
    fromHost(async () => {
      const account = await readAccount(context.db, me, me);
      const preferences = await readPlaybackPreferences(context.db, me, me);
      const [identity] = await context.db
        .select({ email: users.email, passwordHash: users.passwordHash })
        .from(users)
        .where(eq(users.id, me));
      const passwordState: "set" | "empty" | "external" =
        identity === undefined || identity.passwordHash === null
          ? "external"
          : identity.passwordHash === ""
            ? "empty"
            : "set";
      return {
        ...account,
        ...preferences,
        email: identity?.email ?? null,
        passwordState,
      };
    }),
  );
  return {
    username: account.username,
    displayName: account.displayName,
    email: account.email,
    password: account.passwordState,
    preferDirectStream: account.preferDirectStream,
    autoplayNextEpisode: account.autoplayNextEpisode,
    audioLanguage: account.audioLanguage,
    subtitleLanguage: account.subtitleLanguage,
  };
}

/** Self-service account procedures: every one acts on the caller only. */
export const accountProcedures = {
  get: authenticated
    .route({ method: "GET", path: "/account" })
    .output(accountOutput)
    .handler(({ context }) => accountOf(context)),

  update: authenticatedMutation
    .route({ method: "PATCH", path: "/account" })
    .input(
      Schema.standardSchemaV1(
        Schema.Struct({
          displayName: Schema.optional(Schema.String),
          preferDirectStream: Schema.optional(Schema.Boolean),
          autoplayNextEpisode: Schema.optional(Schema.Boolean),
          audioLanguage: Schema.optional(Language),
          subtitleLanguage: Schema.optional(Schema.NullOr(Language)),
        }),
      ),
    )
    .output(accountOutput)
    .handler(async ({ context, input }) => {
      const me = context.caller.user.id;
      await runApi(
        fromHost(async () => {
          if (input.displayName !== undefined)
            await setDisplayName(context.db, me, me, input.displayName);
          await writePlaybackPreferences(context.db, me, me, {
            preferDirectStream: input.preferDirectStream,
            autoplayNextEpisode: input.autoplayNextEpisode,
            audioLanguage: input.audioLanguage,
            subtitleLanguage: input.subtitleLanguage,
          });
        }),
      );
      return accountOf(context);
    }),

  password: authenticatedMutation
    .route({ method: "POST", path: "/account/password" })
    .input(
      Schema.standardSchemaV1(
        Schema.Struct({
          currentPassword: Schema.String,
          newPassword: Schema.String,
        }),
      ),
    )
    .output(emptyOutput)
    .handler(async ({ context, input }) => {
      const me = context.caller.user.id;
      // A session caller keeps itself; API-key callers keep nothing to lose.
      const keepSessionId =
        context.caller.credential.kind === "session"
          ? context.caller.credential.id
          : undefined;
      await runApi(
        fromHost(async () => {
          if (input.newPassword.length < 1)
            throw new AuthError("INVALID_INPUT");
          await changePassword(
            context.db,
            me,
            me,
            input.newPassword,
            input.currentPassword,
            keepSessionId,
          );
        }),
      );
      return {};
    }),
};
