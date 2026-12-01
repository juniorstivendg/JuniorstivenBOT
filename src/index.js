import makeWASocket, {
  useMultiFileAuthState,
  DisconnectReason,
  normalizeMessageContent,
  fetchLatestBaileysVersion
} from "@whiskeysockets/baileys";

import pino from "pino";
import qrcode from "qrcode-terminal";
import { readFileSync } from "node:fs";
import { font } from "./font.js";

import {
  handleCommand,
  recordActivity,
  rememberImage,
  shouldDeleteMuted
} from "./commands.js";

let reconnectTimer = null;
let starting = false;
let stopped = false;

async function startBot() {
  if (starting || stopped) return;

  starting = true;

  try {
    console.log("Iniciando JUNIORSTIVEN BOT...");

    const { state, saveCreds } =
      await useMultiFileAuthState("auth_info");

    const waWebVersion = await fetchLatestBaileysVersion();
    console.log("Versión de WhatsApp Web:", waWebVersion.version.join("."));

    const sock = makeWASocket({
      auth: state,
    version: waWebVersion.version,
logger: pino({ level: "silent" }),
      printQRInTerminal: false,
      browser: ["JUNIORSTIVEN BOT", "Chrome", "1.0.0"],
      syncFullHistory: false,
      markOnlineOnConnect: true,
      connectTimeoutMs: 60000,
      defaultQueryTimeoutMs: 60000
    });

    sock.ev.on("creds.update", saveCreds);

    sock.ev.on("connection.update", ({ connection, lastDisconnect, qr }) => {
        if (qr) {
            console.log("ESCANEA EL QR CON WHATSAPP:");
            qrcode.generate(qr, { small: true });
        }
      if (connection === "connecting") {
        console.log("Conectando con WhatsApp...");
      }

      if (connection === "open") {
        starting = false;
        console.log("JUNIORSTIVEN BOT CONECTADO.");
        console.log("Esperando mensajes y comandos...");
      }

      if (connection === "close") {
        starting = false;

        const status = lastDisconnect?.error?.output?.statusCode;
    console.log("DETALLE 405:", lastDisconnect?.error?.message);
    console.log("TRAZA:", lastDisconnect?.error?.stack);
    console.log("DATOS:", JSON.stringify(lastDisconnect?.error?.data));

        console.log("CONEXIÓN CERRADA. Código:", status);

        if (status === DisconnectReason.loggedOut) {
          stopped = true;
          console.log("La sesión fue cerrada por WhatsApp.");
          return;
        }

        if (!reconnectTimer && !stopped) {
          reconnectTimer = setTimeout(() => {
            reconnectTimer = null;
            startBot();
          }, 5000);
        }
      }
    });

  
  sock.ev.on("group-participants.update", async ({ id, participants, action }) => {
    if (!["add", "remove", "leave"].includes(action)) return;

    for (const participant of participants || []) {
      try {
        const user = typeof participant === "string" ? participant : participant.id;
        if (!user) continue;

        const username = `@${user.split("@")[0]}`;
        const entering = action === "add";

        
      // WELCOME_EVENT_PATCH
let welcomeSettings = {};
try {
  const { readFileSync } = await import("node:fs");
  welcomeSettings = JSON.parse(
    readFileSync(new URL("../data/welcome.json", import.meta.url), "utf8")
  );
} catch {}

const groupSettings = welcomeSettings[id] || { welcome: true, bye: true };

if (entering ? groupSettings.welcome === false : groupSettings.bye === false) {
  continue;
}
const caption = entering
          ? `𝗪𝗘𝗟𝗖𝗢𝗠𝗘 ${username}\n\n• Espero que te sientas a gusto y la pases bien ✌🏽!`
          : `𝗕𝗬𝗘 ${username}\n\n• No te extrañaremos, ojala no vuelvas 😂!`;

let avatar = null;
try {
  const avatarUrl = await sock.profilePictureUrl(user, "image");
  const response = await fetch(avatarUrl);

  if (!response.ok) {
    throw new Error("HTTP " + response.status);
  }

  avatar = Buffer.from(await response.arrayBuffer());

  if (!avatar.length) {
    throw new Error("La imagen llegó vacía");
  }
} catch (error) {
  console.error("ERROR OBTENIENDO FOTO DE PERFIL:", error);
}

if (avatar) {
  await sock.sendMessage(id, {
    image: avatar,
    caption,
    mentions: [user]
  });
} else {
  await sock.sendMessage(id, {
    text: caption,
    mentions: [user]
  });
}

        const audioPath = new URL(
          entering ? "../media/welcome.mp3" : "../media/bye.mp3",
          import.meta.url
        );

        const audio = readFileSync(audioPath);

        await sock.sendMessage(id, {
          audio,
          mimetype: "audio/mpeg",
          ptt: false
        });

        console.log(
          entering ? "BIENVENIDA ENVIADA:" : "DESPEDIDA ENVIADA:",
          user
        );

      } catch (error) {
        console.error("ERROR EN BIENVENIDA/DESPEDIDA:", error);
      }
    }
  });

  sock.ev.on("messages.upsert", async ({ messages, type }) => {
      if (type !== "notify") return;

      for (const msg of messages) {
        try {
          if (!msg.message) continue;

          const content =
            normalizeMessageContent(msg.message) || msg.message;

          const text =
            content.conversation ||
            content.extendedTextMessage?.text ||
            content.imageMessage?.caption ||
            content.videoMessage?.caption ||
            content.documentMessage?.caption ||
            "";

          const jid = msg.key.remoteJid;

          if (!jid?.endsWith("@g.us")) continue;

          recordActivity(msg);
          await rememberImage(msg, sock);

          const cleanText = text.trim();

          if (
            shouldDeleteMuted(msg) &&
            !/^\.unmute(?:\s|$)/i.test(cleanText)
          ) {
            try {
              await sock.sendMessage(jid, {
                delete: msg.key
              });
            } catch (error) {
              console.error("ERROR ELIMINANDO MENSAJE:", error);
            }

            continue;
          }

          if (!cleanText.startsWith(".")) continue;

          const parts = cleanText.slice(1).trim().split(/\s+/);
          const command = parts.shift()?.toLowerCase();

          if (!command) continue;

          console.log("COMANDO DETECTADO:", command);

          const response = await handleCommand(
            command,
            sock,
            msg,
            parts
          );

          if (response) {
            await sock.sendMessage(
              jid,
              { text: command === "link" ? response : font(response) },
              { quoted: msg }
            );

            console.log("RESPUESTA ENVIADA:", command);
          }
        } catch (error) {
          console.error("ERROR PROCESANDO MENSAJE:", error);
        }
      }
    });

  } catch (error) {
    console.error("ERROR DE INICIO:", error);
    starting = false;

    if (!reconnectTimer && !stopped) {
      reconnectTimer = setTimeout(() => {
        reconnectTimer = null;
        startBot();
      }, 5000);
    }
  }
}

process.on("SIGINT", () => {
  stopped = true;

  if (reconnectTimer) {
    clearTimeout(reconnectTimer);
  }

  console.log("\nBot detenido. La sesión guardada se conserva.");
  process.exit(0);
});

startBot();
