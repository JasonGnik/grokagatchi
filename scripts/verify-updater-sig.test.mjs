import assert from "node:assert/strict";
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import test from "node:test";
import { verifyUpdaterSig } from "./verify-updater-sig.mjs";

const base64 = data => Buffer.from(data).toString("base64");

for (const algorithm of ["ED", "Ed"]) {
  test(`verify minisign ${algorithm}`, () => {
    const { publicKey, privateKey } = generateKeyPairSync("ed25519");
    const raw = Buffer.from(publicKey.export({ format: "jwk" }).x, "base64url");
    const id = randomBytes(8);
    const key = Buffer.concat([Buffer.from("Ed"), id, raw]);
    const pubkey = base64(`untrusted comment: test key\n${base64(key)}\n`);
    const payload = Buffer.from("installer");
    const message = algorithm === "ED" ? createHash("blake2b512").update(payload).digest() : payload;
    const signature = sign(null, message, privateKey);
    const comment = "timestamp:1234\tfile:installer";
    const global = sign(null, Buffer.concat([signature, Buffer.from(comment)]), privateKey);
    function encode(keyId = id, text = comment) {
      const packet = Buffer.concat([Buffer.from(algorithm), keyId, signature]);
      return base64(`untrusted comment: test\n${base64(packet)}\ntrusted comment: ${text}\n${base64(global)}\n`);
    }

    assert.equal(verifyUpdaterSig(payload, encode(), pubkey), true);
    assert.throws(() => verifyUpdaterSig(Buffer.from("modified"), encode(), pubkey), /payload/);
    const wrongId = Buffer.from(id);
    wrongId[0] ^= 1;
    assert.throws(() => verifyUpdaterSig(payload, encode(wrongId), pubkey), /key ID/);
    assert.throws(() => verifyUpdaterSig(payload, encode(id, comment + " "), pubkey), /global/);
    assert.throws(() => verifyUpdaterSig(payload, encode() + "!", pubkey), /base64/);
  });
}
