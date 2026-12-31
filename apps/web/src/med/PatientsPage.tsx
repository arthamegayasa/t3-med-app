/** T3 Med: the patient directory. Type to narrow it by name or URN, click to open a patient. */
import { SearchIcon } from "lucide-react";
import { useState } from "react";

import { InputGroup, InputGroupAddon, InputGroupInput } from "../components/ui/input-group";
import { patientsAtom, useMedQuery, useToday } from "./medData";
import { filterPatients, formatLastChat } from "./medLogic";
import { T3MED } from "./t3med";
import { MedAvatar } from "./MedAvatar";
import { MedPage } from "./MedPage";
import { MedPagedList } from "./MedPagedList";

export function PatientsPage() {
  const query = useMedQuery(patientsAtom);
  const today = useToday();
  const [search, setSearch] = useState("");
  return (
    <MedPage.Root title="Patients">
      {T3MED ? (
        <div className="mb-1 flex items-end justify-between">
          <h2 className="text-3xl font-semibold tracking-tight">Patients</h2>
        </div>
      ) : null}
      <InputGroup size="lg">
        <InputGroupAddon>
          <SearchIcon aria-hidden />
        </InputGroupAddon>
        <InputGroupInput
          type="search"
          size="lg"
          autoFocus
          aria-label="Search name or URN"
          placeholder="Search name or URN"
          value={search}
          onChange={(event) => setSearch(event.target.value)}
        />
      </InputGroup>
      <MedPage.Query query={query}>
        {({ patients }) => {
          const shown = filterPatients(patients, search);
          if (patients.length === 0) {
            return (
              <MedPage.Note>
                No patients yet. Open a chat and use Link patient to review and confirm a new
                patient.
              </MedPage.Note>
            );
          }
          return (
            <div className="flex flex-col gap-1">
              <MedPage.Lead>
                <span>
                  {shown.length === patients.length
                    ? `${patients.length} ${patients.length === 1 ? "patient" : "patients"}`
                    : `${shown.length} of ${patients.length} patients`}
                </span>
                <span>Last chat</span>
              </MedPage.Lead>
              {shown.length === 0 ? (
                <MedPage.Note className="pt-2">No patient has this name or URN.</MedPage.Note>
              ) : (
                <MedPagedList key={search} items={shown} label="patients">
                  {(visible) => (
                    <MedPage.List aria-label="Patients">
                      {visible.map((patient) => (
                        <MedPage.PatientRow key={patient.id} patientId={patient.id}>
                          {T3MED ? <MedAvatar name={patient.name} /> : null}
                          <span className="@container min-w-0 flex-1">
                            <span className="flex flex-col gap-x-3 @sm:flex-row @sm:items-center">
                              <MedPage.Primary className="whitespace-normal wrap-anywhere @sm:flex-1">
                                {patient.name}
                              </MedPage.Primary>
                              {patient.status === "archived" ? (
                                <MedPage.Secondary className="shrink-0 text-xs">
                                  Archived
                                </MedPage.Secondary>
                              ) : null}
                              <MedPage.Secondary className="shrink-0 text-xs whitespace-normal tabular-nums wrap-anywhere @sm:w-28">
                                {patient.urn ?? "No URN"}
                              </MedPage.Secondary>
                            </span>
                          </span>
                          <MedPage.Aside className="ml-0 w-20 text-right">
                            {formatLastChat(patient.lastChatAt, today)}
                          </MedPage.Aside>
                        </MedPage.PatientRow>
                      ))}
                    </MedPage.List>
                  )}
                </MedPagedList>
              )}
            </div>
          );
        }}
      </MedPage.Query>
    </MedPage.Root>
  );
}
