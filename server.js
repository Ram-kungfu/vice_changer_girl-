"use strict";

const express = require("express");
const http = require("http");
const path = require("path");
const fs = require("fs");
const twilio = require("twilio");
const { Server } = require("socket.io");

const app = express();
app.disable("x-powered-by");
app.set("trust proxy", 1);
const server = http.createServer(app);

const io = new Server(server, {
  cors: { origin: "*", methods: ["GET", "POST"] },
  pingTimeout: 30000,
  pingInterval: 25000,
  maxHttpBufferSize: 1e6
});

const PORT = Number(process.env.PORT) || 3000;
const MAX_ROOM_SIZE = 2;
const MAX_CODE_LENGTH = 64;
const CODE_PATTERN = /^[a-zA-Z0-9_-]{1,64}$/;
const ID_PATTERN = /^[a-zA-Z0-9_-]{2,32}$/;
const APP_PIN = process.env.APP_PIN || "";

function pinOk(p) {
  return !APP_PIN || String(p || "") === APP_PIN;
}

/* ---------- Body parsers ---------- */
app.use(express.urlencoded({ extended: false }));
app.use(express.json({ limit: "10kb" }));

/* ---------- Firebase (पुश सूचना) ---------- */
let fcm = null;
try {
  const raw = process.env.FIREBASE_SERVICE_ACCOUNT;
  if (raw) {
    const admin = require("firebase-admin");
    admin.initializeApp({ credential: admin.credential.cert(JSON.parse(raw)) });
    fcm = admin.messaging();
    console.log("✅ Firebase push चालू");
  } else {
    console.log("ℹ️ FIREBASE_SERVICE_ACCOUNT नहीं मिला, पुश सूचना बंद है");
  }
} catch (err) {
  console.error("Firebase शुरू नहीं हुआ:", err.message);
  fcm = null;
}

/* ---------- Users (ID -> push tokens) ---------- */
const USERS_FILE = path.join(__dirname, "users.json");
let users = {};
try {
  users = JSON.parse(fs.readFileSync(USERS_FILE, "utf8")) || {};
} catch (_e) {
  users = {};
}
function saveUsers() {
  try {
    fs.writeFileSync(USERS_FILE, JSON.stringify(users));
  } catch (_e) { /* ignore */ }
}

/* ---------- Twilio (असली नंबर पर कॉल) ---------- */
app.use("/twilio", express.static(
  path.join(__dirname, "node_modules/@twilio/voice-sdk/dist")
));

app.get("/token", (_req, res) => {
  try {
    const { AccessToken } = twilio.jwt;
    const token = new AccessToken(
      process.env.TWILIO_ACCOUNT_SID,
      process.env.TWILIO_API_KEY,
      process.env.TWILIO_API_SECRET,
      { identity: "shop-owner", ttl: 3600 }
    );
    token.addGrant(new AccessToken.VoiceGrant({
      outgoingApplicationSid: process.env.TWILIO_TWIML_APP_SID
    }));
    res.json({ token: token.toJwt() });
  } catch (e) {
    res.status(500).json({ error: e.message });
  }
});

app.post("/voice", (req, res) => {
  const to = String(req.body.To || "").replace(/[^\d+]/g, "");
  const vr = new twilio.twiml.VoiceResponse();
  if (!/^\+\d{8,15}$/.test(to)) {
    vr.say("Invalid number");
  } else {
    vr.dial({ callerId: process.env.TWILIO_CALLER_ID }).number(to);
  }
  res.type("text/xml").send(vr.toString());
});

/* ---------- ऐप सेटिंग (Firebase web config) ---------- */
app.get("/app-config", (_req, res) => {
  let firebaseCfg = null;
  try {
    if (process.env.FIREBASE_WEB_CONFIG) {
      firebaseCfg = JSON.parse(process.env.FIREBASE_WEB_CONFIG);
    }
  } catch (_e) {
    firebaseCfg = null;
  }
  res.json({
    firebase: firebaseCfg,
    vapidKey: process.env.FIREBASE_VAPID_KEY || null,
    pinRequired: !!APP_PIN
  });
});

