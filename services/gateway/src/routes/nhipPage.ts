import { memberPage } from "./memberPage.js";
import { columnWidths } from "./pageStyles.js";

export const nhipPage = memberPage({
  title: "National Health Insurance Plan",
  agency: "NHIP",
  apiBase: "/api/v1/nhip/",
  join: { label: "Enrol as a member", done: "Enrolled" },
  styles: columnWidths("reviews", [42, 20]),
  extraBody: `<div id="review-box" hidden>
        <h3 style="margin-top:0">Deaths to review</h3>
        <p class="note">Coverage is on hold. Approve to end it, or reject to restore it.</p>
        <table id="reviews"></table>
        <div style="height:14px"></div>
      </div>`,
  script: `const COVERAGE = { ACTIVE: "Covered", BILLING_HOLD: "On hold", TERMINATED: "Ended" };
const HOLD = { PENDING_DEATH_VERIFICATION: "Death to review", DECEASED_VERIFIED: "Deceased", NO_RIGHT_TO_STAY: "No Islander Status or permit in force" };
const memberStatus = (m) => lines(COVERAGE[m.coverage_status] ?? m.coverage_status, HOLD[m.hold_reason] ?? m.hold_reason);
window.loadExtra = (s) => {
  $("review-box").hidden = !s.reviews.length;
  const decide = (r, decision, done) => act(async () => { await api("review", { queueId: r.id, decision }); return done + " " + r.uin; });
  table("reviews", ["Person", "Died", ""], s.reviews.map((r) => [
    lines(r.full_name, r.uin), r.date_of_death ? formatDate(r.date_of_death) : "-",
    [button("Approve", () => decide(r, "APPROVE", "Ended the coverage of")), button("Reject", () => decide(r, "REJECT", "Restored the coverage of"), true)],
  ]));
};`,
});
