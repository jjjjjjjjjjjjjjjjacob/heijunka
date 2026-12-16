// Child process for the concurrent-claim race test. Claims in small batches until empty and
// prints the claimed message ids as JSON.
import { openDb } from "../../src/store/db.ts";
import { claimUnread } from "../../src/store/repo.ts";

const [dbFile, recipient, claimer] = process.argv.slice(2) as [string, string, string];
const db = openDb(dbFile);
const claimed: string[] = [];
for (;;) {
  const batch = claimUnread(db, recipient, claimer);
  if (batch.length === 0) break;
  claimed.push(...batch.map((m) => m.id));
}
db.close();
process.stdout.write(JSON.stringify(claimed));
