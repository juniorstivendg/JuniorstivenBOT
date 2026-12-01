import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { promisify } from "node:util";
import { execFile } from "node:child_process";
import pino from "pino";
import ffmpegPath from "ffmpeg-static";
import ffprobeStatic from "ffprobe-static";

import {
  downloadContentFromMessage,
  prepareWAMessageMedia,
  generateWAMessageFromContent
} from "@whiskeysockets/baileys";

const exec = promisify(execFile);
const logger = pino({ level: "silent" });
const PATCH = Symbol.for("juniorstiven.soundSticker.patch");

function unwrap(message) {
  let current = message;

  while (current) {
    const next =
      current.ephemeralMessage?.message ||
      current.viewOnceMessage?.message ||
      current.viewOnceMessageV2?.message;

    if (!next) break;
    current = next;
  }

  return current;
}

export function extractCommandVideo(message, command) {
  const m = unwrap(message);
  if (!m) return null;

  const text = (
    m.videoMessage?.caption ||
    m.extendedTextMessage?.text ||
    m.conversation ||
    ""
  ).trim().toLowerCase();

  if (text !== command.toLowerCase()) return null;

  if (m.videoMessage) return m.videoMessage;

  const quoted = unwrap(
    m.extendedTextMessage?.contextInfo?.quotedMessage
  );

  return quoted?.videoMessage || null;
}

export function patchSoundStickerProto(proto) {
  const Message = proto.Message;
  const Sticker = Message.StickerMessage;

  if (Message.encode[PATCH]) return;

  const originalMessageFrom = Message.fromObject;
  const originalMessageEncode = Message.encode;
  const originalStickerFrom = Sticker.fromObject;
  const originalStickerEncode = Sticker.encode;

  Message.fromObject = function (data) {
    const result = originalMessageFrom.call(this, data);

    if (data?.audioStickerMessage) {
      result.audioStickerMessage =
        Message.FutureProofMessage.fromObject(data.audioStickerMessage);
    }

    return result;
  };

  Sticker.fromObject = function (data) {
    const result = originalStickerFrom.call(this, data);

    if (data?.audioMessage) {
      result.audioMessage =
        Message.AudioMessage.fromObject(data.audioMessage);
    }

    return result;
  };

  Message.encode = function (message, writer) {
    const result = originalMessageEncode.call(this, message, writer);

    if (message?.audioStickerMessage) {
      Message.FutureProofMessage.encode(
        message.audioStickerMessage,
        result.uint32(1074).fork()
      ).ldelim();
    }

    return result;
  };

  Sticker.encode = function (message, writer) {
    const result = originalStickerEncode.call(this, message, writer);

    if (message?.audioMessage) {
      Message.AudioMessage.encode(
        message.audioMessage,
        result.uint32(210).fork()
      ).ldelim();
    }

    return result;
  };

  Message.encode[PATCH] = true;

  // Verificar que ambos campos protobuf se codifiquen.
  const sample = Message.fromObject({
    audioStickerMessage: {
      message: {
        stickerMessage: {
          mimetype: "image/webp",
          isAnimated: true,
          audioMessage: {
            mimetype: "audio/ogg; codecs=opus",
            seconds: 1
          }
        }
      }
    }
  });

  const encoded = Message.encode(sample).finish();

  if (
    !Buffer.from(encoded).includes(Buffer.from([0xB2, 0x08])) ||
    !Buffer.from(encoded).includes(Buffer.from([0xD2, 0x01]))
  ) {
    throw new Error("No se pudo verificar el protocolo de audio sticker.");
  }

  console.log("PROTOBUF AUDIO STICKER: VERIFICADO");
}

async function run(bin, args) {
  return exec(bin, args, {
    timeout: 120000,
    maxBuffer: 20 * 1024 * 1024
  });
}

async function downloadVideo(video) {
  const stream = await downloadContentFromMessage(video, "video");
  const chunks = [];

  for await (const chunk of stream) chunks.push(chunk);

  return Buffer.concat(chunks);
}

async function react(sock, msg, emoji) {
  try {
    await sock.sendMessage(msg.key.remoteJid, {
      react: { text: emoji, key: msg.key }
    });
  } catch {}
}

