import assert from "node:assert/strict";
import { test } from "node:test";
import { bandIdFor } from "../worker/src/bandid.js";

test("band id is a 10-char base32 hash of the admin key", async () => {
  const id = await bandIdFor("test-key-1234567890");
  assert.match(id, /^[a-z2-7]{10}$/);
  assert.equal(id, "xbjrpghnv3"); // same value as the former Python implementation
});
