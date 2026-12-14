// Call recordings: stored as files encrypted with AES-256-GCM (same key as the database fields),
// so a copied disk or backup is unreadable without ENCRYPTION_KEY. File layout:
//   "DDR1" | iv (12 bytes) | auth tag (16 bytes) | ciphertext
import crypto from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { config } from "../config";

const KEY = Buffer.from(config.encryptionKey, "hex");
const MAGIC = Buffer.from("DDR1");
const SAFE_ID = /^[A-Za-z0-9_-]{1,64}$/;

function fullPath(rel: string): string {
  const root = path.resolve(config.recordingsDir);
  const p = path.resolve(root, rel);
  if (!p.startsWith(root + path.sep)) throw new Error("Bad recording path");
  return p;
}

export function encryptBuffer(plain: Buffer): Buffer {
  const iv = crypto.randomBytes(12);
  const cipher = crypto.createCipheriv("aes-256-gcm", KEY, iv);
  const enc = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([MAGIC, iv, cipher.getAuthTag(), enc]);
}

export function decryptBuffer(blob: Buffer): Buffer {
  if (blob.length < 32 || !blob.subarray(0, 4).equals(MAGIC)) throw new Error("Not a recording file");
  const decipher = crypto.createDecipheriv("aes-256-gcm", KEY, blob.subarray(4, 16));
  decipher.setAuthTag(blob.subarray(16, 32));
  return Buffer.concat([decipher.update(blob.subarray(32)), decipher.final()]);
}

/** Length in seconds of an 8 kHz 16-bit mono WAV (what the voice agent sends). */
export function wavSeconds(wav: Buffer): number {
  if (wav.length < 44 || wav.toString("ascii", 0, 4) !== "RIFF" || wav.toString("ascii", 8, 12) !== "WAVE") throw new Error("Not a WAV file");
  const byteRate = wav.readUInt32LE(28) || 16000;
  return Math.round((wav.length - 44) / byteRate);
}

export async function saveRecording(clinicId: string, callId: string, wav: Buffer): Promise<{ rel: string; seconds: number }> {
  if (!SAFE_ID.test(clinicId) || !SAFE_ID.test(callId)) throw new Error("Bad id");
  const seconds = wavSeconds(wav);
  const rel = `${clinicId}/${callId}.wav.enc`;
  const file = fullPath(rel);
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  await fs.writeFile(file, encryptBuffer(wav), { mode: 0o600 });
  return { rel, seconds };
}

export async function readRecording(rel: string): Promise<Buffer> {
  return decryptBuffer(await fs.readFile(fullPath(rel)));
}

export async function deleteRecording(rel: string): Promise<void> {
  await fs.rm(fullPath(rel), { force: true });
}
