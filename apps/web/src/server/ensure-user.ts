import { eq } from "drizzle-orm";
import { companies, users, type DbClient } from "@saas/db";

/**
 * Resolves a Clerk session to a `users` row, creating one if it does not exist
 * (step 1 of docs/ANNUAL_PAGE_FIX_PLAN.md).
 *
 * Nothing in the app used to create this row. `auth.createCompany` is the only
 * code that inserts a company and its first user, and no UI ever called it;
 * there is no Clerk webhook either. So a signed-in account had a valid session
 * and no database presence, and `/annual-salaries` — the only page that
 * resolves a user during a server render — redirected to `/login`, which
 * bounced to `/dashboard` via `afterSignInUrl`.
 *
 * Lazy provisioning rather than a `user.created` webhook because this repairs
 * accounts that already exist, needs no new secret, and cannot leave a user
 * stuck if a delivery fails.
 *
 * Every write is idempotent and no interactive transaction is used, because
 * neon-http has none. `users.clerk_user_id`, `users.email` and
 * `companies.slug` are all UNIQUE, so each insert is an
 * insert-or-nothing followed by a re-select. A crash halfway leaves a company
 * with no user, and the next call finds that company by its deterministic slug
 * and completes the job.
 */

export interface CurrentUserRow {
  id: string;
  companyId: string;
  email: string;
  name: string;
  role: string;
  /** Nullable on the table, but always set on a row this function returns. */
  clerkUserId: string | null;
}

export interface ClerkProfile {
  email?: string | null;
  name?: string | null;
  /**
   * Whether Clerk has verified **the address in `email`**, not merely some
   * address on the account. It is the only evidence behind claiming a row that
   * already belongs to a different Clerk id, so it is tied to the address
   * actually used rather than to the account in general.
   */
  emailVerified?: boolean;
}

/** Deterministic, so re-entry after a partial failure finds the same company. */
function companySlugFor(clerkUserId: string): string {
  const base = clerkUserId
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "");
  return `co-${base}`.slice(0, 100);
}

/**
 * `users.email` is UNIQUE and NOT NULL, so a row needs a value that is unique
 * per account even when Clerk gives us no address. This is also why
 * `auth.inviteUser`'s `clerkUserId: ""` and `createCompany`'s `email: ""` can
 * each only ever succeed once (finding 4c).
 */
function placeholderEmailFor(clerkUserId: string): string {
  return `${clerkUserId.toLowerCase()}@no-reply.invalid`;
}

async function loadClerkProfile(): Promise<ClerkProfile> {
  // Only ever called on the create path, so this costs one Clerk request per
  // account rather than one per web request.
  try {
    const { currentUser } = await import("@clerk/nextjs/server");
    const user = await currentUser();
    if (!user) return {};
    const primary = user.primaryEmailAddress ?? user.emailAddresses[0] ?? null;
    const email = primary?.emailAddress ?? null;
    const name = [user.firstName, user.lastName].filter(Boolean).join(" ").trim();
    return {
      email,
      name: name.length > 0 ? name : null,
      emailVerified: primary?.verification?.status === "verified",
    };
  } catch {
    // Clerk unavailable, or called outside a request context (tests). Fall back
    // to placeholders rather than failing provisioning.
    return {};
  }
}

export async function ensureUser(
  db: DbClient,
  clerkUserId: string,
  profile?: ClerkProfile,
): Promise<CurrentUserRow> {
  const existing = await db.query.users.findFirst({
    where: eq(users.clerkUserId, clerkUserId),
  });
  if (existing) return existing;

  const resolved = profile ?? (await loadClerkProfile());
  const email = resolved.email?.trim() || placeholderEmailFor(clerkUserId);
  const displayName = resolved.name?.trim() || "Owner";

  /**
   * A row already holds this address. Claim it rather than build a second
   * company — and decide it **before any company is inserted**, which is the
   * structural half of this fix. The old order created the company first and
   * discovered the collision only when the user insert was dropped, which is
   * how production came to hold four companies with no users in them.
   *
   * Two reasons a row can be claimable, and they rest on different evidence:
   *
   * - **No Clerk id** (`NULL`, or `""` on a database still behind migration
   *   0008) — an invitation from `auth.inviteUser`. The invitation is itself
   *   the grant, so nothing further is required.
   * - **A different Clerk id** — the same person signing in through a Clerk
   *   account this row has never seen. That is what *every* existing user
   *   looks like once the instance moves from `pk_test_` to `pk_live_`: the
   *   two directories issue different ids for the same human. Claimed **only
   *   when Clerk has verified the address**, because here the address is the
   *   whole of the evidence.
   *
   * Unverified, nothing is claimed and nothing is created. The caller gets an
   * error naming the remedy instead of a brand-new empty company that reads as
   * a successful sign-up — which was the worst outcome of the three, because a
   * user who is locked out at least knows it, while a user quietly moved into
   * an empty tenant thinks their payroll history has been lost.
   */
  const sameEmail = await db.query.users.findFirst({
    where: eq(users.email, email),
  });
  if (sameEmail) {
    const unclaimed = sameEmail.clerkUserId === null || sameEmail.clerkUserId === "";
    if (unclaimed || resolved.emailVerified === true) {
      const [claimed] = await db
        .update(users)
        .set({ clerkUserId, updatedAt: new Date() })
        .where(eq(users.id, sameEmail.id))
        .returning();
      if (claimed) return claimed;
    }
    /**
     * **The address is not in the message**, for the reason given at the foot
     * of this function: three call sites log it with `console.error`.
     */
    throw new Error(
      `Could not provision a user for Clerk user ${clerkUserId}: its email address already belongs to another account and this sign-in has not verified it. Verify the address in Clerk, or clear clerk_user_id on the existing row to release it.`,
    );
  }

  const slug = companySlugFor(clerkUserId);
  const [created] = await db
    .insert(companies)
    .values({
      name: resolved.name?.trim() ? `${resolved.name.trim()}'s company` : "My company",
      slug,
      currencyCode: "USD",
    })
    .onConflictDoNothing({ target: companies.slug })
    .returning();

  const company =
    created ?? (await db.query.companies.findFirst({ where: eq(companies.slug, slug) }));
  if (!company) {
    throw new Error(`Could not create or find a company for Clerk user ${clerkUserId}`);
  }

  await db
    .insert(users)
    .values({
      companyId: company.id,
      email,
      name: displayName,
      role: "admin",
      clerkUserId,
    })
    // Any of the three unique constraints may fire under a concurrent request.
    .onConflictDoNothing();

  const row = await db.query.users.findFirst({
    where: eq(users.clerkUserId, clerkUserId),
  });
  if (!row) {
    /**
     * The insert was dropped and no row exists for this Clerk id.
     *
     * An email collision is answered above, before the company is built, so
     * reaching here means a **concurrent** request claimed the address between
     * that check and this insert. Rare, and self-correcting on the next
     * request, which finds the row by its Clerk id.
     *
     * **The address is not in the message.** Three call sites log this error
     * with `console.error`, so putting it here publishes an email address into
     * the server log of every page view that hits this branch — against
     * CLAUDE.md's rule, and for no gain: the Clerk id identifies the account,
     * and the one query that resolves it to an address is available to whoever
     * is debugging.
     */
    throw new Error(
      `Could not provision a user for Clerk user ${clerkUserId}: its email address is already in use by another account.`,
    );
  }
  return row;
}
