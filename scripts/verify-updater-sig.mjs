import { createHash, createPublicKey, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { fileURLToPath } from "node:url";

function decode(text, size) {
  const bytes = Buffer.from(text, "base64");
  if (bytes.toString("base64") !== text || (size !== undefined && bytes.length !== size)) {
    throw Error("Invalid minisign base64 or packet length");
  }
  return bytes;
}

function lines(encoded, count) {
  const text = new TextDecoder("utf-8", { fatal: true }).decode(decode(encoded.trim()));
  const parts = text.split(/\r?\n/);
  if (parts.at(-1) === "") parts.pop();
  if (parts.length !== count || !parts[0].startsWith("untrusted comment: ")) {
    throw Error("Invalid minisign file");
  }
  return parts;
}

export function verifyUpdaterSig(payload, encodedSignature, encodedKey) {
  const [, keyLine] = lines(encodedKey, 2);
  const key = decode(keyLine, 42);
  if (key.toString("latin1", 0, 2) !== "Ed") throw Error("Unsupported public key");
  const publicKey = createPublicKey({
    format: "jwk",
    key: { kty: "OKP", crv: "Ed25519", x: key.subarray(10).toString("base64url") },
  });

  const [, signatureLine, comment, globalLine] = lines(encodedSignature, 4);
  const packet = decode(signatureLine, 74);
  if (!packet.subarray(2, 10).equals(key.subarray(2, 10))) throw Error("Mismatched key ID");
  const algorithm = packet.toString("latin1", 0, 2);
  if (algorithm !== "ED" && algorithm !== "Ed") throw Error("Unsupported signature algorithm");
  const message = algorithm === "ED" ? createHash("blake2b512").update(payload).digest() : payload;
  const signature = packet.subarray(10);
  if (!verify(null, message, publicKey, signature)) throw Error("Invalid payload signature");

  const prefix = "trusted comment: ";
  if (!comment.startsWith(prefix)) throw Error("Missing trusted comment");
  const signedComment = Buffer.concat([signature, Buffer.from(comment.slice(prefix.length))]);
  if (!verify(null, signedComment, publicKey, decode(globalLine, 64))) throw Error("Invalid global signature");
  return true;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const [, , payload, signature = payload + ".sig"] = process.argv;
  if (!payload || process.argv.length > 4) throw Error("Usage: node scripts/verify-updater-sig.mjs PAYLOAD [SIGNATURE]");
  const config = new URL("../app/src-tauri/tauri.conf.json", import.meta.url);
  const { plugins } = JSON.parse(readFileSync(config, "utf8"));
  verifyUpdaterSig(readFileSync(payload), readFileSync(signature, "utf8"), plugins.updater.pubkey);
  console.log("Verified", payload);
}