async function makeWebp(input, output) {
  const ladder = [
    [512, 55, 15],
    [384, 55, 15],
    [320, 50, 12],
    [256, 45, 10],
    [256, 30, 8]
  ];

  for (const [size, quality, fps] of ladder) {
    await run(ffmpegPath, [
      "-y", "-v", "error",
      "-i", input,
      "-t", "5",
      "-vf",
      `fps=${fps},scale=${size}:${size}:force_original_aspect_ratio=increase,crop=${size}:${size}`,
      "-loop", "0",
      "-c:v", "libwebp_anim",
      "-lossless", "0",
      "-q:v", String(quality),
      "-preset", "default",
      "-an",
      output
    ]);

    const buffer = fs.readFileSync(output);

    if (buffer.length <= 1000000) {
      return { buffer, size };
    }
  }

  throw new Error("El video supera el limite de tamaño del sticker.");
}

async function makeOpus(input, output, dir) {
  const intermediate = path.join(dir, "audio-step1.ogg");

  await run(ffmpegPath, [
    "-y", "-v", "error",
    "-i", input,
    "-map", "0:a:0",
    "-vn",
    "-t", "4.9",
    "-c:a", "libopus",
    "-b:a", "64k",
    intermediate
  ]);

  await run(ffmpegPath, [
    "-y", "-v", "error",
    "-i", intermediate,
    "-map", "0:a:0",
    "-ac", "1",
    "-c:a", "libopus",
    "-b:a", "32k",
    output
  ]);

  return fs.readFileSync(output);
}

export class StickerQueue {
  constructor() {
    this.queue = [];
    this.busy = false;
  }

  enqueue(sock, msg, video) {
    this.queue.push({ sock, msg, video });
    void this.pump();
  }

  async pump() {
    if (this.busy) return;

    const job = this.queue.shift();
    if (!job) return;

    this.busy = true;

    try {
      await this.process(job);
    } finally {
      this.busy = false;
      void this.pump();
    }
  }

  async process({ sock, msg, video }) {
    const dir = await fs.promises.mkdtemp(
      path.join(os.tmpdir(), "juniorstiven-sa-")
    );

    const input = path.join(dir, "video.mp4");
    const webp = path.join(dir, "sticker.webp");
    const audio = path.join(dir, "audio.ogg");
    const jid = msg.key.remoteJid;

    try {
      await react(sock, msg, "⏳");

      const buffer = await downloadVideo(video);
      if (!buffer.length) throw new Error("Video vacio.");

      await fs.promises.writeFile(input, buffer);

      const { stdout } = await run(ffprobeStatic.path, [
        "-v", "error",
        "-show_entries", "stream=codec_type",
        "-of", "json",
        input
      ]);

      const streams = JSON.parse(stdout).streams || [];

      if (!streams.some(s => s.codec_type === "audio")) {
        throw new Error("El video no contiene audio.");
      }

      const { buffer: webpBuffer, size } =
        await makeWebp(input, webp);

      const audioBuffer = await makeOpus(input, audio, dir);

      const upload = {
        upload: sock.waUploadToServer,
        logger
      };

      const { stickerMessage } = await prepareWAMessageMedia(
        { sticker: webpBuffer },
        upload
      );

      const { audioMessage } = await prepareWAMessageMedia(
        { audio: audioBuffer },
        upload
      );

      stickerMessage.isAnimated = true;
      stickerMessage.width = size;
      stickerMessage.height = size;
      stickerMessage.audioMessage = audioMessage;
      audioMessage.mimetype = "audio/ogg; codecs=opus";

      const content = {
        audioStickerMessage: {
          message: { stickerMessage }
        }
      };

      const waMessage = generateWAMessageFromContent(
        jid,
        content,
        { userJid: sock.user.id, quoted: msg }
      );

      await sock.relayMessage(jid, waMessage.message, {
        messageId: waMessage.key.id
      });

      await react(sock, msg, "✅");
      console.log("STICKER CON AUDIO ENVIADO:", waMessage.key.id);

    } catch (error) {
      console.error("ERROR EN .sa:", error);

      await react(sock, msg, "❌");

      try {
        await sock.sendMessage(
          jid,
          { text: "No se pudo crear el sticker: " + error.message },
          { quoted: msg }
        );
      } catch {}

    } finally {
      await fs.promises.rm(dir, {
        recursive: true,
        force: true
      });
    }
  }
}
