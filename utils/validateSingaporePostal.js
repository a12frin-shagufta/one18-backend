import axios from "axios";

export function validateSingaporePostal(postalCode) {
  if (!/^\d{6}$/.test(postalCode)) {
    return { valid: false };
  }

  /* The area lookup here was wrong for most of Singapore: 53/54/55 were
     labelled Tampines when they are Hougang, Punggol and Serangoon, and
     67/68/69 were labelled Woodlands when they are Bukit Panjang and Choa
     Chu Kang. A customer with a Hougang postcode was shown "Delivering to
     Tampines" and messaged to ask what was wrong instead of ordering.

     The label was cosmetic — delivery always goes to the address the
     customer enters — so it's removed rather than left half-right. If it
     comes back, it needs the full official district table, not a handful
     of guessed prefixes. */
  return {
    valid: true,
    area: "",
  };
}