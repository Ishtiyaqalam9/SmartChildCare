import { initializeApp } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-app.js";
import { getDatabase, ref, onValue } from "https://www.gstatic.com/firebasejs/10.12.2/firebase-database.js";

const firebaseConfig = {
  apiKey: "AIzaSyCo8A6r15UfQb7AWLnzyCDeE6jL4Nw5N2M",
  authDomain: "smartchildcare-b7657.firebaseapp.com",
  databaseURL: "https://smartchildcare-b7657-default-rtdb.firebaseio.com",
  projectId: "smartchildcare-b7657",
  storageBucket: "smartchildcare-b7657.firebasestorage.app",
  messagingSenderId: "985607092371",
  appId: "1:985607092371:web:c87301ab04948dafe8b566",
  measurementId: "G-ZZ3RHW7W12"
};

const app = initializeApp(firebaseConfig);
const db = getDatabase(app);
const liveRef = ref(db, "smart_child_care/live");

const banner = document.getElementById("alert-banner");
const connBadge = document.getElementById("conn-badge");
const eventLog = document.getElementById("event-log");
let lastStatus = "";

onValue(liveRef, (snapshot) => {
  const data = snapshot.val();
  if (!data) {
    connBadge.textContent = "DB Connected (No Data Yet)";
    connBadge.className = "badge online";
    return;
  }

  connBadge.textContent = "Live Connected";
  connBadge.className = "badge online";

  document.getElementById("temp").textContent = `${Number(data.temperature ?? 0).toFixed(1)} °C`;
  document.getElementById("hum").textContent = `${Number(data.humidity ?? 0).toFixed(1)} %`;
  document.getElementById("motion").textContent = data.motion ? "Detected" : "Clear";
  document.getElementById("door").textContent = data.doorOpen ? "OPEN" : "Closed";
  document.getElementById("sound").textContent = data.sound > 2200 ? `Loud (${data.sound})` : `Quiet (${data.sound ?? 0})`;
  document.getElementById("vib").textContent = data.vibration ? "Impact!" : "Normal";
  document.getElementById("dist").textContent = `${data.distance ?? "--"} cm`;

  const kitchen = data.zones?.kitchen || "Safe";
  const chem = data.zones?.chemical || "Safe";
  const wash = data.zones?.washroom || "Dry";

  document.getElementById("kitchen-val").textContent = kitchen;
  document.getElementById("chem-val").textContent = chem;
  document.getElementById("wash-val").textContent = wash;

  document.getElementById("zone-kitchen").classList.toggle("zone-danger", kitchen !== "Safe");
  document.getElementById("zone-chem").classList.toggle("zone-danger", chem !== "Safe");
  document.getElementById("zone-wash").classList.toggle("zone-danger", wash !== "Dry");

  const statusText = data.status || "Normal";
  document.getElementById("system-status").textContent = statusText;
  document.getElementById("last-updated").textContent = `Updated: ${new Date().toLocaleTimeString()}`;

  banner.className = data.danger ? "alert-danger" : "alert-normal";

  if (statusText !== "Normal" && statusText !== lastStatus) {
    const li = document.createElement("li");
    li.textContent = `[${new Date().toLocaleTimeString()}] ${statusText}`;
    eventLog.prepend(li);
  }
  lastStatus = statusText;
});