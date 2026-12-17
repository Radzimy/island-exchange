import { agencyPage } from "./agencyPage.js";
import { columnWidths } from "./pageStyles.js";

export const nidPage = agencyPage({
  title: "RISD — National ID",
  flow: "Person checked against the National Population Registry → NID card (biometrics from 12, digital ID from 14)",
  apiBase: "/api/v1/nid/",
  layout: "stacked",
  styles: columnWidths("cards", [10, 12, 15, 8, 9, 8, 14, 8, 7]),
  body: `<div class="card">
  <h2>Enrol and issue a card</h2>
  <div class="scroll"><form id="enrol-form">
    <label>UIN<input name="uin" required /></label>
    <label>First name<input name="firstName" required /></label>
    <label>Surname<input name="surname" required /></label>
    <label>Date of birth<input name="dateOfBirth" data-date required /></label>
    <label>Face capture reference<input name="faceRef" placeholder="From age 12" /></label>
    <label>Fingerprint capture reference<input name="fingerprintRef" placeholder="From age 12" /></label>
    <label>ABIS search reference<input name="abisSearchRef" placeholder="From age 12" /></label>
    <label>UIN found by ABIS (if any)<input name="abisMatchedUin" /></label>
    <label>Reason for replacing a valid card<input name="replaceReason" /></label>
    <label>Officer ID<input name="officerId" required /></label>
    <button>Check and issue card</button>
  </form></div>
</div>

<div class="card">
  <h2>Cards</h2>
  <p class="tools"><button id="refresh">Check all cards against the NPR</button></p>
  <div class="scroll"><table id="cards"></table></div>
</div>`,
  script: `async function load() {
  try {
    const s = await api("state");
    table("cards", ["Card", "UIN", "Name", "Born", "Basis", "Valid until", "Status", "Biometrics", "Digital ID", ""], s.cards.map((c) => [
      c.card_no, c.uin, c.full_name, c.date_of_birth, c.residency_basis, c.valid_until,
      c.status + (c.ended_reason ? ": " + c.ended_reason : ""), c.has_biometrics ? "Yes" : "No", c.digital_id ? "Issued" : "No",
      c.status === "ACTIVE" && c.has_biometrics && !c.digital_id
        ? [button("Issue digital ID", () => act(async () => { await api("cards/" + encodeURIComponent(c.card_no) + "/digital-id", {}); return "Issued a digital ID to " + c.uin; }))]
        : "",
    ]));
  } catch (e) { banner("Could not load: " + e.message, true); }
}

$("enrol-form").onsubmit = (ev) => {
  ev.preventDefault();
  act(async () => {
    const out = await api("cards", values($("enrol-form")));
    $("enrol-form").reset();
    return "Issued " + out.cardNo + " to " + out.uin + ", valid until " + out.validUntil;
  });
};
$("refresh").onclick = () => act(async () => {
  const { closed } = await api("refresh", {});
  return closed.length ? "Closed " + closed.join(", ") : "All active cards are still valid";
});`,
});
