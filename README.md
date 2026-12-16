# vice_changer_girl-
# Female Voice Call

Free WebRTC voice call app that transforms your voice into a female voice in real-time. No API keys, no paid services.

## Features
- Real-time pitch shifting + EQ filtering (Web Audio API)
- WebRTC P2P audio (low latency)
- Socket.IO signaling
- 2-user room limit
- Adjustable pitch (3.0 – 8.5 semitones)

## Requirements
- Node.js >= 18
- Modern browser (Chrome/Edge/Firefox)
- **HTTPS or localhost** (mic requires secure context)

## Run locally
```bash
npm install
npm start
# open http://localhost:3000
```

## Test
1. दो ब्राउज़र टैब/डिवाइस खोलें।
2. दोनों में एक ही Call Code डालें और "कॉल करें" दबाएँ।
3. हेडफोन लगाएँ (वरना इको आएगी)।

## Deploy
- Render / Railway / Fly.io जैसी HTTPS सेवा पर deploy करें, या ngrok/cloudflared से HTTPS tunnel बनाएँ।
- अलग-अलग नेटवर्क पर पक्की कॉलिंग के लिए अपना TURN (coturn) सर्वर लगाएँ।
- Health check: `/health`
