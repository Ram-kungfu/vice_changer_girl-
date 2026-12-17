/* Firebase web push के लिए service worker */
const params = new URL(self.location.href).searchParams;
let cfg = null;
try { cfg = JSON.parse(params.get("cfg") || "null"); } catch (_e) { cfg = null; }

importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-app-compat.js");
importScripts("https://www.gstatic.com/firebasejs/10.12.2/firebase-messaging-compat.js");

if (cfg) {
  firebase.initializeApp(cfg);
  firebase.messaging();
}
