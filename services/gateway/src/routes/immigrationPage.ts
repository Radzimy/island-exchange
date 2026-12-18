import { agencyPage } from "./agencyPage.js";
import { columnWidths } from "./pageStyles.js";

export const immigrationPage = agencyPage({
  title: "Immigration Department",
  flow: "Permit applications → permit → National Population Registry",
  apiBase: "/api/v1/immigration/",
  layout: "quarters",
  styles: [
    columnWidths("applications", [14.5, 10.5, 10.5, 15, 12.5, 12.5, 12.5]),
    columnWidths("permits", [14.5, 16.5, 18, 11.5, 12.5, 14.5]),
    columnWidths("events", [16, 16.5, 14, 12.5, 13, 15.5]),
  ].join("\n"),
  body: `<div class="card">
  <h2>New permit application</h2>
  <div class="scroll"><form id="new-form">
    <label>Permit type<select name="permitType"><option value="WORK">Work</option><option value="ENDORSEE">Endorsee (family)</option><option value="HOME_OWNER">Home Owner</option></select></label>
    <label class="endorsee-only" hidden>Sponsor's work permit no.<input name="sponsorPermitNo" /></label>
    <label class="endorsee-only" hidden>Relationship to sponsor<select name="sponsorRelationship"><option value="">Choose…</option><option value="SPOUSE">Husband or wife</option><option value="CHILD">Son or daughter</option><option value="OTHER">Other, including stepchild</option></select></label>
    <label>First name<input name="firstName" required /></label>
    <label>Middle name<input name="middleName" /></label>
    <label>Surname<input name="surname" required /></label>
    <label>Sex<select name="sex"><option>F</option><option>M</option><option>U</option></select></label>
    <label>Date of birth<input name="dateOfBirth" data-date required /></label>
    <label>Citizenship<input name="citizenship" required /></label>
    <label>Marital status<select name="maritalStatus"><option>SINGLE</option><option>MARRIED</option><option>SEPARATED</option><option>DIVORCED</option><option>WIDOWED</option></select></label>
    <label>Address in the TCI<input name="address" required /></label>
    <label>Mother's UIN (if known)<input name="motherUin" /></label>
    <label>Father's UIN (if known)<input name="fatherUin" /></label>
    <label>TCI birth certificate no. (if born here)<input name="birthCertificateNo" /></label>
    <label>Valid from<input name="validFrom" data-date required /></label>
    <label>Valid until<input name="validUntil" data-date required /></label>
    <button>Submit application</button>
  </form></div>
</div>

<div class="card"><h2>Applications</h2><div class="scroll"><table id="applications"></table></div></div>
<div class="card">
  <h2>Permits</h2>
  <p class="tools"><button id="expire">Cancel expired permits</button></p>
  <div class="scroll"><table id="permits"></table></div>
</div>
<div class="card"><h2>Sent to the NPR</h2><div class="scroll"><table id="events"></table></div></div>

<dialog id="renew-dialog">
  <h2 id="renew-title"></h2>
  <form id="renew-form">
    <label>Valid from<input name="validFrom" data-date required /></label>
    <label>Valid until<input name="validUntil" data-date required /></label>
    <label>New address (if changed)<input name="address" /></label>
    <label>New surname (if changed)<input name="surname" /></label>
    <label>Marital status<select name="maritalStatus"><option value="">No change</option><option>SINGLE</option><option>MARRIED</option><option>SEPARATED</option><option>DIVORCED</option><option>WIDOWED</option></select></label>
    <label id="renew-relationship">Relationship to sponsor<select name="sponsorRelationship"><option value="">No change</option><option value="SPOUSE">Husband or wife</option><option value="CHILD">Son or daughter</option><option value="OTHER">Other, including stepchild</option></select></label>
    <p id="renew-error" class="warn full" hidden></p>
    <div class="full"><button>Submit renewal</button><button type="button" class="secondary" data-close>Cancel</button></div>
  </form>
</dialog>`,
  script: `async function load() {
  try {
    const s = await api("state");
    table("applications", ["Application", "Kind", "Permit", "Name", "Born", "Valid until", "Status", ""], s.applications.map((a) => [
      a.application_no, a.application_type, a.permit_type, nameOf(a), a.date_of_birth, a.valid_until, a.status,
      a.status === "SUBMITTED" ? [button("Approve", () => openApprove(a)), button("Reject", () => reject(a), true)] : "",
    ]));
    table("permits", ["Permit", "UIN", "Name", "Type", "Valid from, until", "Status", ""], s.permits.map((p) => [
      p.permit_no, p.uin, nameOf(p), p.permit_type, lines(p.valid_from, p.valid_until), p.status,
      [
        ...(p.status === "ACTIVE" || p.status === "EXPIRED" ? [button("Renew", () => openRenew(p))] : []),
        ...(p.status === "ACTIVE" ? [button("Withdraw", () => withdraw(p), true)] : []),
      ],
    ]));
    table("events", ["Event", "UIN", "Permit", "Expiry", "Citizenship", "Address", "Effective"], s.nprEvents.map((e) => [
      e.event_type, e.uin, e.permit_no, e.payload.expiryDate, e.payload.citizenship, e.payload.address, e.effective_date,
    ]));
  } catch (e) { banner("Could not load: " + e.message, true); }
}

const newForm = $("new-form");
newForm.permitType.onchange = () => {
  document.querySelectorAll(".endorsee-only").forEach((el) => { el.hidden = newForm.permitType.value !== "ENDORSEE"; });
};
newForm.onsubmit = (ev) => {
  ev.preventDefault();
  const body = values(newForm);
  if (body.permitType !== "ENDORSEE") { delete body.sponsorPermitNo; delete body.sponsorRelationship; }
  act(async () => {
    const out = await api("applications", body);
    newForm.reset();
    newForm.permitType.onchange();
    return "Submitted " + out.applicationNo;
  });
};

function withdraw(p) {
  const reason = prompt("Withdraw " + p.permit_no + "?" + (p.permit_type === "WORK" ? " This also ends the family's endorsee permits." : "") + " Enter the reason:");
  if (reason) act(async () => { const { familyPermitsEnded } = await api("permits/" + encodeURIComponent(p.permit_no) + "/withdraw", { reason });
    return "Withdrew " + [p.permit_no, ...familyPermitsEnded].join(", "); });
}
function openRenew(p) {
  current = p;
  $("renew-title").textContent = "Renew " + p.permit_no + " — " + nameOf(p);
  $("renew-form").reset();
  $("renew-relationship").hidden = p.permit_type !== "ENDORSEE";
  $("renew-error").hidden = true;
  $("renew-dialog").showModal();
}
$("renew-form").onsubmit = async (ev) => {
  ev.preventDefault();
  try {
    const out = await api("renewals", { ...values(ev.target), previousPermitNo: current.permit_no });
    $("renew-dialog").close();
    banner("Submitted renewal " + out.applicationNo);
    await load();
  } catch (e) { $("renew-error").textContent = e.message; $("renew-error").hidden = false; }
};
$("expire").onclick = () => act(async () => {
  const { expired } = await api("permits/expire-due", {});
  return expired.length ? "Cancelled " + expired.join(", ") : "No permits are past their expiry date";
});`,
});
