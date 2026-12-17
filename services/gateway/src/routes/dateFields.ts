/**
 * Browser script for date boxes: <input data-date>. The date is typed as DD/MM/YYYY
 * and the slashes are added on the way, because Safari's own date box doesn't move
 * from day to month to year while typing. A pasted YYYY-MM-DD date also works.
 * isoDate(input) returns YYYY-MM-DD, or "" if the box doesn't hold a real date.
 */
export const dateFieldsScript = String.raw`
function isoDate(input) {
  const [, day, month, year] = input.value.trim().match(/^(\d\d)\/(\d\d)\/(\d{4})$/) ?? [];
  const iso = year + "-" + month + "-" + day;
  const date = new Date(iso + "T00:00:00Z");
  const real = year >= "1900" && !isNaN(date) && date.toISOString().startsWith(iso);
  return real ? iso : "";
}
function formatDate(text) {
  const iso = text.trim().match(/^(\d{4})-(\d\d)-(\d\d)$/);
  if (iso) return [iso[3], iso[2], iso[1]].join("/");
  const parts = [""];
  const full = () => parts.length < 3 && parts.at(-1).length === 2;
  for (const char of text) {
    if (/\d/.test(char)) {
      if (full()) parts.push("");
      if (parts.at(-1).length < 4) parts[parts.length - 1] += char;
    } else if (parts.length < 3 && parts.at(-1)) {
      parts.push(parts.pop().padStart(2, "0"), "");
    }
  }
  if (full()) parts.push("");
  return parts.join("/");
}
document.querySelectorAll("input[data-date]").forEach((input) => {
  input.placeholder = "DD/MM/YYYY";
  input.inputMode = "numeric";
  input.autocomplete = "off";
  const check = () => input.setCustomValidity(input.value.trim() && !isoDate(input) ? "Enter a real date as DD/MM/YYYY, such as 05/03/1985" : "");
  input.addEventListener("input", (ev) => {
    // Leave the text alone while it is being deleted or corrected in the middle.
    const typedAtEnd = input.selectionStart === input.value.length && !ev.inputType?.startsWith("delete");
    if (typedAtEnd) input.value = formatDate(input.value);
    check();
  });
  input.addEventListener("change", () => { input.value = formatDate(input.value).replace(/\/+$/, ""); check(); });
  input.form?.addEventListener("reset", () => input.setCustomValidity(""));
});
`;
