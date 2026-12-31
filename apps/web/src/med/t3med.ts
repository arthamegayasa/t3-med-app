/**
 * T3 Med: the one switch for what a patient workspace hides or renames in upstream's UI. Each
 * upstream file reads it in a one-line condition, listed in `docs/t3-med/FORK.md`; turning it
 * off gives upstream's chrome back. Typed `boolean` so those conditions stay live code.
 */
export const T3MED: boolean = true;
export const MED_ALPHA = T3MED && import.meta.env.VITE_T3MED_ALPHA === "1";

/** Med uses its own mark, with the full name in ordinary text. */
export const BRAND_WORD = T3MED ? "T3 Med" : "Code";
export const MED_HOME_LABEL = "T3 Med home";
export const MED_UNOFFICIAL = "Unofficial fork of T3 Code";
export const MED_CONNECTION_PENDING = "T3 Med could not confirm this workspace.";
