import mongoose from "mongoose";
import { env } from "./env";

/**
 * The Mongo connection.
 *
 * One connection for the process, opened at boot and awaited before the server
 * listens — a server that accepts requests before its database is reachable
 * answers the first few with a 500 for no reason a caller can act on.
 */
export async function connect(dbName?: string): Promise<void> {
  mongoose.set("strictQuery", true);

  // Mongoose buffers commands for 10s by default when disconnected, which turns
  // a dead database into a pile of slow requests rather than a clear failure.
  await mongoose.connect(env.mongoUri, {
    serverSelectionTimeoutMS: 10_000,
    // Overrides the database named in the URI, leaving the credentials and
    // host alone. Only the self-check passes this, so that a suite which
    // deletes bookings and overwrites platform settings cannot reach real
    // data — see SELFCHECK_DB in selfcheck.ts.
    ...(dbName === undefined ? {} : { dbName }),
  });

  // Atlas drops idle connections and reconnects; log both so an intermittent
  // network problem is visible rather than showing up only as odd latency.
  mongoose.connection.on("disconnected", () =>
    console.warn("[db] disconnected"),
  );
  mongoose.connection.on("reconnected", () => console.info("[db] reconnected"));

  await dropRetiredIndexes();
}

/**
 * Indexes a schema no longer declares, dropped from a database that still has
 * them.
 *
 * Mongoose creates indexes but **never removes** ones it stopped declaring, so
 * a retired index keeps enforcing itself against new writes. That is not a
 * tidiness problem: the one below was `unique` on
 * `(proId, bookingId, kind: "credit")`, which enforced one wallet credit per
 * job back when completing a job credited the wallet directly. Settlement is
 * now released by an admin, one ledger row per transfer covering several jobs
 * and carrying no `bookingId` — so under that index the *second* transfer to
 * any pro failed with a duplicate key, because Mongo reads two missing
 * `bookingId`s as the same null.
 *
 * Idempotency did not go away with it; it moved somewhere stricter. A transfer
 * now advances each job's `settlement.creditedPaise` with a guarded atomic
 * update, so the same money cannot be released twice even under a double-tap.
 */
async function dropRetiredIndexes(): Promise<void> {
  const retired: { collection: string; index: string }[] = [
    { collection: "proledgers", index: "proId_1_bookingId_1_kind_1" },
  ];

  for (const { collection, index } of retired) {
    try {
      const exists = await mongoose.connection
        .collection(collection)
        .indexExists(index);
      if (!exists) continue;
      await mongoose.connection.collection(collection).dropIndex(index);
      console.info(`[db] dropped retired index ${collection}.${index}`);
    } catch (err) {
      // Never fatal. A missing collection on a fresh database, or a race with
      // another booting instance, must not stop the server starting — the
      // index is gone or was never there, which is the state we wanted.
      console.warn(`[db] could not drop ${collection}.${index}`, err);
    }
  }
}

export async function disconnect(): Promise<void> {
  await mongoose.disconnect();
}