/* ---------- TURN सर्वर की जानकारी (कॉल जुड़ने के लिए) ---------- */
let iceCache = { at: 0, servers: null };
app.get("/ice-servers", async (_req, res) => {
  res.set("Cache-Control", "no-store");
  try {
    const clean = (v) => String(v || "").trim().replace(/^["']+|["']+$/g, "");

    /* तरीका 1: सीधा username + credential (Metered की नई स्क्रीन वाला) */
    const user = clean(process.env.METERED_USERNAME);
    const cred = clean(process.env.METERED_CREDENTIAL);
    if (user && cred) {
      const host = clean(process.env.METERED_TURN_HOST) || "global.relay.metered.ca";
      return res.json({
        iceServers: [
          { urls: "stun:stun.relay.metered.ca:80" },
          { urls: `turn:${host}:80`, username: user, credential: cred },
          { urls: `turn:${host}:80?transport=tcp`, username: user, credential: cred },
          { urls: `turn:${host}:443`, username: user, credential: cred },
          { urls: `turns:${host}:443?transport=tcp`, username: user, credential: cred }
        ],
        reason: "ok"
      });
    }

    /* तरीका 2: पुरानी API key वाला */
    if (iceCache.servers && Date.now() - iceCache.at < 10 * 60 * 1000) {
      return res.json({ iceServers: iceCache.servers, reason: "cache" });
    }
    const domain = clean(process.env.METERED_DOMAIN)
      .replace(/^https?:\/\//i, "")
      .replace(/\/.*$/, "");
    const key = clean(process.env.METERED_API_KEY);
    if (!domain || !key) {
      return res.json({
        iceServers: null,
        reason: "Render में METERED_USERNAME / METERED_CREDENTIAL नहीं मिला"
      });
    }

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    let r;
    try {
      r = await fetch(
        `https://${domain}/api/v1/turn/credentials?apiKey=${encodeURIComponent(key)}`,
        { signal: ctrl.signal }
      );
    } finally {
      clearTimeout(timer);
    }
    if (!r.ok) {
      throw new Error(`Metered ने HTTP ${r.status} दिया (domain या API key जाँचें)`);
    }
    const servers = await r.json();
    if (!Array.isArray(servers) || !servers.length) {
      throw new Error("Metered का जवाब सही नहीं");
    }

    iceCache = { at: Date.now(), servers };
    res.json({ iceServers: servers, reason: "ok" });
  } catch (err) {
    console.error("ice-servers error:", err.message);
    res.json({ iceServers: null, reason: err.message });
  }
});

/* ---------- रजिस्टर: ID + पुश टोकन ---------- */
app.post("/register", (req, res) => {
  const { id, pin, token, platform } = req.body || {};
  if (!pinOk(pin)) {
    return res.status(401).json({ ok: false, error: "PIN ग़लत है" });
  }
  const uid = String(id || "").trim();
  if (!ID_PATTERN.test(uid)) {
    return res.status(400).json({ ok: false, error: "ID सही नहीं है" });
  }
  if (typeof token === "string" && token.length > 10 && token.length < 4096) {
    /* यही टोकन किसी और ID पर हो तो वहाँ से हटाओ */
    for (const k of Object.keys(users)) {
      users[k] = users[k].filter((t) => t.token !== token);
      if (!users[k].length) delete users[k];
    }
    const list = users[uid] || [];
    list.push({
      token,
      platform: String(platform || "web").slice(0, 10),
      ts: Date.now()
    });
    users[uid] = list.slice(-5);
    saveUsers();
  }
  res.json({ ok: true, push: !!fcm });
});

/* ---------- रिंग: सामने वाले को कॉल की सूचना ---------- */
app.post("/ring", async (req, res) => {
  try {
    const { to, code, from, pin } = req.body || {};
    if (!pinOk(pin)) {
      return res.status(401).json({ ok: false, error: "PIN ग़लत है" });
    }
    const target = String(to || "").trim();
    const callCode = sanitizeCode(code);
    if (!ID_PATTERN.test(target) || !callCode) {
      return res.status(400).json({ ok: false, error: "ID या कोड सही नहीं है" });
    }
    const fromName = String(from || "कोई").slice(0, 32);
    const ts = Date.now();

    /* 1) पेज/ऐप खुला है तो सीधे socket से */
    const room = io.sockets.adapter.rooms.get("user:" + target);
    const online = !!(room && room.size > 0);
    if (online) {
      io.to("user:" + target).emit("incoming-call", {
        code: callCode,
        from: fromName,
        ts
      });
    }

    /* 2) ऐप बंद है तो Firebase पुश से */
    const list = users[target] || [];
    let pushSent = 0;
    if (fcm && list.length) {
      const base =
        process.env.PUBLIC_URL || `${req.protocol}://${req.get("host")}`;
      const link =
        `${base}/?ring=${encodeURIComponent(callCode)}` +
        `&from=${encodeURIComponent(fromName)}&ts=${ts}`;

      let removed = false;
      await Promise.all(
        list.map(async (t) => {
          try {
            await fcm.send({
              token: t.token,
              data: {
                type: "call",
                code: callCode,
                from: fromName,
                ts: String(ts)
              },
              notification: {
                title: "📞 कॉल आ रही है",
                body: `${fromName} आपको कॉल कर रहे हैं`
              },
              android: {
                priority: "high",
                ttl: 45000,
                notification: {
                  channelId: "calls",
                  sound: "default",
                  priority: "max",
                  defaultVibrateTimings: true
                }
              },
              webpush: {
                headers: { Urgency: "high", TTL: "45" },
                fcmOptions: { link }
              }
            });
            pushSent++;
          } catch (err) {
            const c = err && err.code;
            if (
              c === "messaging/registration-token-not-registered" ||
              c === "messaging/invalid-registration-token" ||
              c === "messaging/invalid-argument"
            ) {
              users[target] = (users[target] || []).filter(
                (x) => x.token !== t.token
              );
              removed = true;
            } else {
              console.error("FCM error:", err.message);
            }
          }
        })
      );
      if (removed) {
        if (!users[target].length) delete users[target];
        saveUsers();
      }
    }

    res.json({
      ok: true,
      online,
      push: pushSent,
      known: online || list.length > 0
    });
  } catch (err) {
    console.error("ring error:", err);
    res.status(500).json({ ok: false, error: "रिंग में एरर" });
  }
});

/* ---------- कॉल काटना (सामने वाला मना करे) ---------- */
app.post("/decline", (req, res) => {
  const code = sanitizeCode((req.body || {}).code);
  if (code) io.to(code).emit("call-declined");
  res.json({ ok: true });
});

/* ---------- Static files ---------- */
app.use(
  express.static(path.join(__dirname, "public"), {
    etag: true,
    maxAge: "1h"
  })
);

/* ---------- Health endpoint ---------- */
app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true, uptime: process.uptime(), push: !!fcm });
});

