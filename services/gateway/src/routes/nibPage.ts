import { agencyPage } from "./agencyPage.js";

export const nibPage = agencyPage({
  title: "National Insurance Board",
  flow: "NID card verified → details taken from the National Population Registry → member",
  apiBase: "/api/v1/nib/",
  body: `<div class="card">
  <h2>Register a member</h2>
  <form id="member-form">
    <label>NID card no.<input name="nidCardNo" required /></label>
    <label>Date of birth<input name="dateOfBirth" type="date" required /></label>
    <label>Officer ID<input name="officerId" required /></label>
    <button>Verify and register</button>
  </form>
</div>

<div class="card">
  <h2>Members</h2>
  <p><button id="refresh">Update members from the NPR</button></p>
  <table id="members"></table>
</div>`,
  script: `async function load() {
  try {
    const s = await api("state");
    table("members", ["Member", "UIN", "Name", "Born", "Sex", "Citizenship", "Address", "Basis", "Status"], s.members.map((m) => [
      m.member_no, m.uin, m.full_name, m.date_of_birth, m.sex, m.citizenship, m.address, m.residency_basis,
      m.status + (m.inactive_reason ? ": " + m.inactive_reason : ""),
    ]));
  } catch (e) { banner("Could not load: " + e.message, true); }
}

$("member-form").onsubmit = (ev) => {
  ev.preventDefault();
  act(async () => {
    const out = await api("members", values($("member-form")));
    $("member-form").reset();
    return "Registered " + out.uin + " as " + out.memberNo;
  });
};
$("refresh").onclick = () => act(async () => {
  const { updated } = await api("refresh", {});
  return updated.length ? "Updated " + updated.join(", ") : "All members are up to date";
});`,
});
