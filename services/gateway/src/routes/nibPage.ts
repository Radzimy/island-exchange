import { memberPage } from "./memberPage.js";

export const nibPage = memberPage({
  title: "National Insurance Board",
  agency: "NIB",
  apiBase: "/api/v1/nib/",
  join: { label: "Register as a member", done: "Registered" },
  script: `const memberStatus = (m) => lines(m.status, m.inactive_reason);`,
});
