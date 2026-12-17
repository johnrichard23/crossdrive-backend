/**
 * Philippine mobile numbers, the same rules and words as the app's
 * `PhilippineMobile`: "+63 917…", "63917…" and "0917-…" all become "0917…".
 */
export function normalizedMobile(text: string): string | undefined {
  let digits = text.replace(/\D/g, "");
  if (digits.startsWith("63") && digits.length === 12) digits = `0${digits.slice(2)}`;
  return digits.length === 11 && digits.startsWith("09") ? digits : undefined;
}

/** What is wrong with the number, in the person's words; `undefined` when it is fine. */
export function mobileProblem(text: string): string | undefined {
  if (normalizedMobile(text)) return undefined;
  const digits = text.replace(/\D/g, "");
  if (digits === "") return "Enter a mobile number.";
  if (digits.startsWith("63") || digits.startsWith("09") || digits === "0") {
    const wanted = digits.startsWith("63") ? 12 : 11;
    return digits.length < wanted
      ? "This number is too short. Enter all 11 digits, starting with 09."
      : "This number is too long. Enter 11 digits, starting with 09.";
  }
  return "Enter a mobile number that starts with 09.";
}
