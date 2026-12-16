"use strict";

const express = require("express");
const http = require("http");
const path = require("path");
const twilio = require("twilio");
const { Server } = require("socket.io");

const app = express();
app.disable("x-powered-by");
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

/* ---------- Twilio (असली नंबर पर कॉल) ---------- */
app.use(express.urlencoded({ extended: false }));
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

/* ---------- Static files ---------- */
app.use(
  express.static(path.join(__dirname, "public"), {
    etag: true,
    maxAge: "1h"
  })
);

/* ---------- Health endpoint ---------- */
app.get("/health", (_req, res) => {
  res.status(200).json({ ok: true, uptime: process.uptime() });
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
