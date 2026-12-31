/**
 * T3 Med: use the patient workspace's remote access dialog in the writable link slot.
 * The clients table owns revocation for both products.
 */
import { CreatePairingLink } from "../components/settings/AuthorizedClientsSettings";
import { MedRemoteAccessAction } from "./MedRemoteAccess";
import { T3MED } from "./t3med";

export const AuthorizedClientsHeaderAction = T3MED ? MedRemoteAccessAction : CreatePairingLink;
