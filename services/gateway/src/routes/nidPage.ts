import { agencyPage } from "./agencyPage.js";
import { columnWidths } from "./pageStyles.js";

// No fingerprint scanner is connected, so that capture is simulated.
export const nidPage = agencyPage({
  title: "RISD — National ID",
  flow: "Person found in the National Population Registry → face and fingerprints (from 12) → NID card (digital ID from 14)",
  apiBase: "/api/v1/nid/",
  layout: "stacked",
  styles: `${columnWidths("cards", [10, 12, 14, 8, 9, 8, 13, 7.5, 6.5])}
.steps { display: grid; grid-template-columns: 1.3fr 1.2fr 1fr; gap: 20px; }
.steps h3 { margin: 0 0 8px; font-size: 13px; }
.steps form { grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 8px; }
.note { margin: 0 0 8px; font-size: 12px; color: #475569; }
fieldset { border: 0; margin: 0; padding: 0; min-width: 0; }
fieldset:disabled { opacity: 0.45; }
dl { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 8px; margin: 10px 0 0; }
dt { font-size: 11px; color: #475569; }
dd { margin: 0; font-size: 13px; font-weight: 600; overflow-wrap: anywhere; }
.captures { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; }
.capture { display: grid; grid-template-columns: 78px minmax(0, 1fr); gap: 8px; align-items: center; font-size: 12px; }
.capture button { display: block; width: 100%; margin-bottom: 4px; }
.frame { width: 78px; height: 98px; display: grid; place-items: center; text-align: center; overflow: hidden; border: 1px solid #cbd5e1; border-radius: 6px; background: #f1f5f9; color: #475569; font-size: 11px; }
.frame.done { border-color: #15803d; color: #15803d; font-weight: 600; }
.frame video, .frame img { width: 100%; height: 100%; object-fit: cover; }
#card-dialog { width: fit-content; }
#nid-card { width: 85.6mm; height: 54mm; padding: 4mm; display: grid; grid-template-columns: 22mm minmax(0, 1fr); grid-template-rows: auto minmax(0, 1fr); gap: 2mm 4mm; border: 1px solid #94a3b8; border-radius: 3mm; background: #fff; color: #0f172a; font-size: 8pt; print-color-adjust: exact; -webkit-print-color-adjust: exact; }
#nid-card header { grid-column: 1 / -1; display: block; font-size: 8.5pt; font-weight: 700; color: #0369a1; }
#nid-card .frame { width: 22mm; height: 28mm; }
#nid-card dl { gap: 1mm 2mm; margin: 0; grid-template-columns: repeat(2, minmax(0, 1fr)); align-content: start; }
#nid-card dt { font-size: 5.5pt; } #nid-card dd { font-size: 7.5pt; }
@media (max-width: 1099px) { .steps { grid-template-columns: minmax(0, 1fr); } }
@media print {
  body { display: block; height: auto; padding: 0; background: #fff; }
  body > :not(#card-dialog), #card-dialog > :not(#nid-card) { display: none !important; }
  #card-dialog { position: static; border: 0; margin: 0; padding: 0; }
  #card-dialog::backdrop { display: none; }
}`,
  body: `<div class="card">
  <h2>Issue a card</h2>
  <div class="scroll steps">
    <section>
      <h3>1. Find the person</h3>
      <form id="find-form">
        <label>UIN<input name="uin" required autocomplete="off" placeholder="UIN-000000000000" /></label>
        <button>Find in the NPR</button>
      </form>
      <dl id="person" hidden></dl>
    </section>
    <fieldset id="capture-step" disabled>
      <h3>2. Face and fingerprints</h3>
      <p class="note" id="capture-note"></p>
      <div class="captures" id="captures">
        <div class="capture"><div class="frame" id="face-frame"></div><div><button type="button" id="camera">Use camera</button><button type="button" id="choose-photo" class="secondary">Choose photo</button><input type="file" id="photo-file" accept="image/*" hidden /></div></div>
        <div class="capture"><div class="frame" id="finger-frame"></div><div><button type="button" id="scan">Simulate scan</button></div></div>
      </div>
    </fieldset>
    <fieldset id="issue-step" disabled>
      <h3>3. Print and issue</h3>
      <p class="note" id="issue-note"></p>
      <form id="issue-form">
        <label>Officer ID<input name="officerId" required /></label>
        <label id="reason-field" hidden>Reason for a new card<input name="replaceReason" placeholder="Lost, damaged..." /></label>
        <button class="full">Issue and print card</button>
      </form>
    </fieldset>
  </div>
</div>

<div class="card">
  <h2>Cards</h2>
  <p class="note"><button id="refresh">Cancel cards that are no longer valid</button> Closes the cards of people who have died, lost the right to stay, or whose card has expired. This also runs by itself every day.</p>
  <div class="scroll"><table id="cards"></table></div>
</div>`,
  dialogs: `<dialog id="card-dialog">
  <h2>Card ready to print</h2>
  <div id="nid-card"><header>Turks and Caicos Islands — National ID</header><div class="frame" id="card-photo"></div><dl id="card-details"></dl></div>
  <p><button id="print">Print card</button> <button type="button" class="secondary" data-close>Close</button></p>
</dialog>`,
  script: `const BASIS = { ISLANDER: "TCI Islander", WORK: "Work permit", ENDORSEE: "Endorsee permit", HOME_OWNER: "Home Owner permit" };
let cards = [];
async function load() {
  try {
    cards = (await api("state")).cards;
    table("cards", ["Card", "UIN", "Name", "Born", "Basis", "Valid until", "Status", "Biometrics", "Digital ID", ""], cards.map((c) => [
      c.card_no, c.uin, c.full_name, c.date_of_birth, c.residency_basis, c.valid_until,
      c.status + (c.ended_reason ? ": " + c.ended_reason : ""), c.has_biometrics ? "Yes" : "No", c.digital_id ? "Issued" : "No",
      c.status !== "ACTIVE" ? "" : [
        button("Print", () => showCard(c.card_no), true),
        ...(c.has_biometrics && !c.digital_id
          ? [button("Issue digital ID", () => act(async () => { await api("cards/" + encodeURIComponent(c.card_no) + "/digital-id", {}); return "Issued a digital ID to " + c.uin; }))]
          : []),
      ],
    ]));
  } catch (e) { banner("Could not load: " + e.message, true); }
}

function details(id, entries) {
  $(id).replaceChildren(...entries.map(([name, value]) => {
    const group = document.createElement("div");
    const dt = document.createElement("dt"); dt.textContent = name;
    const dd = document.createElement("dd"); dd.textContent = value || "-";
    group.append(dt, dd);
    return group;
  }));
}

// What has been captured for the person on screen.
let person = null, fingerprintRef = null, photo = null, camera = null;
function stopCamera() {
  camera?.getTracks().forEach((track) => track.stop());
  camera = null;
  $("camera").textContent = photo ? "Retake" : "Use camera";
}
function setFrame(id, content, done) {
  $(id).replaceChildren(content);
  $(id).classList.toggle("done", done);
  if (done) $("banner").hidden = true;
}
function showPerson(found) {
  person = found; fingerprintRef = photo = null;
  stopCamera();
  setFrame("face-frame", "Face", false);
  setFrame("finger-frame", "Fingerprints", false);
  $("issue-form").reset();
  $("person").hidden = !found;
  $("issue-step").disabled = !found;
  $("capture-step").disabled = found?.biometrics !== "NEEDED";
  $("captures").hidden = Boolean(found) && found.biometrics !== "NEEDED";
  $("capture-note").textContent = !found ? "Find the person first."
    : found.biometrics === "NEEDED" ? "Capture both before issuing the card."
    : found.biometrics === "ON_FILE" ? "Already on file. No new capture is needed."
    : "Not needed: the person is under 12.";
  const card = found?.currentCard;
  $("reason-field").hidden = !card;
  $("issue-form").replaceReason.required = Boolean(card);
  $("issue-note").textContent = !found ? "" : card
    ? "Already holds " + card.cardNo + ". A new card replaces it."
    : "The card will be valid until " + formatDate(found.cardValidUntil) + ".";
  if (found) details("person", [
    ["First name", found.firstName], ["Surname", found.surname], ["Date of birth", formatDate(found.dateOfBirth)],
    ["Sex", found.sex], ["Citizenship", found.citizenship], ["Entitled by", BASIS[found.residencyBasis]],
  ]);
}

const findForm = $("find-form");
findForm.uin.oninput = () => { if (person) showPerson(null); };
findForm.onsubmit = async (ev) => {
  ev.preventDefault();
  const typed = findForm.uin.value.trim().toUpperCase();
  const uin = /^[0-9]+$/.test(typed) ? "UIN-" + typed : typed;
  findForm.uin.value = uin;
  showPerson(null);
  try {
    const found = await api("lookup", { uin });
    // Ignore an answer for a UIN that has been changed since.
    if (findForm.uin.value !== uin) return;
    $("banner").hidden = true;
    showPerson(found);
  } catch (e) { banner(e.message, true); }
};

// Keeps the middle of the picture, in the shape of the frame.
function usePhoto(source, sourceWidth, sourceHeight) {
  const height = Math.min(sourceHeight, sourceWidth / 0.8), width = height * 0.8;
  const canvas = document.createElement("canvas");
  canvas.width = 480; canvas.height = 600;
  canvas.getContext("2d").drawImage(source, (sourceWidth - width) / 2, (sourceHeight - height) / 2, width, height, 0, 0, 480, 600);
  photo = canvas.toDataURL("image/jpeg", 0.9);
  stopCamera();
  setFrame("face-frame", picture(photo), true);
}
$("camera").onclick = async () => {
  const holder = person;
  if (camera) {
    const video = $("face-frame").querySelector("video");
    if (!video.videoWidth) return;
    usePhoto(video, video.videoWidth, video.videoHeight);
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ video: { facingMode: "user" } });
    if (person !== holder || camera) { stream.getTracks().forEach((track) => track.stop()); return; }
    camera = stream; photo = null;
    const video = document.createElement("video");
    video.muted = true; video.playsInline = true; video.autoplay = true; video.srcObject = stream;
    setFrame("face-frame", video, false);
    $("camera").textContent = "Starting...";
    await video.play();
    if (camera === stream) $("camera").textContent = "Take photo";
  } catch {
    if (person !== holder) return;
    stopCamera();
    if (!photo) setFrame("face-frame", "Face", false);
    banner("The camera can't be used. Allow it in the browser, or click Choose photo.", true);
  }
};
$("choose-photo").onclick = () => $("photo-file").click();
$("photo-file").onchange = async (ev) => {
  const file = ev.target.files[0], holder = person;
  ev.target.value = "";
  if (!file) return;
  const url = URL.createObjectURL(file);
  const img = picture(url);
  try {
    await img.decode();
    if (person === holder) usePhoto(img, img.naturalWidth, img.naturalHeight);
  } catch { banner("That file can't be opened as a picture.", true); }
  URL.revokeObjectURL(url);
};
$("scan").onclick = () => {
  fingerprintRef = "FP-" + crypto.randomUUID();
  setFrame("finger-frame", "Fingerprints captured", true);
};
function picture(src) {
  const img = document.createElement("img");
  img.src = src; img.alt = "Photo of the card holder";
  return img;
}

$("issue-form").onsubmit = async (ev) => {
  ev.preventDefault();
  if (person.biometrics === "NEEDED" && !(photo && fingerprintRef)) {
    banner("Capture the face and the fingerprints first.", true);
    return;
  }
  await act(async () => {
    const out = await api("cards", { ...values(ev.target), uin: person.uin, photo: photo && photo.split(",")[1], fingerprintRef });
    findForm.reset();
    showPerson(null);
    await load();
    showCard(out.cardNo);
    return "Issued " + out.cardNo + " to " + out.uin + ", valid until " + formatDate(out.validUntil);
  });
};

function showCard(cardNo) {
  const c = cards.find((card) => card.card_no === cardNo);
  if (!c) return;
  setFrame("card-photo", c.has_photo ? picture(API + "cards/" + encodeURIComponent(cardNo) + "/photo") : "No photo", false);
  details("card-details", [
    ["Name", c.full_name], ["UIN", c.uin], ["Date of birth", formatDate(c.date_of_birth)], ["Sex", c.sex],
    ["Citizenship", c.citizenship], ["Status", BASIS[c.residency_basis]], ["Card no.", c.card_no], ["Valid until", formatDate(c.valid_until)],
  ]);
  $("card-dialog").showModal();
}
$("print").onclick = () => window.print();

$("refresh").onclick = () => act(async () => {
  const { closed } = await api("refresh", {});
  return closed.length ? "Closed " + closed.join(", ") : "All active cards are still valid";
});
showPerson(null);`,
});