/* ---------- Root fallback ---------- */
app.get("/", (_req, res) => {
  res.sendFile(path.join(__dirname, "public", "index.html"));
});

/* ---------- 404 handler ---------- */
app.use((_req, res) => {
  res.status(404).json({ ok: false, error: "Not found" });
});

/* ---------- Express error handler ---------- */
app.use((err, _req, res, _next) => {
  console.error("Express error:", err);
  res.status(500).json({ ok: false, error: "Internal server error" });
});

/* ---------- Helpers ---------- */
function sanitizeCode(raw) {
  if (typeof raw !== "string") return null;
  const code = raw.trim();
  if (!code || code.length > MAX_CODE_LENGTH) return null;
  if (!CODE_PATTERN.test(code)) return null;
  return code;
}

function getRoomSize(room) {
  const r = io.sockets.adapter.rooms.get(room);
  return r ? r.size : 0;
}

/* ---------- Socket.IO signaling ---------- */
io.on("connection", (socket) => {
  let joinedRoom = null;

  /* उपलब्ध यूज़र: अपनी ID के कमरे में जुड़ो (कॉल की सूचना पाने के लिए) */
  socket.on("register-user", (data) => {
    try {
      if (!data || !pinOk(data.pin)) {
        socket.emit("register-error", "PIN ग़लत है");
        return;
      }
      const uid = String(data.id || "").trim();
      if (!ID_PATTERN.test(uid)) return;
      if (socket.data.userId) socket.leave("user:" + socket.data.userId);
      socket.data.userId = uid;
      socket.join("user:" + uid);
      socket.emit("registered", { id: uid });
    } catch (err) {
      console.error("register-user error:", err);
    }
  });

  socket.on("join-call", (rawCode) => {
    try {
      const code = sanitizeCode(rawCode);
      if (!code) {
        socket.emit(
          "call-error",
          "सही Call Code डालें (सिर्फ अक्षर, अंक, - और _)।"
        );
        return;
      }

      /* पहले से इसी रूम में है तो सिर्फ स्टेटस वापस भेजो */
      if (joinedRoom === code) {
        socket.emit("joined-call", { code, users: getRoomSize(code) });
        return;
      }

      /* दूसरे रूम में था तो पहले उसे छोड़ो */
      if (joinedRoom) {
        const oldRoom = joinedRoom;
        joinedRoom = null;
        socket.leave(oldRoom);
        socket.to(oldRoom).emit("user-left");
      }

      if (getRoomSize(code) >= MAX_ROOM_SIZE) {
        socket.emit(
          "call-error",
          "इस Call Code पर पहले से 2 लोग जुड़े हैं।"
        );
        return;
      }

      joinedRoom = code;
      socket.join(code);

      const updatedSize = getRoomSize(code);
      socket.emit("joined-call", { code, users: updatedSize });

      if (updatedSize > 1) {
        socket.to(code).emit("user-joined");
      }
    } catch (err) {
      console.error("join-call error:", err);
      socket.emit("call-error", "जॉइन करने में एरर: " + err.message);
    }
  });

  socket.on("offer", (data) => {
    try {
      if (!joinedRoom) return;
      if (!data || !data.sdp) return;
      socket.to(joinedRoom).emit("offer", { sdp: data.sdp });
    } catch (err) {
      console.error("offer error:", err);
      socket.emit("call-error", err.message);
    }
  });

  socket.on("answer", (data) => {
    try {
      if (!joinedRoom) return;
      if (!data || !data.sdp) return;
      socket.to(joinedRoom).emit("answer", { sdp: data.sdp });
    } catch (err) {
      console.error("answer error:", err);
      socket.emit("call-error", err.message);
    }
  });

  socket.on("ice", (data) => {
    try {
      if (!joinedRoom) return;
      if (!data || !data.candidate) return;
      socket.to(joinedRoom).emit("ice", { candidate: data.candidate });
    } catch (err) {
      console.error("ice error:", err);
      socket.emit("call-error", err.message);
    }
  });

  socket.on("disconnecting", () => {
    try {
      if (joinedRoom) {
        socket.to(joinedRoom).emit("user-left");
        joinedRoom = null;
      }
    } catch (err) {
      console.error("disconnecting error:", err);
    }
  });
});

/* ---------- Server error ---------- */
server.on("error", (err) => {
  console.error("Server error:", err.message);
  process.exit(1);
});

/* ---------- Graceful shutdown ---------- */
function shutdown(signal) {
  console.log(`\n${signal} received, shutting down...`);
  io.close(() => {
    server.close(() => {
      console.log("Server closed.");
      process.exit(0);
    });
  });
  setTimeout(() => process.exit(1), 10000).unref();
}

process.on("SIGINT", () => shutdown("SIGINT"));
process.on("SIGTERM", () => shutdown("SIGTERM"));

/* ---------- Start ---------- */
server.listen(PORT, () => {
  console.log(`✅ Server running on http://localhost:${PORT}`);
  console.log(`   Health check: http://localhost:${PORT}/health`);
});
